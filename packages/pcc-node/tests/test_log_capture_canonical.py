"""Canonical log bytes and optional device logs, without opening sockets."""

import base64
import io
import json
import logging
import time

import pytest

from pcc_node import register as register_mod
from pcc_node.log_capture import (
    GENESIS,
    NonCanonicalValueError,
    _number_string,
    canonicalize,
)
from pcc_node.operating import runtime as runtime_mod
from pcc_node.operating.commitment import portable, record_commitment


@pytest.mark.parametrize("value, expected", [
    (1e-7, "1e-7"),
    (0.000001, "0.000001"),
    (1e-5, "0.00001"),
    (1.5e-10, "1.5e-10"),
    (0.1, "0.1"),
    (123.456, "123.456"),
    (1e20, "100000000000000000000"),
    (1e21, "1e+21"),
    (-0.0, "0"),
    (1.0, "1"),
])
def test_number_layout_uses_ecmascript_notation(value, expected):
    assert _number_string(value) == expected
    if abs(value) <= 2 ** 53 - 1:
        assert canonicalize(value) == expected


@pytest.mark.parametrize("value", [
    pytest.param(float("nan"), id="nan"),
    pytest.param(float("inf"), id="positive-infinity"),
    pytest.param(float("-inf"), id="negative-infinity"),
    pytest.param(2 ** 53, id="unsafe-positive-integer"),
    pytest.param(-(2 ** 53), id="unsafe-negative-integer"),
    pytest.param(9007199254740992.0, id="unsafe-integral-float"),
    pytest.param(1e20, id="fixed-unsafe-integral-float"),
    pytest.param(1e21, id="exponent-unsafe-integral-float"),
    pytest.param(1e300, id="large-integral-float"),
    pytest.param({1: 2}, id="integer-key"),
    pytest.param({"a": 1, 2: 3}, id="mixed-keys"),
    pytest.param(set(), id="set"),
    pytest.param(object(), id="object"),
])
def test_noncanonical_values_are_refused(value):
    with pytest.raises(NonCanonicalValueError):
        canonicalize(value)


def test_noncanonical_error_is_a_value_error():
    assert issubclass(NonCanonicalValueError, ValueError)


def test_deep_nesting_is_refused_as_a_noncanonical_value():
    value = None
    for _ in range(100000):
        value = [value]
    with pytest.raises(NonCanonicalValueError):
        canonicalize(value)


@pytest.mark.parametrize("value", [2 ** 53 - 1, -(2 ** 53 - 1)])
def test_safe_integer_boundaries_are_accepted(value):
    assert canonicalize(value) == str(value)


@pytest.mark.parametrize("value, expected", [
    ("\ud800", '"\\ud800"'),
    ("\udabc", '"\\udabc"'),
    ("\udfff", '"\\udfff"'),
    ("\ud83d\ude00", '"\U0001f600"'),
    ("\ud800\ud83d\ude00\udfff", '"\\ud800\U0001f600\\udfff"'),
])
def test_surrogates_render_as_strict_utf8(value, expected):
    rendered = canonicalize(value)
    assert rendered == expected
    assert rendered.encode("utf-8").decode("utf-8") == expected


def test_a_surrogate_pair_and_a_unicode_scalar_have_identical_bytes():
    assert canonicalize("\ud83d\ude00").encode("utf-8") == canonicalize("\U0001f600").encode("utf-8")


def test_object_keys_sort_by_utf16_code_units():
    assert canonicalize({"\uffff": 1, "\U00010000": 2}) == '{"\U00010000":2,"\uffff":1}'


def test_distinct_python_keys_with_the_same_json_spelling_are_refused():
    with pytest.raises(NonCanonicalValueError):
        canonicalize({"\ud83d\ude00": 1, "\U0001f600": 2})


def test_a_four_mib_ascii_string_keeps_the_fast_path():
    value = "x" * (4 << 20)
    started = time.perf_counter()
    rendered = canonicalize(value)
    elapsed = time.perf_counter() - started
    assert rendered == '"' + value + '"'
    assert elapsed < 0.5, f"canonicalizing 4 MiB of ASCII took {elapsed:.3f} s"


@pytest.mark.parametrize("value, expected", [
    (1e300, False),
    (2.0 ** 53, False),
    (float("nan"), False),
    (-0.0, False),
    ("\ud800", False),
    (0.1, True),
])
def test_portable_refuses_values_that_cannot_round_trip(value, expected):
    assert portable(value) is expected


def test_a_registration_challenge_with_nan_chain_id_is_invalid():
    public_key = "11" * 32
    fields = {
        "challengeId": "challenge-test",
        "nonce": "ab" * 16,
        "kernelId": "kernel-test",
        "env": "test",
        "chainId": float("nan"),
        "domain": "gw.example.test",
        "issuedAt": "2026-10-16T12:00:00.000Z",
        "expiresAt": "2026-10-16T12:10:00.000Z",
        "publicKey": "0x" + public_key,
    }
    raw = b"PCC-KERNEL-REG-V1\n" + json.dumps(fields, sort_keys=True, separators=(",", ":")).encode("utf-8")
    challenge = {"challengeId": fields["challengeId"], "message": base64.b64encode(raw).decode("ascii")}
    with pytest.raises(register_mod.RegistrationChallengeError, match="not in canonical form") as error:
        register_mod._validated_registration_bytes(challenge, "kernel-test", public_key, "gw.example.test")
    assert error.value.data["error"] == "registration_challenge_invalid"


class _MemorySocket:
    """Only the socket methods used by HTTPConnection; no network or file descriptors."""

    def __init__(self, body):
        encoded = body.encode("utf-8")
        self._response = io.BytesIO(
            b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(encoded)).encode("ascii")
            + b"\r\nConnection: close\r\n\r\n" + encoded
        )
        self.sent = bytearray()

    def settimeout(self, timeout):
        pass

    def sendall(self, data):
        self.sent.extend(data)

    def makefile(self, mode):
        assert mode == "rb"
        return self._response

    def shutdown(self, how):
        pass

    def close(self):
        # Like a real socket, close does not close an already-open response file.
        pass


def _memory_responses(monkeypatch, bodies):
    sockets = [_MemorySocket(body) for body in bodies]
    pending = iter(sockets)

    def connect(host, port, tls, watch):
        assert (host, port, tls) == ("device.test", 4311, False)
        return next(pending)

    monkeypatch.setattr(runtime_mod, "_connect", connect)
    return sockets


@pytest.mark.parametrize("raw, expected", [
    (' {"a":1}\n', {"a": 1}),
    ('  plain device text\r\n', '  plain device text\r\n'),
])
def test_request_keeps_the_exact_received_text(monkeypatch, raw, expected):
    sockets = _memory_responses(monkeypatch, [raw])
    answer = runtime_mod._request("GET", "http://device.test:4311/log", deadline=5.0, clock=lambda: 0.0)
    assert answer.status == 200 and answer.sent is True
    assert answer.body == expected
    assert answer.raw_text == raw
    assert bytes(sockets[0].sent).startswith(b"GET /log HTTP/1.1\r\n")


class _Claim:
    job_id = "job-test"
    kernel_id = "kernel-test"
    claim_token = "claim-test"

    def lease_alive(self):
        return True


@pytest.mark.parametrize("state", ["succeeded", "failed"])
@pytest.mark.parametrize("raw, expected, debug_lines", [
    ('{"ts":1766448000123456789}', '{"ts":1766448000123456789}', 1),
    ('{"v":NaN}', '{"v":NaN}', 1),
    ('{"v":1e300}', '{"v":1e300}', 1),
    (' \n\t{"ts":1766448000123456789} \t\r\n', ' \n\t{"ts":1766448000123456789} \t\r\n', 1),
    (' \n{"v":NaN}\t ', ' \n{"v":NaN}\t ', 1),
    (' \t{"v":1e300}\r\n ', ' \t{"v":1e300}\r\n ', 1),
    ('{"b":1,"a":"x"}', '{"a":"x","b":1}', 0),
    (' \n{"b":1,"a":"x"}\t ', '{"a":"x","b":1}', 0),
])
def test_device_logs_preserve_refused_json_and_keep_the_record(monkeypatch, caplog, state, raw, expected, debug_lines):
    import nacl.signing

    key = nacl.signing.SigningKey(bytes.fromhex("22" * 32))
    keys = key.verify_key.encode().hex(), key.encode().hex()
    record = {"id": "run-test", "status": state, "value": 1}
    sockets = _memory_responses(monkeypatch, ['{"id":"run-test"}', json.dumps(record), raw])
    captured_at = "2026-12-23T00:00:00Z"
    monkeypatch.setattr(runtime_mod, "_now", lambda: captured_at)
    caplog.set_level(logging.DEBUG, logger=runtime_mod.log.name)
    profile = {
        "url": "http://device.test:4311",
        "status": {"path": "/status", "field": "status", "idle": ["idle"]},
        "operations": {"measure": {
            "request": {"method": "POST", "path": "/runs", "body": {}},
            "runId": "id",
            "poll": {"path": "/runs/{runId}", "field": "status", "done": ["succeeded"], "failed": ["failed"]},
            "log": {"path": "/runs/{runId}/log"},
        }},
    }
    runtime = runtime_mod.AdapterRuntime.from_profile(profile, *keys, clock=lambda: 0.0)
    claim = _Claim()
    result = runtime.run("measure", {}, claim=claim)

    assert result.ok is (state == "succeeded")
    assert result.error == (None if state == "succeeded" else "run_failed")
    assert result.output == record
    assert result.evidence["record"] == record
    chain = result.evidence["logChain"]
    assert len(chain) == 2
    first = chain[0]["payload"]
    assert first["rawContent"] == record_commitment(
        claim.claim_token, claim.job_id, claim.kernel_id, "measure", record, "run-test",
    )
    assert first["previousHash"] == GENESIS
    assert first["source"] == "device:run"
    assert first["capturedAt"] == captured_at
    assert chain[1]["payload"]["rawContent"] == expected
    assert chain[1]["payload"]["previousHash"] == first["entryHash"]
    assert [bytes(sock.sent).split(b"\r\n", 1)[0] for sock in sockets] == [
        b"POST /runs HTTP/1.1", b"GET /runs/run-test HTTP/1.1", b"GET /runs/run-test/log HTTP/1.1",
    ]
    runtime_logs = [entry for entry in caplog.records if entry.name == runtime_mod.log.name]
    assert len(runtime_logs) == debug_lines
    assert all(entry.levelno == logging.DEBUG for entry in runtime_logs)
    assert not [entry for entry in caplog.records if entry.levelno >= logging.WARNING]
