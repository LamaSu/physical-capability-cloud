"""A declared device stop is sent once when a started run loses control."""

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.operating import runtime as runtime_mod
from pcc_node.operating.runtime import AdapterRuntime, BindingError


class Claim:
    job_id = "j-1"
    kernel_id = "kernel_bench"
    claim_token = "tok-j-1"

    def __init__(self):
        self.alive = True

    def lease_alive(self):
        return self.alive


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


def _runtime(clock, stop_method="POST", stop_path="/runs/{runId}/stop"):
    key = nacl_signing.SigningKey.generate()
    profile = {
        "url": "http://device.test:4311",
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "stop": {"method": stop_method, "path": stop_path},
        "operations": {
            "read_absorbance": {
                "request": {"method": "POST", "path": "/runs", "body": {}},
                "runId": "id",
                "poll": {
                    "path": "/runs/{runId}",
                    "field": "status",
                    "done": ["succeeded"],
                    "failed": ["failed"],
                    "intervalS": 0.01,
                    "timeoutS": 5.0,
                },
            }
        },
    }
    if stop_method is None:
        del profile["stop"]
    return AdapterRuntime.from_profile(
        profile, key.verify_key.encode().hex(), key.encode().hex(), clock=clock,
    )


@pytest.mark.parametrize("cause", ["cancelled", "lease_lost", "timeout"])
@pytest.mark.parametrize("stop_method", ["POST", "PUT"])
def test_a_started_run_sends_its_declared_stop_once(monkeypatch, cause, stop_method):
    clock, claim = Clock(), Claim()
    runtime = _runtime(clock, stop_method)
    requests = []

    def request(method, url, body=None, **kwargs):
        requests.append((method, url))
        if url.endswith("/stop"):
            # The original run's cancellation, lost lease or expired deadline must not
            # prevent the stop request from reaching the device.
            assert kwargs["deadline"] == clock() + runtime_mod.DEVICE_STOP_TIMEOUT_S
            assert runtime_mod.DEVICE_STOP_TIMEOUT_S == 10.0
            stop = kwargs.get("stop")
            assert stop is None or stop() is None
            return runtime_mod._Answer(204, None, True)
        if method == "POST":
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        if cause == "cancelled":
            runtime.cancel()
        elif cause == "lease_lost":
            claim.alive = False
        else:
            clock.now = kwargs["deadline"] + 1.0
        return runtime_mod._Answer(200, {"id": "run-1", "status": "running"}, True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=claim)

    assert result.ok is False
    assert result.error == f"{cause}:device_state_unknown"
    assert requests == [
        ("POST", "http://device.test:4311/runs"),
        ("GET", "http://device.test:4311/runs/run-1"),
        (stop_method, "http://device.test:4311/runs/run-1/stop"),
    ]


def test_an_error_sending_the_stop_does_not_change_the_halt_result(monkeypatch):
    runtime = _runtime(Clock())
    requests = []

    def request(method, url, body=None, **kwargs):
        requests.append((method, url))
        if url.endswith("/stop"):
            raise OSError("device stop unavailable")
        if method == "POST":
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        runtime.cancel()
        return runtime_mod._Answer(200, {"id": "run-1", "status": "running"}, True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim())

    assert (result.ok, result.error) == (False, "cancelled:device_state_unknown")
    assert requests == [
        ("POST", "http://device.test:4311/runs"),
        ("GET", "http://device.test:4311/runs/run-1"),
        ("POST", "http://device.test:4311/runs/run-1/stop"),
    ]


@pytest.mark.parametrize("state", ["succeeded", "failed"])
def test_a_finished_run_sends_no_stop(monkeypatch, state):
    runtime = _runtime(Clock())
    requests = []

    def request(method, url, body=None, **kwargs):
        requests.append((method, url))
        assert not url.endswith("/stop")
        if method == "POST":
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        return runtime_mod._Answer(200, {"id": "run-1", "status": state}, True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim())

    assert result.ok is (state == "succeeded")
    assert result.error == (None if state == "succeeded" else "run_failed")
    assert requests == [
        ("POST", "http://device.test:4311/runs"),
        ("GET", "http://device.test:4311/runs/run-1"),
    ]


@pytest.mark.parametrize("reason", ["stopped", ""])
def test_a_last_check_veto_prevents_every_device_request(monkeypatch, reason):
    runtime = _runtime(Clock())
    checks, requests = [], []

    def check():
        checks.append("check")
        return reason

    def request(*args, **kwargs):
        requests.append(args)
        raise AssertionError("the device must not be called after a veto")

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim(), last_check=check)

    assert (result.ok, result.error) == (False, reason)
    assert checks == ["check"] and requests == []


def test_an_exception_in_the_last_check_is_a_gate_error(monkeypatch):
    runtime = _runtime(Clock())
    checks, requests = [], []

    def check():
        checks.append("check")
        raise OSError("stop state is unavailable")

    def request(*args, **kwargs):
        requests.append(args)
        raise AssertionError("the device must not be called after a failed check")

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim(), last_check=check)

    assert (result.ok, result.error) == (False, "gate_error")
    assert checks == ["check"] and requests == []


def test_the_last_check_runs_once_immediately_before_the_start(monkeypatch):
    runtime = _runtime(Clock())
    events = []

    def check():
        events.append("check")
        return None

    def request(method, url, body=None, **kwargs):
        events.append(method)
        if method == "POST":
            assert events == ["check", "POST"]
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        return runtime_mod._Answer(200, {"id": "run-1", "status": "succeeded"}, True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim(), last_check=check)

    assert result.ok
    assert events == ["check", "POST", "GET"]


def test_the_runtime_exposes_its_declared_operation_limits():
    runtime = _runtime(Clock())
    assert runtime.has_device_stop is True
    assert runtime.timeout_s("read_absorbance") == 5.0
    assert runtime.failed_states("read_absorbance") == ("failed",)


def test_the_device_stop_binding_is_optional(monkeypatch):
    runtime = _runtime(Clock(), stop_method=None)
    requests = []
    assert runtime.has_device_stop is False

    def request(method, url, body=None, **kwargs):
        requests.append(method)
        if method == "POST":
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        runtime.cancel()
        return runtime_mod._Answer(200, {"id": "run-1", "status": "running"}, True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    result = runtime.run("read_absorbance", {}, claim=Claim())

    assert (result.ok, result.error) == (False, "cancelled:device_state_unknown")
    assert requests == ["POST", "GET"]


def test_a_stop_binding_rejects_an_unsupported_method():
    with pytest.raises(BindingError, match="stop.method"):
        _runtime(Clock(), stop_method="DELETE")


def test_a_stop_binding_requires_a_path_for_one_run():
    with pytest.raises(BindingError, match="stop.path"):
        _runtime(Clock(), stop_path="/runs/stop")
