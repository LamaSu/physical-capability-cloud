"""Run the shared canonical JSON corpus through both shipped node serializers."""

import base64
import json
from pathlib import Path

import pytest

from pcc_node.crypto import _announcement_payload
from pcc_node.log_capture import canonicalize


_CONFORMANCE = Path(__file__).resolve().parents[2] / "spec" / "conformance"


def _vectors():
    return [
        json.loads(line)
        for line in (_CONFORMANCE / "vectors.jsonl").read_text(encoding="utf-8").splitlines()
    ]


def _departures(copy, first=False):
    directory = _CONFORMANCE / "departures"
    if first:
        directory /= "first"
    ids = (directory / (copy + ".txt")).read_text(encoding="utf-8").splitlines()
    assert ids == sorted(set(ids)), "departure ids must be sorted and unique"
    return set(ids)


def _serialize(copy, value):
    try:
        if copy == "pcc-node-announcement":
            # This is the real signature preimage function, including its dict-only domain.
            result = _announcement_payload(value)
        else:
            result = canonicalize(value).encode("utf-8")
        return {"utf8": base64.b64encode(result).decode("ascii")}
    except Exception:
        return {"error": True}


@pytest.mark.parametrize("copy", ["pcc-node-announcement", "pcc-node-log-capture"])
def test_canonical_json_conformance(copy):
    vectors = [vector for vector in _vectors() if vector["stage"] == "serialize"]
    ids = {vector["id"] for vector in vectors}
    current = _departures(copy)
    first = _departures(copy, first=True)
    assert current <= first, "a departure list may only shrink from its first version"
    assert first <= ids, "a departure must identify a serializer vector"

    observed = set()
    for vector in vectors:
        # JSON parsing is the input boundary; neither serializer is replaced by a JSON encoder.
        value = json.loads(base64.b64decode(vector["input"]).decode("utf-8"))
        if _serialize(copy, value) != vector["expected"]:
            observed.add(vector["id"])
    assert observed == current, (
        "unlisted departures: %s; listed ids that now conform: %s"
        % (sorted(observed - current), sorted(current - observed))
    )


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("repeated object member")
        result[key] = value
    return result


def test_canonical_json_parse_stage():
    # Repeated names and malformed UTF-8 must be rejected before a serializer sees them.
    for vector in _vectors():
        if vector["stage"] != "parse":
            continue
        assert vector["expected"] == {"error": True}
        with pytest.raises((UnicodeDecodeError, ValueError)):
            text = base64.b64decode(vector["input"]).decode("utf-8")
            json.loads(text, object_pairs_hook=_unique_object)
