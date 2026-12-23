"""Pin the node's restart-safe job package for the gateway's shared vector test."""

import hashlib
import json
from pathlib import Path

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture, canonicalize
from pcc_node.operating.commitment import record_commitment
from pcc_node.operating.evidence_store import EvidenceStore
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort


VECTOR_PATH = Path(__file__).parent / "fixtures" / "job-evidence-package-v1.json"
DECIMAL_VECTOR_PATH = Path(__file__).parent / "fixtures" / "job-evidence-package-decimal-v1.json"
KERNEL = "kernel-evidence-package-v1"
OPERATION = "read_absorbance"
CLAIM_TOKEN = "claim-job-evidence-vector-v1"
JOB = ClaimedJob("job-evidence-package-v1", OPERATION, "lab.absorbance", CLAIM_TOKEN, KERNEL)
RUN_ID = "run-evidence-vector-v1"
TIMESTAMP = "2026-12-23T00:00:02Z"
EVIDENCE = "/api/operator/evidence"
STATUS = "/api/operator/job-status"


class FakeGateway:
    def __init__(self, answer=(500, {"error": "offline"})):
        self.answer = answer
        self.calls = []

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, json.loads(json.dumps(body))))
        if path == STATUS:
            return 200, {"updated": True}
        return self.answer

    def posted(self, path=EVIDENCE):
        return [body for method, target, body in self.calls if method == "POST" and target == path]


@pytest.fixture
def keys():
    key = nacl_signing.SigningKey(bytes(range(32)))
    return key.verify_key.encode().hex(), key.encode().hex()


@pytest.fixture
def vector():
    return json.loads(VECTOR_PATH.read_text(encoding="utf-8"))


def _port(keys, gateway, store):
    return GatewayJobPort("http://gateway.invalid", "operator-key", KERNEL,
                          {"lab.absorbance": OPERATION}, *keys,
                          request=gateway, evidence_store=store)


def _evidence(keys, record=None):
    if record is None:
        record = {
            "status": "succeeded", "sampleId": "plate-vector-1", "wavelengthNm": 450,
            "readingMilliAu": 412, "passed": True, "retry": False, "error": None,
        }
    capture = LogCapture(*keys)
    chain = [capture.capture(
        record_commitment(CLAIM_TOKEN, JOB.job_id, KERNEL, OPERATION, record, RUN_ID),
        "device:run", "2026-12-23T00:00:00Z", entry_id=f"{RUN_ID}:record")]
    chain.append(capture.capture(
        'café complete\n\t"sample" C:\\logs/run', "device:stdout", "2026-12-23T00:00:01Z",
        entry_id=f"{RUN_ID}:log"))
    return {"operation": OPERATION, "runId": RUN_ID, "record": record,
            "logChain": chain, "signer": capture.signer}


def _assert_bundle(post, bundle):
    assert post["jobId"] == JOB.job_id
    assert post["kernelId"] == KERNEL
    posted = post["evidence"]["bundle"]
    assert canonicalize(posted).encode("utf-8") == canonicalize(bundle).encode("utf-8")
    assert posted["bundleHash"] == bundle["bundleHash"]
    assert posted["kernelSignature"] == bundle["kernelSignature"]


def _receipt(bundle):
    return {
        "stored": True, "jobId": JOB.job_id, "bundleId": "ev-node-package-vector-v1",
        "contentHash": bundle["bundleHash"], "hashModel": "device_signed_document",
        "eventsStored": 0, "deviceSigned": True, "signatureVerified": False,
        "timestamp": TIMESTAMP,
    }


def test_shared_package_survives_restart_until_a_job_and_hash_bound_receipt(tmp_path, keys, vector):
    assert vector["jobId"] == JOB.job_id
    assert vector["kernelId"] == KERNEL
    bundle = vector["bundle"]
    directory = tmp_path / "evidence"
    store = EvidenceStore(directory, public_hex=keys[0])
    gateway = FakeGateway()
    port = _port(keys, gateway, store)

    assert port.report(JOB, _evidence(keys)).stored is False
    [first] = gateway.posted()
    _assert_bundle(first, bundle)
    assert store.load(JOB.job_id)["state"] == "captured"
    del port, store

    store = EvidenceStore(directory, public_hex=keys[0])
    assert store.pending() == [JOB.job_id]
    gateway = FakeGateway()
    port = _port(keys, gateway, store)
    assert port.redeliver_pending() == {JOB.job_id: "not_delivered"}
    [retry] = gateway.posted()
    _assert_bundle(retry, bundle)

    digest = bundle["bundleHash"]
    different_hash = digest[:-1] + ("0" if digest[-1] != "0" else "1")
    refused_receipts = [
        {"stored": False, "jobId": JOB.job_id, "warning": "job_not_found", "timestamp": TIMESTAMP},
        {"stored": False, "jobId": JOB.job_id, "bundleId": "ev-node-package-vector-v1",
         "error": "storage_failed", "timestamp": TIMESTAMP},
        {**_receipt(bundle), "contentHash": different_hash},
        {**_receipt(bundle), "jobId": "job-evidence-package-other"},
    ]
    for receipt in refused_receipts:
        gateway.answer = (200, receipt)
        count = len(gateway.posted())
        result = port.redeliver_pending()
        assert set(result) == {JOB.job_id}
        assert result[JOB.job_id].startswith("refused:") or result[JOB.job_id] == "not_delivered"
        assert len(gateway.posted()) == count + 1
        _assert_bundle(gateway.posted()[-1], bundle)
        entry = store.load(JOB.job_id)
        assert entry["state"] == "captured"
        assert entry["receipt"] is None
        assert store.pending() == [JOB.job_id]

    gateway.answer = (200, _receipt(bundle))
    assert port.redeliver_pending() == {JOB.job_id: "delivered"}
    _assert_bundle(gateway.posted()[-1], bundle)
    assert store.load(JOB.job_id)["state"] == "delivered"
    assert store.pending() == []
    count = len(gateway.posted())
    assert port.redeliver_pending() == {}
    assert len(gateway.posted()) == count
    assert gateway.posted(STATUS) == []
    store.close()


def test_shared_package_hashes_the_canonical_utf8_document(vector):
    bundle = vector["bundle"]
    assert bundle["schema"] == "pcc-node.job-evidence/1"
    assert bundle["claim"] == hashlib.sha256(CLAIM_TOKEN.encode("utf-8")).hexdigest()
    assert CLAIM_TOKEN not in canonicalize(bundle)
    document = {key: value for key, value in bundle.items() if key not in {"bundleHash", "kernelSignature"}}
    digest = hashlib.sha256(canonicalize(document).encode("utf-8")).hexdigest()
    assert "sha256:" + digest == bundle["bundleHash"]


def test_shared_decimal_package_keeps_the_node_record_text(tmp_path, keys):
    vector = json.loads(DECIMAL_VECTOR_PATH.read_text(encoding="utf-8"))
    assert vector["jobId"] == JOB.job_id
    assert vector["kernelId"] == KERNEL
    bundle = vector["bundle"]
    record = {"A1": 1.5e-07, "drift": 5e-05, "count": 2**52, "\ue000": 1, "\U0001F600": 2}
    store = EvidenceStore(tmp_path / "evidence", public_hex=keys[0])
    gateway = FakeGateway((200, _receipt(bundle)))
    port = _port(keys, gateway, store)

    assert port.report(JOB, _evidence(keys, record)).stored is True
    [posted] = gateway.posted()
    _assert_bundle(posted, bundle)
    record_canonical = posted["evidence"]["bundle"]["recordCanonical"]
    assert "1.5e-07" in record_canonical
    assert "5e-05" in record_canonical
    assert store.load(JOB.job_id)["state"] == "delivered"
    store.close()
