"""Fresh stop checks, durable per-device breakers and one-use start grants, without sockets."""

import hashlib
import math
import os
import stat
import threading
from types import SimpleNamespace

import pytest

from pcc_node.operating import devicelock, runtime as runtime_mod
from pcc_node.operating.devicelock import DeviceLockError, breaker_open, reset_breaker, write_breaker
from pcc_node.operating.gate import (
    BREAKER_FAILURE_THRESHOLD,
    OPERATE_POLL_S,
    RUN_GRANT_TTL_MS,
    CircuitBreaker,
    GatedRuntime,
    StopReader,
)
from pcc_node.operating.jobport import ClaimedJob, Lease
from pcc_node.operating.runtime import AdapterRuntime, RunResult


OPERATION = "read_absorbance"
FAILED = ("failed", "rejected")


class Clock:
    def __init__(self, now=0.0):
        self.now = now

    def __call__(self):
        return self.now


def _reader(clock=None, local_state=lambda: "clear"):
    clock = clock or Clock()
    stop = threading.Event()
    reader = StopReader(stop, local_state=local_state, clock=clock)
    reader.observe(200, {"emergencyStop": "clear"}, clock())
    return reader, stop, clock


def test_gate_constants():
    assert OPERATE_POLL_S == 5.0
    assert RUN_GRANT_TTL_MS == 3600000
    assert BREAKER_FAILURE_THRESHOLD == 3


def test_stop_reading_expires_at_five_seconds_and_refreshes_once():
    reader, _, clock = _reader()
    assert reader.refresh_poll is None
    clock.now = 4.9
    assert reader.fresh() is True
    assert reader.check(poll=False) == "clear"
    clock.now = 5.0
    assert reader.fresh() is False
    assert reader.check(poll=False) == "unavailable"
    polls = []

    def refresh():
        polls.append(clock())
        reader.observe(200, {"emergencyStop": "clear"}, clock())

    reader.refresh_poll = refresh
    assert reader.check(poll=True) == "clear"
    assert polls == [5.0]
    assert reader.check(poll=True) == "clear"
    assert polls == [5.0]


def test_a_reading_sent_in_the_future_is_not_fresh():
    reader, _, _ = _reader()
    reader.observe(200, {"emergencyStop": "clear"}, 1.0)
    assert reader.fresh() is False
    assert reader.check(poll=False) == "unavailable"


@pytest.mark.parametrize("clear_sent_at", [1.0, 2.0])
def test_older_or_simultaneous_clear_cannot_replace_a_stop(clear_sent_at):
    reader, _, clock = _reader()
    clock.now = 2.0
    reader.observe(200, {"emergencyStop": "stopped"}, 2.0)
    reader.observe(200, {"emergencyStop": "clear"}, clear_sent_at)
    assert reader.check(poll=False) == "stopped"
    reader.observe(200, {"emergencyStop": "clear"}, 2.1)
    clock.now = 2.1
    assert reader.check(poll=False) == "clear"


def test_simultaneous_clear_cannot_replace_an_unavailable_answer():
    reader, _, _ = _reader()
    reader.observe(500, None, 0.0)
    reader.observe(200, {"emergencyStop": "clear"}, 0.0)
    assert reader.check(poll=False) == "unavailable"


@pytest.mark.parametrize("source", ["process", "local", "gateway"])
def test_each_stop_source_stops_the_reader(source):
    local = ["clear"]
    reader, stop, _ = _reader(local_state=lambda: local[0])
    if source == "process":
        stop.set()
    elif source == "local":
        local[0] = "stopped"
    else:
        reader.observe(200, {"emergencyStop": "stopped"}, 0.0)
    assert reader.check(poll=False) == "stopped"


@pytest.mark.parametrize("status,body", [
    (500, {"emergencyStop": "clear"}),
    (200, {}),
    (200, {"emergencyStop": "unknown"}),
    (200, {"emergencyStop": None}),
    (200, ["clear"]),
])
def test_invalid_gateway_answers_are_unavailable(status, body):
    reader, _, _ = _reader()
    reader.observe(status, body, 0.0)
    assert reader.check(poll=False) == "unavailable"


def test_a_local_read_error_is_unavailable_but_cannot_hide_a_gateway_stop():
    def unreadable():
        raise OSError("local stop unreadable")

    reader, _, _ = _reader(local_state=unreadable)
    assert reader.check(poll=False) == "unavailable"
    reader.observe(200, {"emergencyStop": "stopped"}, 0.0)
    assert reader.check(poll=False) == "stopped"


@pytest.mark.parametrize("raises", [False, True])
def test_missing_or_failed_refresh_records_an_unavailable_answer(raises):
    reader, _, clock = _reader()
    clock.now = 5.0
    if raises:
        def failed_poll():
            raise OSError("gateway unreadable")

        reader.refresh_poll = failed_poll
    assert reader.refresh() == "unavailable"
    assert reader.fresh() is True
    assert reader.check(poll=False) == "unavailable"


def _marker(directory, serial):
    name = hashlib.sha256(("device:" + serial).encode("utf-8")).hexdigest() + ".breaker"
    return directory / name


def test_breaker_failure_threshold_success_reset_restart_and_device_isolation(tmp_path):
    directory = tmp_path / "locks"
    breaker = CircuitBreaker("PR-1", directory=directory)
    failure = RunResult(False, error="run_failed")
    for _ in range(2):
        breaker.learn(failure, FAILED)
    assert breaker.is_open() is False
    breaker.learn(RunResult(True), FAILED)
    for _ in range(2):
        breaker.learn(failure, FAILED)
    assert breaker.is_open() is False
    breaker.learn(failure, FAILED)
    assert breaker.is_open() is True
    assert _marker(directory, "PR-1").is_file()
    assert CircuitBreaker("PR-1", directory=directory).is_open() is True
    assert CircuitBreaker("PR-2", directory=directory).is_open() is False
    breaker.reset()
    assert breaker.is_open() is False
    assert not _marker(directory, "PR-1").exists()
    assert CircuitBreaker("PR-1", directory=directory).is_open() is False


def test_only_exact_failed_state_errors_count(tmp_path):
    breaker = CircuitBreaker("PR-1", directory=tmp_path / "locks")
    for error in ("run_failed:device_state_unknown", "device_unreachable", "run_unknown", "failed", None):
        for _ in range(4):
            breaker.learn(RunResult(False, error=error), FAILED)
    assert breaker.is_open() is False
    for _ in range(2):
        breaker.learn(RunResult(False, error="run_rejected"), FAILED)
    assert breaker.is_open() is False
    breaker.learn(RunResult(False, error="run_failed"), FAILED)
    assert breaker.is_open() is True


def test_removing_a_breakers_marker_clears_its_failure_count(tmp_path):
    directory = tmp_path / "locks"
    breaker = CircuitBreaker("PR-1", directory=directory)
    failure = RunResult(False, error="run_failed")
    for _ in range(3):
        breaker.learn(failure, FAILED)
    reset_breaker("PR-1", directory)
    assert breaker.is_open() is False
    for _ in range(2):
        breaker.learn(failure, FAILED)
    assert breaker.is_open() is False
    breaker.learn(failure, FAILED)
    assert breaker.is_open() is True


def test_breaker_marker_is_private_exclusive_durable_and_clearable(tmp_path, monkeypatch):
    directory = tmp_path / "parent" / "locks"
    monkeypatch.setattr(devicelock, "DEFAULT_DIRECTORY", str(directory))
    synced, flags = [], []
    real_fsync, real_open = os.fsync, os.open

    def fsync(fd):
        synced.append("directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file")
        real_fsync(fd)

    def open_file(path, requested_flags, *args, **kwargs):
        if str(path).endswith(".breaker"):
            flags.append(requested_flags)
        return real_open(path, requested_flags, *args, **kwargs)

    monkeypatch.setattr(devicelock.os, "fsync", fsync)
    monkeypatch.setattr(devicelock.os, "open", open_file)
    write_breaker("PR-1")
    marker = _marker(directory, "PR-1")
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert stat.S_IMODE(marker.stat().st_mode) == 0o600
    assert synced == ["file", "directory"]
    assert flags[0] & os.O_EXCL
    marker.write_text("operator review required")
    write_breaker("PR-1")
    assert marker.read_text() == "operator review required"
    assert breaker_open("PR-1") is True
    assert breaker_open("PR-2") is False
    synced.clear()
    reset_breaker("PR-1")
    assert synced == ["directory"]
    assert breaker_open("PR-1") is False
    reset_breaker("PR-1")
    assert list(directory.iterdir()) == []


@pytest.mark.parametrize("kind", ["directory", "symlink"])
def test_untrusted_breaker_markers_stay_open_and_cannot_be_written_or_removed(tmp_path, kind):
    directory = tmp_path / "locks"
    directory.mkdir(mode=0o700)
    marker = _marker(directory, "PR-1")
    if kind == "directory":
        marker.mkdir()
    else:
        marker.symlink_to(tmp_path / "missing")
    assert breaker_open("PR-1", directory) is True
    with pytest.raises(DeviceLockError):
        write_breaker("PR-1", directory)
    with pytest.raises(DeviceLockError):
        reset_breaker("PR-1", directory)


def test_foreign_owned_or_unreadable_breaker_markers_are_open(tmp_path, monkeypatch):
    directory = tmp_path / "locks"
    write_breaker("PR-1", directory)
    real_lstat = os.lstat

    def foreign(path, *args, **kwargs):
        info = real_lstat(path, *args, **kwargs)
        if str(path).endswith(".breaker"):
            fields = list(info)
            fields[4] = os.geteuid() + 1
            return os.stat_result(fields)
        return info

    with monkeypatch.context() as patch:
        patch.setattr(devicelock.os, "lstat", foreign)
        assert breaker_open("PR-1", directory) is True
        with pytest.raises(DeviceLockError):
            write_breaker("PR-1", directory)
        with pytest.raises(DeviceLockError):
            reset_breaker("PR-1", directory)

    def unreadable(*args, **kwargs):
        raise OSError("marker unreadable")

    monkeypatch.setattr(devicelock.os, "lstat", unreadable)
    assert breaker_open("PR-1", directory) is True


@pytest.mark.parametrize("kind", ["permissions", "symlink"])
@pytest.mark.parametrize("action", [write_breaker, reset_breaker])
def test_breaker_operations_require_the_same_private_directory(tmp_path, kind, action):
    directory = tmp_path / "locks"
    if kind == "permissions":
        directory.mkdir(mode=0o755)
        directory.chmod(0o755)
    else:
        target = tmp_path / "target"
        target.mkdir(mode=0o700)
        directory.symlink_to(target, target_is_directory=True)
    assert breaker_open("PR-1", directory) is True
    with pytest.raises(DeviceLockError):
        action("PR-1", directory)


class Claim:
    def __init__(self, remaining=60.0):
        self.job_id = "job-1"
        self.kernel_id = "kernel-1"
        self.claim_token = "token-1"
        self.remaining = remaining
        self.reclaim_at = None

    def lease_remaining_s(self):
        return self.remaining

    def lease_alive(self):
        return True


class Inner:
    def __init__(self):
        self.run_calls = []
        self.starts = []
        self.callbacks = []
        self.before_check = None
        self.result = RunResult(True, output={"A1": 0.1})
        self.timeout = 5.0
        self.token = object()
        self.cancelled_tokens = []

    def timeout_s(self, operation):
        assert operation == OPERATION
        return self.timeout

    def failed_states(self, operation):
        assert operation == OPERATION
        return FAILED

    def run(self, operation, params, *, claim, last_check):
        self.run_calls.append((operation, params, claim))
        self.callbacks.append(last_check)
        if self.before_check:
            self.before_check(params, claim, last_check)
        refusal = last_check()
        if refusal is not None:
            return RunResult(False, error=refusal)
        self.starts.append(params)
        return self.result

    def is_idle(self):
        return "idle-result"

    def cancel(self):
        return "cancel-result"

    def current_run(self):
        return self.token

    def cancel_run(self, token):
        self.cancelled_tokens.append(token)
        return "cancel-run-result"


@pytest.fixture
def gated(tmp_path):
    clock, unix_clock = Clock(), Clock(1000.0)
    reader, process_stop, _ = _reader(clock)
    profile = SimpleNamespace(device_id="device-1", operations={OPERATION: object()})
    directory = tmp_path / "locks"
    breaker = CircuitBreaker("PR-1", directory=directory)
    inner, claim = Inner(), Claim()
    runtime = GatedRuntime(profile, inner, reader, breaker, clock=clock, unix_clock=unix_clock)
    return SimpleNamespace(runtime=runtime, profile=profile, inner=inner, claim=claim, reader=reader,
                           breaker=breaker, stop=process_stop, clock=clock, unix_clock=unix_clock,
                           directory=directory)


@pytest.mark.parametrize("reason", ["not_certified", "stopped", "stop_unavailable", "circuit_open",
                                    "lease_too_short", "reclaim_too_soon"])
def test_planned_refusals_never_call_the_inner_runtime(gated, reason):
    operation = OPERATION
    if reason == "not_certified":
        operation = "uncertified"
    elif reason == "stopped":
        gated.stop.set()
    elif reason == "stop_unavailable":
        gated.reader.observe(500, None, 0.0)
    elif reason == "circuit_open":
        write_breaker("PR-1", gated.directory)
    elif reason == "lease_too_short":
        gated.claim.remaining = 4.9
    else:
        gated.claim.reclaim_at = 1005.0
    result = gated.runtime.run(operation, {"wavelengthNm": 450}, claim=gated.claim)
    assert (result.ok, result.error) == (False, reason)
    assert gated.inner.run_calls == []
    assert gated.runtime.running is False


def test_planned_refusal_order(gated):
    gated.stop.set()
    write_breaker("PR-1", gated.directory)
    gated.claim.remaining = 0.0
    gated.claim.reclaim_at = 0.0
    assert gated.runtime.run("uncertified", {}, claim=gated.claim).error == "not_certified"
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "stopped"
    gated.stop.clear()
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "circuit_open"
    reset_breaker("PR-1", gated.directory)
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "lease_too_short"
    gated.claim.remaining = 60.0
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "reclaim_too_soon"
    assert gated.inner.run_calls == []


@pytest.mark.parametrize("kind", ["nan", "infinity", "object", "cycle"])
def test_unhashable_or_non_json_inputs_refuse_before_planning(gated, kind):
    params = {"value": {"nan": math.nan, "infinity": math.inf, "object": object()}.get(kind)}
    if kind == "cycle":
        params["value"] = params
    gated.stop.set()
    assert gated.runtime.run("uncertified", params, claim=gated.claim).error == "bad_hash"
    assert gated.inner.run_calls == []


@pytest.mark.parametrize("remaining", [None, math.nan, math.inf, -math.inf, 4.9])
def test_a_nonfinite_or_insufficient_lease_is_refused(gated, remaining):
    gated.claim.remaining = remaining
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "lease_too_short"
    assert gated.inner.run_calls == []


@pytest.mark.parametrize("kind", ["missing", "raises"])
def test_a_missing_or_failed_lease_reader_is_refused(gated, kind):
    if kind == "missing":
        claim = SimpleNamespace(job_id="job-1")
    else:
        claim = gated.claim

        def unreadable():
            raise OSError("lease unavailable")

        claim.lease_remaining_s = unreadable
    assert gated.runtime.run(OPERATION, {}, claim=claim).error == "lease_too_short"
    assert gated.inner.run_calls == []


@pytest.mark.parametrize("timeout,error", [(600.0, "lease_too_short"), (50.0, None)])
def test_a_real_lease_counts_only_the_time_already_granted(gated, timeout, error):
    # A 60 s lease sent at 0 runs to 55 s on the node's clock. The renewal limit (24 h + 1 h by
    # default) only bounds renewing and must not let a 600 s run start under it.
    lease = Lease("job-1", 60.0, gated.clock(), lambda: ("error", None, None), clock=gated.clock)
    try:
        claim = ClaimedJob("job-1", OPERATION, "lab.absorbance", claim_token="token-1",
                           kernel_id="kernel-1", lease=lease)
        gated.inner.timeout = timeout
        result = gated.runtime.run(OPERATION, {}, claim=claim)
        if error is None:
            assert result.ok is True
            assert len(gated.inner.run_calls) == 1
        else:
            assert (result.ok, result.error) == (False, error)
            assert gated.inner.run_calls == []
    finally:
        lease.release()


def test_exact_timeout_lease_and_strictly_later_reclaim_are_allowed(gated):
    gated.claim.remaining = gated.inner.timeout
    gated.claim.reclaim_at = 1005.001
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).ok is True
    assert len(gated.inner.starts) == 1


@pytest.mark.parametrize("kind,expected", [
    ("stopped", "stopped"), ("unavailable", "stop_unavailable"),
    ("stale", "stop_unavailable"), ("breaker", "circuit_open"),
    ("mutation", "bytes_changed"), ("nan", "bytes_changed"),
    ("job", "grant_mismatch"), ("device", "grant_mismatch"),
    ("expired", "grant_expired"),
])
def test_final_check_refusals_prevent_device_start(gated, kind, expected):
    polls = []
    gated.reader.refresh_poll = lambda: polls.append(True)

    def change(params, claim, last_check):
        if kind == "stopped":
            gated.stop.set()
        elif kind == "unavailable":
            gated.reader.observe(500, None, 0.0)
        elif kind == "stale":
            gated.clock.now = 5.0
        elif kind == "breaker":
            write_breaker("PR-1", gated.directory)
        elif kind == "mutation":
            params["wells"].append("A2")
        elif kind == "nan":
            params["wavelengthNm"] = math.nan
        elif kind == "job":
            claim.job_id = "another-job"
        elif kind == "device":
            gated.profile.device_id = "another-device"
        else:
            gated.clock.now = 60.0

    gated.inner.before_check = change
    result = gated.runtime.run(OPERATION, {"wavelengthNm": 450, "wells": ["A1"]}, claim=gated.claim)
    assert (result.ok, result.error) == (False, expected)
    assert gated.inner.starts == []
    assert polls == []
    assert gated.runtime.running is False


def test_final_check_refusal_order_and_single_use(gated):
    reasons = []

    def check(params, claim, last_check):
        original_job = claim.job_id
        claim.job_id = "changed"
        gated.clock.now = 60.0
        gated.stop.set()
        write_breaker("PR-1", gated.directory)
        params["x"] = 2
        reasons.append(last_check())
        claim.job_id = original_job
        reasons.append(last_check())
        gated.clock.now = 0.0
        reasons.append(last_check())
        gated.stop.clear()
        reasons.append(last_check())
        reset_breaker("PR-1", gated.directory)
        reasons.append(last_check())
        params["x"] = 1
        reasons.append(last_check())
        gated.stop.set()
        reasons.append(last_check())
        gated.clock.now = 60.0
        reasons.append(last_check())

    gated.inner.before_check = check
    result = gated.runtime.run(OPERATION, {"x": 1}, claim=gated.claim)
    assert reasons == ["grant_mismatch", "grant_expired", "stopped", "circuit_open", "bytes_changed",
                       None, "grant_used", "grant_expired"]
    assert result.error == "grant_expired"
    assert gated.inner.starts == []


def test_each_run_receives_one_independent_start_grant(gated):
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).ok is True
    assert gated.inner.callbacks[0]() == "grant_used"
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).ok is True
    assert gated.inner.callbacks[1]() == "grant_used"
    assert len(gated.inner.starts) == 2


@pytest.mark.parametrize("remaining,elapsed", [(60.0, 60.0), (7200.0, 3600.0)])
def test_grants_expire_at_the_lease_or_ttl_boundary(gated, remaining, elapsed):
    gated.claim.remaining = remaining
    gated.inner.before_check = lambda params, claim, check: setattr(gated.clock, "now", elapsed)
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "grant_expired"
    assert gated.inner.starts == []


def test_params_are_deep_copied_and_original_mutation_cannot_change_device_bytes(gated):
    params = {"wells": ["A1"], "nested": {"count": 1}}

    def change_original(copy, claim, check):
        assert copy is not params
        assert copy["wells"] is not params["wells"]
        params["wells"].append("A2")
        params["nested"]["count"] = 2

    gated.inner.before_check = change_original
    assert gated.runtime.run(OPERATION, params, claim=gated.claim).ok is True
    assert gated.inner.starts == [{"wells": ["A1"], "nested": {"count": 1}}]


def test_unused_grant_is_dropped_when_inner_returns_without_starting(gated, monkeypatch):
    callbacks = []

    def no_start(operation, params, *, claim, last_check):
        callbacks.append(last_check)
        return RunResult(False, error="busy")

    monkeypatch.setattr(gated.inner, "run", no_start)
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim).error == "busy"
    assert callbacks[0]() == "grant_mismatch"
    assert gated.runtime.running is False


def test_running_is_true_only_during_inner_run_and_cleans_up_on_exception(gated, monkeypatch):
    seen = []

    def fail(operation, params, *, claim, last_check):
        seen.append(gated.runtime.running)
        raise RuntimeError("inner failed")

    monkeypatch.setattr(gated.inner, "run", fail)
    assert gated.runtime.running is False
    with pytest.raises(RuntimeError, match="inner failed"):
        gated.runtime.run(OPERATION, {}, claim=gated.claim)
    assert seen == [True]
    assert gated.runtime.running is False


def test_result_reaches_breaker_before_observer_and_after_running_stops(gated, monkeypatch):
    events = []
    result = RunResult(False, error="run_failed")
    gated.inner.result = result

    def learn(actual, states):
        assert actual is result
        assert gated.runtime.running is False
        events.append(("breaker", states))

    def observe(actual):
        assert actual is result
        assert gated.runtime.running is False
        events.append(("observer", actual.error))

    monkeypatch.setattr(gated.breaker, "learn", learn)
    gated.runtime = GatedRuntime(gated.profile, gated.inner, gated.reader, gated.breaker,
                                 clock=gated.clock, unix_clock=gated.unix_clock, result_observer=observe)
    gated.inner.before_check = lambda params, claim, check: events.append(("running", gated.runtime.running))
    assert gated.runtime.run(OPERATION, {}, claim=gated.claim) is result
    assert events == [("running", True), ("breaker", FAILED), ("observer", "run_failed")]


def test_runtime_delegates_idle_and_cancellation_methods(gated):
    assert gated.runtime.is_idle() == "idle-result"
    assert gated.runtime.cancel() == "cancel-result"
    assert gated.runtime.current_run() is gated.inner.token
    assert gated.runtime.cancel_run(gated.inner.token) == "cancel-run-result"
    assert gated.inner.cancelled_tokens == [gated.inner.token]


@pytest.mark.parametrize("source", ["reader", "breaker"])
def test_allows_jobs_returns_false_when_a_gate_check_raises(gated, monkeypatch, source):
    def unreadable(*args, **kwargs):
        raise OSError("gate unavailable")

    target, method = (gated.reader, "check") if source == "reader" else (gated.breaker, "is_open")
    monkeypatch.setattr(target, method, unreadable)
    assert gated.runtime.allows_jobs() is False


def test_stopping_one_device_does_not_stop_another(tmp_path):
    first_reader, first_stop, clock = _reader()
    second_reader, _, _ = _reader(clock)
    first = GatedRuntime(SimpleNamespace(device_id="device-1", operations={OPERATION: None}), Inner(),
                         first_reader, CircuitBreaker("PR-1", directory=tmp_path / "locks"), clock=clock)
    second = GatedRuntime(SimpleNamespace(device_id="device-2", operations={OPERATION: None}), Inner(),
                          second_reader, CircuitBreaker("PR-2", directory=tmp_path / "locks"), clock=clock)
    assert first.allows_jobs() is True
    assert second.allows_jobs() is True
    first_stop.set()
    assert first.allows_jobs() is False
    assert second.allows_jobs() is True


def test_real_adapter_last_check_refusal_sends_no_start_request(tmp_path, monkeypatch):
    signing = pytest.importorskip("nacl.signing")
    key = signing.SigningKey.generate()
    reader, stop, clock = _reader()
    device = {
        "url": "http://device.test:4310",
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "operations": {OPERATION: {
            "request": {"method": "POST", "path": "/runs", "body": {"wavelengthNm": "{wavelengthNm}"}},
            "poll": {"path": "/runs/{runId}", "field": "status", "done": ["succeeded"],
                     "failed": ["failed"], "timeoutS": 5},
        }},
    }
    inner = AdapterRuntime.from_profile(device, key.verify_key.encode().hex(), key.encode().hex(), clock=clock)
    runtime = GatedRuntime(SimpleNamespace(device_id="device-1", operations={OPERATION: None}), inner,
                           reader, CircuitBreaker("PR-1", directory=tmp_path / "locks"), clock=clock)
    calls = []

    def request(*args, **kwargs):
        calls.append((args, kwargs))
        pytest.fail("the adapter sent a request after a final gate refusal")

    real_key = runtime_mod.idempotency_key

    def stop_before_final_check(*args):
        stop.set()
        return real_key(*args)

    monkeypatch.setattr(runtime_mod, "_request", request)
    monkeypatch.setattr(runtime_mod, "idempotency_key", stop_before_final_check)
    result = runtime.run(OPERATION, {"wavelengthNm": 450}, claim=Claim())
    assert (result.ok, result.error) == (False, "stopped")
    assert calls == []
    assert runtime.running is False
    assert runtime.current_run() is None
