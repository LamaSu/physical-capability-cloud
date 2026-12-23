"""Signed evidence survives restart unchanged, and recovery fails closed."""

import errno
import hashlib
import json
import os
import stat

import pytest

nacl_signing = pytest.importorskip("nacl.signing")

from pcc_node.log_capture import LogCapture, canonicalize, sha256_hex
from pcc_node.operating.commitment import EVIDENCE_SCHEMA, claim_digest, record_commitment
from pcc_node.operating.evidence_store import (
    EvidenceStore, EvidenceStoreError, EvidenceSubstituted, ReceiptUnbound,
)
from pcc_node.operating.jobport import ClaimedJob, GatewayJobPort


KERNEL = "kernel_evidence_store"
OPERATION = "read_absorbance"
EVIDENCE = "/api/operator/evidence"
STATUS = "/api/operator/job-status"
JOB = ClaimedJob("job-evidence-1", OPERATION, "lab.absorbance", "claim-one", KERNEL)


class FakeGateway:
    def __init__(self, answer=(500, {"error": "offline"})):
        self.answer = answer
        self.calls = []

    def __call__(self, method, path, body=None, *, base_url, api_key, **kwargs):
        self.calls.append((method, path, json.loads(json.dumps(body))))
        if path == STATUS:
            return 200, {"updated": True}
        return self.answer(body) if callable(self.answer) else self.answer

    def posted(self, path=EVIDENCE):
        return [body for method, target, body in self.calls if method == "POST" and target == path]


@pytest.fixture
def keys():
    key = nacl_signing.SigningKey(bytes(range(32)))
    return key.verify_key.encode().hex(), key.encode().hex()


def _store(tmp_path, keys):
    return EvidenceStore(tmp_path / "evidence", public_hex=keys[0])


def _port(keys, gateway, store):
    return GatewayJobPort("http://gateway.invalid", "operator-key", KERNEL,
                          {"lab.absorbance": OPERATION}, *keys,
                          request=gateway, evidence_store=store)


def _evidence(keys, *, job=JOB, record=None, with_log=True):
    record = {"status": "succeeded", "reading": 0.4} if record is None else record
    capture = LogCapture(*keys)
    run_id = "run-evidence-1"
    chain = [capture.capture(
        record_commitment(job.claim_token, job.job_id, KERNEL, job.operation, record, run_id),
        "device:run", "2026-12-23T00:00:00Z", entry_id=f"{run_id}:record")]
    if with_log:
        chain.append(capture.capture("device finished", "device:stdout", "2026-12-23T00:00:01Z",
                                     entry_id=f"{run_id}:log"))
    return {"operation": job.operation, "runId": run_id, "record": record,
            "logChain": chain, "signer": capture.signer}


def _signature(keys, bundle_hash):
    signature = nacl_signing.SigningKey(bytes.fromhex(keys[1])).sign(bundle_hash.encode("utf-8")).signature.hex()
    return {"signer": "0x" + keys[0], "algorithm": "ed25519", "value": signature}


def _package(keys, *, job=JOB, evidence=None, document_text=None):
    if document_text is None:
        evidence = _evidence(keys, job=job) if evidence is None else evidence
        document = {
            "schema": EVIDENCE_SCHEMA, "jobId": job.job_id, "kernelId": KERNEL,
            "claim": claim_digest(job.claim_token), "operation": job.operation,
            "runId": evidence["runId"], "recordCanonical": canonicalize(evidence["record"]),
            "logChain": evidence["logChain"], "signerPublicKey": "0x" + keys[0],
        }
        document_text = canonicalize(document)
    bundle_hash = sha256_hex(document_text)
    return document_text, bundle_hash, _signature(keys, bundle_hash)


def _path(tmp_path, job_id=JOB.job_id):
    return tmp_path / "evidence" / (hashlib.sha256(job_id.encode("utf-8")).hexdigest() + ".json")


def _bound_receipt(body):
    bundle = body["evidence"]["bundle"]
    return 200, {"stored": True, "jobId": body["jobId"], "bundleId": "bundle-one",
                 "contentHash": bundle["bundleHash"]}


def _rewrite(path, entry):
    path.write_text(json.dumps(entry), encoding="utf-8")


def _assert_refused_without_post(keys, store):
    gateway = FakeGateway(_bound_receipt)
    results = _port(keys, gateway, store).redeliver_pending()
    assert len(results) == 1
    assert next(iter(results.values())).startswith("refused:")
    assert gateway.calls == []


def test_restart_before_receipt_redelivers_the_identical_signed_package(tmp_path, keys):
    store = _store(tmp_path, keys)
    gateway = FakeGateway()
    port = _port(keys, gateway, store)
    assert port.report(JOB, _evidence(keys)).stored is False
    [first] = gateway.posted()
    original = first["evidence"]["bundle"]
    del port, store

    recovered = _store(tmp_path, keys)
    assert recovered.pending() == [JOB.job_id]
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, recovered)
    assert port.redeliver_pending() == {JOB.job_id: "delivered"}
    [retry] = gateway.posted()
    bundle = retry["evidence"]["bundle"]
    assert canonicalize(bundle) == canonicalize(original)
    assert bundle["bundleHash"] == original["bundleHash"]
    assert bundle["kernelSignature"] == original["kernelSignature"]
    assert recovered.load(JOB.job_id)["state"] == "delivered"
    assert recovered.pending() == []
    assert port.redeliver_pending() == {}
    assert len(gateway.posted()) == 1
    assert gateway.posted(STATUS) == []


def test_crash_after_keep_recovers_exact_document_and_entry_fields(tmp_path, keys):
    package = _package(keys)
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *package)
    assert [path.name for path in (tmp_path / "evidence").iterdir()] == [_path(tmp_path).name]
    del store

    entry = _store(tmp_path, keys).load(JOB.job_id)
    assert entry == {
        "version": 1, "jobId": JOB.job_id, "kernelId": KERNEL, "claim": claim_digest(JOB.claim_token),
        "operation": OPERATION, "runId": "run-evidence-1", "document": package[0],
        "bundleHash": package[1], "kernelSignature": package[2], "state": "captured", "receipt": None,
    }


def test_load_hashes_the_stored_text_without_recanonicalizing(tmp_path, keys):
    document = json.loads(_package(keys)[0])
    text = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    package = _package(keys, document_text=text)
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *package)
    assert store.load(JOB.job_id)["document"] == text
    assert store.load(JOB.job_id)["bundleHash"] != sha256_hex(canonicalize(document))


def test_identical_captured_keep_leaves_the_file_unchanged(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)
    package = _package(keys)
    store.keep(JOB.job_id, *package)
    before = _path(tmp_path).read_bytes()

    def no_replace(*args, **kwargs):
        pytest.fail("an identical captured package must not be rewritten")

    monkeypatch.setattr(os, "replace", no_replace)
    store.keep(JOB.job_id, *package)
    assert _path(tmp_path).read_bytes() == before


def test_report_substitution_posts_nothing_and_preserves_the_file(tmp_path, keys):
    store = _store(tmp_path, keys)
    first = _port(keys, FakeGateway(), store)
    assert first.report(JOB, _evidence(keys)).stored is False
    before = _path(tmp_path).read_bytes()
    gateway = FakeGateway(_bound_receipt)
    ack = _port(keys, gateway, store).report(JOB, _evidence(keys, record={"status": "different"}))
    assert (ack.stored, ack.reason) == (False, "evidence_substituted")
    assert gateway.calls == []
    assert _path(tmp_path).read_bytes() == before


def test_keep_substitution_raises_and_preserves_the_file(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    before = _path(tmp_path).read_bytes()
    with pytest.raises(EvidenceSubstituted):
        store.keep(JOB.job_id, *_package(keys, evidence=_evidence(keys, record={"status": "changed"})))
    assert _path(tmp_path).read_bytes() == before


@pytest.mark.parametrize("damage", ["document", "signature", "jobId", "truncated"])
def test_corrupted_entries_are_never_loaded_or_posted(tmp_path, keys, damage):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    path = _path(tmp_path)
    entry = json.loads(path.read_text(encoding="utf-8"))
    if damage == "truncated":
        path.write_bytes(b'{"version":1,')
    else:
        if damage == "document":
            entry["document"] = entry["document"].replace("succeeded", "Succeeded", 1)
        elif damage == "signature":
            value = entry["kernelSignature"]["value"]
            entry["kernelSignature"]["value"] = ("0" if value[0] != "0" else "1") + value[1:]
        else:
            entry["jobId"] = "another-job"
        _rewrite(path, entry)
    del store
    store = _store(tmp_path, keys)
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)
    _assert_refused_without_post(keys, store)


def test_a_package_copied_under_another_job_key_is_refused(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    _path(tmp_path, "another-job").write_bytes(_path(tmp_path).read_bytes())
    _path(tmp_path).unlink()
    with pytest.raises(EvidenceStoreError):
        store.load("another-job")
    _assert_refused_without_post(keys, store)


@pytest.mark.parametrize("field,value", [
    ("version", 2), ("version", True), ("kernelId", "foreign-kernel"),
    ("claim", "foreign-claim"), ("operation", "different-operation"), ("runId", "different-run"),
])
def test_entry_metadata_must_match_the_signed_document(tmp_path, keys, field, value):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    entry = store.load(JOB.job_id)
    entry[field] = value
    _rewrite(_path(tmp_path), entry)
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)
    _assert_refused_without_post(keys, store)


def test_foreign_signer_cannot_open_an_existing_package(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    foreign = nacl_signing.SigningKey(bytes(reversed(range(32))))
    store = EvidenceStore(tmp_path / "evidence", public_hex=foreign.verify_key.encode().hex())
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)
    _assert_refused_without_post(keys, store)


@pytest.mark.parametrize("damage", ["missing_record", "empty_chain", "broken_link", "entry_hash", "entry_signature"])
def test_resigned_incomplete_or_invalid_sessions_are_refused(tmp_path, keys, damage):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    entry = store.load(JOB.job_id)
    document = json.loads(entry["document"])
    chain = document["logChain"]
    if damage == "missing_record":
        del chain[0]
    elif damage == "empty_chain":
        chain.clear()
    elif damage == "broken_link":
        chain[1]["payload"]["previousHash"] = "sha256:" + "f" * 64
    elif damage == "entry_hash":
        chain[0]["payload"]["rawContent"] += " "
    else:
        chain[0]["payload"]["kernelSignature"]["value"] = "0" * 128
    # The outer digest and signature are genuine. The inner session still must verify.
    entry["document"], entry["bundleHash"], entry["kernelSignature"] = _package(
        keys, document_text=canonicalize(document))
    _rewrite(_path(tmp_path), entry)
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)
    _assert_refused_without_post(keys, store)


def test_delivered_evidence_cannot_be_reported_again_after_restart(tmp_path, keys):
    store = _store(tmp_path, keys)
    gateway = FakeGateway(_bound_receipt)
    assert _port(keys, gateway, store).report(JOB, _evidence(keys)).stored is True
    assert store.load(JOB.job_id)["receipt"] == {
        "bundleId": "bundle-one", "contentHash": store.load(JOB.job_id)["bundleHash"],
    }
    before = _path(tmp_path).read_bytes()
    restarted = _port(keys, gateway, _store(tmp_path, keys))
    ack = restarted.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_replayed")
    assert len(gateway.posted()) == 1
    assert _path(tmp_path).read_bytes() == before


@pytest.mark.parametrize("damage", ["missing_hash", "other_hash", "other_job", "not_stored", "missing_bundle"])
def test_unbound_receipt_keeps_evidence_pending(tmp_path, keys, damage):
    def answer(body):
        status, receipt = _bound_receipt(body)
        if damage == "missing_hash":
            receipt.pop("contentHash")
        elif damage == "other_hash":
            receipt["contentHash"] = "sha256:" + "f" * 64
        elif damage == "other_job":
            receipt["jobId"] = "another-job"
        elif damage == "not_stored":
            receipt["stored"] = False
        else:
            receipt.pop("bundleId")
        return status, receipt

    store = _store(tmp_path, keys)
    gateway = FakeGateway(answer)
    ack = _port(keys, gateway, store).report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "receipt_unbound")
    assert store.pending() == [JOB.job_id]
    assert store.load(JOB.job_id)["state"] == "captured"
    assert store.load(JOB.job_id)["receipt"] is None


def test_mark_delivered_rejects_unbound_receipt_without_rewriting(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    before = _path(tmp_path).read_bytes()
    with pytest.raises(ReceiptUnbound):
        store.mark_delivered(JOB.job_id, {"stored": True, "jobId": JOB.job_id, "bundleId": "receipt-only"})
    assert _path(tmp_path).read_bytes() == before
    assert store.pending() == [JOB.job_id]


@pytest.mark.parametrize("answer,result", [
    ((500, {"error": "offline"}), "not_delivered"),
    ((200, {"stored": True, "jobId": JOB.job_id}), "refused:receipt_unbound"),
])
def test_redelivery_without_bound_receipt_remains_pending(tmp_path, keys, answer, result):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway(answer)
    assert _port(keys, gateway, store).redeliver_pending() == {JOB.job_id: result}
    assert len(gateway.posted()) == 1
    assert store.pending() == [JOB.job_id]


def test_redelivery_never_grants_a_pass_to_the_restarted_port(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, _store(tmp_path, keys))
    assert port.redeliver_pending() == {JOB.job_id: "delivered"}
    assert gateway.posted(STATUS) == []
    ack = port.complete(JOB, passed=True, reason=None)
    assert (ack.status, ack.accepted) == ("failed", True)
    assert gateway.posted(STATUS) == [{
        "jobId": JOB.job_id, "kernelId": KERNEL, "claimToken": JOB.claim_token, "status": "failed",
        "metadata": {"reason": "evidence_not_stored"},
    }]


def test_port_requires_a_concrete_evidence_store(keys):
    with pytest.raises(TypeError):
        _port(keys, FakeGateway(), object())


def test_directory_is_required(keys):
    with pytest.raises(TypeError):
        EvidenceStore(public_hex=keys[0])


def test_new_directory_is_private(tmp_path, keys):
    _store(tmp_path, keys)
    info = (tmp_path / "evidence").stat()
    assert stat.S_IMODE(info.st_mode) == 0o700
    assert info.st_uid == os.geteuid()


@pytest.mark.parametrize("mode", [0o755, 0o750, 0o777, 0o1700])
def test_a_directory_with_any_other_mode_is_refused(tmp_path, keys, mode):
    directory = tmp_path / "evidence"
    directory.mkdir(mode=0o700)
    directory.chmod(mode)
    with pytest.raises(EvidenceStoreError):
        EvidenceStore(directory, public_hex=keys[0])


def test_symlink_directory_is_refused(tmp_path, keys):
    target = tmp_path / "real-evidence"
    target.mkdir(mode=0o700)
    directory = tmp_path / "evidence"
    directory.symlink_to(target, target_is_directory=True)
    with pytest.raises(EvidenceStoreError):
        EvidenceStore(directory, public_hex=keys[0])


def test_directory_owned_by_another_user_is_refused(tmp_path, keys, monkeypatch):
    (tmp_path / "evidence").mkdir(mode=0o700)
    uid = os.geteuid()
    monkeypatch.setattr(os, "geteuid", lambda: uid + 1)
    with pytest.raises(EvidenceStoreError):
        _store(tmp_path, keys)


def test_symlink_job_file_is_refused_without_following_it(tmp_path, keys):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    target = tmp_path / "outside.json"
    _path(tmp_path).rename(target)
    _path(tmp_path).symlink_to(target)
    before = target.read_bytes()
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)
    _assert_refused_without_post(keys, store)
    assert target.read_bytes() == before


def test_abandoned_temporary_files_are_never_loaded(tmp_path, keys):
    store = _store(tmp_path, keys)
    directory = tmp_path / "evidence"
    for name in (".abandoned.tmp", _path(tmp_path).name + ".tmp", "." + _path(tmp_path).name + ".random.tmp"):
        (directory / name).write_text("incomplete", encoding="utf-8")
    assert store.pending() == []
    gateway = FakeGateway(_bound_receipt)
    assert _port(keys, gateway, store).redeliver_pending() == {}
    assert gateway.calls == []
    with pytest.raises(EvidenceStoreError):
        store.load(JOB.job_id)


def test_keep_syncs_file_then_replaces_then_syncs_directory(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)
    events = []
    fsync, replace = os.fsync, os.replace

    def observed_sync(fd):
        events.append("directory_fsync" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file_fsync")
        return fsync(fd)

    def observed_replace(source, target, **kwargs):
        assert kwargs["src_dir_fd"] == kwargs["dst_dir_fd"]
        events.append("replace")
        return replace(source, target, **kwargs)

    monkeypatch.setattr(os, "fsync", observed_sync)
    monkeypatch.setattr(os, "replace", observed_replace)
    store.keep(JOB.job_id, *_package(keys))
    assert events == ["file_fsync", "replace", "directory_fsync"]


def test_a_temporary_name_collision_preserves_the_existing_file(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)
    temporary = tmp_path / "evidence" / ("." + _path(tmp_path).name + "." + "00" * 12 + ".tmp")
    temporary.write_bytes(b"another interrupted writer")
    monkeypatch.setattr(os, "urandom", lambda size: bytes(size))
    gateway = FakeGateway(_bound_receipt)
    ack = _port(keys, gateway, store).report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_not_kept")
    assert temporary.read_bytes() == b"another interrupted writer"
    assert gateway.calls == []


@pytest.mark.parametrize("failure", ["file_fsync", "replace", "directory_fsync"])
def test_failed_keep_never_posts_evidence(tmp_path, keys, monkeypatch, failure):
    store = _store(tmp_path, keys)
    fsync = os.fsync

    def failed_sync(fd):
        directory = stat.S_ISDIR(os.fstat(fd).st_mode)
        if (directory and failure == "directory_fsync") or (not directory and failure == "file_fsync"):
            raise OSError(errno.EIO, "synthetic disk failure")
        return fsync(fd)

    def failed_replace(*args, **kwargs):
        raise OSError(errno.EIO, "synthetic rename failure")

    monkeypatch.setattr(os, "fsync", failed_sync)
    if failure == "replace":
        monkeypatch.setattr(os, "replace", failed_replace)
    gateway = FakeGateway(_bound_receipt)
    ack = _port(keys, gateway, store).report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_not_kept")
    assert gateway.calls == []
    if failure != "directory_fsync":
        assert not _path(tmp_path).exists()


def test_a_failed_delivery_write_preserves_the_captured_package(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    before = _path(tmp_path).read_bytes()

    def failed_replace(*args, **kwargs):
        raise OSError(errno.EIO, "synthetic rename failure")

    monkeypatch.setattr(os, "replace", failed_replace)
    with pytest.raises(EvidenceStoreError):
        store.mark_delivered(JOB.job_id, {
            "stored": True, "jobId": JOB.job_id, "bundleId": "bundle-one",
            "contentHash": store.load(JOB.job_id)["bundleHash"],
        })
    assert _path(tmp_path).read_bytes() == before
    assert store.pending() == [JOB.job_id]


def test_entropy_failure_refuses_keep_without_posting(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)

    def unavailable_entropy(size):
        raise OSError(errno.EIO, "synthetic entropy failure")

    monkeypatch.setattr(os, "urandom", unavailable_entropy)
    gateway = FakeGateway(_bound_receipt)
    ack = _port(keys, gateway, store).report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_not_kept")
    assert gateway.calls == []
    assert store.pending() == []


def test_temporary_cleanup_failure_cannot_escape_a_failed_keep(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)

    def failed_replace(*args, **kwargs):
        raise OSError(errno.EIO, "synthetic rename failure")

    def failed_cleanup(*args, **kwargs):
        raise OSError(errno.EACCES, "synthetic temporary cleanup failure")

    monkeypatch.setattr(os, "replace", failed_replace)
    monkeypatch.setattr(os, "unlink", failed_cleanup)
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, store)
    ack = port.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "evidence_not_kept")
    [temporary] = (tmp_path / "evidence").iterdir()
    assert temporary.name.endswith(".tmp")
    assert not _path(tmp_path).exists()
    assert store.pending() == []
    assert port.redeliver_pending() == {}
    assert gateway.calls == []


@pytest.mark.parametrize("evidence_kind", ["different_record", "invalid_evidence"])
def test_delivery_is_terminal_even_for_different_or_invalid_evidence(tmp_path, keys, evidence_kind):
    store = _store(tmp_path, keys)
    assert _port(keys, FakeGateway(_bound_receipt), store).report(JOB, _evidence(keys)).stored is True
    before = _path(tmp_path).read_bytes()
    gateway = FakeGateway(_bound_receipt)
    evidence = _evidence(keys, record={"status": "another run"}) if evidence_kind == "different_record" else {}
    ack = _port(keys, gateway, _store(tmp_path, keys)).report(JOB, evidence)
    assert (ack.stored, ack.reason) == (False, "evidence_replayed")
    assert gateway.calls == []
    assert _path(tmp_path).read_bytes() == before


@pytest.mark.parametrize("foreign_context", ["kernel", "port_key"])
def test_store_valid_foreign_package_is_never_redelivered_by_this_port(tmp_path, keys, foreign_context):
    store = _store(tmp_path, keys)
    package = _package(keys)
    port_keys = keys
    if foreign_context == "kernel":
        document = json.loads(package[0])
        document["kernelId"] = "foreign-kernel"
        capture = LogCapture(*keys)
        document["logChain"] = [capture.capture(
            record_commitment(JOB.claim_token, JOB.job_id, "foreign-kernel", OPERATION,
                              json.loads(document["recordCanonical"]), document["runId"]),
            "device:run", "2026-12-23T00:00:00Z", entry_id=f"{document['runId']}:record")]
        package = _package(keys, document_text=canonicalize(document))
    else:
        foreign_key = nacl_signing.SigningKey(bytes(reversed(range(32))))
        port_keys = foreign_key.verify_key.encode().hex(), foreign_key.encode().hex()
    store.keep(JOB.job_id, *package)
    assert store.load(JOB.job_id)["document"] == package[0]
    gateway = FakeGateway(_bound_receipt)
    result = _port(port_keys, gateway, store).redeliver_pending()
    assert result == {JOB.job_id: "refused:foreign_kernel" if foreign_context == "kernel" else "refused:foreign_signer"}
    assert gateway.calls == []
    assert store.pending() == [JOB.job_id]


def test_bound_gateway_receipt_without_local_delivery_write_never_grants_a_pass(tmp_path, keys, monkeypatch):
    store = _store(tmp_path, keys)
    store.keep(JOB.job_id, *_package(keys))
    before = _path(tmp_path).read_bytes()

    def failed_delivery_replace(*args, **kwargs):
        raise OSError(errno.EIO, "synthetic delivery rename failure")

    monkeypatch.setattr(os, "replace", failed_delivery_replace)
    gateway = FakeGateway(_bound_receipt)
    port = _port(keys, gateway, store)
    ack = port.report(JOB, _evidence(keys))
    assert (ack.stored, ack.reason) == (False, "receipt_unbound")
    assert len(gateway.posted()) == 1
    assert _path(tmp_path).read_bytes() == before
    assert store.pending() == [JOB.job_id]
    completion = port.complete(JOB, passed=True, reason=None)
    assert (completion.status, completion.accepted, completion.reason) == ("failed", True, "receipt_unbound")
    assert gateway.posted(STATUS)[-1]["status"] == "failed"
