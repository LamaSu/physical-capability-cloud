"""Each claim recovers kept evidence first and leaves every held job alone."""

import errno
import hashlib
import json
import os

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture, canonicalize, sha256_hex
from pcc_node.operating.commitment import EVIDENCE_SCHEMA, claim_digest, record_commitment
from pcc_node.operating.evidence_store import EvidenceStore, EvidenceStoreError
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort


KERNEL = "kernel_evidence_redelivery"
OPERATION = "read_absorbance"
EVIDENCE = "/api/operator/evidence"
STATUS = "/api/operator/job-status"
JOBS = f"/api/operator/jobs?kernelId={KERNEL}&status=queued"
JOB = ClaimedJob("job-evidence-1", OPERATION, "lab.absorbance", "claim-one", KERNEL)
OTHER_JOB = "job-evidence-2"


class FakeGateway:
    """Evidence answers and a scripted job list, with successful atomic claims."""

    def __init__(self, answer=(500, {"error": "offline"}), *, jobs=()):
        self.answer = answer
        self.jobs = list(jobs)
        self.calls = []

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, json.loads(json.dumps(body))))
        if method == "GET" and path == JOBS:
            return 200, {"jobs": self.jobs, "emergencyStop": "clear"}
        if method == "POST" and path == STATUS:
            return 200, {"updated": True}
        if method == "POST" and path == EVIDENCE:
            return self.answer(body) if callable(self.answer) else self.answer
        if method == "POST" and path.startswith("/api/operator/jobs/") and path.endswith("/claim"):
            return 200, {"claimed": True, "jobId": path.split("/")[-2],
                         "claimToken": "claim-next", "leaseSeconds": 600}
        return 404, {"error": "not found"}

    def posted(self, path=EVIDENCE):
        return [body for method, target, body in self.calls if method == "POST" and target == path]

    def claims(self):
        return [target for method, target, _ in self.calls if method == "POST" and target.endswith("/claim")]


@pytest.fixture
def keys():
    key = nacl_signing.SigningKey(bytes(range(32)))
    return key.verify_key.encode().hex(), key.encode().hex()


def _store(tmp_path, keys):
    return EvidenceStore(tmp_path / "evidence", public_hex=keys[0])


def _port(keys, gateway, store=None):
    return GatewayJobPort("http://gateway.invalid", "operator-key", KERNEL,
                          {"lab.absorbance": OPERATION}, *keys,
                          request=gateway, evidence_store=store)


def _package(keys):
    record = {"status": "succeeded", "reading": 0.4}
    run_id = "run-evidence-1"
    capture = LogCapture(*keys)
    chain = [capture.capture(
        record_commitment(JOB.claim_token, JOB.job_id, KERNEL, OPERATION, record, run_id),
        "device:run", "2026-12-23T00:00:00Z", entry_id=f"{run_id}:record")]
    document = canonicalize({
        "schema": EVIDENCE_SCHEMA, "jobId": JOB.job_id, "kernelId": KERNEL,
        "claim": claim_digest(JOB.claim_token), "operation": OPERATION,
        "runId": run_id, "recordCanonical": canonicalize(record),
        "logChain": chain, "signerPublicKey": "0x" + keys[0],
    })
    bundle_hash = sha256_hex(document)
    signature = nacl_signing.SigningKey(bytes.fromhex(keys[1])).sign(bundle_hash.encode("utf-8")).signature.hex()
    return document, bundle_hash, {"signer": "0x" + keys[0], "algorithm": "ed25519", "value": signature}


def _path(tmp_path, job_id=JOB.job_id):
    return tmp_path / "evidence" / (hashlib.sha256(job_id.encode("utf-8")).hexdigest() + ".json")


def _bound_receipt(body):
    bundle = body["evidence"]["bundle"]
    return 200, {"stored": True, "jobId": body["jobId"], "bundleId": "bundle-one",
                 "contentHash": bundle["bundleHash"]}


def _mark_delivered(store, package):
    store.mark_delivered(JOB.job_id, {"stored": True, "jobId": JOB.job_id,
                                     "bundleId": "bundle-one", "contentHash": package[1]})


def _damage(tmp_path):
    path = _path(tmp_path)
    entry = json.loads(path.read_text(encoding="utf-8"))
    entry["document"] = entry["document"].replace("succeeded", "Succeeded", 1)
    path.write_text(json.dumps(entry), encoding="utf-8")
    return path.read_bytes()


def _listed(job_id):
    return {"id": job_id, "kernelId": KERNEL, "capabilityType": "lab.absorbance"}


def test_claim_after_restart_redelivers_the_exact_kept_package(tmp_path, keys):
    package = _package(keys)
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *package)
    store.close()

    recovered = _store(tmp_path, keys)
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, recovered)
    assert port.claim_next(KERNEL) is None

    [posted] = gateway.posted()
    expected = dict(json.loads(package[0]), bundleHash=package[1], kernelSignature=package[2])
    assert canonicalize(posted["evidence"]["bundle"]).encode("utf-8") == canonicalize(expected).encode("utf-8")
    assert [(method, path) for method, path, _ in gateway.calls] == [("POST", EVIDENCE), ("GET", JOBS)]
    assert recovered.load(JOB.job_id)["state"] == "delivered"
    assert recovered.pending() == []
    assert gateway.posted(STATUS) == []
    assert port._stored == {}


def test_failed_delivery_retries_before_each_job_list_until_receipted(tmp_path, keys, caplog):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway()
    port = _port(keys, gateway, store)

    assert port.claim_next(KERNEL) is None
    assert store.load(JOB.job_id)["state"] == "captured"
    assert store.pending() == [JOB.job_id]
    assert "not_delivered" in caplog.text

    gateway.answer = _bound_receipt
    assert port.claim_next(KERNEL) is None
    assert store.load(JOB.job_id)["state"] == "delivered"
    assert port.claim_next(KERNEL) is None

    assert len(gateway.posted()) == 2
    assert canonicalize(gateway.posted()[0]) == canonicalize(gateway.posted()[1])
    assert [(method, path) for method, path, _ in gateway.calls] == [
        ("POST", EVIDENCE), ("GET", JOBS), ("POST", EVIDENCE), ("GET", JOBS), ("GET", JOBS),
    ]
    assert gateway.posted(STATUS) == []
    assert port._stored == {}


def test_unbound_receipt_keeps_the_entry_captured_and_pending(tmp_path, keys, caplog):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway((200, {"stored": True, "jobId": JOB.job_id, "bundleId": "bundle-one"}))

    assert _port(keys, gateway, store).claim_next(KERNEL) is None
    assert len(gateway.posted()) == 1
    assert store.load(JOB.job_id)["state"] == "captured"
    assert store.pending() == [JOB.job_id]
    assert "receipt_unbound" in caplog.text
    assert gateway.posted(STATUS) == []


def test_an_already_delivered_entry_is_not_posted_again(tmp_path, keys):
    store = _store(tmp_path, keys)
    package = _package(keys)
    store.keep(JOB.job_id, *package)
    _mark_delivered(store, package)
    before = _path(tmp_path).read_bytes()
    gateway = FakeGateway(_bound_receipt)

    assert _port(keys, gateway, store).claim_next(KERNEL) is None
    assert gateway.calls == [("GET", JOBS, None)]
    assert _path(tmp_path).read_bytes() == before


def test_a_damaged_package_is_preserved_while_a_different_job_is_claimed(tmp_path, keys, caplog):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    before = _damage(tmp_path)
    gateway = FakeGateway(_bound_receipt, jobs=[_listed(OTHER_JOB)])

    assert _port(keys, gateway, store).claim_next(KERNEL).job_id == OTHER_JOB
    assert gateway.posted() == []
    assert _path(tmp_path).read_bytes() == before
    assert gateway.claims() == [f"/api/operator/jobs/{OTHER_JOB}/claim"]
    assert "refused:" in caplog.text
    assert gateway.posted(STATUS) == []


def test_an_unreadable_store_stops_before_listing_or_claiming_jobs(tmp_path, keys, monkeypatch, caplog):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway(_bound_receipt, jobs=[_listed(OTHER_JOB)])

    def unreadable():
        raise EvidenceStoreError("directory_unreadable")

    monkeypatch.setattr(store, "_pending_files", unreadable)
    assert _port(keys, gateway, store).claim_next(KERNEL) is None
    assert gateway.calls == []
    assert "directory_unreadable" in caplog.text


@pytest.mark.parametrize("state", ["captured", "delivered", "damaged"])
def test_a_held_job_is_never_claimed_after_restart(tmp_path, keys, state):
    store = _store(tmp_path, keys)
    package = _package(keys)
    store.keep(JOB.job_id, *package)
    if state == "delivered":
        _mark_delivered(store, package)
    elif state == "damaged":
        _damage(tmp_path)
    before = _path(tmp_path).read_bytes()
    store.close()
    store = _store(tmp_path, keys)
    gateway = FakeGateway(jobs=[_listed(JOB.job_id), _listed(OTHER_JOB)])

    claimed = _port(keys, gateway, store).claim_next(KERNEL)
    assert (claimed.job_id, claimed.operation, claimed.claim_token) == (OTHER_JOB, OPERATION, "claim-next")
    assert gateway.claims() == [f"/api/operator/jobs/{OTHER_JOB}/claim"]
    assert _path(tmp_path).read_bytes() == before
    assert gateway.posted(STATUS) == []


def test_a_job_is_skipped_when_the_store_cannot_check_whether_it_is_held(tmp_path, keys, monkeypatch, caplog):
    store = _store(tmp_path, keys)
    holds = store.holds

    def unreadable(job_id):
        if job_id == JOB.job_id:
            raise EvidenceStoreError("entry_unreadable")
        return holds(job_id)

    monkeypatch.setattr(store, "holds", unreadable)
    gateway = FakeGateway(jobs=[_listed(JOB.job_id), _listed(OTHER_JOB)])
    assert _port(keys, gateway, store).claim_next(KERNEL).job_id == OTHER_JOB
    assert gateway.claims() == [f"/api/operator/jobs/{OTHER_JOB}/claim"]
    assert gateway.posted() == []
    assert "entry_unreadable" in caplog.text


def test_holds_counts_kept_and_damaged_files_and_rejects_an_invalid_id(tmp_path, keys):
    store = _store(tmp_path, keys)
    assert store.holds("unknown-job") is False
    store.keep(JOB.job_id, *_package(keys))
    assert store.holds(JOB.job_id) is True
    _damage(tmp_path)
    assert store.holds(JOB.job_id) is True
    with pytest.raises(EvidenceStoreError, match="invalid_job_id"):
        store.holds("")


def test_holds_counts_a_symlink_without_following_it(tmp_path, keys):
    store = _store(tmp_path, keys)
    target = tmp_path / "missing-target"
    _path(tmp_path).symlink_to(target)

    assert store.holds(JOB.job_id) is True
    assert _path(tmp_path).is_symlink()
    assert not target.exists()


def test_holds_wraps_an_os_error(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)

    def unreadable(*args, **kwargs):
        raise OSError(errno.EACCES, "entry unreadable")

    with monkeypatch.context() as patch:
        patch.setattr(os, "lstat", unreadable)
        with pytest.raises(EvidenceStoreError, match="entry_unreadable"):
            store.holds(JOB.job_id)


def test_owed_failures_are_settled_before_redelivery_and_listing(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, store)
    port._owed["owed-job"] = "owed-claim"

    assert port.claim_next(KERNEL) is None
    assert [(method, path) for method, path, _ in gateway.calls] == [
        ("POST", STATUS), ("POST", EVIDENCE), ("GET", JOBS),
    ]
    assert port.owed_failures() == ()


def test_a_port_without_a_store_lists_and_claims_as_before(keys):
    gateway = FakeGateway(jobs=[_listed(OTHER_JOB)])
    claimed = _port(keys, gateway).claim_next(KERNEL)

    assert (claimed.job_id, claimed.operation, claimed.claim_token) == (OTHER_JOB, OPERATION, "claim-next")
    assert gateway.calls == [("GET", JOBS, None),
                             ("POST", f"/api/operator/jobs/{OTHER_JOB}/claim", {"kernelId": KERNEL})]
