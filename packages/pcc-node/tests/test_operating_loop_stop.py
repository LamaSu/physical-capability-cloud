"""The loop's stop is checked inside the device hold before recording a run."""

from __future__ import annotations

import threading
import unittest

from pcc_node.operating.loop import (
    CompleteAck,
    CompletionNotAccepted,
    Job,
    ReportAck,
    RuntimeResult,
    run_loop,
    run_once,
)
from pcc_node.operating.profile import build_r0_plate_reader_profile


class LiveLease:
    """A claim's lease: alive until released."""

    def __init__(self, alive=True):
        self._alive = alive
        self.released = False

    def alive(self):
        return self._alive and not self.released

    def release(self):
        self.released = True


def claimed(job_id, operation="runPlate", token=None, lease=None):
    return Job(job_id, operation, token or "tok-" + job_id, lease if lease is not None else LiveLease())


def valid_params(wells="all", wavelength_nm=450, plate_format="96-well"):
    return {"plateFormat": plate_format, "wavelengthNm": wavelength_nm, "wells": wells}


class FakeRuntime:
    """Record every run and the idle state at the time of its call."""

    def __init__(self, *, idle=True, result=None):
        self.idle = idle
        self.result = result
        self.run_calls = []
        self._in_run = False

    def is_idle(self):
        return self.idle

    def run(self, operation, params, *, claim):
        if self._in_run:
            raise AssertionError("overlapping run() calls for one device")
        self._in_run = True
        try:
            self.run_calls.append(
                {"operation": operation, "params": params, "idle_at_call": self.idle, "claim": claim}
            )
            return self.result
        finally:
            self._in_run = False


class FakeJobPort:
    """Serve scripted jobs and parameters, and record gateway calls."""

    def __init__(self, *, params_by_job=None, claim_queue=None, stop_event=None,
                 report_ack="default", complete_ack="default"):
        self.report_ack = report_ack
        self.complete_ack = complete_ack
        self.params_by_job = dict(params_by_job or {})
        self.claim_queue = list(claim_queue) if claim_queue is not None else None
        self._claim_index = 0
        self.stop_event = stop_event
        self.report_calls = []
        self.complete_calls = []
        self.claim_calls = []

    def claim_next(self, kernel_id):
        self.claim_calls.append(kernel_id)
        if self.claim_queue is None:
            return None
        if self._claim_index >= len(self.claim_queue):
            if self.stop_event is not None:
                self.stop_event.set()
            return None
        item = self.claim_queue[self._claim_index]
        self._claim_index += 1
        return item

    def resolve_params(self, job):
        return self.params_by_job.get(job.job_id)

    def report(self, job, evidence):
        self.report_calls.append((job.job_id, evidence))
        return ReportAck(stored=True) if self.report_ack == "default" else self.report_ack

    def complete(self, job, *, passed, reason):
        self.complete_calls.append((job.job_id, passed, reason))
        if self.complete_ack == "default":
            return CompleteAck(status="completed" if passed else "failed", accepted=True)
        return self.complete_ack


class FakeGate:
    """Answer scripted emergency-stop values, then repeat the last one."""

    def __init__(self, *answers):
        self.answers = list(answers) or [True]
        self.calls = 0

    def allows_jobs(self):
        i = min(self.calls, len(self.answers) - 1)
        self.calls += 1
        answer = self.answers[i]
        if isinstance(answer, BaseException):
            raise answer
        return answer


class FakeLock:
    """The device hold and each job's durable run record."""

    def __init__(self, *, holds=True, raise_on=None, states=None):
        self.holds = holds
        self.raise_on = raise_on
        self.held = False
        self.states = dict(states or {})
        self.calls = []

    def acquire(self):
        self.calls.append("acquire")
        if self.raise_on == "acquire":
            raise OSError("lock directory unusable")
        if not self.holds or self.held:
            return False
        self.held = True
        return True

    def release(self):
        self.calls.append("release")
        self.held = False

    def record_state(self, key):
        return self.states.get(key)

    def reserve(self, key):
        self.calls.append("reserve")
        if self.raise_on == "reserve":
            raise OSError("record not durable")
        state = self.states.get(key)
        if state in ("start_sent", "terminal"):
            return state
        self.states[key] = "reserved"
        return "reserved"

    def mark_start_sent(self, key):
        self.calls.append("start_sent")
        if self.raise_on == "start_sent":
            raise OSError("record not durable")
        self.states[key] = "start_sent"

    def mark_terminal(self, key, outcome):
        self.calls.append("terminal")
        if self.raise_on == "terminal":
            raise OSError("record not durable")
        self.states[key] = "terminal"


class StopDuringResolutionPort(FakeJobPort):
    def resolve_params(self, job):
        self.stop_event.set()
        return super().resolve_params(job)


class OperatingLoopStopTests(unittest.TestCase):
    def setUp(self):
        self.profile = build_r0_plate_reader_profile()
        self.stop = threading.Event()
        self.gate = FakeGate(True)
        self.lock = FakeLock()
        self.runtime = FakeRuntime(result=RuntimeResult(ok=True, evidence={"readings": {"A1": 0.1}}))

    def assert_stopped(self, jobs):
        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        for call in ("reserve", "start_sent", "terminal"):
            self.assertNotIn(call, self.lock.calls)
        self.assertFalse(self.lock.held)
        self.assertEqual(self.lock.calls[-1], "release")
        self.assertNotIn("job:a", self.lock.states)

    def test_stop_during_param_resolution_refuses(self):
        jobs = StopDuringResolutionPort(
            params_by_job={"a": valid_params()}, claim_queue=[claimed("a")], stop_event=self.stop
        )

        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)

        self.assert_stopped(jobs)
        self.assertEqual(len(jobs.claim_calls), 1)

    def test_stop_during_idle_check_refuses(self):
        stop = self.stop
        lock = self.lock

        class StopDuringIdleRuntime(FakeRuntime):
            def is_idle(self):
                # The loop's preflight idle check runs before the job is claimed.
                if lock.held:
                    stop.set()
                return True

        self.runtime = StopDuringIdleRuntime(result=self.runtime.result)
        jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")],
                           stop_event=self.stop)

        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)

        self.assert_stopped(jobs)
        self.assertEqual(len(jobs.claim_calls), 1)

    def test_stop_during_reserve_refuses_and_closes_record(self):
        stop = self.stop

        class StopDuringReserveLock(FakeLock):
            def reserve(self, key):
                stop.set()
                return super().reserve(key)

        self.lock = StopDuringReserveLock()
        jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")],
                           stop_event=self.stop)

        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)

        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states["job:a"], "terminal")
        self.assertEqual(self.lock.calls,
                         ["acquire", "release", "acquire", "reserve", "start_sent", "terminal", "release"])
        self.assertFalse(self.lock.held)
        self.assertEqual(len(jobs.claim_calls), 1)

    def test_stop_during_start_record_refuses(self):
        stop = self.stop

        class StopDuringStartRecordLock(FakeLock):
            def mark_start_sent(self, key):
                stop.set()
                return super().mark_start_sent(key)

        self.lock = StopDuringStartRecordLock()
        jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")],
                           stop_event=self.stop)

        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)

        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states["job:a"], "terminal")
        self.assertEqual(self.lock.calls,
                         ["acquire", "release", "acquire", "reserve", "start_sent", "terminal", "release"])
        self.assertFalse(self.lock.held)
        self.assertEqual(len(jobs.claim_calls), 1)

    def test_stop_after_start_record_unrecordable_terminal_stays_start_sent(self):
        stop = self.stop

        class StopDuringStartRecordLock(FakeLock):
            def mark_start_sent(self, key):
                stop.set()
                return super().mark_start_sent(key)

        self.lock = StopDuringStartRecordLock(raise_on="terminal")
        jobs = FakeJobPort(params_by_job={"a": valid_params()})

        outcome = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                           lock=self.lock, stop=self.stop)

        self.assertFalse(outcome.ran)
        self.assertEqual(outcome.reason, "stopped")
        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states["job:a"], "start_sent")
        self.assertFalse(self.lock.held)

        repeated = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                            lock=self.lock, stop=threading.Event())

        self.assertFalse(repeated.ran)
        self.assertEqual(repeated.reason, "job_needs_reconciliation")
        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(self.lock.states["job:a"], "start_sent")
        self.assertFalse(self.lock.held)

    def test_late_stopped_job_is_not_resumed(self):
        stop = self.stop

        class StopDuringReserveLock(FakeLock):
            def reserve(self, key):
                if key == "job:a":
                    stop.set()
                return super().reserve(key)

        self.lock = StopDuringReserveLock()
        jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")],
                           stop_event=self.stop)

        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)

        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states["job:a"], "terminal")
        self.assertEqual(len(jobs.claim_calls), 1)
        fresh_stop = threading.Event()
        restarted = FakeJobPort(params_by_job={"a": valid_params(), "b": valid_params()},
                                claim_queue=[claimed("a"), claimed("b")], stop_event=fresh_stop)

        run_loop(self.profile, self.runtime, restarted, gate=self.gate, lock=self.lock,
                 stop_event=fresh_stop, idle_sleep=0)

        self.assertEqual([call["claim"].job_id for call in self.runtime.run_calls], ["b"])
        self.assertEqual(restarted.complete_calls,
                         [("a", False, "job_already_run"), ("b", True, None)])
        self.assertEqual([job_id for job_id, _ in restarted.report_calls], ["b"])
        self.assertEqual(self.lock.states, {"job:a": "terminal", "job:b": "terminal"})
        self.assertFalse(self.lock.held)

    def test_late_stop_does_not_touch_neighbor_record(self):
        stop = self.stop

        class StopDuringReserveLock(FakeLock):
            def reserve(self, key):
                stop.set()
                return super().reserve(key)

        self.lock = StopDuringReserveLock(states={"job:z": "start_sent", "job:y": "terminal"})
        jobs = FakeJobPort(params_by_job={"a": valid_params()})

        outcome = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                           lock=self.lock, stop=self.stop)

        self.assertFalse(outcome.ran)
        self.assertEqual(outcome.reason, "stopped")
        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states,
                         {"job:z": "start_sent", "job:y": "terminal", "job:a": "terminal"})
        self.assertFalse(self.lock.held)

    def test_unreadable_late_stop_refuses(self):
        class UnreadableLateStop:
            def __init__(self):
                self.calls = 0

            def is_set(self):
                self.calls += 1
                if self.calls <= 2:
                    return False
                raise RuntimeError("stop unreadable")

        stop = UnreadableLateStop()
        jobs = FakeJobPort(params_by_job={"a": valid_params()})
        # Account for the clear loop-top read before entering run_once.
        self.assertFalse(stop.is_set())

        outcome = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                           lock=self.lock, stop=stop)

        self.assertFalse(outcome.ran)
        self.assertEqual(outcome.reason, "stopped")
        self.assertEqual(self.runtime.run_calls, [])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped")])
        self.assertEqual(jobs.report_calls, [])
        self.assertEqual(self.lock.states["job:a"], "terminal")
        self.assertEqual(stop.calls, 3)
        self.assertFalse(self.lock.held)

    def test_unreadable_stop_refuses(self):
        class UnreadableStop:
            def __init__(self):
                self.calls = 0

            def is_set(self):
                self.calls += 1
                if self.calls == 1:
                    return False
                raise RuntimeError("stop unreadable")

        stop = UnreadableStop()
        jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")])

        # The refusal completes first; the next loop-top read still propagates.
        with self.assertRaisesRegex(RuntimeError, "stop unreadable"):
            run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                     stop_event=stop, idle_sleep=0)

        self.assert_stopped(jobs)
        self.assertEqual(len(jobs.claim_calls), 1)
        self.assertEqual(stop.calls, 3)

    def test_non_bool_stop_answer_refuses(self):
        class NonBoolStop:
            def is_set(self):
                return None

        jobs = FakeJobPort(params_by_job={"a": valid_params()})

        outcome = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                           lock=self.lock, stop=NonBoolStop())

        self.assert_stopped(jobs)
        self.assertFalse(outcome.ran)
        self.assertEqual(outcome.reason, "stopped")

    def test_stop_does_not_cancel_neighbor(self):
        self.lock = FakeLock(states={"job:z": "start_sent"})
        jobs = FakeJobPort(params_by_job={"a": valid_params(), "b": valid_params()})
        self.stop.set()

        a = run_once(self.profile, self.runtime, jobs, claimed("a"), gate=self.gate,
                     lock=self.lock, stop=self.stop)

        self.assert_stopped(jobs)
        self.assertEqual(a.reason, "stopped")
        b = run_once(self.profile, self.runtime, jobs, claimed("b"), gate=self.gate,
                     lock=self.lock, stop=threading.Event())

        self.assertTrue(b.ran)
        self.assertTrue(b.passed)
        self.assertEqual([call["claim"].job_id for call in self.runtime.run_calls], ["b"])
        self.assertEqual(jobs.complete_calls, [("a", False, "stopped"), ("b", True, None)])
        self.assertEqual(self.lock.states["job:b"], "terminal")
        self.assertEqual(self.lock.states["job:z"], "start_sent")
        self.assertNotIn("job:a", self.lock.states)
        self.assertFalse(self.lock.held)

    def test_restart_after_stop_does_not_resume(self):
        jobs = StopDuringResolutionPort(
            params_by_job={"a": valid_params()}, claim_queue=[claimed("a")], stop_event=self.stop
        )
        run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                 stop_event=self.stop, idle_sleep=0)
        self.assert_stopped(jobs)
        self.assertEqual(len(jobs.claim_calls), 1)
        fresh_stop = threading.Event()
        restarted = FakeJobPort(params_by_job={"b": valid_params()}, claim_queue=[claimed("b")],
                                stop_event=fresh_stop)

        run_loop(self.profile, self.runtime, restarted, gate=self.gate, lock=self.lock,
                 stop_event=fresh_stop, idle_sleep=0)

        self.assertEqual([call["claim"].job_id for call in self.runtime.run_calls], ["b"])
        self.assertEqual(restarted.complete_calls, [("b", True, None)])
        self.assertEqual(self.lock.states, {"job:b": "terminal"})
        self.assertFalse(self.lock.held)

    def test_lost_status_after_stop_refusal(self):
        class EndingLeasePort(StopDuringResolutionPort):
            def complete(self, job, *, passed, reason):
                # GatewayJobPort ends its lease even when no completion ack arrives.
                try:
                    return super().complete(job, passed=passed, reason=reason)
                finally:
                    job.lease.release()

        lease = LiveLease()
        jobs = EndingLeasePort(params_by_job={"a": valid_params()},
                               claim_queue=[claimed("a", lease=lease)], stop_event=self.stop,
                               complete_ack=None)

        with self.assertRaises(CompletionNotAccepted) as stopped:
            run_loop(self.profile, self.runtime, jobs, gate=self.gate, lock=self.lock,
                     stop_event=self.stop, idle_sleep=0)

        self.assert_stopped(jobs)
        self.assertEqual(stopped.exception.outcome.reason, "stopped")
        self.assertFalse(stopped.exception.outcome.completion_accepted)
        self.assertEqual(len(jobs.claim_calls), 1)
        self.assertTrue(lease.released)

    def test_no_stop_argument_keeps_behavior(self):
        jobs = FakeJobPort(params_by_job={"a": valid_params()})

        outcome = run_once(self.profile, self.runtime, jobs, claimed("a"),
                           gate=self.gate, lock=self.lock)

        self.assertTrue(outcome.ran)
        self.assertTrue(outcome.passed)
        self.assertIsNone(outcome.reason)
        self.assertEqual([call["claim"].job_id for call in self.runtime.run_calls], ["a"])
        self.assertEqual(jobs.complete_calls, [("a", True, None)])
        self.assertEqual(self.lock.states, {"job:a": "terminal"})
        self.assertFalse(self.lock.held)


if __name__ == "__main__":
    unittest.main()
