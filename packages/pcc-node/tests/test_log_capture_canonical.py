"""Reference canonical JSON bytes and refusal boundaries, without network I/O."""

import base64
import json
from types import SimpleNamespace

import pytest

from pcc_node.log_capture import NonCanonicalValueError, _number_string, canonicalize
from pcc_node.operating.commitment import portable
from pcc_node.register import RegistrationChallengeError, _validated_registration_bytes


@pytest.mark.parametrize("value, expected", [
    (-0.0, "0"),
    (1.0, "1"),
    (1e-7, "1e-7"),
    (0.000001, "0.000001"),
    (1.5e-10, "1.5e-10"),
    (0.1, "0.1"),
    (123.456, "123.456"),
    (1e21, "1e+21"),
    (1e20, "100000000000000000000"),
])
def test_ecmascript_number_layout(value, expected):
    assert _number_string(value) == expected
    # The layout helper covers the full JS notation range; the reference's
    # integer policy refuses 1e20 and 1e21 at the public boundary.
    if value.is_integer() and abs(value) > 2 ** 53 - 1:
        with pytest.raises(NonCanonicalValueError):
            canonicalize(value)
    else:
        assert canonicalize(value) == expected


@pytest.mark.parametrize("value", [
    pytest.param(float("nan"), id="nan"),
    pytest.param(float("inf"), id="infinity"),
    pytest.param(-float("inf"), id="negative-infinity"),
    pytest.param(2 ** 53, id="unsafe-integer"),
    pytest.param(-(2 ** 53), id="unsafe-negative-integer"),
    pytest.param(9007199254740992.0, id="unsafe-integral-float"),
    pytest.param(1e300, id="large-integral-float"),
    pytest.param({1: 2}, id="non-string-key"),
    pytest.param({"a": 1, 2: 3}, id="mixed-key-types"),
    pytest.param(set(), id="set"),
    pytest.param(object(), id="object"),
])
def test_noncanonical_values_are_refused(value):
    with pytest.raises(NonCanonicalValueError):
        canonicalize(value)


def test_excessive_nesting_is_refused():
    value = None
    for _ in range(100000):
        value = [value]
    with pytest.raises(NonCanonicalValueError):
        canonicalize(value)


@pytest.mark.parametrize("value, expected", [
    (2 ** 53 - 1, "9007199254740991"),
    (-(2 ** 53 - 1), "-9007199254740991"),
])
def test_safe_integer_boundary(value, expected):
    assert canonicalize(value) == expected


@pytest.mark.parametrize("value, expected", [
    ("\ud800", '"\\ud800"'),
    ("\udfff", '"\\udfff"'),
    ("\ud83d\ude00", '"\U0001f600"'),
    ("\U0001f600", '"\U0001f600"'),
    ("\ud800a\udfff\ud83d\ude00", '"\\ud800a\\udfff\U0001f600"'),
])
def test_surrogates_always_produce_strict_utf8(value, expected):
    text = canonicalize(value)
    assert text == expected
    assert text.encode("utf-8", "strict") == expected.encode("utf-8", "strict")


def test_surrogate_pair_matches_single_code_point():
    assert canonicalize("\ud83d\ude00") == canonicalize("\U0001f600")


def test_object_members_sort_by_utf16_units():
    assert canonicalize({"\uffff": 1, "\U00010000": 2}) == '{"\U00010000":2,"\uffff":1}'
    assert canonicalize({"\ud800": "\udfff"}).encode("utf-8", "strict") == b'{"\\ud800":"\\udfff"}'


def test_json_containers_and_primitives():
    assert canonicalize({"z": (None, True, False), "a": [1, {"x": 0.1}]}) == (
        '{"a":[1,{"x":0.1}],"z":[null,true,false]}'
    )


@pytest.mark.parametrize("value, expected", [
    ({"v": 1e300}, False),
    ({"v": 2.0 ** 53}, False),
    ({"v": float("nan")}, False),
    ({"v": -0.0}, False),
    ({"v": "\ud800"}, False),
    ({"v": 0.1}, True),
])
def test_portable_keeps_the_stricter_record_boundary(value, expected):
    assert portable(value) is expected


def test_registration_challenge_refuses_nan_as_noncanonical():
    public_key = "ab" * 32
    fields = {
        "challengeId": "challenge-canonical-test",
        "nonce": "synthetic-nonce",
        "kernelId": "kernel-test",
        "env": "test",
        "chainId": float("nan"),
        "domain": "example.test",
        "issuedAt": "2026-12-23T00:00:00Z",
        "expiresAt": "2026-12-23T00:01:00Z",
        "publicKey": "0x" + public_key,
    }
    raw = b"PCC-KERNEL-REG-V1\n" + json.dumps(
        fields, sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    challenge = {"challengeId": fields["challengeId"], "message": base64.b64encode(raw).decode("ascii")}
    with pytest.raises(RegistrationChallengeError, match="not in canonical form") as caught:
        _validated_registration_bytes(challenge, "kernel-test", public_key, "example.test")
    assert caught.value.data["error"] == "registration_challenge_invalid"


@pytest.mark.parametrize("log_body", [{"v": float("nan")}, {"v": 1e300}, {"v": 2.0 ** 53}])
@pytest.mark.parametrize("terminal", ["succeeded", "failed"])
def test_optional_noncanonical_log_is_left_out(monkeypatch, caplog, log_body, terminal):
    nacl_signing = pytest.importorskip("nacl.signing")
    from pcc_node.operating import runtime as runtime_mod

    key = nacl_signing.SigningKey(bytes(range(32)))
    profile = {
        "url": "http://example.test:8000",
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "operations": {"measure": {
            "request": {"method": "POST", "path": "/runs", "body": {}},
            "runId": "id",
            "poll": {"path": "/runs/{runId}", "field": "status", "done": ["succeeded"],
                     "failed": ["failed"], "intervalS": 0.01, "timeoutS": 5},
            "log": {"path": "/runs/{runId}/log"},
        }},
    }
    runtime = runtime_mod.AdapterRuntime.from_profile(profile, key.verify_key.encode().hex(), key.encode().hex())
    record = {"id": "r", "status": terminal}
    replies = iter([{"id": "r"}, record, log_body])
    requests = []

    def request(method, url, body=None, **kwargs):
        requests.append((method, url))
        return runtime_mod._Answer(200, next(replies), True)

    monkeypatch.setattr(runtime_mod, "_request", request)
    claim = SimpleNamespace(job_id="j", kernel_id="k", claim_token="token", lease_alive=lambda: True)
    result = runtime.run("measure", {}, claim=claim)
    assert result.ok is (terminal == "succeeded")
    assert result.error == (None if terminal == "succeeded" else "run_failed")
    assert result.output == record
    assert result.evidence["record"] == record
    assert [entry["payload"]["source"] for entry in result.evidence["logChain"]] == ["device:run"]
    assert requests == [("POST", "http://example.test:8000/runs"), ("GET", "http://example.test:8000/runs/r"),
                        ("GET", "http://example.test:8000/runs/r/log")]
    assert "log not fetched (non-canonical value)" in caplog.text
