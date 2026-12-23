"""GatewayJobPort: claims only mappable jobs, signs bundles the gateway can verify, never completes without evidence."""

import hashlib
from datetime import datetime, timedelta, timezone

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node import log_capture
from pcc_node.log_capture import LogCapture, LogSigningRefused, canonicalize, sha256_hex
from pcc_node.operating.commitment import record_commitment
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort, Lease

KERNEL = "kernel_bench"


def _keys():
    sk = nacl_signing.SigningKey.generate()
    return sk.verify_key.encode().hex(), sk.encode().hex()


class FakeGateway:
    """Scripted answers keyed by (method, path); records every call."""

    def __init__(self, routes=None):
        self.routes = dict(routes or {})
        self.calls = []

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, body, api_key))
        answer = self.routes.get((method, path), (404, {"error": "not found"}))
        return answer(body) if callable(answer) else answer

    def posted(self, path):
        return [body for method, p, body, _ in self.calls if method == "POST" and p == path]


def _port(gateway, **kwargs):
    port, pub, _ = _port_and_keys(gateway, **kwargs)
    return port, pub


def _port_and_keys(gateway, **kwargs):
    pub, sec = _keys()
    port = GatewayJobPort("http://gw.test:4310", "k-operator", KERNEL, {"lab.absorbance": "read_absorbance"},
                          pub, sec, request=gateway, **kwargs)
    return port, pub, sec


def _evidence(pub, sec, job, run_id="run-1"):
    """Evidence as AdapterRuntime builds it: the node's own signed chain for one run under this job's claim."""
    record = {"status": "succeeded"}
    capture = LogCapture(pub, sec)
    entry = capture.capture(record_commitment(job.claim_token, job.job_id, KERNEL, "read_absorbance", record, run_id),
                            "device:run", "2026-10-03T00:00:00Z", entry_id=f"{run_id}:record")
    return {"operation": "read_absorbance", "runId": run_id, "record": record, "logChain": [entry],
            "signer": capture.signer}


JOBS = f"/api/operator/jobs?kernelId={KERNEL}&status=queued"
STATUS = "/api/operator/job-status"
UPDATED = (200, {"updated": True})
CLAIM_J1 = "/api/operator/jobs/j-1/claim"
LEASE = (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat().replace("+00:00", "Z")
CLAIMED_J1 = (200, {"claimed": True, "jobId": "j-1", "claimToken": "tok-1", "leaseExpiresAt": LEASE,
                    "leaseSeconds": 600})


class TestSigningIsMandatory:
    def test_no_pynacl_means_no_port(self, monkeypatch):
        pub, sec = _keys()
        monkeypatch.setattr(log_capture, "_HAS_NACL", False)
        with pytest.raises(LogSigningRefused):
            GatewayJobPort("http://gw.test:4310", "k", KERNEL, {}, pub, sec, request=FakeGateway())

    def test_a_placeholder_key_means_no_port(self):
        secret = bytes(range(32))
        with pytest.raises(LogSigningRefused):
            GatewayJobPort("http://gw.test:4310", "k", KERNEL, {}, hashlib.sha256(secret).hexdigest(), secret.hex(),
                           request=FakeGateway())


class TestClaim:
    def test_claims_the_first_mappable_job_through_the_atomic_claim(self):
        gw = FakeGateway({
            ("GET", JOBS): (200, {"jobs": [
                {"id": "j-other-type", "kernelId": KERNEL, "capabilityType": "manufacturing.fdm"},
                {"id": "j-other-kernel", "kernelId": "kernel_someone_else", "capabilityType": "lab.absorbance"},
                {"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"},
            ], "emergencyStop": "clear"}),
            ("POST", CLAIM_J1): CLAIMED_J1,
        })
        port, _ = _port(gw)
        job = port.claim_next(KERNEL)
        assert (job.job_id, job.operation, job.capability_type, job.claim_token, job.kernel_id) == (
            "j-1", "read_absorbance", "lab.absorbance", "tok-1", KERNEL)
        assert job.lease_alive()  # a claim carries its lease (117b)
        assert gw.posted(CLAIM_J1) == [{"kernelId": KERNEL}]
        assert gw.posted(STATUS) == []  # the claim itself moves the job to in_progress
        assert all(api_key == "k-operator" for *_, api_key in gw.calls)

    def test_never_claims_a_job_twice_and_never_fails_one_it_cannot_run(self):
        gw = FakeGateway({("GET", JOBS): (200, {"jobs": [
            {"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"},
            {"id": "j-2", "kernelId": KERNEL, "capabilityType": "manufacturing.fdm"},
        ], "emergencyStop": "clear"}), ("POST", CLAIM_J1): CLAIMED_J1})
        port, _ = _port(gw)
        assert port.claim_next(KERNEL).job_id == "j-1"
        assert port.claim_next(KERNEL) is None
        assert [p for m, p, *_ in gw.calls if m == "POST"] == [CLAIM_J1]
        assert gw.posted(STATUS) == []

    @pytest.mark.parametrize("answer", [
        (409, {"error": "job_not_claimable", "status": "in_progress"}),
        (200, {"claimed": True, "jobId": "j-1"}),
        (200, {"claimed": True, "jobId": "j-2", "claimToken": "tok"}),
        (404, {"error": "not found"}),
    ])
    def test_a_refused_or_malformed_claim_is_not_a_claim(self, answer):
        gw = FakeGateway({("GET", JOBS): (200, {"jobs": [{"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"}],
                                                 "emergencyStop": "clear"}),
                          ("POST", CLAIM_J1): answer})
        port, _ = _port(gw)
        assert port.claim_next(KERNEL) is None

    def test_only_its_own_kernel(self):
        gw = FakeGateway()
        port, _ = _port(gw)
        assert port.claim_next("kernel_someone_else") is None
        assert gw.calls == []

    def test_an_unreadable_queue_claims_nothing(self):
        for answer in [(500, {"error": "x"}), (200, "not json"), (200, {"jobs": "nope"}), (0, {"error": "down"})]:
            port, _ = _port(FakeGateway({("GET", JOBS): answer}))
            assert port.claim_next(KERNEL) is None


J1_LISTED = {"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"}
_MISSING = object()


class FakeClock:
    def __init__(self, now=0.0):
        self.now = now

    def __call__(self):
        return self.now


class RecordingRequest:
    """A request function that records each call's keyword arguments and can move a clock while it runs."""

    def __init__(self, routes=None, *, clock=None, step=0.0, raises=None):
        self.routes = dict(routes or {})
        self.clock, self.step, self.raises = clock, step, raises
        self.calls = []

    def __call__(self, method, path, body=None, **kwargs):
        self.calls.append((method, path, body, kwargs))
        if self.clock is not None:
            self.clock.now += self.step  # time passes while the request is out
        if self.raises is not None:
            raise self.raises
        return self.routes.get((method, path), (404, {"error": "not found"}))

    def posted(self, path):
        return [body for method, p, body, _ in self.calls if method == "POST" and p == path]


class TestEmergencyStop:
    @pytest.mark.parametrize("stop", ["stopped", "unavailable", _MISSING, None, "CLEAR", 1],
                             ids=["stopped", "unavailable", "missing", "null", "CLEAR", "one"])
    def test_anything_but_clear_claims_nothing(self, stop):
        listing = {"jobs": [dict(J1_LISTED)]}
        if stop is not _MISSING:
            listing["emergencyStop"] = stop
        gw = FakeGateway({("GET", JOBS): (200, listing), ("POST", CLAIM_J1): CLAIMED_J1})
        port, _ = _port(gw)
        assert port.claim_next(KERNEL) is None
        assert gw.posted(CLAIM_J1) == []

    def test_clear_claims(self):
        gw = FakeGateway({("GET", JOBS): (200, {"jobs": [dict(J1_LISTED)], "emergencyStop": "clear"}),
                          ("POST", CLAIM_J1): CLAIMED_J1})
        port, _ = _port(gw)
        job = port.claim_next(KERNEL)
        assert isinstance(job, ClaimedJob) and job.job_id == "j-1"
        assert gw.posted(CLAIM_J1) == [{"kernelId": KERNEL}]
        job.lease.release()

    def test_refresh_stop_reports_the_answer_and_the_clock_before_the_send(self):
        clock = FakeClock(100.0)
        answer = (200, {"jobs": [], "emergencyStop": "stopped"})
        gw = RecordingRequest({("GET", JOBS): answer,
                               ("GET", "/api/jobs/j-1/settlement"): (200, {"session": None})},
                              clock=clock, step=7.0)
        seen = []
        port, _ = _port(gw, observer=lambda *args: seen.append(args), clock=clock)
        assert port.refresh_stop() == answer
        assert seen == [(200, answer[1], 100.0)]
        assert clock.now == 107.0
        [(method, path, body, kwargs)] = gw.calls
        assert (method, path, body, kwargs) == ("GET", JOBS, None,
                                                {"base_url": "http://gw.test:4310", "api_key": "k-operator",
                                                 "timeout": 2.5})
        port.resolve_params(ClaimedJob("j-1", "read_absorbance", "lab.absorbance"))
        assert gw.calls[1][1] == "/api/jobs/j-1/settlement"
        assert "timeout" not in gw.calls[1][3]

    def test_a_request_that_raises_is_no_answer(self):
        clock = FakeClock(5.0)
        gw = RecordingRequest(clock=clock, step=1.0, raises=ConnectionError("down"))
        seen = []
        port, _ = _port(gw, observer=lambda *args: seen.append(args), clock=clock)
        assert port.refresh_stop() == (0, None)
        assert seen == [(0, None, 5.0)]
        assert port.claim_next(KERNEL) is None
        assert seen[-1] == (0, None, 6.0)
        assert all(method == "GET" for method, *_ in gw.calls)

    def test_an_observer_that_raises_claims_nothing(self):
        gw = FakeGateway({("GET", JOBS): (200, {"jobs": [dict(J1_LISTED)], "emergencyStop": "clear"}),
                          ("POST", CLAIM_J1): CLAIMED_J1})

        def observer(status, body, sent_at):
            raise RuntimeError("gate broken")

        port, _ = _port(gw, observer=observer)
        assert port.claim_next(KERNEL) is None
        assert gw.posted(CLAIM_J1) == []

    @pytest.mark.parametrize("timeout", [0, -1, float("nan"), float("inf")])
    def test_the_stop_poll_timeout_must_be_finite_and_positive(self, timeout):
        with pytest.raises(ValueError):
            _port(FakeGateway(), stop_poll_timeout_s=timeout)


class TestLeaseRemaining:
    @staticmethod
    def _lease(clock, max_hold_s):
        # 600 s from sent_at 0, ending 5 s early on the node: deadline 595.
        return Lease("j-1", 600.0, 0.0, lambda: ("error", None, None), clock=clock, max_hold_s=max_hold_s)

    @pytest.mark.parametrize("max_hold_s, expected", [(1000.0, 900.0), (10.0, 495.0)])
    def test_a_live_lease_has_the_later_of_its_deadline_and_hold_left(self, max_hold_s, expected):
        clock = FakeClock(0.0)
        lease = self._lease(clock, max_hold_s)
        clock.now = 100.0
        try:
            assert lease.remaining_s() == expected
            assert ClaimedJob("j-1", "read_absorbance", "lab.absorbance", lease=lease).lease_remaining_s() == expected
        finally:
            lease.release()

    def test_a_released_lease_has_none_left(self):
        clock = FakeClock(0.0)
        lease = self._lease(clock, 1000.0)
        lease.release()
        assert lease.remaining_s() == 0.0

    def test_a_lease_past_its_deadline_has_none_left_and_is_dead(self):
        clock = FakeClock(0.0)
        lease = self._lease(clock, 1000.0)
        clock.now = 595.0
        try:
            assert lease.remaining_s() == 0.0
            assert lease.alive() is False
        finally:
            lease.release()

    def test_a_claim_without_a_lease_has_none_left(self):
        assert ClaimedJob("j-1", "read_absorbance", "lab.absorbance").lease_remaining_s() == 0.0


class TestResolveParams:
    JOB = ClaimedJob("j-1", "read_absorbance", "lab.absorbance")

    def test_reads_the_buyers_selections_from_the_negotiation_session(self):
        gw = FakeGateway({
            ("GET", "/api/jobs/j-1/settlement"): (200, {"session": {"id": "s-9", "capabilityType": "lab.absorbance"}}),
            ("GET", "/api/negotiate/session/s-9"): (200, {"session": {"id": "s-9", "selections": {"wavelengthNm": 450, "wells": ["A1"]}}}),
        })
        port, _ = _port(gw)
        assert port.resolve_params(self.JOB) == {"wavelengthNm": 450, "wells": ["A1"]}

    @pytest.mark.parametrize("routes", [
        {},
        {("GET", "/api/jobs/j-1/settlement"): (200, {"session": None})},
        {("GET", "/api/jobs/j-1/settlement"): (200, {"session": {"id": "s-9"}}),
         ("GET", "/api/negotiate/session/s-9"): (410, {"error": "Session expired"})},
        {("GET", "/api/jobs/j-1/settlement"): (200, {"session": {"id": "s-9"}}),
         ("GET", "/api/negotiate/session/s-9"): (200, {"session": {"selections": "450nm please"}})},
    ])
    def test_anything_less_is_unresolved(self, routes):
        port, _ = _port(FakeGateway(routes))
        assert port.resolve_params(self.JOB) is None


class TestReportAndComplete:
    JOB = ClaimedJob("j-1", "read_absorbance", "lab.absorbance", "tok-1")

    def test_the_bundle_binds_the_job_and_its_signature_verifies(self):
        gw = FakeGateway({("POST", "/api/operator/evidence"): (200, {"stored": True, "jobId": "j-1", "deviceSigned": True})})
        port, pub, sec = _port_and_keys(gw)
        evidence = _evidence(pub, sec, self.JOB)
        assert port.report(self.JOB, evidence).stored is True
        [posted] = gw.posted("/api/operator/evidence")
        assert (posted["jobId"], posted["kernelId"], posted["claimToken"]) == ("j-1", KERNEL, "tok-1")
        bundle = dict(posted["evidence"]["bundle"])
        signature = bundle.pop("kernelSignature")
        bundle_hash = bundle.pop("bundleHash")
        assert bundle["jobId"] == "j-1" and bundle["kernelId"] == KERNEL and bundle["logChain"] == evidence["logChain"]
        assert bundle["recordCanonical"] == canonicalize(evidence["record"])
        assert bundle["claim"] == hashlib.sha256(b"tok-1").hexdigest() and bundle["schema"] == "pcc-node.job-evidence/1"
        assert bundle_hash == sha256_hex(canonicalize(bundle))
        assert signature["algorithm"] == "ed25519" and signature["signer"] == "0x" + pub
        nacl_signing.VerifyKey(bytes.fromhex(pub)).verify(bundle_hash.encode(), bytes.fromhex(signature["value"]))

    def test_evidence_made_under_one_claim_is_never_signed_for_another(self):
        # 117b HIGH: a different outer hash was not enough; the evidence itself names its claim.
        gw = FakeGateway({("POST", "/api/operator/evidence"): (200, {"stored": True, "jobId": "j-1"})})
        port, pub, sec = _port_and_keys(gw)
        evidence = _evidence(pub, sec, self.JOB)
        assert port.report(self.JOB, evidence).stored is True
        ack = port.report(ClaimedJob("j-2", "read_absorbance", "lab.absorbance", "tok-2"), evidence)
        assert (ack.stored, ack.reason) == (False, "evidence_invalid:record_not_committed")
        assert len(gw.posted("/api/operator/evidence")) == 1

    def test_completed_only_with_stored_evidence(self):
        gw = FakeGateway({("POST", "/api/operator/evidence"): (200, {"stored": True, "jobId": "j-1"}), ("POST", STATUS): UPDATED})
        port, pub, sec = _port_and_keys(gw)
        port.report(self.JOB, _evidence(pub, sec, self.JOB))
        ack = port.complete(self.JOB, passed=True, reason=None)
        assert gw.posted(STATUS)[-1] == {"jobId": "j-1", "kernelId": KERNEL, "status": "completed", "claimToken": "tok-1"}
        assert ack.accepted is True and ack.status == "completed"

    @pytest.mark.parametrize("stored", [(200, {"stored": False, "error": "storage_failed"}), (500, {"error": "x"}),
                                        (200, {"stored": True, "jobId": "someone-else"}), None])
    def test_unstored_evidence_turns_a_pass_into_a_failure(self, stored):
        routes = {("POST", STATUS): UPDATED}
        if stored is not None:
            routes[("POST", "/api/operator/evidence")] = stored
        gw = FakeGateway(routes)
        port, pub, sec = _port_and_keys(gw)
        if stored is not None:
            assert port.report(self.JOB, _evidence(pub, sec, self.JOB)).stored is False
        port.complete(self.JOB, passed=True, reason=None)
        assert gw.posted(STATUS)[-1] == {"jobId": "j-1", "kernelId": KERNEL, "status": "failed", "claimToken": "tok-1",
                                         "metadata": {"reason": "evidence_not_stored"}}

    def test_a_refusal_fails_with_its_reason(self):
        gw = FakeGateway({("POST", STATUS): UPDATED})
        port, _ = _port(gw)
        port.complete(self.JOB, passed=False, reason="envelope_violation:wavelengthNm 500 outside [405, 600]")
        assert gw.posted(STATUS)[-1]["metadata"] == {"reason": "envelope_violation:wavelengthNm 500 outside [405, 600]"}
