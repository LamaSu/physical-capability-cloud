"""Fresh stop readings, durable device breakers and one start grant per run."""

from __future__ import annotations

import json
import math
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from pcc_node.log_capture import canonicalize, sha256_hex

from .devicelock import breaker_open, reset_breaker, write_breaker
from .runtime import RunResult

OPERATE_POLL_S = 5.0
RUN_GRANT_TTL_MS = 3600000
BREAKER_FAILURE_THRESHOLD = 3


class StopReader:
    """Combine the process, host and gateway stops; only a fresh clear allows work.

    ``refresh_poll`` is a zero-argument callback that records its response with
    ``observe``, using the monotonic time at which its request was sent.
    """

    def __init__(self, process_stop, *, local_state, clock=time.monotonic):
        self._process_stop = process_stop
        self._local_state = local_state
        self._clock = clock
        self._state = "unavailable"
        self._sent_at: Optional[float] = None
        self._mutex = threading.RLock()
        self.refresh_poll: Optional[Callable[[], Any]] = None

    def observe(self, status, body, sent_at) -> None:
        answer = body.get("emergencyStop") if status == 200 and isinstance(body, dict) else None
        state = answer if answer in ("clear", "stopped") else "unavailable"
        with self._mutex:
            if self._sent_at is not None:
                if sent_at < self._sent_at:
                    return
                if sent_at == self._sent_at and state == "clear" and self._state != "clear":
                    return
            self._state, self._sent_at = state, sent_at

    def fresh(self) -> bool:
        with self._mutex:
            return self._sent_at is not None and 0 <= self._clock() - self._sent_at < OPERATE_POLL_S

    def refresh(self) -> str:
        try:
            if self.refresh_poll is None:
                raise RuntimeError("no stop poll configured")
            self.refresh_poll()
        except Exception:
            self.observe(0, None, self._clock())
        return self.check(poll=False)

    def check(self, poll=True) -> str:
        if poll and not self.fresh():
            return self.refresh()
        if self._process_stop.is_set():
            return "stopped"
        try:
            local = self._local_state()
        except Exception:
            local = "unavailable"
        with self._mutex:
            if local == "stopped" or self._state == "stopped":
                return "stopped"
            if local == "clear" and self._state == "clear" and self.fresh():
                return "clear"
        return "unavailable"


class CircuitBreaker:
    """Count device failures and keep an opened breaker across node restarts."""

    def __init__(self, serial, *, directory=None):
        self._serial = serial
        self._directory = directory
        self._failures = 0
        self._opened = False
        self._wrote_marker = False
        self._mutex = threading.RLock()

    def is_open(self) -> bool:
        with self._mutex:
            present = breaker_open(self._serial, self._directory)
            if self._wrote_marker and not present:
                self._opened = False
                self._wrote_marker = False
                self._failures = 0
            return self._opened or present

    def learn(self, result, failed_states) -> None:
        with self._mutex:
            self.is_open()  # Observe an explicit marker reset before counting another result.
            if result.ok is True:
                self._failures = 0
            elif any(result.error == "run_" + state for state in failed_states):
                self._failures += 1
                if self._failures >= BREAKER_FAILURE_THRESHOLD and not self._opened:
                    self._opened = True
                    write_breaker(self._serial, self._directory)
                    self._wrote_marker = True

    def reset(self) -> None:
        with self._mutex:
            reset_breaker(self._serial, self._directory)
            self._failures = 0
            self._opened = False
            self._wrote_marker = False


@dataclass
class _RunGrant:
    id: str
    job_id: str
    device_id: str
    input_hash: str
    expires_at: float
    started: bool = False


class GatedRuntime:
    """The operating loop's Gate and Runtime, with a final check before device start."""

    def __init__(self, profile, inner, reader, breaker, *, clock=time.monotonic,
                 unix_clock=time.time, result_observer=None):
        self.profile = profile
        self.inner = inner
        self.reader = reader
        self.breaker = breaker
        self._clock = clock
        self._unix_clock = unix_clock
        self._result_observer = result_observer
        self._mutex = threading.RLock()
        self._runs_in_progress = 0

    @property
    def running(self) -> bool:
        with self._mutex:
            return self._runs_in_progress > 0

    def allows_jobs(self) -> bool:
        try:
            return self.reader.check(poll=True) == "clear" and not self.breaker.is_open()
        except Exception:
            return False

    def is_idle(self):
        return self.inner.is_idle()

    def cancel(self):
        return self.inner.cancel()

    def current_run(self):
        return self.inner.current_run()

    def cancel_run(self, token):
        return self.inner.cancel_run(token)

    def _stop_error(self, *, poll) -> Optional[str]:
        try:
            state = self.reader.check(poll=poll)
        except Exception:
            state = "unavailable"
        if state == "clear":
            return None
        return "stopped" if state == "stopped" else "stop_unavailable"

    def run(self, operation, params, *, claim):
        try:
            copied = json.loads(json.dumps(params, allow_nan=False))
            input_hash = sha256_hex(canonicalize(copied))
        except Exception:
            return RunResult(False, error="bad_hash")

        if operation not in self.profile.operations:
            return RunResult(False, error="not_certified")
        refusal = self._stop_error(poll=True)
        if refusal is not None:
            return RunResult(False, error=refusal)
        if self.breaker.is_open():
            return RunResult(False, error="circuit_open")
        timeout = self.inner.timeout_s(operation)
        try:
            remaining = claim.lease_remaining_s()
            if not math.isfinite(remaining) or remaining < timeout:
                return RunResult(False, error="lease_too_short")
        except Exception:
            return RunResult(False, error="lease_too_short")
        reclaim_at = getattr(claim, "reclaim_at", None)
        if reclaim_at is not None and not (self._unix_clock() + timeout < reclaim_at):
            return RunResult(False, error="reclaim_too_soon")

        # The closure owns its grant, so a completed run need not retain a global
        # grant history. A retained callback still knows whether its grant was used.
        grant = _RunGrant(secrets.token_hex(16), claim.job_id, self.profile.device_id,
                          input_hash, self._clock() + min(remaining, RUN_GRANT_TTL_MS / 1000))

        def last_check():
            with self._mutex:
                if (grant is None or grant.job_id != claim.job_id
                        or grant.device_id != self.profile.device_id
                        or grant.input_hash != input_hash):
                    return "grant_mismatch"
                if self._clock() >= grant.expires_at:
                    return "grant_expired"
                if grant.started:
                    return "grant_used"
                refusal = self._stop_error(poll=False)
                if refusal is not None:
                    return refusal
                if self.breaker.is_open():
                    return "circuit_open"
                try:
                    json.dumps(copied, allow_nan=False)
                    current_hash = sha256_hex(canonicalize(copied))
                except Exception:
                    return "bytes_changed"
                if current_hash != grant.input_hash:
                    return "bytes_changed"
                grant.started = True
                return None

        with self._mutex:
            self._runs_in_progress += 1
        try:
            result = self.inner.run(operation, copied, claim=claim, last_check=last_check)
        finally:
            with self._mutex:
                self._runs_in_progress -= 1
                if not grant.started:
                    grant = None
        self.breaker.learn(result, self.inner.failed_states(operation))
        if self._result_observer is not None:
            self._result_observer(result)
        return result
