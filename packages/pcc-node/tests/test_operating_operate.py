"""operate.run: one device's loop through the run gate, with a fresh stop poll, a run watcher and a heartbeat.

No sockets, no device and no gateway: the gateway is a scripted request function, and
operate.HostDeviceLock and operate.AdapterRuntime are fakes. OPERATE_POLL_S is P seconds.
"""

import os
import threading
import time

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture
from pcc_node.operating import devicelock, gate, operate
from pcc_node.operating.commitment import record_commitment
from pcc_node.operating.devicelock import clear_stop, write_breaker, write_stop
from pcc_node.operating.gate import CircuitBreaker, GatedRuntime, StopReader
from pcc_node.operating.jobport import Lease
from pcc_node.operating.loop import Job
from pcc_node.operating.profile import build_r0_plate_reader_profile
from pcc_node.operating.runtime import BindingError, RunResult

P = 0.4
KERNEL = "kernel_operate"
CAP_TYPE = "lab.absorbance"
OPERATION = "runPlate"
PARAMS = {"plateFormat": "96-well", "wavelengthNm": 450, "wells": "all"}
CANCELLED = "cancelled:device_state_unknown"

_SK = nacl_signing.SigningKey.generate()
PUB, SEC = _SK.verify_key.encode().hex(), _SK.encode().hex()


def _binding(device_id="dev-1", serial="SN-1", url="http://192.0.2.10:8080"):
    return {
        "deviceId": device_id,
        "serial": serial,
        "capabilityTypes": {CAP_TYPE: OPERATION},
        "device": {
            "url": url,
            "status": {"path": "/status", "field": "state", "idle": ["idle"]},
            "stop": {"method": "POST", "path": "/runs/{runId}/stop"},
            "operations": {OPERATION: {
                "request": {"method": "POST", "path": "/runs", "body": {"wavelength": "{wavelengthNm}"}},
                "poll": {"path": "/runs/{runId}", "done": ["done"], "failed": ["failed"]},
            }},
        },
    }


def wait_for(predicate, timeout=10.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


# -- fakes ------------------------------------------------------------------------------------


class FakeLock:
    """HostDeviceLock without a device: the hold is in memory, the host stop is the real marker file."""

    def __init__(self, url, serial, directory):
        self.url, self.serial, self.directory = url, serial, directory
        self._hold = threading.Lock()
        self.records = {}
        self.closed = False

    def acquire(self):
        return self._hold.acquire(blocking=False)

    def release(self):
        try:
            self._hold.release()
        except RuntimeError:
            pass

    def stop_state(self):
        if self.closed:
            return "unavailable"
        return "stopped" if os.path.lexists(os.path.join(self.directory, "stop")) else "clear"

    def reserve(self, key):
        state = self.records.get(key)
        if state in ("start_sent", "terminal"):
            return state
        self.records[key] = "reserved"
        return "reserved"

    def mark_start_sent(self, key):
        self.records[key] = "start_sent"

    def mark_terminal(self, key, outcome):
        self.records[key] = "terminal"

    def close(self):
        self.closed = True


class FakeRuntime:
    """AdapterRuntime's surface: one run at a time, ended by its duration or by a cancel."""

    made = []
    duration = 3 * P
    fail = False

    def __init__(self, device, public_hex, secret_hex):
        self.device, self.pub, self.sec = device, public_hex, secret_hex
        self.url = device["url"]
        self._mutex = threading.Lock()
        self._current = None
        self._cancel = None
        self.cancel_calls = 0
        self.cancel_run_calls = []
        self.runs = []
        self.started = threading.Event()

    @classmethod
    def from_profile(cls, device, public_hex, secret_hex, **kwargs):
        runtime = cls(device, public_hex, secret_hex)
        cls.made.append(runtime)
        return runtime

    def timeout_s(self, operation):
        return 30.0

    def failed_states(self, operation):
        return ("failed",)

    def is_idle(self):
        return True

    def current_run(self):
        with self._mutex:
            return self._current

    def cancel_run(self, token):
        with self._mutex:
            self.cancel_run_calls.append(token)
            if token is not None and token is self._current:
                self._cancel.set()

    def cancel(self):
        with self._mutex:
            self.cancel_calls += 1
            if self._cancel is not None:
                self._cancel.set()

    def _evidence(self, operation, claim):
        record = {"status": "done"}
        run_id = "run-" + claim.job_id
        capture = LogCapture(self.pub, self.sec)
        entry = capture.capture(
            record_commitment(claim.claim_token, claim.job_id, claim.kernel_id, operation, record, run_id),
            "device:run", "2026-12-23T00:00:00Z", entry_id=f"{run_id}:record")
        return {"operation": operation, "runId": run_id, "record": record, "logChain": [entry],
                "signer": capture.signer}

    def run(self, operation, params, *, claim, last_check=None):
        refusal = last_check() if last_check is not None else None
        if refusal is not None:
            return RunResult(False, error=refusal + ":not_started")
        token, cancel = object(), threading.Event()
        with self._mutex:
            self._current, self._cancel = token, cancel
        start = time.monotonic()
        self.started.set()
        cancelled = cancel.wait(self.duration)
        with self._mutex:
            self._current = None
        if cancelled:
            result = RunResult(False, error=CANCELLED)
        elif self.fail:
            result = RunResult(False, error="run_failed")
        else:
            result = RunResult(True, output={"readings": {}}, evidence=self._evidence(operation, claim))
        self.runs.append({"token": token, "result": result, "start": start, "end": time.monotonic()})
        return result


def _clear(jobs):
    return 200, {"emergencyStop": "clear",
                 "jobs": [{"id": j, "kernelId": KERNEL, "capabilityType": CAP_TYPE} for j in jobs]}


class Gateway:
    """The gateway as a request function. ``listing(n)`` answers the n-th stop listing (and may wait)."""

    def __init__(self, jobs=("j-1",), listing=None, kernel=KERNEL):
        self.jobs = list(jobs)
        self.kernel = kernel
        self.listing = listing or (lambda n: _clear(self.jobs))
        self._mutex = threading.Lock()
        self.listings = []  # monotonic send times
        self.open = 0
        self.max_open = 0
        self.claims = []
        self.statuses = []

    def __call__(self, method, path, body=None, *, base_url, api_key, timeout=None, **kwargs):
        if method == "GET" and path.startswith("/api/operator/jobs?"):
            with self._mutex:
                n = len(self.listings)
                self.listings.append(time.monotonic())
                self.open += 1
                self.max_open = max(self.max_open, self.open)
            try:
                status, answer = self.listing(n)
                if isinstance(answer, dict) and "jobs" in answer:
                    answer = dict(answer, jobs=[dict(j, kernelId=self.kernel) for j in answer["jobs"]])
                return status, answer
            finally:
                with self._mutex:
                    self.open -= 1
        parts = path.split("/")
        if method == "POST" and path.endswith("/claim"):
            job_id = parts[4]
            self.claims.append(job_id)
            return 200, {"claimed": True, "jobId": job_id, "claimToken": "tok-" + job_id, "leaseSeconds": 600}
        if method == "GET" and path.endswith("/settlement"):
            return 200, {"session": {"id": "s-" + parts[3]}}
        if method == "GET" and path.startswith("/api/negotiate/session/"):
            return 200, {"session": {"selections": dict(PARAMS)}}
        if method == "POST" and path == "/api/operator/evidence":
            return 200, {"stored": True, "jobId": body["jobId"]}
        if method == "POST" and path == "/api/operator/job-status":
            self.statuses.append(body)
            return 200, {"updated": True}
        return 404, {"error": "not found"}

    def listings_between(self, start, end):
        with self._mutex:
            return [t for t in self.listings if start <= t <= end]


class Heartbeats:
    def __init__(self, delay=0.0, error=None):
        self.sent = []
        self.delay = delay
        self.error = error

    def send_heartbeat(self, status, accepting_jobs=None):
        if self.error is not None:
            raise self.error
        self.sent.append((time.monotonic(), status, accepting_jobs))
        if self.delay:
            time.sleep(self.delay)
        return True

    def statuses(self):
        return [status for _, status, _ in self.sent]


class Operation:
    """operate.run in its own thread."""

    def __init__(self, gateway, *, binding=None, process_stop=None, heartbeats=None):
        self.gateway = gateway
        self.binding = binding or _binding()
        self.stop_event = threading.Event()
        self.process_stop = process_stop
        self.heartbeats = heartbeats or Heartbeats()
        self.messages = []
        self.code = None
        self.returned_at = None
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        self.code = operate.run(self.binding, "http://gw.test:4310", "k-operator", self.gateway.kernel, PUB, SEC,
                                self.stop_event, request=self.gateway, heartbeat_client=self.heartbeats,
                                process_stop=self.process_stop, message=self.messages.append)
        self.returned_at = time.monotonic()

    def runtime(self):
        return next(r for r in FakeRuntime.made if r.url == self.binding["device"]["url"])

    def finish(self, timeout=10.0):
        self.stop_event.set()
        self.thread.join(timeout)
        assert not self.thread.is_alive(), "operate.run did not return"
        return self.code


@pytest.fixture
def locks(monkeypatch, tmp_path):
    directory = str(tmp_path / "locks")
    monkeypatch.setattr(operate, "OPERATE_POLL_S", P)
    monkeypatch.setattr(gate, "OPERATE_POLL_S", P)
    monkeypatch.setattr(devicelock, "DEFAULT_DIRECTORY", directory)
    monkeypatch.setattr(FakeRuntime, "made", [])
    monkeypatch.setattr(operate, "AdapterRuntime", FakeRuntime)
    monkeypatch.setattr(operate, "HostDeviceLock",
                        lambda url, *, serial: FakeLock(url, serial, directory))
    return directory


# -- validate_binding --------------------------------------------------------------------------


def _without_stop(b):
    del b["device"]["stop"]


def _bad_stop(b):
    b["device"]["stop"] = {"method": "DELETE", "path": "/runs/{runId}/stop"}


def _no_device_id(b):
    b["deviceId"] = ""


def _no_serial(b):
    b["serial"] = None


def _no_types(b):
    b["capabilityTypes"] = {}


def _type_names_no_operation(b):
    b["capabilityTypes"] = {CAP_TYPE: "dispense"}


def _empty_operation_name(b):
    b["capabilityTypes"] = {CAP_TYPE: ""}


def _url_without_port(b):
    b["device"]["url"] = "http://192.0.2.10"


def _bad_status(b):
    b["device"]["status"] = {"path": "/status", "field": "state", "idle": []}


def _bad_operation(b):
    b["device"]["operations"][OPERATION]["poll"]["done"] = []


@pytest.mark.parametrize("spoil, why", [
    (_without_stop, "device_stop_undeclared"),
    (_bad_stop, "device_stop_undeclared"),
    (_no_device_id, "deviceId"),
    (_no_serial, "serial"),
    (_no_types, "capabilityTypes"),
    (_type_names_no_operation, "capabilityTypes"),
    (_empty_operation_name, "capabilityTypes"),
    (_url_without_port, "port"),
    (_bad_status, "status.idle"),
    (_bad_operation, "poll.done"),
])
def test_validate_binding_refuses_a_binding_it_cannot_operate(spoil, why):
    binding = _binding()
    spoil(binding)
    with pytest.raises(BindingError, match=why):
        operate.validate_binding(binding)


def test_validate_binding_refuses_a_device_that_is_not_an_object():
    binding = _binding()
    binding["device"] = "http://192.0.2.10:8080"
    with pytest.raises(BindingError, match="device_stop_undeclared"):
        operate.validate_binding(binding)


def test_validate_binding_returns_a_good_binding_unchanged():
    binding = _binding()
    assert operate.validate_binding(binding) is binding
    assert binding == _binding()


def test_run_refuses_a_bad_binding_with_its_message(locks):
    binding = _binding()
    _without_stop(binding)
    messages = []
    code = operate.run(binding, "http://gw.test:4310", "k", KERNEL, PUB, SEC, threading.Event(),
                       request=Gateway(), heartbeat_client=Heartbeats(), message=messages.append)
    assert (code, messages) == (1, ["device_stop_undeclared"])


# -- the stop poll and the run watcher ---------------------------------------------------------


def test_a_stale_stop_reading_cancels_the_run_by_its_token_and_claims_nothing(locks, monkeypatch):
    monkeypatch.setattr(FakeRuntime, "duration", 50 * P)
    phase = {"now": "clear"}
    release = threading.Event()

    def listing(n):
        if phase["now"] == "clear":
            return _clear(["j-1", "j-2"])
        if phase["now"] == "hang":
            release.wait(10)
        return 500, {"error": "unavailable"}

    gw = Gateway(listing=listing)
    op = Operation(gw)
    assert wait_for(lambda: FakeRuntime.made and op.runtime().started.is_set())
    runtime = op.runtime()
    token = runtime.current_run()
    phase["now"] = "hang"
    hung_at = time.monotonic()
    assert wait_for(lambda: runtime.runs, timeout=6 * P)
    assert runtime.runs[0]["result"].error == CANCELLED
    assert runtime.runs[0]["end"] - hung_at < 3 * P
    assert runtime.cancel_run_calls[0] is token and runtime.cancel_calls == 0
    phase["now"] = "error"
    release.set()
    time.sleep(3 * P)
    assert gw.claims == ["j-1"]
    assert op.finish() == 0
    assert op.messages == []


@pytest.mark.parametrize("answer", [
    (0, None),
    (200, {"emergencyStop": "unavailable", "jobs": [{"id": "j-1", "capabilityType": CAP_TYPE}]}),
])
def test_a_lost_stop_status_means_no_claim(locks, answer):
    gw = Gateway(listing=lambda n: answer)
    op = Operation(gw)
    time.sleep(3 * P)
    assert op.finish() == 0
    assert len(gw.listings) >= 2
    assert gw.claims == []
    assert FakeRuntime.made[0].runs == []


def test_a_host_stop_written_before_the_start_holds_claims_until_cleared(locks, monkeypatch):
    monkeypatch.setattr(FakeRuntime, "duration", 0.5 * P)
    write_stop(locks)
    gw = Gateway()
    op = Operation(gw)
    assert wait_for(lambda: len(gw.listings) >= 2)
    time.sleep(2 * P)
    assert gw.claims == []
    clear_stop(locks)
    assert wait_for(lambda: gw.claims == ["j-1"])
    assert wait_for(lambda: [s["status"] for s in gw.statuses] == ["completed"])
    assert op.finish() == 0


def test_a_process_stop_cancels_only_its_own_runtime(locks, monkeypatch):
    monkeypatch.setattr(FakeRuntime, "duration", 50 * P)
    stop_a, stop_b = threading.Event(), threading.Event()
    gw_a, gw_b = Gateway(kernel="kernel_a"), Gateway(kernel="kernel_b")
    op_a = Operation(gw_a, binding=_binding("dev-a", "SN-A", "http://192.0.2.11:8080"), process_stop=stop_a)
    op_b = Operation(gw_b, binding=_binding("dev-b", "SN-B", "http://192.0.2.12:8080"), process_stop=stop_b)
    assert wait_for(lambda: len(FakeRuntime.made) == 2 and all(r.started.is_set() for r in FakeRuntime.made))
    a, b = op_a.runtime(), op_b.runtime()
    a_token, b_token = a.current_run(), b.current_run()
    stop_a.set()
    assert wait_for(lambda: a.runs, timeout=4 * P)
    assert a.runs[0]["result"].error == CANCELLED
    assert [t for t in a.cancel_run_calls if t is not None] and all(t is a_token for t in a.cancel_run_calls)
    assert a.cancel_calls == 0
    time.sleep(P)
    assert b.current_run() is b_token and b.runs == []
    assert b.cancel_run_calls == [] and b.cancel_calls == 0
    stop_b.set()
    assert wait_for(lambda: b.runs, timeout=4 * P)
    assert b.cancel_run_calls[0] is b_token and b.cancel_calls == 0
    assert op_a.finish() == 0 and op_b.finish() == 0


# The next three tests hold the reading fresh by margins of 0.1P to 0.28P. On a loaded host a
# thread can stall for 100-200 ms, so they run with a longer poll than the rest of the file:
# 1 s, and 2.5 s for the 0.1P margin of the last one.
TIGHT_P = 1.0


def _tight_poll(monkeypatch, p=TIGHT_P):
    monkeypatch.setattr(operate, "OPERATE_POLL_S", p)
    monkeypatch.setattr(gate, "OPERATE_POLL_S", p)
    return p


def test_one_stop_listing_in_flight_at_most_and_none_after_return(locks, monkeypatch):
    p = _tight_poll(monkeypatch)
    monkeypatch.setattr(FakeRuntime, "duration", 3 * p)

    def slow(n):
        time.sleep(0.3 * p)
        return _clear(["j-1"])

    gw = Gateway(listing=slow)
    op = Operation(gw)
    assert wait_for(lambda: [s["status"] for s in gw.statuses] == ["completed"]), (
        gw.statuses, [r["result"].error for r in op.runtime().runs])
    time.sleep(p)
    assert op.finish() == 0
    assert gw.max_open == 1
    assert gw.open == 0
    sent = len(gw.listings)
    time.sleep(2 * p)
    assert len(gw.listings) == sent
    assert all(t <= op.returned_at for t in gw.listings)


def _healthy_run_under(p, delays, duration):
    def listing(n):
        time.sleep(delays(n) * p)
        return _clear(["j-1"])

    gw = Gateway(listing=listing)
    op = Operation(gw)
    assert wait_for(lambda: [s["status"] for s in gw.statuses] == ["completed"], timeout=duration + 10), (
        gw.statuses, [r["result"].error for r in op.runtime().runs])
    assert op.finish() == 0
    runtime = op.runtime()
    assert len(runtime.runs) == 1
    run = runtime.runs[0]
    assert run["result"].ok is True
    assert runtime.cancel_run_calls == [] and runtime.cancel_calls == 0
    return gw, run


def test_polling_starts_with_the_first_claim(locks, monkeypatch):
    p = _tight_poll(monkeypatch)
    monkeypatch.setattr(FakeRuntime, "duration", 3 * p)
    gw, run = _healthy_run_under(p, lambda n: 0.10 if n == 0 else 0.22, 3 * p)
    sends = gw.listings_between(run["start"], run["end"])
    assert len(sends) >= int((run["end"] - run["start"]) / (p / 2)) - 1
    gaps = [b - a for a, b in zip(sends, sends[1:])]
    assert gaps and max(gaps) < p


def test_the_poll_interval_counts_from_the_send(locks, monkeypatch):
    # Counted from the answer, sends would be 0.9P apart and each answer 1.3P after the last send.
    p = _tight_poll(monkeypatch, 2.5)
    monkeypatch.setattr(FakeRuntime, "duration", 3 * p)
    gw, run = _healthy_run_under(p, lambda n: 0.30 if n == 0 else 0.40, 3 * p)
    sends = gw.listings_between(run["start"], run["end"])
    gaps = [b - a for a, b in zip(sends, sends[1:])]
    assert gaps and max(gaps) < p


# -- the heartbeat -----------------------------------------------------------------------------


def test_the_heartbeat_waits_at_most_one_poll_less_its_send(locks, monkeypatch):
    waits = []
    original = operate._heartbeat_wait

    def recording(wake, seconds):
        waits.append(seconds)
        return original(wake, seconds)

    monkeypatch.setattr(operate, "_heartbeat_wait", recording)
    heartbeats = Heartbeats(delay=0.25 * P)
    op = Operation(Gateway(jobs=()), heartbeats=heartbeats)
    time.sleep(3.5 * P)
    assert op.finish() == 0
    assert len(waits) >= 3
    assert all(0 <= w <= P for w in waits)
    assert waits[0] <= 0.75 * P + 0.02
    assert heartbeats.sent and [(s, a) for _, s, a in heartbeats.sent] == [("online", False)]


def test_the_heartbeat_says_error_at_once_after_a_failed_run(locks, monkeypatch):
    monkeypatch.setattr(FakeRuntime, "duration", 0.5 * P)
    monkeypatch.setattr(FakeRuntime, "fail", True)
    heartbeats = Heartbeats()
    op = Operation(Gateway(), heartbeats=heartbeats)
    assert wait_for(lambda: "error" in heartbeats.statuses())
    assert op.finish() == 0
    assert heartbeats.statuses()[0] == "online"
    run_end = op.runtime().runs[0]["end"]
    first_error = next(t for t, s, _ in heartbeats.sent if s == "error")
    assert first_error - run_end < P / 2
    assert all(a is False for _, _, a in heartbeats.sent)


def test_the_heartbeat_says_error_while_the_breaker_is_open(locks):
    write_breaker("SN-1", locks)
    heartbeats = Heartbeats()
    gw = Gateway()
    op = Operation(gw, heartbeats=heartbeats)
    assert wait_for(lambda: heartbeats.sent)
    time.sleep(P)
    assert op.finish() == 0
    assert heartbeats.statuses()[0] == "error"
    assert gw.claims == []


def test_a_background_failure_cancels_the_run_and_returns_1(locks, monkeypatch):
    monkeypatch.setattr(FakeRuntime, "duration", 50 * P)
    op = Operation(Gateway())
    assert wait_for(lambda: FakeRuntime.made and op.runtime().started.is_set())
    runtime = op.runtime()
    original = runtime.current_run

    def exploding():
        if threading.current_thread().name.startswith("pcc-operate-watch"):
            raise RuntimeError("watcher exploded")
        return original()

    runtime.current_run = exploding
    assert wait_for(lambda: op.code is not None, timeout=4 * P)
    assert op.code == 1
    assert op.messages == ["watcher exploded"]
    assert op.stop_event.is_set()
    assert runtime.cancel_calls == 1
    assert runtime.runs[0]["result"].error == CANCELLED


# -- the job's lease ---------------------------------------------------------------------------


class LeaseRuntime:
    def __init__(self):
        self.timeout = 50.0
        self.runs = 0

    def timeout_s(self, operation):
        return self.timeout

    def failed_states(self, operation):
        return ("failed",)

    def run(self, operation, params, *, claim, last_check):
        refusal = last_check()
        if refusal is not None:
            return RunResult(False, error=refusal)
        self.runs += 1
        return RunResult(True)


def test_a_loop_job_brings_its_lease_to_the_gate(tmp_path):
    reader = StopReader(threading.Event(), local_state=lambda: "clear")
    reader.observe(200, {"emergencyStop": "clear"}, time.monotonic())
    inner = LeaseRuntime()
    gated = GatedRuntime(build_r0_plate_reader_profile(), inner, reader,
                         CircuitBreaker("SN-L", directory=str(tmp_path / "locks")))
    lease = Lease("j-1", 60, time.monotonic(), lambda: ("error", None, None))
    try:
        job = Job("j-1", OPERATION, claim_token="tok", lease=lease)
        assert 50 <= job.lease_remaining_s() <= 60
        assert gated.run(OPERATION, PARAMS, claim=job).ok is True
        assert inner.runs == 1
        inner.timeout = 600.0
        assert gated.run(OPERATION, PARAMS, claim=job).error == "lease_too_short"
        assert inner.runs == 1
    finally:
        lease.release()
    unleased = Job("j-2", OPERATION, claim_token="tok")
    assert unleased.lease_remaining_s() == 0.0
    inner.timeout = 50.0
    assert gated.run(OPERATION, PARAMS, claim=unleased).error == "lease_too_short"
    assert inner.runs == 1
