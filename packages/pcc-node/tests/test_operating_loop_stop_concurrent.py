"""Each concurrent loop owns its stop; completed device jobs are never replayed."""

from __future__ import annotations

import hashlib
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from pcc_node.operating.devicelock import HostDeviceLock
from pcc_node.operating.loop import RuntimeResult, run_loop
from pcc_node.operating.profile import build_r0_plate_reader_profile

from tests.operating_identity import IdentityServer
from tests.test_operating_loop import LiveLease, claimed, valid_params, FakeJobPort, SharedDevice


class OpenGate:
    def allows_jobs(self):
        return True


class GatedRuntime:
    """Count physical starts, keeping each run open until the test releases it."""

    def __init__(self, device):
        self.device = device
        self.run_calls = []
        self.started = threading.Event()
        self.release = threading.Event()

    def is_idle(self):
        return True

    def run(self, operation, params, *, claim):
        with self.device.mutex:
            self.device.active += 1
            self.device.runs += 1
            self.device.max_active = max(self.device.max_active, self.device.active)
            self.run_calls.append(claim.job_id)
        self.started.set()
        try:
            if not self.release.wait(timeout=10):
                raise AssertionError("test did not release the device run")
            return RuntimeResult(ok=True, evidence={"x": 1})
        finally:
            with self.device.mutex:
                self.device.active -= 1


class OperatingLoopStopConcurrentTests(unittest.TestCase):
    def setUp(self):
        self.profile = build_r0_plate_reader_profile()
        self.gate = OpenGate()
        self.device = SharedDevice()
        self.thread_errors = {}
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.lock_dir = os.path.join(self.tmp.name, "device-locks")
        self.identity = IdentityServer("PR-0001")
        self.addCleanup(self.identity.close)

    def _lock(self):
        lock = HostDeviceLock(self.identity.url, serial="PR-0001", directory=self.lock_dir)
        self.addCleanup(lock.close)
        return lock

    def _port(self, stop, *claims):
        return FakeJobPort(
            params_by_job={job.job_id: valid_params() for job in claims},
            claim_queue=claims,
            stop_event=stop,
        )

    def _start_loop(self, runtime, jobs, lock, stop):
        errors = []

        def run():
            try:
                run_loop(self.profile, runtime, jobs, gate=self.gate, lock=lock,
                         stop_event=stop, idle_sleep=0.01)
            except BaseException as error:
                errors.append(error)

        thread = threading.Thread(target=run)
        self.thread_errors[thread] = errors
        thread.start()
        self.addCleanup(self._stop_loop, thread, runtime, stop)
        return thread

    def _join_loop(self, thread):
        thread.join(timeout=10)
        self.assertFalse(thread.is_alive(), "operating loop did not stop")
        self.assertEqual(self.thread_errors[thread], [])

    def _stop_loop(self, thread, runtime, stop):
        stop.set()
        runtime.release.set()
        self._join_loop(thread)

    def _observe_idle_wait(self, stop):
        entered_wait = threading.Event()
        original_wait = stop.wait

        def wait(timeout=None):
            entered_wait.set()
            return original_wait(timeout)

        patcher = mock.patch.object(stop, "wait", side_effect=wait)
        patcher.start()
        self.addCleanup(patcher.stop)
        return entered_wait

    def _assert_no_record(self, job_id):
        base = hashlib.sha256(("job:" + job_id).encode("utf-8")).hexdigest()
        self.assertEqual(list(Path(self.lock_dir, "jobs").glob(base + ".*")), [])

    def test_stopping_one_loop_does_not_cancel_the_other_loops_run(self):
        lock_a, lock_b = self._lock(), self._lock()
        stop_a, stop_b = threading.Event(), threading.Event()
        runtime_a, runtime_b = GatedRuntime(self.device), GatedRuntime(self.device)
        lease_a = LiveLease()
        jobs_a = self._port(stop_a, claimed("a", lease=lease_a))
        jobs_b = self._port(stop_b, claimed("b"))
        waiting_b = self._observe_idle_wait(stop_b)

        thread_a = self._start_loop(runtime_a, jobs_a, lock_a, stop_a)
        self.assertTrue(runtime_a.started.wait(timeout=10))
        thread_b = self._start_loop(runtime_b, jobs_b, lock_b, stop_b)
        self.assertTrue(waiting_b.wait(timeout=10))
        stop_b.set()
        self._join_loop(thread_b)

        self.assertEqual(runtime_b.run_calls, [])
        self.assertEqual(jobs_b.claim_calls, [])
        self.assertEqual(jobs_b.report_calls, [])
        self.assertEqual(jobs_b.complete_calls, [])
        self._assert_no_record("b")
        self.assertEqual(runtime_a.run_calls, ["a"])
        self.assertEqual((self.device.active, self.device.runs), (1, 1))
        self.assertTrue(thread_a.is_alive())
        self.assertFalse(stop_a.is_set())
        self.assertTrue(lease_a.alive())
        self.assertFalse(lock_b.acquire(), "A must retain the device hold")
        self.assertEqual(jobs_a.report_calls, [])
        self.assertEqual(jobs_a.complete_calls, [])

        runtime_a.release.set()
        self._join_loop(thread_a)

        self.assertEqual(jobs_a.report_calls, [("a", {"x": 1})])
        self.assertEqual(jobs_a.complete_calls, [("a", True, None)])
        self.assertEqual(lock_a.reserve("job:a"), "terminal")
        self.assertEqual((self.device.max_active, self.device.runs, self.device.active), (1, 1, 0))

    def test_a_stop_set_mid_run_lets_that_run_finish_and_claims_nothing_more(self):
        lock_a, lock_b = self._lock(), self._lock()
        stop_a = threading.Event()
        runtime_a = GatedRuntime(self.device)
        jobs_a = self._port(stop_a, claimed("a1"), claimed("a2"))

        thread_a = self._start_loop(runtime_a, jobs_a, lock_a, stop_a)
        self.assertTrue(runtime_a.started.wait(timeout=10))
        stop_a.set()
        runtime_a.release.set()
        self._join_loop(thread_a)

        self.assertEqual(jobs_a.report_calls, [("a1", {"x": 1})])
        self.assertEqual(jobs_a.complete_calls, [("a1", True, None)])
        self.assertEqual(lock_a.reserve("job:a1"), "terminal")
        self.assertEqual(len(jobs_a.claim_calls), 1)
        self._assert_no_record("a2")
        self.assertEqual(runtime_a.run_calls, ["a1"])
        self.assertEqual(self.device.runs, 1)

        stop_b = threading.Event()
        runtime_b = GatedRuntime(self.device)
        jobs_b = self._port(stop_b, claimed("b"))
        thread_b = self._start_loop(runtime_b, jobs_b, lock_b, stop_b)
        self.assertTrue(runtime_b.started.wait(timeout=10))
        runtime_b.release.set()
        self._join_loop(thread_b)

        self.assertEqual(runtime_b.run_calls, ["b"])
        self.assertEqual(jobs_b.report_calls, [("b", {"x": 1})])
        self.assertEqual(jobs_b.complete_calls, [("b", True, None)])
        self.assertEqual(lock_b.reserve("job:b"), "terminal")
        self.assertEqual(lock_b.reserve("job:a1"), "terminal")
        self._assert_no_record("a2")
        self.assertEqual(runtime_a.run_calls, ["a1"])
        self.assertEqual((self.device.max_active, self.device.runs, self.device.active), (1, 2, 0))

    def test_restart_after_both_loops_stop_never_reruns_an_earlier_job(self):
        lock_a, lock_b = self._lock(), self._lock()
        stop_a, stop_b = threading.Event(), threading.Event()
        runtime_a, runtime_b = GatedRuntime(self.device), GatedRuntime(self.device)
        jobs_a = self._port(stop_a, claimed("a"))
        jobs_b = self._port(stop_b, claimed("b"))
        waiting_b = self._observe_idle_wait(stop_b)

        thread_a = self._start_loop(runtime_a, jobs_a, lock_a, stop_a)
        self.assertTrue(runtime_a.started.wait(timeout=10))
        thread_b = self._start_loop(runtime_b, jobs_b, lock_b, stop_b)
        self.assertTrue(waiting_b.wait(timeout=10))
        self.assertEqual(jobs_b.claim_calls, [])
        stop_a.set()
        runtime_a.release.set()
        self._join_loop(thread_a)

        self.assertTrue(runtime_b.started.wait(timeout=10))
        self.assertFalse(stop_b.is_set())
        stop_b.set()
        runtime_b.release.set()
        self._join_loop(thread_b)
        self.assertEqual(jobs_a.complete_calls, [("a", True, None)])
        self.assertEqual(jobs_b.complete_calls, [("b", True, None)])
        self.assertEqual(lock_a.reserve("job:a"), "terminal")
        self.assertEqual(lock_b.reserve("job:b"), "terminal")
        self.assertEqual(runtime_a.run_calls, ["a"])
        self.assertEqual(runtime_b.run_calls, ["b"])
        self.assertEqual((len(jobs_a.claim_calls), len(jobs_b.claim_calls)), (1, 1))

        restart_lock_a, restart_lock_b = self._lock(), self._lock()
        restart_stop_a, restart_stop_b = threading.Event(), threading.Event()
        restart_runtime_a = GatedRuntime(self.device)
        restart_runtime_b = GatedRuntime(self.device)
        restart_jobs_a = self._port(restart_stop_a, claimed("a", token="t2"), claimed("c"))
        restart_jobs_b = self._port(restart_stop_b, claimed("b", token="t3"))
        restart_waiting_b = self._observe_idle_wait(restart_stop_b)

        restart_thread_a = self._start_loop(
            restart_runtime_a, restart_jobs_a, restart_lock_a, restart_stop_a
        )
        self.assertTrue(restart_runtime_a.started.wait(timeout=10))
        self.assertEqual(restart_runtime_a.run_calls, ["c"])
        restart_thread_b = self._start_loop(
            restart_runtime_b, restart_jobs_b, restart_lock_b, restart_stop_b
        )
        self.assertTrue(restart_waiting_b.wait(timeout=10))
        self.assertEqual(restart_jobs_b.claim_calls, [])
        restart_stop_a.set()
        restart_runtime_a.release.set()
        self._join_loop(restart_thread_a)
        self._join_loop(restart_thread_b)

        self.assertCountEqual(
            restart_jobs_a.complete_calls + restart_jobs_b.complete_calls,
            [("a", False, "job_already_run"), ("b", False, "job_already_run"), ("c", True, None)],
        )
        self.assertEqual(restart_jobs_a.report_calls, [("c", {"x": 1})])
        self.assertEqual(restart_jobs_b.report_calls, [])
        self.assertEqual(restart_runtime_b.run_calls, [])
        self.assertCountEqual(
            runtime_a.run_calls + runtime_b.run_calls
            + restart_runtime_a.run_calls + restart_runtime_b.run_calls,
            ["a", "b", "c"],
        )
        for job_id in ("a", "b", "c"):
            self.assertEqual(restart_lock_a.reserve("job:" + job_id), "terminal")
        self.assertEqual((self.device.max_active, self.device.runs, self.device.active), (1, 3, 0))

    def test_one_loop_stopped_while_waiting_for_the_hold_claims_nothing(self):
        lock_a, lock_b = self._lock(), self._lock()
        stop_a, stop_b = threading.Event(), threading.Event()
        runtime_a, runtime_b = GatedRuntime(self.device), GatedRuntime(self.device)
        jobs_a = self._port(stop_a, claimed("a"))
        jobs_b = self._port(stop_b, claimed("b"))
        waiting_b = self._observe_idle_wait(stop_b)

        thread_a = self._start_loop(runtime_a, jobs_a, lock_a, stop_a)
        self.assertTrue(runtime_a.started.wait(timeout=10))
        thread_b = self._start_loop(runtime_b, jobs_b, lock_b, stop_b)
        self.assertTrue(waiting_b.wait(timeout=10))
        self.assertEqual(jobs_b.claim_calls, [])
        stop_b.set()
        self._join_loop(thread_b)

        self.assertEqual(jobs_b.claim_calls, [])
        self.assertEqual(jobs_b.report_calls, [])
        self.assertEqual(jobs_b.complete_calls, [])
        self.assertEqual(runtime_b.run_calls, [])
        self._assert_no_record("b")
        self.assertEqual(self.device.active, 1)
        self.assertTrue(thread_a.is_alive())

        runtime_a.release.set()
        self._join_loop(thread_a)

        self.assertEqual(jobs_a.report_calls, [("a", {"x": 1})])
        self.assertEqual(jobs_a.complete_calls, [("a", True, None)])
        self.assertEqual(lock_a.reserve("job:a"), "terminal")
        self.assertEqual(runtime_a.run_calls, ["a"])
        self._assert_no_record("b")
        self.assertEqual((self.device.max_active, self.device.runs, self.device.active), (1, 1, 0))
