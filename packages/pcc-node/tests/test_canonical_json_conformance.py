"""Run the existing serializers after Python's own JSON parsing, without a wire step."""

import json
from pathlib import Path

import pytest

from pcc_node.log_capture import canonicalize
from pcc_node.crypto import _announcement_payload


CONFORMANCE = Path(__file__).resolve().parents[2] / "spec" / "conformance"
VECTORS = [json.loads(line) for line in (CONFORMANCE / "vectors.jsonl").read_text(encoding="ascii").splitlines()]


def _parse(vector):
    return json.loads(bytes.fromhex(vector["hex"]) if "hex" in vector else vector["text"])


def _announcement(value):
    output, refused = None, None
    try:
        output = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except Exception as error:
        refused = error
    if isinstance(value, dict):
        try:
            payload = _announcement_payload(value)
        except Exception:
            assert refused is not None, "_announcement_payload unexpectedly refused the object"
        else:
            assert refused is None and payload == output, "_announcement_payload differs from its serialization"
    if refused is not None:
        raise refused
    return output


def _departs(vector, implementation):
    try:
        value = _parse(vector)
    except Exception:
        return "canonical" in vector
    # Assertions are test failures, not refusals by an implementation.
    try:
        output = implementation(value)
    except AssertionError:
        raise
    except Exception:
        return "canonical" in vector
    try:
        output = output.encode("utf-8") if isinstance(output, str) else output
    except UnicodeEncodeError:
        return True
    if "refused" in vector:
        return True
    return output != vector["canonical"].encode("utf-8")


def test_comparison_controls():
    canonical = next(vector for vector in VECTORS if vector["id"] == "rfc-number-0001")
    refused = next(vector for vector in VECTORS if vector["id"] == "rfc-number-0007")

    def raises(value):
        canonicalize(value)
        raise ValueError("control refusal")

    def returns_text(value):
        canonicalize(value)
        return "null"

    def changed_output(value):
        return canonicalize(value) + " "

    def raises_unicode(value):
        canonicalize(value)
        raise UnicodeEncodeError("utf-8", "\ud800", 0, 1, "control refusal")

    assert _departs(canonical, raises) is True
    assert _departs(refused, returns_text) is True
    assert _departs(canonical, changed_output) is True
    assert _departs(refused, raises_unicode) is False
    unparseable = {**canonical, "text": "{"}
    assert _departs(unparseable, canonicalize) is True


@pytest.mark.parametrize("name,implementation", [
    ("pcc-node-log-capture", canonicalize),
    ("pcc-node-announcement", _announcement),
])
def test_canonical_json_conformance(name, implementation):
    actual = sorted(vector["id"] for vector in VECTORS if _departs(vector, implementation))
    expected = (CONFORMANCE / "departures" / (name + ".txt")).read_text(encoding="ascii").splitlines()
    known = {vector["id"] for vector in VECTORS}
    assert expected == sorted(set(expected)) and set(expected) <= known, "sorted unique known ids required"
    unlisted = sorted(set(actual) - set(expected))
    stale = sorted(set(expected) - set(actual))
    assert not unlisted and not stale, "unlisted departures=%r; listed but passing=%r" % (unlisted, stale)
