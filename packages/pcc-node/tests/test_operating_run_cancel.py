"""Named run cancellation, the final start gate and device stops, without sockets."""

from dataclasses import FrozenInstanceError

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.operating import runtime as runtime_mod
from pcc_node.operating.runtime import AdapterRuntime, BindingError


URL = "http://device.test:4310"
OPERATION = "read_absorbance"
PARAMS = {"wavelengthNm": 450}
STOP = {"method": "POST", "path": "/runs/{runId}/cancel"}


def _keys():
    key = nacl_signing.SigningKey.generate()
    return key.verify_key.encode().hex(), key.encode().hex()


def _profile(*, timeout_s=5.0):
    return {
        "url": URL,
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "operations": {
            OPERATION: {
                "request": {"method": "POST", "path": "/runs", "body": {"wavelengthNm": "{wavelengthNm}"}},
                "runId": "id",
                "poll": {
                    "path": "/runs/{runId}", "field": "status", "done": ["succeeded"],
                    "failed": ["failed", "rejected"], "intervalS": 0.01, "timeoutS": timeout_s,
                },
            },
        },
    }


class Claim:
    def __init__(self, *, alive=True):
        self.job_id = "j-1"
        self.kernel_id = "kernel_bench"
        self.claim_token = "tok-j-1"
        self.alive = alive

    def lease_alive(self):
        return self.alive


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class Device:
    """A request replacement; a poll callback can lose control while a GET is in flight."""

    def __init__(self, monkeypatch, *, run_id="run-1", state="succeeded"):
        self.calls = []
        self.run_id = run_id
        self.state = state
        self.on_poll = None
        self.stop_error = None
        self.abort_poll = False
        monkeypatch.setattr(runtime_mod, "_request", self.request)

    def request(self, method, url, body=None, **kwargs):
        self.calls.append((method, url, body, kwargs))
        if url == URL + "/runs":
            assert method == "POST"
            return runtime_mod._Answer(201, {"id": self.run_id}, True)
        if url.endswith("/cancel"):
            if self.stop_error is not None:
                raise self.stop_error
            return runtime_mod._Answer(204, None, True)
        assert method == "GET"
        if self.on_poll is not None:
            self.on_poll()
        if self.abort_poll:
            reason = runtime_mod._stop_reason(kwargs["deadline"], kwargs["clock"], kwargs.get("stop"))
            assert reason is not None
            raise runtime_mod._Abort(reason, True)
        return runtime_mod._Answer(200, {"id": self.run_id, "status": self.state}, True)

    def posts(self):
        return [call for call in self.calls if call[0] == "POST"]


def _runtime(*, stop=False, clock=None, timeout_s=5.0):
    profile = _profile(timeout_s=timeout_s)
    if stop:
        profile["stop"] = dict(STOP)
    kwargs = {} if clock is None else {"clock": clock}
    return AdapterRuntime.from_profile(profile, *_keys(), **kwargs)


def _run(runtime, *, claim=None, **kwargs):
    return runtime.run(OPERATION, dict(PARAMS), claim=Claim() if claim is None else claim, **kwargs)


def test_current_run_exists_only_during_the_run_and_each_token_is_fresh(monkeypatch):
    device = Device(monkeypatch)
    runtime = _runtime()
    tokens = []
    device.on_poll = lambda: tokens.append(runtime.current_run())

    assert runtime.current_run() is None
    assert _run(runtime).ok is True
    assert runtime.current_run() is None
    assert _run(runtime).ok is True
    assert runtime.current_run() is None
    assert len(tokens) == 2
    assert all(type(token) is object for token in tokens)
    assert tokens[0] is not tokens[1]


def test_an_unexpected_run_exception_clears_the_token_and_releases_the_runtime(monkeypatch):
    Device(monkeypatch)
    runtime = _runtime()
    original_run = runtime._run

    def broken_run(*args, **kwargs):
        assert runtime.current_run() is not None
        raise RuntimeError("unexpected runtime failure")

    monkeypatch.setattr(runtime, "_run", broken_run)
    with pytest.raises(RuntimeError, match="unexpected runtime failure"):
        _run(runtime)
    assert runtime.current_run() is None
    monkeypatch.setattr(runtime, "_run", original_run)
    assert _run(runtime).ok is True
    assert runtime.current_run() is None


def test_cancel_one_named_run_during_a_poll_does_not_cancel_the_next_run(monkeypatch):
    device = Device(monkeypatch, state="running")
    runtime = _runtime()
    device.on_poll = lambda: runtime.cancel_run(runtime.current_run())

    result = _run(runtime)

    assert result.ok is False
    assert result.error == "cancelled:device_state_unknown"
    assert result.evidence is not None
    assert runtime.current_run() is None
    device.on_poll = None
    device.state = "succeeded"
    assert _run(runtime).ok is True
    assert len(device.posts()) == 2


@pytest.mark.parametrize("which", ["none", "finished"])
def test_cancel_none_or_a_finished_token_does_not_affect_the_next_run(monkeypatch, which):
    device = Device(monkeypatch)
    runtime = _runtime()
    tokens = []
    device.on_poll = lambda: tokens.append(runtime.current_run())
    assert _run(runtime).ok is True
    token = None if which == "none" else tokens[0]
    assert runtime.current_run() is None
    runtime.cancel_run(token)
    device.calls.clear()
    # The same stale token is harmless even when there is a different current run.
    device.on_poll = lambda: runtime.cancel_run(token)

    assert _run(runtime).ok is True
    assert len(device.posts()) == 1


def test_a_named_cancel_after_the_last_check_is_not_carried(monkeypatch):
    device = Device(monkeypatch)
    runtime = _runtime()
    original_run = runtime._run
    cancelled = False

    def cancel_after_first_result(*args, **kwargs):
        nonlocal cancelled
        result = original_run(*args, **kwargs)
        if not cancelled:
            cancelled = True
            runtime.cancel_run(runtime.current_run())
        return result

    monkeypatch.setattr(runtime, "_run", cancel_after_first_result)
    assert _run(runtime).ok is True
    assert _run(runtime).ok is True
    assert len(device.posts()) == 2


def test_cancel_as_a_run_finishes_still_carries_to_the_next_run(monkeypatch):
    device = Device(monkeypatch)
    runtime = _runtime()
    original_run = runtime._run
    cancelled = False

    def cancel_after_first_result(*args, **kwargs):
        nonlocal cancelled
        result = original_run(*args, **kwargs)
        if not cancelled:
            cancelled = True
            runtime.cancel()
        return result

    monkeypatch.setattr(runtime, "_run", cancel_after_first_result)
    assert _run(runtime).ok is True
    assert _run(runtime).error == "cancelled:not_started"
    assert _run(runtime).ok is True
    assert len(device.posts()) == 2


@pytest.mark.parametrize("outcome", ["stopped", "raises"])
def test_last_check_refuses_before_any_start(monkeypatch, outcome):
    device = Device(monkeypatch)
    runtime = _runtime()
    checks = []

    def last_check():
        checks.append(True)
        if outcome == "raises":
            raise OSError("gate unreadable")
        return "stopped"

    result = _run(runtime, last_check=last_check)

    assert result.ok is False
    assert result.error == ("gate_error" if outcome == "raises" else "stopped")
    assert checks == [True]
    assert device.calls == []
    assert runtime.current_run() is None


def test_last_check_runs_once_after_the_key_and_just_before_start(monkeypatch):
    device = Device(monkeypatch)
    runtime = _runtime()
    events = []
    original_key = runtime_mod.idempotency_key
    original_request = device.request

    def key(*args):
        events.append("key")
        return original_key(*args)

    def last_check():
        events.append("last_check")
        assert runtime.current_run() is not None
        return None

    def request(method, *args, **kwargs):
        events.append(method)
        return original_request(method, *args, **kwargs)

    monkeypatch.setattr(runtime_mod, "idempotency_key", key)
    monkeypatch.setattr(runtime_mod, "_request", request)
    assert _run(runtime, last_check=last_check).ok is True
    assert events == ["key", "last_check", "POST", "GET"]


@pytest.mark.parametrize(
    "refusal, expected",
    [
        ("no_claim", "no_claim"),
        ("unknown_operation", "unknown_operation:missing"),
        ("param_missing", "param_missing:wavelengthNm"),
        ("cancelled", "cancelled:not_started"),
        ("lease_lost", "lease_lost:not_started"),
        ("param_not_json", "param_not_json:not_started"),
    ],
)
def test_last_check_is_not_called_after_an_earlier_refusal(monkeypatch, refusal, expected):
    device = Device(monkeypatch)
    runtime = _runtime(stop=True)
    claim = Claim(alive=refusal != "lease_lost")
    operation, params = OPERATION, dict(PARAMS)
    if refusal == "no_claim":
        claim = object()
    elif refusal == "unknown_operation":
        operation = "missing"
    elif refusal == "param_missing":
        params = {}
    elif refusal == "cancelled":
        runtime.cancel()
    elif refusal == "param_not_json":
        params = {"wavelengthNm": object()}

    def last_check():
        pytest.fail("last_check was called after an earlier refusal")

    result = runtime.run(operation, params, claim=claim, last_check=last_check)
    assert result.error == expected
    assert device.calls == []
    assert runtime.current_run() is None


@pytest.mark.parametrize("reason", ["cancelled", "lease_lost", "timeout"])
@pytest.mark.parametrize("stop_raises", [False, True])
def test_a_started_abort_sends_one_bounded_device_stop(monkeypatch, reason, stop_raises):
    clock = Clock()
    device = Device(monkeypatch, run_id="run /one", state="running")
    device.abort_poll = True
    if stop_raises:
        device.stop_error = OSError("device stop failed")
    runtime = _runtime(stop=True, clock=clock, timeout_s=5.0)
    claim = Claim()

    def lose_control():
        if reason == "cancelled":
            runtime.cancel_run(runtime.current_run())
        elif reason == "lease_lost":
            claim.alive = False
        else:
            clock.now = 106.0

    device.on_poll = lose_control
    result = _run(runtime, claim=claim)

    assert result.ok is False
    assert result.error == f"{reason}:device_state_unknown"
    assert result.evidence is not None
    assert result.evidence["runId"] == "run /one"
    assert [(call[0], call[1]) for call in device.calls] == [
        ("POST", URL + "/runs"),
        ("GET", URL + "/runs/run%20%2Fone"),
        ("POST", URL + "/runs/run%20%2Fone/cancel"),
    ]
    stop = device.posts()[1]
    assert stop[2] is None
    assert set(stop[3]) == {"deadline", "clock"}
    assert stop[3]["deadline"] == clock() + 10.0
    assert stop[3]["clock"] is clock
    assert runtime_mod.DEVICE_STOP_TIMEOUT_S == 10.0


@pytest.mark.parametrize("state, expected", [("succeeded", None), ("failed", "run_failed")])
def test_a_terminal_run_sends_no_device_stop(monkeypatch, state, expected):
    device = Device(monkeypatch, state=state)
    result = _run(_runtime(stop=True))
    assert result.ok is (expected is None)
    assert result.error == expected
    assert [(call[0], call[1]) for call in device.calls] == [("POST", URL + "/runs"), ("GET", URL + "/runs/run-1")]


def test_no_declared_device_stop_sends_no_extra_request_on_abort(monkeypatch):
    device = Device(monkeypatch, state="running")
    runtime = _runtime()
    device.on_poll = lambda: runtime.cancel_run(runtime.current_run())
    result = _run(runtime)
    assert result.error == "cancelled:device_state_unknown"
    assert [(call[0], call[1]) for call in device.calls] == [("POST", URL + "/runs"), ("GET", URL + "/runs/run-1")]


@pytest.mark.parametrize("method", ["POST", "PUT"])
def test_device_stop_is_a_frozen_binding_and_can_be_passed_directly(method):
    stop = runtime_mod.DeviceStop.from_dict({"method": method, "path": "/runs/{runId}/cancel"})
    assert stop.method == method
    assert stop.path == "/runs/{runId}/cancel"
    with pytest.raises(FrozenInstanceError):
        stop.method = "GET"
    profile = _profile()
    runtime = AdapterRuntime(
        URL, runtime_mod.DeviceStatus.from_dict(profile["status"]),
        {OPERATION: runtime_mod.OperationBinding.from_dict(OPERATION, profile["operations"][OPERATION])},
        *_keys(), device_stop=stop,
    )
    assert runtime.has_device_stop is True


@pytest.mark.parametrize(
    "stop",
    [
        {"method": "GET", "path": "/runs/{runId}/cancel"},
        {"method": "POST", "path": "/runs/cancel"},
        {"method": "POST", "path": "/runs/{runId}/../cancel"},
        {"method": "POST", "path": "/runs/{runId}/{runId}/cancel"},
        {"path": "/runs/{runId}/cancel"},
        {"method": "POST", "path": None},
        None,
    ],
)
def test_from_profile_rejects_invalid_device_stops(stop):
    profile = _profile()
    profile["stop"] = stop
    with pytest.raises(BindingError):
        AdapterRuntime.from_profile(profile, *_keys())


def test_profile_without_stop_has_no_device_stop():
    assert _runtime().has_device_stop is False
    assert _runtime(stop=True).has_device_stop is True


def test_operation_accessors_return_the_binding_timeout_and_failed_tuple():
    runtime = _runtime(timeout_s=37.5)
    assert runtime.timeout_s(OPERATION) == 37.5
    assert runtime.failed_states(OPERATION) == ("failed", "rejected")
    assert isinstance(runtime.failed_states(OPERATION), tuple)
