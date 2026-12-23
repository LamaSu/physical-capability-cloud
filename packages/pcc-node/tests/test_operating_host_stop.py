"""The durable host stop gates every loop using its directory, without sockets."""

import os
import stat
import threading

import pytest

from pcc_node.operating import devicelock
from pcc_node.operating.devicelock import DeviceLockError, HostDeviceLock, clear_stop, write_stop
from pcc_node.operating.loop import RuntimeResult, run_loop, run_once
from pcc_node.operating.profile import build_r0_plate_reader_profile
from tests.test_operating_loop import FakeGate, FakeJobPort, FakeLock, FakeRuntime, claimed, valid_params


@pytest.fixture
def make_lock(monkeypatch):
    identities = {}
    locks = []
    monkeypatch.setattr(devicelock, "read_device_identity", lambda url, **kwargs: identities[url])

    def make(directory, *, serial="PR-0001", lock_type=HostDeviceLock):
        url = "http://%s.local:8765" % serial.lower()
        identities[url] = serial
        lock = lock_type(url, serial=serial, directory=str(directory))
        locks.append(lock)
        return lock

    yield make
    for lock in locks:
        lock.close()


def _runtime():
    return FakeRuntime(result=RuntimeResult(ok=True, evidence={"readings": {"A1": 0.1}}))


class _OneJobPort(FakeJobPort):
    def complete(self, job, *, passed, reason):
        ack = super().complete(job, passed=passed, reason=reason)
        self.stop_event.set()
        return ack


def _assert_waits_without_claiming(monkeypatch, lock, runtime=None):
    stop = threading.Event()
    waits = []

    def wait(delay):
        waits.append(delay)
        if len(waits) == 3:
            stop.set()
        return stop.is_set()

    monkeypatch.setattr(stop, "wait", wait)
    runtime = runtime or _runtime()
    jobs = FakeJobPort(params_by_job={"a": valid_params()}, claim_queue=[claimed("a")])
    run_loop(build_r0_plate_reader_profile(), runtime, jobs, gate=FakeGate(True), lock=lock,
             stop_event=stop, idle_sleep=0.25)
    assert waits == [0.25, 0.25, 0.25]
    assert jobs.claim_calls == []
    assert runtime.run_calls == []


def _run_one(lock, *, job_id="a", runtime=None):
    stop = threading.Event()
    runtime = runtime or _runtime()
    jobs = _OneJobPort(params_by_job={job_id: valid_params()}, claim_queue=[claimed(job_id)],
                       stop_event=stop)
    run_loop(build_r0_plate_reader_profile(), runtime, jobs, gate=FakeGate(True), lock=lock,
             stop_event=stop, idle_sleep=0)
    assert len(jobs.claim_calls) == 1
    assert len(runtime.run_calls) == 1
    assert jobs.complete_calls == [(job_id, True, None)]
    return jobs


def test_a_host_stop_survives_a_restart_until_explicitly_cleared(tmp_path, monkeypatch, make_lock):
    directory = tmp_path / "locks"
    write_stop(directory)
    lock = make_lock(directory)
    assert lock.stop_state() == "stopped"
    runtime = _runtime()
    _assert_waits_without_claiming(monkeypatch, lock, runtime)

    clear_stop(directory)
    assert lock.stop_state() == "clear"
    _run_one(lock, runtime=runtime)


def test_a_stop_in_another_directory_does_not_stop_this_lock(tmp_path, make_lock):
    write_stop(tmp_path / "stopped")
    lock = make_lock(tmp_path / "clear")
    assert lock.stop_state() == "clear"
    _run_one(lock)


def test_a_clear_stop_read_creates_nothing(tmp_path, make_lock):
    directory = tmp_path / "locks"
    lock = make_lock(directory)
    before = sorted(directory.iterdir())
    assert lock.stop_state() == "clear"
    assert sorted(directory.iterdir()) == before


@pytest.mark.parametrize("kind", ["directory", "symlink"])
def test_an_untrusted_stop_is_refused_and_prevents_claiming(tmp_path, monkeypatch, make_lock, kind):
    directory = tmp_path / "locks"
    lock = make_lock(directory)
    marker = directory / "stop"
    if kind == "directory":
        marker.mkdir()
    else:
        marker.symlink_to(tmp_path / "missing")
    with pytest.raises(DeviceLockError):
        write_stop(directory)
    with pytest.raises(DeviceLockError):
        clear_stop(directory)
    assert marker.is_dir() if kind == "directory" else marker.is_symlink()
    assert lock.stop_state() == "unavailable"
    _assert_waits_without_claiming(monkeypatch, lock)


def test_a_stop_during_parameter_resolution_leaves_no_run_record(tmp_path, make_lock):
    directory = tmp_path / "locks"
    lock = make_lock(directory)

    class StopDuringResolution(FakeJobPort):
        def resolve_params(self, job):
            write_stop(directory)
            return super().resolve_params(job)

    jobs = StopDuringResolution(params_by_job={"a": valid_params()})
    runtime = _runtime()
    outcome = run_once(build_r0_plate_reader_profile(), runtime, jobs, claimed("a"),
                       gate=FakeGate(True), lock=lock)
    assert outcome.reason == "host_stopped"
    assert not outcome.ran
    assert runtime.run_calls == []
    assert jobs.complete_calls == [("a", False, "host_stopped")]
    assert list((directory / "jobs").iterdir()) == []


def test_a_stop_during_the_start_record_closes_the_record_without_running(tmp_path, make_lock):
    directory = tmp_path / "locks"

    class StopDuringStartRecord(HostDeviceLock):
        def mark_start_sent(self, key):
            super().mark_start_sent(key)
            write_stop(directory)

    lock = make_lock(directory, lock_type=StopDuringStartRecord)
    runtime = _runtime()
    jobs = FakeJobPort(params_by_job={"a": valid_params()})
    outcome = run_once(build_r0_plate_reader_profile(), runtime, jobs, claimed("a"),
                       gate=FakeGate(True), lock=lock)
    assert outcome.reason == "host_stopped"
    assert not outcome.ran
    assert runtime.run_calls == []
    assert jobs.complete_calls == [("a", False, "host_stopped")]
    terminals = list((directory / "jobs").glob("*.terminal"))
    assert len(terminals) == 1
    assert terminals[0].read_text() == "host_stopped"
    assert lock.reserve("job:a") == "terminal"


@pytest.mark.parametrize("state", ["raises", True, "missing", False, None, "stopped", "unavailable"])
def test_an_unreadable_or_nonclear_stop_fails_closed(monkeypatch, state):
    lock = FakeLock()
    if state == "missing":
        class LockWithoutStop:
            acquire = lock.acquire
            release = lock.release
            reserve = lock.reserve
            mark_start_sent = lock.mark_start_sent
            mark_terminal = lock.mark_terminal

        lock = LockWithoutStop()
    else:
        def stop_state():
            if state == "raises":
                raise OSError("host stop unreadable")
            return state

        monkeypatch.setattr(lock, "stop_state", stop_state)
    jobs = FakeJobPort(params_by_job={"a": valid_params()})
    runtime = _runtime()
    outcome = run_once(build_r0_plate_reader_profile(), runtime, jobs, claimed("a"),
                       gate=FakeGate(True), lock=lock)
    assert outcome.reason == "host_stopped"
    assert not outcome.ran
    assert runtime.run_calls == []
    assert jobs.complete_calls == [("a", False, "host_stopped")]
    _assert_waits_without_claiming(monkeypatch, lock, runtime)


def test_one_stop_covers_two_devices_and_clearing_allows_both(tmp_path, monkeypatch, make_lock):
    directory = tmp_path / "locks"
    first = make_lock(directory, serial="PR-0001")
    second = make_lock(directory, serial="PR-0002")
    write_stop(directory)
    for lock in (first, second):
        assert lock.stop_state() == "stopped"
        _assert_waits_without_claiming(monkeypatch, lock)
    clear_stop(directory)
    _run_one(first, job_id="a")
    _run_one(second, job_id="b")


def test_the_default_stop_is_private_durable_idempotent_and_clearable(tmp_path, monkeypatch):
    directory = tmp_path / "new-parent" / "locks"
    monkeypatch.setattr(devicelock, "DEFAULT_DIRECTORY", str(directory))
    synced = []
    real_fsync = os.fsync

    def fsync(fd):
        synced.append("directory" if stat.S_ISDIR(os.fstat(fd).st_mode) else "file")
        real_fsync(fd)

    monkeypatch.setattr(devicelock.os, "fsync", fsync)
    write_stop()
    marker = directory / "stop"
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    assert stat.S_IMODE(marker.stat().st_mode) == 0o600
    assert synced == ["file", "directory"]
    marker.write_text("operator stop")
    write_stop()
    assert marker.read_text() == "operator stop"
    synced.clear()
    clear_stop()
    assert not marker.exists()
    assert synced == ["directory"]
    clear_stop()
    assert list(directory.iterdir()) == []


@pytest.mark.parametrize("operation", [write_stop, clear_stop])
@pytest.mark.parametrize("kind", ["permissions", "symlink"])
def test_stop_operations_use_the_private_directory_checks(tmp_path, operation, kind):
    directory = tmp_path / "locks"
    if kind == "permissions":
        directory.mkdir(mode=0o755)
        directory.chmod(0o755)
    else:
        target = tmp_path / "target"
        target.mkdir(mode=0o700)
        directory.symlink_to(target, target_is_directory=True)
    with pytest.raises(DeviceLockError):
        operation(directory)


def test_another_users_stop_cannot_be_accepted_or_cleared(tmp_path, monkeypatch, make_lock):
    directory = tmp_path / "locks"
    lock = make_lock(directory)
    write_stop(directory)
    real_lstat = os.lstat

    def foreign_marker(path, *args, **kwargs):
        info = real_lstat(path, *args, **kwargs)
        if path == "stop":
            fields = list(info)
            fields[4] = os.geteuid() + 1
            return os.stat_result(fields)
        return info

    monkeypatch.setattr(devicelock.os, "lstat", foreign_marker)
    with pytest.raises(DeviceLockError):
        write_stop(directory)
    with pytest.raises(DeviceLockError):
        clear_stop(directory)
    assert lock.stop_state() == "unavailable"
    assert (directory / "stop").is_file()


def test_stop_state_uses_the_locks_open_directory(tmp_path, make_lock):
    directory = tmp_path / "locks"
    lock = make_lock(directory)
    moved = tmp_path / "moved"
    directory.rename(moved)
    write_stop(directory)
    assert lock.stop_state() == "clear"
    write_stop(moved)
    assert lock.stop_state() == "stopped"


def test_a_closed_lock_or_failed_stop_read_is_unavailable(tmp_path, monkeypatch, make_lock):
    lock = make_lock(tmp_path / "locks")

    def unreadable(*args, **kwargs):
        raise OSError("directory unreadable")

    with monkeypatch.context() as patch:
        patch.setattr(devicelock.os, "lstat", unreadable)
        assert lock.stop_state() == "unavailable"
    lock.close()
    assert lock.stop_state() == "unavailable"
