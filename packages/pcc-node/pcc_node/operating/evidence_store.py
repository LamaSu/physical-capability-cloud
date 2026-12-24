"""Durable copies of the exact evidence documents signed by one node key.

The directory is explicit and private. Only atomically written job files are
recovered; a crash during a write can leave a temporary file, never a partial
replacement. Any job file, including a damaged file or symlink, holds that job
against being claimed again. The public key comes from the caller, never from
the package being recovered.
"""

import errno
import hashlib
import json
import os
import stat


_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
_FILE_FLAGS = os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
_ENTRY_KEYS = frozenset({"version", "jobId", "kernelId", "claim", "operation", "runId", "document",
                         "bundleHash", "kernelSignature", "state", "receipt"})


class EvidenceStoreError(RuntimeError):
    """Evidence cannot be kept or trusted; it must not be sent."""


class EvidenceSubstituted(EvidenceStoreError):
    """A job already has a different signed package."""


class ReceiptUnbound(EvidenceStoreError):
    """The receipt does not acknowledge this job's exact evidence hash."""


def receipt_binds(receipt, job_id, bundle_hash):
    """Whether a gateway answer is a receipt for this job's exact signed package.

    The body must be a dict with ``stored`` exactly ``True``, ``jobId`` equal to
    the job, ``contentHash`` equal to the package's ``bundleHash`` and a
    non-empty string ``bundleId``. The HTTP status is the caller's to check.
    """
    return (isinstance(receipt, dict) and receipt.get("stored") is True
            and receipt.get("jobId") == job_id
            and receipt.get("contentHash") == bundle_hash
            and isinstance(receipt.get("bundleId"), str) and bool(receipt["bundleId"]))


def _name(job_id):
    if not isinstance(job_id, str) or not job_id:
        raise EvidenceStoreError("invalid_job_id")
    try:
        return hashlib.sha256(job_id.encode("utf-8")).hexdigest() + ".json"
    except UnicodeError as why:
        raise EvidenceStoreError("invalid_job_id") from why


def _object(pairs):
    """Refuse ambiguous JSON, including duplicate keys in a signed document."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise EvidenceStoreError("duplicate_json_key")
        result[key] = value
    return result


def _not_json(value):
    raise EvidenceStoreError("non_json_number")


def _parse(text):
    return json.loads(text, object_pairs_hook=_object, parse_constant=_not_json)


class EvidenceStore:
    """One atomic file per job, verified under the explicitly trusted node key.

    ``directory`` has no default. Like devicelock's private directory, it is
    created 0700, opened without following a symlink, and checked for ownership
    and exact permissions. ``public_hex`` accepts the node's usual hex key,
    with or without its 0x prefix.
    """

    def __init__(self, directory, *, public_hex):
        self._dir = None
        if not isinstance(public_hex, str):
            raise EvidenceStoreError("invalid_public_key")
        public_hex = public_hex[2:] if public_hex.lower().startswith("0x") else public_hex
        if len(public_hex) != 64 or any(c not in "0123456789abcdefABCDEF" for c in public_hex):
            raise EvidenceStoreError("invalid_public_key")
        self._public_hex = public_hex.lower()
        try:
            try:
                os.mkdir(directory, 0o700)
            except FileExistsError:
                pass
            fd = os.open(directory, _DIR_FLAGS)
            try:
                info = os.fstat(fd)
                if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                        or stat.S_IMODE(info.st_mode) != 0o700):
                    raise OSError(errno.EPERM, "evidence directory must be owned by this user and mode 0700")
            except BaseException:
                os.close(fd)
                raise
            self._dir = fd
        except (OSError, TypeError, ValueError) as why:
            raise EvidenceStoreError(f"directory_untrusted:{why}") from why

    @property
    def public_hex(self):
        """The trusted signer, normalized in the same way as GatewayJobPort."""
        return self._public_hex

    def close(self):
        directory, self._dir = getattr(self, "_dir", None), None
        if directory is not None:
            os.close(directory)

    def __del__(self):
        self.close()

    def _directory(self):
        if self._dir is None:
            raise EvidenceStoreError("store_closed")
        return self._dir

    def _read(self, name):
        fd = os.open(name, os.O_RDONLY | _FILE_FLAGS, dir_fd=self._directory())
        with os.fdopen(fd, "r", encoding="utf-8") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
                raise EvidenceStoreError("entry_not_owned_regular_file")
            return _parse(source.read())

    def _validate(self, entry, name):
        # Reuse the port's existing Ed25519 and chain implementation. Import
        # locally because the port also imports the store's concrete type.
        from .jobport import EvidenceInvalid, _check_stored_bundle

        if not isinstance(entry, dict) or set(entry) != _ENTRY_KEYS:
            raise EvidenceStoreError("entry_malformed")
        if type(entry["version"]) is not int or entry["version"] != 1:
            raise EvidenceStoreError("unsupported_version")
        if _name(entry["jobId"]) != name:
            raise EvidenceStoreError("job_key_mismatch")
        document = entry["document"]
        if not isinstance(document, str):
            raise EvidenceStoreError("document_malformed")
        # Hash the stored text itself. Re-rendering it would change the signed
        # preimage and can conceal a changed byte in the durable document.
        digest = "sha256:" + hashlib.sha256(document.encode("utf-8")).hexdigest()
        if digest != entry["bundleHash"]:
            raise EvidenceStoreError("bundle_hash_mismatch")
        bundle = _parse(document)
        if not isinstance(bundle, dict):
            raise EvidenceStoreError("document_malformed")
        for key in ("jobId", "kernelId", "claim", "operation", "runId"):
            if not isinstance(entry[key], str) or not entry[key] or bundle.get(key) != entry[key]:
                raise EvidenceStoreError(f"{key}_mismatch")
        try:
            _check_stored_bundle(bundle, digest, entry["kernelSignature"], self._public_hex)
        except EvidenceInvalid as why:
            raise EvidenceStoreError(str(why)) from why
        if entry["state"] == "captured":
            if entry["receipt"] is not None:
                raise EvidenceStoreError("captured_with_receipt")
        elif entry["state"] == "delivered":
            receipt = entry["receipt"]
            if (not isinstance(receipt, dict) or set(receipt) != {"bundleId", "contentHash"}
                    or not isinstance(receipt["bundleId"], str) or not receipt["bundleId"]
                    or receipt["contentHash"] != digest):
                raise EvidenceStoreError("delivered_receipt_unbound")
        else:
            raise EvidenceStoreError("invalid_state")
        return entry

    def _load_file(self, name):
        try:
            return self._validate(self._read(name), name)
        except EvidenceStoreError:
            raise
        except (OSError, ValueError, TypeError, KeyError, UnicodeError, RecursionError) as why:
            raise EvidenceStoreError(f"entry_unreadable:{why}") from why

    def load(self, job_id):
        """Recover a package only after checking its bytes, key, bindings and chain."""
        return self._load_file(_name(job_id))

    def holds(self, job_id: str) -> bool:
        """Whether a job file exists, without validating it or following symlinks."""
        name = _name(job_id)
        try:
            os.lstat(name, dir_fd=self._directory())
        except FileNotFoundError:
            return False
        except OSError as why:
            raise EvidenceStoreError(f"entry_unreadable:{why}") from why
        return True

    def _write(self, entry):
        name = _name(entry["jobId"])
        temporary = None
        created = False
        directory = self._directory()
        try:
            temporary = "." + name + "." + os.urandom(12).hex() + ".tmp"
            data = json.dumps(entry, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("utf-8")
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _FILE_FLAGS, 0o600, dir_fd=directory)
            created = True
            try:
                remaining = memoryview(data)
                while remaining:
                    written = os.write(fd, remaining)
                    if written <= 0:
                        raise OSError(errno.EIO, "evidence write made no progress")
                    remaining = remaining[written:]
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        except (OSError, ValueError, TypeError, UnicodeError) as why:
            raise EvidenceStoreError(f"entry_not_kept:{why}") from why
        finally:
            if created:
                try:
                    os.unlink(temporary, dir_fd=directory)
                except OSError:
                    pass  # cleanup cannot mask a write failure; temporary files are never loaded

    def _existing(self, job_id):
        try:
            os.stat(_name(job_id), dir_fd=self._directory(), follow_symlinks=False)
        except FileNotFoundError:
            return None
        except OSError as why:
            raise EvidenceStoreError(f"entry_unreadable:{why}") from why
        return self.load(job_id)

    def keep(self, job_id, document_text, bundle_hash, signature):
        """Keep a captured package once; an existing package can never be replaced."""
        name = _name(job_id)
        entry = self._existing(job_id)
        if entry is not None:
            if (entry["document"] != document_text or entry["bundleHash"] != bundle_hash
                    or entry["kernelSignature"] != signature):
                raise EvidenceSubstituted("evidence_substituted")
            return entry
        try:
            bundle = _parse(document_text)
            entry = {
                "version": 1, "jobId": job_id,
                "kernelId": bundle["kernelId"], "claim": bundle["claim"],
                "operation": bundle["operation"], "runId": bundle["runId"],
                "document": document_text, "bundleHash": bundle_hash,
                "kernelSignature": signature, "state": "captured", "receipt": None,
            }
            self._validate(entry, name)
        except EvidenceStoreError:
            raise
        except (ValueError, TypeError, KeyError, UnicodeError, RecursionError) as why:
            raise EvidenceStoreError(f"document_unreadable:{why}") from why
        self._write(entry)
        return entry

    def mark_delivered(self, job_id, receipt):
        """Record delivery only for a receipt bound to the stored job and hash."""
        entry = self.load(job_id)
        if not receipt_binds(receipt, entry["jobId"], entry["bundleHash"]):
            raise ReceiptUnbound("receipt_unbound")
        if entry["state"] == "delivered":
            return
        entry["state"] = "delivered"
        entry["receipt"] = {"bundleId": receipt["bundleId"], "contentHash": receipt["contentHash"]}
        self._write(entry)

    def _pending_files(self):
        """Include damaged job files so recovery reports refusal instead of silence.

        An unreadable file may have lost its job id entirely. Its filename is
        then the refusal key; a SHA-256 filename cannot recover the original id.
        Always retain the actual filename to prevent a copied entry redirecting
        recovery to another job's valid file.
        """
        try:
            names = sorted(os.listdir(self._directory()))
        except OSError as why:
            raise EvidenceStoreError(f"directory_unreadable:{why}") from why
        result = []
        for name in names:
            if len(name) != 69 or not name.endswith(".json") or any(c not in "0123456789abcdef" for c in name[:-5]):
                continue
            job_id = name
            try:
                entry = self._read(name)
                if isinstance(entry, dict):
                    candidates = [entry.get("jobId")]
                    try:
                        document = _parse(entry.get("document"))
                        if isinstance(document, dict):
                            candidates.append(document.get("jobId"))
                    except (EvidenceStoreError, ValueError, TypeError, RecursionError):
                        pass
                    for candidate in candidates:
                        if isinstance(candidate, str) and candidate and _name(candidate) == name:
                            job_id = candidate
                            break
                if self._validate(entry, name)["state"] == "delivered":
                    continue
            except (EvidenceStoreError, OSError, ValueError, TypeError, KeyError, UnicodeError, RecursionError):
                pass  # damaged entries are retried only far enough to explain refusal
            result.append((job_id, name))
        return result

    def pending(self):
        """Captured job ids, including refusal keys for unreadable job files."""
        return [job_id for job_id, _ in self._pending_files()]
