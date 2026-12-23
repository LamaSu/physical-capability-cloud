"""An uncertain earlier start is refused before any gateway or device read."""

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.operating import runtime as runtime_mod
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort
from pcc_node.operating.loop import run_once
from pcc_node.operating.profile import build_r0_plate_reader_profile
from pcc_node.operating.runtime import AdapterRuntime
from tests.test_operating_loop import FakeGate, FakeLock, LiveLease, valid_params


def _setup(monkeypatch):
    key = nacl_signing.SigningKey.generate()
    keys = key.verify_key.encode().hex(), key.encode().hex()
    gateway_calls, device_calls = [], []

    def gateway(method, path, body=None, **kwargs):
        gateway_calls.append((method, path, body))
        if path == "/api/operator/job-status":
            return 200, {"updated": True}
        if path.endswith("/settlement"):
            return 200, {"session": {"id": "session-1"}}
        if path == "/api/negotiate/session/session-1":
            return 200, {"session": {"selections": valid_params()}}
        if path == "/api/operator/evidence":
            return 200, {"stored": True, "jobId": body["jobId"]}
        raise AssertionError((method, path))

    def device(method, url, body=None, **kwargs):
        device_calls.append((method, url))
        if url.endswith("/status"):
            return runtime_mod._Answer(200, {"state": "idle"}, True)
        if method == "POST" and url.endswith("/runs"):
            return runtime_mod._Answer(201, {"id": "run-1"}, True)
        if method == "GET" and url.endswith("/runs/run-1"):
            return runtime_mod._Answer(200, {"status": "succeeded"}, True)
        raise AssertionError((method, url))

    monkeypatch.setattr(runtime_mod, "_request", device)
    runtime = AdapterRuntime.from_profile({
        "url": "http://device.test:4310",
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "operations": {"runPlate": {
            "request": {"method": "POST", "path": "/runs", "body": {}},
            "runId": "id",
            "poll": {"path": "/runs/{runId}", "field": "status", "done": ["succeeded"],
                     "failed": ["failed"], "intervalS": 0.01, "timeoutS": 5},
        }},
    }, *keys)
    profile = build_r0_plate_reader_profile(kernel_id="kernel_bench")
    port = GatewayJobPort("http://gw.test:4310", "api-key", profile.kernel_id,
                          {"lab.absorbance": "runPlate"}, *keys, request=gateway)
    return profile, runtime, port, gateway_calls, device_calls


def _job(job_id):
    return ClaimedJob(job_id, "runPlate", "lab.absorbance", "tok-" + job_id,
                      "kernel_bench", LiveLease())


def test_start_sent_is_failed_before_reads_and_a_second_job_passes(monkeypatch):
    profile, runtime, jobs, gateway_calls, device_calls = _setup(monkeypatch)
    lock = FakeLock(states={"job:earlier": "start_sent"})

    outcome = run_once(profile, runtime, jobs, _job("earlier"), gate=FakeGate(True), lock=lock)

    assert (outcome.ran, outcome.passed, outcome.reason, outcome.completion_accepted) == (
        False, False, "job_needs_reconciliation", True)
    assert device_calls == []
    assert gateway_calls == [("POST", "/api/operator/job-status", {
        "jobId": "earlier", "kernelId": profile.kernel_id, "status": "failed",
        "claimToken": "tok-earlier", "metadata": {"reason": "job_needs_reconciliation"},
    })]
    assert lock.calls == []

    second = run_once(profile, runtime, jobs, _job("next"), gate=FakeGate(True), lock=lock)

    assert second.passed, second.reason
    assert [method for method, _ in device_calls] == ["GET", "POST", "GET"]
    assert lock.states == {"job:earlier": "start_sent", "job:next": "terminal"}


def test_unreadable_run_record_fails_before_gateway_or_device_reads(monkeypatch):
    profile, runtime, jobs, gateway_calls, device_calls = _setup(monkeypatch)

    class UnreadableLock(FakeLock):
        def record_state(self, key):
            raise OSError("run record unavailable")

    lock = UnreadableLock()
    outcome = run_once(profile, runtime, jobs, _job("unreadable"), gate=FakeGate(True), lock=lock)

    assert (outcome.ran, outcome.reason, outcome.completion_accepted) == (
        False, "run_record_unavailable", True)
    assert device_calls == []
    assert [(method, path) for method, path, _ in gateway_calls] == [
        ("POST", "/api/operator/job-status")]
    assert gateway_calls[0][2]["metadata"] == {"reason": "run_record_unavailable"}
    assert lock.calls == []
