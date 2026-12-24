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
        self.kwargs = []  # the extra keyword arguments of each call, in order

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, body, api_key))
        self.kwargs.append(kwargs)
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


def _receipt(**extra):
    """The relay's receipt for whatever package was posted: its job, exact bundleHash and a bundle id."""
    return lambda body: (200, {"stored": True, "jobId": body["jobId"],
                               "contentHash": body["evidence"]["bundle"]["bundleHash"], "bundleId": "ev-1", **extra})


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
            ("GET", JOBS): (200, {"emergencyStop": "clear", "jobs": [
                {"id": "j-other-type", "kernelId": KERNEL, "capabilityType": "manufacturing.fdm"},
                {"id": "j-other-kernel", "kernelId": "kernel_someone_else", "capabilityType": "lab.absorbance"},
                {"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"},
            ]}),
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
        gw = FakeGateway({("GET", JOBS): (200, {"emergencyStop": "clear", "jobs": [
            {"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"},
            {"id": "j-2", "kernelId": KERNEL, "capabilityType": "manufacturing.fdm"},
        ]}), ("POST", CLAIM_J1): CLAIMED_J1})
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
        gw = FakeGateway({("GET", JOBS): (200, {"emergencyStop": "clear",
                                                "jobs": [{"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"}]}),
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


class Clock:
    def __init__(self, now=0.0):
        self.now = now

    def __call__(self):
        return self.now


def _listing(stop):
    body = {"jobs": [{"id": "j-1", "kernelId": KERNEL, "capabilityType": "lab.absorbance"}]}
    if stop is not _MISSING:
        body["emergencyStop"] = stop
    return 200, body


_MISSING = object()


class TestGatewayStop:
    @pytest.mark.parametrize("stop", ["stopped", "unavailable", _MISSING, None, "CLEAR", 1],
                             ids=["stopped", "unavailable", "missing", "none", "upper", "one"])
    def test_only_an_exactly_clear_stop_lets_the_port_claim(self, stop):
        gw = FakeGateway({("GET", JOBS): _listing(stop), ("POST", CLAIM_J1): CLAIMED_J1})
        port, _ = _port(gw)
        assert port.claim_next(KERNEL) is None
        assert gw.posted(CLAIM_J1) == []

    def test_a_clear_stop_claims(self):
        gw = FakeGateway({("GET", JOBS): _listing("clear"), ("POST", CLAIM_J1): CLAIMED_J1})
        port, _ = _port(gw)
        job = port.claim_next(KERNEL)
        try:
            assert job.job_id == "j-1"
            assert gw.posted(CLAIM_J1) == [{"kernelId": KERNEL}]
        finally:
            job.lease.release()

    def test_refresh_stop_reports_the_send_time_and_bounds_only_its_own_request(self):
        clock = Clock(100.0)
        gw = FakeGateway({("GET", JOBS): _listing("clear")})

        def request(method, path, body=None, **kwargs):
            clock.now += 7
            return gw(method, path, body, **kwargs)

        seen = []
        port, _ = _port(request, clock=clock, observer=lambda *answer: seen.append(answer))
        assert port.refresh_stop() == _listing("clear")
        assert seen == [(200, _listing("clear")[1], 100.0)]
        assert gw.calls[0][:2] == ("GET", JOBS)
        assert gw.kwargs[0] == {"timeout": 2.5}
        port.resolve_params(ClaimedJob("j-1", "read_absorbance", "lab.absorbance"))
        assert len(gw.kwargs) > 1
        assert all("timeout" not in kwargs for kwargs in gw.kwargs[1:])

    def test_a_failed_stop_poll_is_unavailable_and_claims_nothing(self):
        clock = Clock(100.0)
        claims = []

        def request(method, path, body=None, **kwargs):
            if method == "POST":
                claims.append(path)
            raise OSError("gateway unreachable")

        seen = []
        port, _ = _port(request, clock=clock, observer=lambda *answer: seen.append(answer))
        assert port.refresh_stop() == (0, None)
        assert seen == [(0, None, 100.0)]
        assert port.claim_next(KERNEL) is None
        assert seen[-1] == (0, None, 100.0)
        assert claims == []

    def test_an_observer_that_fails_means_no_claim(self):
        gw = FakeGateway({("GET", JOBS): _listing("clear"), ("POST", CLAIM_J1): CLAIMED_J1})

        def observer(status, body, sent_at):
            raise RuntimeError("gate unavailable")

        port, _ = _port(gw, observer=observer)
        with pytest.raises(RuntimeError):
            port.refresh_stop()
        assert port.claim_next(KERNEL) is None
        assert gw.posted(CLAIM_J1) == []

    @pytest.mark.parametrize("timeout", [0, -1, float("nan"), float("inf"), True])
    def test_the_stop_poll_timeout_must_be_a_finite_positive_number(self, timeout):
        with pytest.raises(ValueError):
            _port(FakeGateway(), stop_poll_timeout_s=timeout)


def _no_renewal():
    return "error", None, None


class TestLeaseRemaining:
    @pytest.mark.parametrize("max_hold_s", [1000.0, 10.0])
    def test_remaining_time_counts_only_the_lease_already_granted(self, max_hold_s):
        clock = Clock(0.0)
        lease = Lease("j-1", 600.0, 0.0, _no_renewal, clock=clock, max_hold_s=max_hold_s)
        try:
            clock.now = 100.0
            assert lease.remaining_s() == 495.0
        finally:
            lease.release()

    def test_a_fresh_lease_reports_its_own_length_less_the_margin(self):
        clock = Clock(0.0)
        lease = Lease("j-1", 60.0, 0.0, _no_renewal, clock=clock)
        try:
            assert lease.remaining_s() == 55.0
        finally:
            lease.release()

    def test_a_released_lease_has_no_time_left(self):
        clock = Clock(0.0)
        lease = Lease("j-1", 600.0, 0.0, _no_renewal, clock=clock)
        lease.release()
        assert lease.remaining_s() == 0.0

    def test_a_lapsed_lease_has_no_time_left_and_is_over(self):
        clock = Clock(0.0)
        lease = Lease("j-1", 600.0, 0.0, _no_renewal, clock=clock)
        try:
            clock.now = 595.0
            assert lease.remaining_s() == 0.0
            assert lease.alive() is False
        finally:
            lease.release()

    def test_a_claim_without_a_lease_has_no_time_left(self):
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
        gw = FakeGateway({("POST", "/api/operator/evidence"): _receipt(deviceSigned=True)})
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
        gw = FakeGateway({("POST", "/api/operator/evidence"): _receipt()})
        port, pub, sec = _port_and_keys(gw)
        evidence = _evidence(pub, sec, self.JOB)
        assert port.report(self.JOB, evidence).stored is True
        ack = port.report(ClaimedJob("j-2", "read_absorbance", "lab.absorbance", "tok-2"), evidence)
        assert (ack.stored, ack.reason) == (False, "evidence_invalid:record_not_committed")
        assert len(gw.posted("/api/operator/evidence")) == 1

    def test_completed_only_with_stored_evidence(self):
        gw = FakeGateway({("POST", "/api/operator/evidence"): _receipt(), ("POST", STATUS): UPDATED})
        port, pub, sec = _port_and_keys(gw)
        port.report(self.JOB, _evidence(pub, sec, self.JOB))
        ack = port.complete(self.JOB, passed=True, reason=None)
        assert gw.posted(STATUS)[-1] == {"jobId": "j-1", "kernelId": KERNEL, "status": "completed", "claimToken": "tok-1"}
        assert ack.accepted is True and ack.status == "completed"

    @pytest.mark.parametrize("stored,reason", [((200, {"stored": False, "error": "storage_failed"}), "evidence_not_stored"),
                                               ((500, {"error": "x"}), "evidence_not_stored"),
                                               ((200, {"stored": True, "jobId": "someone-else"}), "receipt_unbound"),
                                               (None, "evidence_not_stored")])
    def test_unstored_evidence_turns_a_pass_into_a_failure(self, stored, reason):
        routes = {("POST", STATUS): UPDATED}
        if stored is not None:
            routes[("POST", "/api/operator/evidence")] = stored
        gw = FakeGateway(routes)
        port, pub, sec = _port_and_keys(gw)
        if stored is not None:
            assert port.report(self.JOB, _evidence(pub, sec, self.JOB)).stored is False
        port.complete(self.JOB, passed=True, reason=None)
        assert gw.posted(STATUS)[-1] == {"jobId": "j-1", "kernelId": KERNEL, "status": "failed", "claimToken": "tok-1",
                                         "metadata": {"reason": reason}}

    def test_a_refusal_fails_with_its_reason(self):
        gw = FakeGateway({("POST", STATUS): UPDATED})
        port, _ = _port(gw)
        port.complete(self.JOB, passed=False, reason="envelope_violation:wavelengthNm 500 outside [405, 600]")
        assert gw.posted(STATUS)[-1]["metadata"] == {"reason": "envelope_violation:wavelengthNm 500 outside [405, 600]"}
