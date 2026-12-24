"""Evidence counts as stored only on a receipt naming this job and the exact signed package.

The same rule holds on every node delivery path: ``report`` without an evidence
store, ``report`` with one, and ``redeliver_pending`` after a restart. An
unbound receipt never lets ``complete(passed=True)`` post ``completed``.
"""

import hashlib
import json

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture
from pcc_node.operating.commitment import record_commitment
from pcc_node.operating.evidence_store import EvidenceStore, receipt_binds
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort


KERNEL = "kernel_receipt_binding"
OPERATION = "read_absorbance"
EVIDENCE = "/api/operator/evidence"
STATUS = "/api/operator/job-status"
JOB = ClaimedJob("j-1", OPERATION, "lab.absorbance", "tok-1")
OTHER_HASH = "sha256:" + "a" * 64


class FakeGateway:
    """Answers evidence posts with a scripted answer (or a callable of the posted body); records calls."""

    def __init__(self, answer):
        self.answer = answer
        self.calls = []

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, json.loads(json.dumps(body))))
        if method == "POST" and path == STATUS:
            return 200, {"updated": True}
        if method == "POST" and path == EVIDENCE:
            return self.answer(body) if callable(self.answer) else self.answer
        return 404, {"error": "not found"}

    def posted(self, path=EVIDENCE):
        return [body for method, target, body in self.calls if method == "POST" and target == path]


@pytest.fixture
def keys():
    key = nacl_signing.SigningKey.generate()
    return key.verify_key.encode().hex(), key.encode().hex()


def _port(keys, gateway, store=None):
    return GatewayJobPort("http://gw.test:4310", "k-operator", KERNEL, {"lab.absorbance": OPERATION},
                          *keys, request=gateway, evidence_store=store)


def _store(tmp_path, keys):
    return EvidenceStore(tmp_path / "evidence", public_hex=keys[0])


def _evidence(keys, job=JOB, run_id="run-1"):
    """Evidence as AdapterRuntime builds it: the node's own signed chain for one run under this job's claim."""
    record = {"status": "succeeded"}
    capture = LogCapture(*keys)
    entry = capture.capture(record_commitment(job.claim_token, job.job_id, KERNEL, OPERATION, record, run_id),
                            "device:run", "2026-12-23T00:00:00Z", entry_id=f"{run_id}:record")
    return {"operation": OPERATION, "runId": run_id, "record": record, "logChain": [entry],
            "signer": capture.signer}


def _state(tmp_path, job_id=JOB.job_id):
    path = tmp_path / "evidence" / (hashlib.sha256(job_id.encode("utf-8")).hexdigest() + ".json")
    return json.loads(path.read_text(encoding="utf-8"))["state"]


def _posted_hash(body):
    return body["evidence"]["bundle"]["bundleHash"]


def _answer(**fields):
    """A 200 answer for the posted body; ``contentHash=True`` echoes the posted bundleHash."""
    def answer(body):
        receipt = {"stored": True, "jobId": body["jobId"]}
        for key, value in fields.items():
            receipt[key] = _posted_hash(body) if value is True and key == "contentHash" else value
        return 200, receipt
    return answer


BOUND = _answer(contentHash=True, bundleId="ev-1")

UNBOUND = {
    "no_content_hash": _answer(),
    "other_package": _answer(contentHash=OTHER_HASH, bundleId="ev-1"),
    "bundle_id_missing": _answer(contentHash=True),
    "bundle_id_empty": _answer(contentHash=True, bundleId=""),
    "stored_is_a_string": _answer(contentHash=True, bundleId="ev-1", stored="true"),
}


def _final(gateway):
    return gateway.posted(STATUS)[-1]


# 1. Without a store, an unbound receipt is not stored evidence and fails the job.

@pytest.mark.parametrize("answer", list(UNBOUND.values()), ids=list(UNBOUND))
def test_unbound_receipt_without_store_fails_the_job(keys, answer):
    gateway = FakeGateway(answer)
    port = _port(keys, gateway)
    ack = port.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "receipt_unbound")
    assert len(gateway.posted()) == 1
    done = port.complete(JOB, passed=True, reason=None)
    assert done.status == "failed"
    assert _final(gateway) == {"jobId": JOB.job_id, "kernelId": KERNEL, "status": "failed",
                               "claimToken": JOB.claim_token, "metadata": {"reason": "receipt_unbound"}}
    assert len(gateway.posted()) == 1


# 2. Without a store, a bound receipt is stored evidence.

def test_bound_receipt_without_store_completes(keys):
    gateway = FakeGateway(BOUND)
    port = _port(keys, gateway)
    assert port.report(JOB, _evidence(keys)).stored is True
    port.complete(JOB, passed=True, reason=None)
    assert _final(gateway) == {"jobId": JOB.job_id, "kernelId": KERNEL, "status": "completed",
                               "claimToken": JOB.claim_token}
    assert len(gateway.posted()) == 1


# 3. Without a store, a bound body under a non-200 status is not stored.

def test_bound_body_with_error_status_is_not_stored(keys):
    gateway = FakeGateway(lambda body: (500, BOUND(body)[1]))
    port = _port(keys, gateway)
    ack = port.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_not_stored")
    port.complete(JOB, passed=True, reason=None)
    assert _final(gateway)["status"] == "failed"
    assert _final(gateway)["metadata"] == {"reason": "evidence_not_stored"}


# 4. With a store, an unbound receipt keeps the package captured and fails the job.

def test_unbound_receipt_with_store_keeps_package_captured(tmp_path, keys):
    gateway = FakeGateway(UNBOUND["no_content_hash"])
    port = _port(keys, gateway, _store(tmp_path, keys))
    ack = port.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "receipt_unbound")
    assert _state(tmp_path) == "captured"
    port.complete(JOB, passed=True, reason=None)
    assert _final(gateway)["status"] == "failed"
    assert _final(gateway)["metadata"] == {"reason": "receipt_unbound"}
    assert len(gateway.posted()) == 1


# 5. After a restart, redelivery applies the same rule.

def test_redelivery_after_restart_requires_bound_receipt(tmp_path, keys):
    first = FakeGateway((500, {"error": "offline"}))
    assert _port(keys, first, _store(tmp_path, keys)).report(JOB, _evidence(keys)).stored is False
    assert _state(tmp_path) == "captured"

    unbound = FakeGateway(UNBOUND["no_content_hash"])
    restarted = _port(keys, unbound, _store(tmp_path, keys))
    assert restarted.redeliver_pending() == {JOB.job_id: "refused:receipt_unbound"}
    assert len(unbound.posted()) == 1
    assert _state(tmp_path) == "captured"

    bound = FakeGateway(BOUND)
    again = _port(keys, bound, _store(tmp_path, keys))
    assert again.redeliver_pending() == {JOB.job_id: "delivered"}
    assert len(bound.posted()) == 1
    assert _state(tmp_path) == "delivered"


# 6. The rule itself.

BUNDLE_HASH = "sha256:" + "b" * 64


def _receipt(**overrides):
    receipt = {"stored": True, "jobId": "j-1", "contentHash": BUNDLE_HASH, "bundleId": "ev-1"}
    receipt.update(overrides)
    return receipt


def test_receipt_binds_a_bound_receipt():
    assert receipt_binds(_receipt(), "j-1", BUNDLE_HASH) is True


@pytest.mark.parametrize("receipt", [
    _receipt(jobId="j-2"),
    _receipt(contentHash=OTHER_HASH),
    [_receipt()],
    None,
    _receipt(bundleId=7),
    _receipt(bundleId=None),
], ids=["wrong_job", "wrong_hash", "not_a_dict", "none", "bundle_id_int", "bundle_id_none"])
def test_receipt_binds_refuses(receipt):
    assert receipt_binds(receipt, "j-1", BUNDLE_HASH) is False
