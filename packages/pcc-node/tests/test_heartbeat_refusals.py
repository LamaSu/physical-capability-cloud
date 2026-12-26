"""A refused heartbeat: no second counted call after a 429, the wait it was given, and one log line per outage."""

import json
import logging
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import pytest

from pcc_node.ws_client import PCCGatewayClient


class STAND_IN_Gateway:
    """A loopback gateway whose heartbeat answers come from a list (the last one repeats)."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []
        gateway = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                gateway.calls.append(self.path)
                status, headers = gateway.answers.pop(0) if len(gateway.answers) > 1 else gateway.answers[0]
                body = json.dumps({"error": "TEST_refused"} if status >= 400 else {"ok": True}).encode()
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def stand_in():
    made = []

    def make(answers):
        gateway = STAND_IN_Gateway(answers)
        made.append(gateway)
        return gateway

    yield make
    for gateway in made:
        gateway.close()


class STAND_IN_Clock:
    def __init__(self):
        self.now = 1_000_000.0

    def time(self):
        return self.now


def client_for(gateway):
    return PCCGatewayClient(gateway_url=gateway.url, api_key="TEST_key", kernel_id="TEST_kernel")


@pytest.mark.parametrize("status", [429, 503])
def test_a_429_with_retry_after_30_is_one_call_and_no_heartbeat_before_30_seconds(stand_in, status):
    gateway = stand_in([(status, {"Retry-After": "30"}), (200, {})])
    clock = STAND_IN_Clock()
    client = client_for(gateway)
    with mock.patch("pcc_node.ws_client.time", clock):
        assert client.send_heartbeat("online") is False
        assert gateway.calls == ["/api/operator/heartbeat"]
        clock.now += 29
        assert client.send_heartbeat("online") is False
        assert len(gateway.calls) == 1
        clock.now += 1
        assert client.send_heartbeat("online") is True
    assert gateway.calls == ["/api/operator/heartbeat", "/api/operator/heartbeat"]


def test_a_404_still_falls_back_to_the_kernel_route(stand_in):
    gateway = stand_in([(404, {}), (200, {})])
    assert client_for(gateway).send_heartbeat("online") is True
    assert gateway.calls == ["/api/operator/heartbeat", "/api/kernels/TEST_kernel/heartbeat"]


def test_repeated_failures_log_one_warning_with_the_status_and_one_line_when_it_works_again(stand_in, caplog):
    gateway = stand_in([(503, {}), (503, {}), (503, {}), (200, {})])
    client = client_for(gateway)
    with caplog.at_level(logging.INFO, logger="pcc-node.ws"):
        results = [client.send_heartbeat("online") for _ in range(4)]
    assert results == [False, False, False, True]
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1 and "503" in warnings[0]
    infos = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO and "Heartbeat" in r.getMessage()]
    assert infos == ["Heartbeat accepted again"]
