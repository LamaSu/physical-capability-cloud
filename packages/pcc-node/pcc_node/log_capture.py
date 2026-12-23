"""Machine-log capture: kernel-signed SHA-256 hash chain (evidence #52 producer).

This is the PRODUCER that primitive #52 (``machine.execution_log``) verifies.
It builds a tamper-evident hash chain over captured log lines, signs each entry
hash with the node's Ed25519 key, and emits ``log_hash_chain_entry`` evidence
events that the oracle reconstructs and verifies to release settlement.

MONEY PATH -- byte-exact Python<->TS hash parity is MANDATORY. The entry-hash
formula and the canonicalization mirror, exactly:

  * ``packages/spec/src/util/canonical.ts``                 (canonicalize)
  * ``packages/spec/src/evidence/verifiers/log-chain.ts``   (computeLogEntryHash,
    GENESIS_HASH)

Do NOT change the canonicalization without regenerating the TS goldens and
re-proving parity (``tests/gen_goldens.mjs`` + ``tests/test_log_capture_parity.py``).
A producer whose hashes do not byte-match the TS verifier makes the whole
settlement lane worthless.

Signing is Ed25519 ONLY. The HMAC-SHA256 dev fallback in ``crypto.py`` is
REFUSED on the signing/proof path: an HMAC value the oracle would treat as an
Ed25519 signature is a forged-evidence hazard on a settlement path. pynacl is
mandatory here; if it is unavailable (or the loaded key is an HMAC-fallback
key), signing raises :class:`LogSigningRefused` -- fail CLOSED.
"""

import hashlib
import json
import logging
import math

log = logging.getLogger("pcc-node.log_capture")

_HAS_NACL = False
try:
    import nacl.signing
    import nacl.encoding
    _HAS_NACL = True
except ImportError:  # pragma: no cover - exercised via monkeypatch in tests
    pass


# The previousHash sentinel for the first entry in a chain. Mirrors
# GENESIS_HASH in packages/spec/src/evidence/verifiers/log-chain.ts:30.
GENESIS = "sha256:" + "0" * 64


class LogSigningRefused(RuntimeError):
    """Raised when Ed25519 signing is unavailable or the key is not a genuine
    Ed25519 keypair (e.g. the HMAC dev fallback).

    Fail CLOSED on the money path rather than emit a "signature" the oracle
    would misread as Ed25519.
    """


# ---------------------------------------------------------------------------
# Canonicalization  (faithful Python mirror of spec/src/util/canonical.ts)
# ---------------------------------------------------------------------------

class NonCanonicalValueError(ValueError):
    """Raised for a value outside the reference canonical JSON domain."""


def _json_string(s):
    """JS ``JSON.stringify(<string>)`` equivalent.

    ``json.dumps(s, ensure_ascii=False)`` escapes exactly the set JS escapes:
    ``"`` ``\\`` and control chars U+0000-U+001F (with the ``\\b \\t \\n \\f
    \\r`` shortcuts, else ``\\u00xx`` lowercase). Non-ASCII is emitted raw
    (UTF-8); ``/`` is NOT escaped. Join UTF-16 surrogate pairs as JS does,
    and escape any remaining lone surrogates so the result is strict UTF-8.
    """
    s = s.encode("utf-16-be", "surrogatepass").decode("utf-16-be", "surrogatepass")
    quoted = json.dumps(s, ensure_ascii=False, separators=(",", ":"))
    return "".join(
        "\\u%04x" % ord(c) if 0xD800 <= ord(c) <= 0xDFFF else c
        for c in quoted
    )


def _number_string(n):
    """Lay out finite numbers as ECMAScript Number::toString does.

    The caller enforces the reference's safe-integer boundary. Python supplies
    the shortest round-trip digits; JS uses fixed notation for [1e-6, 1e21)
    and scientific notation elsewhere, without leading exponent zeroes.
    """
    if isinstance(n, int):
        return str(n)
    if n == 0:
        return "0"
    sign = "-" if n < 0 else ""
    mantissa, _, exponent = repr(abs(n)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = (whole + fraction).lstrip("0")
    point = len(whole) + int(exponent or "0")
    point -= len(whole + fraction) - len(digits)
    digits = digits.rstrip("0")
    if 0 < point <= 21:
        if point >= len(digits):
            return sign + digits + "0" * (point - len(digits))
        return sign + digits[:point] + "." + digits[point:]
    if -6 < point <= 0:
        return sign + "0." + "0" * -point + digits
    coefficient = digits[0] + ("." + digits[1:] if len(digits) > 1 else "")
    power = point - 1
    return sign + coefficient + "e" + ("+" if power >= 0 else "") + str(power)


def canonicalize(value):
    """Reference canonical JSON: UTF-16 member order, JS escaping and numbers.

    Refuse nonfinite numbers, unsafe integers, non-string keys, unsupported
    types and excessive nesting with :class:`NonCanonicalValueError`.
    """
    try:
        return _canonicalize(value)
    except RecursionError as exc:
        raise NonCanonicalValueError("canonical JSON nesting is too deep") from exc


def _canonicalize(value):
    if value is None:
        return "null"
    # bool BEFORE int/float -- in Python ``bool`` is a subclass of ``int``.
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            raise NonCanonicalValueError("nonfinite numbers are not canonical JSON")
        if (isinstance(value, int) or value.is_integer()) and abs(value) > 2 ** 53 - 1:
            raise NonCanonicalValueError("integer outside the safe range")
        return _number_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_canonicalize(v) for v in value) + "]"
    if isinstance(value, dict):
        if any(not isinstance(k, str) for k in value):
            raise NonCanonicalValueError("canonical JSON requires string object keys")
        keys = sorted(value, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
        pairs = [
            _json_string(k) + ":" + _canonicalize(value[k])
            for k in keys
        ]
        return "{" + ",".join(pairs) + "}"
    raise NonCanonicalValueError("unsupported canonical JSON type")


def sha256_hex(canonical):
    """``"sha256:" + lowercase-hex`` of the UTF-8 bytes of ``canonical``.

    Byte-identical to ``sha256()`` in canonical.ts (Web Crypto over UTF-8 bytes,
    lowercase hex, ``sha256:``-prefixed).
    """
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compute_entry_hash(raw_content, source, captured_at):
    """``entryHash = sha256(canonicalize({capturedAt, rawContent, source}))``.

    Byte-identical to ``computeLogEntryHash()`` in
    ``packages/spec/src/evidence/verifiers/log-chain.ts:76``. Key insertion
    order here is irrelevant -- ``canonicalize`` sorts keys.
    """
    canonical = canonicalize({
        "capturedAt": captured_at,
        "rawContent": raw_content,
        "source": source,
    })
    return sha256_hex(canonical)


# ---------------------------------------------------------------------------
# Ed25519 signing  (HMAC dev fallback REFUSED -- money path, fail closed)
# ---------------------------------------------------------------------------

def _strip0x(h):
    return h[2:] if isinstance(h, str) and h.lower().startswith("0x") else h


def assert_ed25519_available(public_hex, secret_hex):
    """Guarantee the signing path is genuine Ed25519, else refuse (fail closed).

    Two refusal cases -- both are the "HMAC dev fallback" hazard:

      1. pynacl is not installed -> cannot produce an Ed25519 signature at all.
      2. pynacl IS installed but the loaded key is an HMAC-fallback key
         (``crypto.py`` generates ``public = sha256(secret)`` in that mode), so
         the Ed25519 public derived from ``secret`` does NOT match
         ``public_hex``. Signing anyway would emit a ``signer`` that mismatches
         the registered key -> the oracle fails closed on it; refuse up front
         with a clear error rather than emit a bogus "ed25519" signature.
    """
    if not _HAS_NACL:
        raise LogSigningRefused(
            "pynacl is not installed; refusing to sign with the HMAC-SHA256 dev "
            "fallback. Ed25519 is mandatory on the settlement path -- install "
            "it: pip install 'pcc-node[crypto]'."
        )
    pub = _strip0x(public_hex).lower()
    try:
        derived = (
            nacl.signing.SigningKey(bytes.fromhex(secret_hex))
            .verify_key.encode(nacl.encoding.HexEncoder)
            .decode("ascii")
            .lower()
        )
    except Exception as e:  # malformed / wrong-length secret
        raise LogSigningRefused(f"secret key is not a valid Ed25519 seed: {e}")
    if derived != pub:
        raise LogSigningRefused(
            "loaded key is not a genuine Ed25519 keypair (public does not match "
            "secret) -- this is the HMAC dev fallback; refusing to sign the "
            "settlement evidence."
        )


def sign_ed25519_bytes(message_bytes, public_hex, secret_hex):
    """Sign exactly the bytes of the gateway's registration challenge."""
    if not isinstance(message_bytes, bytes):
        raise TypeError("message_bytes must be bytes")
    assert_ed25519_available(public_hex, secret_hex)
    sk = nacl.signing.SigningKey(bytes.fromhex(secret_hex))
    return sk.sign(message_bytes).signature.hex()


def sign_ed25519_utf8(message, public_hex, secret_hex):
    """Detached Ed25519 signature over the UTF-8 bytes of ``message``, hex.

    Refuses (:class:`LogSigningRefused`) unless a genuine Ed25519 keypair is
    available. Used for BOTH the per-entry log signature (message = entryHash
    string) and the registration proof (message = challenge string). No EIP-191
    / domain prefix -- the raw UTF-8 bytes are signed, per the wire contract.
    """
    assert_ed25519_available(public_hex, secret_hex)
    sk = nacl.signing.SigningKey(bytes.fromhex(secret_hex))
    return sk.sign(message.encode("utf-8")).signature.hex()


# ---------------------------------------------------------------------------
# The producer
# ---------------------------------------------------------------------------

class LogCapture:
    """Builds a kernel-signed SHA-256 hash chain and emits
    ``log_hash_chain_entry`` events (WIRE SHAPE 3). One instance == one chain.

    Construction fails fast (:class:`LogSigningRefused`) on a non-Ed25519 (HMAC
    fallback) key, so a node that cannot sign never starts producing a chain.
    """

    def __init__(self, public_hex, secret_hex):
        assert_ed25519_available(public_hex, secret_hex)
        self._public_hex = _strip0x(public_hex).lower()
        self._secret_hex = secret_hex
        self._previous_hash = GENESIS
        self._counter = 0

    @property
    def signer(self):
        """ed25519 signer == ``"0x" + 64-hex`` raw pubkey (lowercase), the SAME
        string as the registry ``publicKey`` (WIRE SHAPE 2)."""
        return "0x" + self._public_hex

    @property
    def previous_hash(self):
        """The entryHash the next captured entry will link back to (GENESIS
        before any entry has been captured)."""
        return self._previous_hash

    def capture(self, raw_content, source, captured_at, entry_id=None,
                emitted_at=None, redacted=False):
        """Capture one log line -> a signed chain entry -> an evidence event.

        ``redacted=True`` omits ``rawContent`` from the payload
        (``disclosure:redacted-commit``): the hash still commits to the content,
        but the content is not disclosed. ``entryHash`` is ALWAYS computed from
        the real ``raw_content``.

        Returns the ``log_hash_chain_entry`` event dict (WIRE SHAPE 3).
        """
        entry_hash = compute_entry_hash(raw_content, source, captured_at)
        value = sign_ed25519_utf8(entry_hash, self._public_hex, self._secret_hex)
        eid = entry_id if entry_id is not None else f"entry-{self._counter}"
        payload = {
            "entryId": eid,
            "entryHash": entry_hash,
            "previousHash": self._previous_hash,
            "source": source,
            "capturedAt": captured_at,
            "kernelSignature": {
                "signer": self.signer,
                "algorithm": "ed25519",
                "value": value,
            },
        }
        if not redacted:
            payload["rawContent"] = raw_content
        event = {
            "type": "log_hash_chain_entry",
            "timestamp": emitted_at if emitted_at is not None else captured_at,
            "payload": payload,
        }
        self._previous_hash = entry_hash
        self._counter += 1
        return event
