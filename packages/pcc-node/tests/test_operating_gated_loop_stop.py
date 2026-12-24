"""The gated loop over the real port: only a fresh clear stop lets a job run, and every stop outlasts a restart.

The node's real parts are joined here: GatewayJobPort over a scripted gateway, StopReader,
HostDeviceLock, CircuitBreaker and GatedRuntime, driven by run_loop. Only the device itself
is a double. No sockets, no real device, no network.
"""

import threading
from types import SimpleNamespace

import pytest

pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture
from pcc_node.operating import devicelock
from pcc_node.operating.commitment import record_commitment
from pcc_node.operating.devicelock import HostDeviceLock, breaker_open, clear_stop, reset_breaker, write_stop
from pcc_node.operating.gate import CircuitBreaker, GatedRuntime, StopReader
from pcc_node.operating.jobport import GatewayJobPort
from pcc_node.operating.loop import run_loop
from pcc_node.operating.profile import build_r0_plate_reader_profile
from pcc_node.operating.runtime import RunResult
from tests.test_operating_jobport import FakeGateway, _keys

KERNEL = "kernel_bench"
SERIAL = "PR-0001"
OPERATION = "runPlate"
JOBS = f"/api/operator/jobs?kernelId={KERNEL}&status=queued"
STATUS = "/api/operator/job-status"
EVIDENCE = "/api/operator/evidence"
UPDATED = (200, {"updated": True})
PARAMS = {"plateFormat": "96-well", "wavelengthNm": 450, "wells": ["A1"]}
IDLE_SLEEP = 0.25


def claim_path(job_id):
    return f"/api/operator/jobs/{job_id}/claim"


def settlement_path(job_id):
    return f"/api/jobs/{job_id}/settlement"


class Clock:
    def __init__(self, now=0.0):
        self.now = now

    def __call__(self):
        return self.now


class Listing:
    """The job listing, which carries the gateway's emergency stop. ``fail`` is None, "500" or "raises"."""

    def __init__(self, jobs, stop="clear"):
        self.jobs = list(jobs)
        self.stop = stop
        self.fail = None

    def __call__(self, body):
        if self.fail == "raises":
            raise OSError("gateway unreachable")
        if self.fail == "500":
            return 500, {"error": "unavailable"}
        return 200, {"emergencyStop": self.stop, "jobs": [
            {"id": job_id, "kernelId": KERNEL, "capabilityType": "lab.absorbance"} for job_id in self.jobs]}


def _gateway(listing):
    routes = {
        ("GET", JOBS): listing,
        ("POST", STATUS): UPDATED,
        ("POST", EVIDENCE): lambda body: (200, {"stored": True, "jobId": body["jobId"],
                                                  "contentHash": body["evidence"]["bundle"]["bundleHash"], "bundleId": "ev-1"}),
    }
    for job_id in listing.jobs:
        routes[("POST", claim_path(job_id))] = (200, {"claimed": True, "jobId": job_id,
                                                      "claimToken": "tok-" + job_id, "leaseSeconds": 600})
        routes[("GET", settlement_path(job_id))] = (200, {"session": {"id": "s-" + job_id}})
        routes[("GET", f"/api/negotiate/session/s-{job_id}")] = (
            200, {"session": {"id": "s-" + job_id, "selections": dict(PARAMS)}})
    return FakeGateway(routes)


class Inner:
    """The device double behind GatedRuntime, modeled on test_operating_gate's Inner."""

    def __init__(self, public_hex, secret_hex):
        self._capture = LogCapture(public_hex, secret_hex)
        self.run_calls = []
        self.starts = []
        self.before_check = None
        self.error = None  # a run's error once started; None means it succeeds with evidence

    def timeout_s(self, operation):
        assert operation == OPERATION
        return 5.0

    def failed_states(self, operation):
        assert operation == OPERATION
        return ("failed",)

    def is_idle(self):
        return True

    def run(self, operation, params, *, claim, last_check):
        self.run_calls.append((operation, claim.job_id))
        if self.before_check:
            self.before_check()
        refusal = last_check()
        if refusal is not None:
            return RunResult(False, error=refusal)
        self.starts.append((claim.job_id, params))
        if self.error is not None:
            return RunResult(False, error=self.error)
        run_id = "run-" + claim.job_id
        record = {"status": "succeeded", "readings": {"A1": 0.1}}
        entry = self._capture.capture(
            record_commitment(claim.claim_token, claim.job_id, KERNEL, operation, record, run_id),
            "device:run", "2026-12-23T00:00:00Z", entry_id=f"{run_id}:record")
        evidence = {"operation": operation, "runId": run_id, "record": record, "logChain": [entry],
                    "signer": self._capture.signer}
        return RunResult(True, output=record["readings"], evidence=evidence)


@pytest.fixture
def node(tmp_path, monkeypatch):
    """Build one simulated node process per call; every lease and lock ends at teardown."""
    identities = {}
    locks, claims = [], []
    monkeypatch.setattr(devicelock, "read_device_identity", lambda url, **kwargs: identities[url])
    directory = tmp_path / "locks"

    def process(jobs, *, stop="clear"):
        url = "http://%s.local:8765" % SERIAL.lower()
        identities[url] = SERIAL
        clock = Clock(0.0)
        listing = Listing(jobs, stop=stop)
        gateway = _gateway(listing)
        public_hex, secret_hex = _keys()
        stop_event = threading.Event()
        lock = HostDeviceLock(url, serial=SERIAL, directory=str(directory))
        locks.append(lock)
        reader = StopReader(stop_event, local_state=lock.stop_state, clock=clock)
        port = GatewayJobPort("http://gw.test:4310", "k-operator", KERNEL, {"lab.absorbance": OPERATION},
                              public_hex, secret_hex, request=gateway, observer=reader.observe, clock=clock)
        reader.refresh_poll = port.refresh_stop
        real_claim_next = port.claim_next

        def claim_next(kernel_id):
            job = real_claim_next(kernel_id)
            if job is not None:
                claims.append(job)
            return job

        port.claim_next = claim_next
        breaker = CircuitBreaker(SERIAL, directory=str(directory))
        profile = build_r0_plate_reader_profile(kernel_id=KERNEL)
        assert profile.kernel_id == KERNEL
        inner = Inner(public_hex, secret_hex)
        runtime = GatedRuntime(profile, inner, reader, breaker, clock=clock)
        return SimpleNamespace(clock=clock, listing=listing, gateway=gateway, stop=stop_event, lock=lock,
                               reader=reader, port=port, breaker=breaker, profile=profile, inner=inner,
                               runtime=runtime, directory=directory)

    yield process
    for job in claims:
        job.lease.release()
    for lock in locks:
        lock.close()


def _drive(proc, monkeypatch, waits=3):
    """Run the loop until its stop_event has been waited on ``waits`` times."""
    seen = []

    def wait(delay):
        seen.append(delay)
        if len(seen) >= waits:
            proc.stop.set()
        return proc.stop.is_set()

    monkeypatch.setattr(proc.stop, "wait", wait)
    proc.stop.clear()
    run_loop(proc.profile, proc.runtime, proc.port, gate=proc.runtime, lock=proc.lock, stop_event=proc.stop,
             idle_sleep=IDLE_SLEEP)
    assert seen == [IDLE_SLEEP] * waits
    # The event only ended this run of the loop; the reader reads it as the process stop, so
    # clear it to leave the gateway's and the host's readings visible to the assertions after.
    proc.stop.clear()


def _claim_posts(proc):
    return [path for method, path, *_ in proc.gateway.calls if method == "POST" and path.endswith("/claim")]


def _completion(job_id, status, reason=None):
    body = {"jobId": job_id, "kernelId": KERNEL, "status": status, "claimToken": "tok-" + job_id}
    if reason:
        body["metadata"] = {"reason": reason}
    return body


def test_a_clear_reading_five_seconds_old_is_not_used(node, monkeypatch):
    proc = node(["j-1"])
    proc.port.refresh_stop()
    assert proc.reader.check(poll=False) == "clear"
    proc.clock.now = 5.0
    proc.listing.stop = "stopped"
    assert proc.reader.check(poll=False) == "unavailable"
    _drive(proc, monkeypatch)
    assert _claim_posts(proc) == []
    assert proc.inner.run_calls == []
    assert proc.inner.starts == []
    assert proc.reader.check(poll=False) == "stopped"


@pytest.mark.parametrize("failure", ["500", "raises"])
def test_a_failed_listing_after_a_stale_clear_claims_nothing(node, monkeypatch, failure):
    proc = node(["j-1"])
    proc.port.refresh_stop()
    assert proc.reader.check(poll=False) == "clear"
    proc.clock.now = 5.0
    proc.listing.fail = failure
    _drive(proc, monkeypatch)
    assert _claim_posts(proc) == []
    assert proc.inner.run_calls == []
    assert proc.inner.starts == []
    assert proc.reader.check(poll=False) == "unavailable"


def test_a_gateway_stop_during_parameter_resolution_fails_the_job_without_a_run_record(node, monkeypatch):
    proc = node(["j-1"])
    answer = proc.gateway.routes[("GET", settlement_path("j-1"))]

    def stop_while_resolving(body):
        proc.clock.now = 5.5
        proc.listing.stop = "stopped"
        return answer

    proc.gateway.routes[("GET", settlement_path("j-1"))] = stop_while_resolving
    _drive(proc, monkeypatch)
    assert _claim_posts(proc) == [claim_path("j-1")]
    assert proc.gateway.posted(STATUS) == [_completion("j-1", "failed", "emergency_stop")]
    assert proc.inner.run_calls == []
    assert proc.inner.starts == []
    assert list((proc.directory / "jobs").iterdir()) == []


def test_a_fresh_stop_just_before_device_start_makes_the_last_check_refuse(node, monkeypatch):
    proc = node(["j-1"])

    def stop_reading_before_start():
        proc.clock.now = 1.0
        proc.listing.stop = "stopped"
        proc.port.refresh_stop()

    proc.inner.before_check = stop_reading_before_start
    _drive(proc, monkeypatch)
    assert _claim_posts(proc) == [claim_path("j-1")]
    assert proc.inner.run_calls == [(OPERATION, "j-1")]
    assert proc.inner.starts == []
    assert proc.gateway.posted(STATUS) == [_completion("j-1", "failed", "stopped")]


def test_a_host_stop_survives_a_restart_until_cleared(node, monkeypatch):
    first = node(["j-1"])
    _drive(first, monkeypatch, waits=1)
    assert [job_id for job_id, _ in first.inner.starts] == ["j-1"]
    assert first.gateway.posted(STATUS) == [_completion("j-1", "completed")]
    write_stop(first.directory)

    second = node(["j-2"])
    _drive(second, monkeypatch)
    assert _claim_posts(second) == []
    assert second.inner.run_calls == []
    assert second.lock.stop_state() == "stopped"

    clear_stop(second.directory)
    _drive(second, monkeypatch, waits=1)
    assert _claim_posts(second) == [claim_path("j-2")]
    assert [job_id for job_id, _ in second.inner.starts] == ["j-2"]
    assert second.gateway.posted(STATUS) == [_completion("j-2", "completed")]


def test_an_open_breaker_survives_a_restart_until_reset(node, monkeypatch):
    first = node(["j-1", "j-2", "j-3"])
    first.inner.error = "run_failed"
    _drive(first, monkeypatch, waits=1)
    assert [job_id for job_id, _ in first.inner.starts] == ["j-1", "j-2", "j-3"]
    assert first.gateway.posted(STATUS) == [_completion(job_id, "failed", "run_failed")
                                            for job_id in ("j-1", "j-2", "j-3")]
    assert breaker_open(SERIAL, str(first.directory)) is True

    second = node(["j-4"])
    _drive(second, monkeypatch)
    assert _claim_posts(second) == []
    assert second.inner.run_calls == []

    reset_breaker(SERIAL, str(second.directory))
    _drive(second, monkeypatch, waits=1)
    assert _claim_posts(second) == [claim_path("j-4")]
    assert [job_id for job_id, _ in second.inner.starts] == ["j-4"]
    assert second.gateway.posted(STATUS) == [_completion("j-4", "completed")]


def test_a_start_record_from_before_a_restart_is_never_replayed(node, monkeypatch):
    first = node([])
    assert first.lock.reserve("job:j-1") == "reserved"
    first.lock.mark_start_sent("job:j-1")
    first.lock.close()  # the attempt died mid-run

    second = node(["j-1"])
    _drive(second, monkeypatch)
    assert _claim_posts(second) == [claim_path("j-1")]
    assert second.gateway.posted(STATUS) == [_completion("j-1", "failed", "job_needs_reconciliation")]
    assert second.inner.run_calls == []
    records = second.directory / "jobs"
    assert len(list(records.glob("*.start_sent"))) == 1
    assert list(records.glob("*.terminal")) == []
    assert second.lock.reserve("job:j-1") == "start_sent"


@pytest.mark.parametrize("first_listing", ["stopped", "500", "raises"])
def test_a_new_process_is_never_clear_before_a_fresh_clear_reading(node, monkeypatch, first_listing):
    proc = node(["j-1"])
    assert proc.reader.check(poll=False) == "unavailable"
    if first_listing == "stopped":
        proc.listing.stop = "stopped"
    else:
        proc.listing.fail = first_listing
    _drive(proc, monkeypatch)
    assert _claim_posts(proc) == []
    assert proc.inner.run_calls == []
    assert proc.reader.check(poll=False) == ("stopped" if first_listing == "stopped" else "unavailable")

    proc.listing.stop, proc.listing.fail = "clear", None
    proc.clock.now = 5.0
    _drive(proc, monkeypatch, waits=1)
    assert _claim_posts(proc) == [claim_path("j-1")]
    assert [job_id for job_id, _ in proc.inner.starts] == ["j-1"]
