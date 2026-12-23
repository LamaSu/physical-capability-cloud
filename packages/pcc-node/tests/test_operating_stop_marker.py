"""Host stop and device breaker markers survive a node process restart."""

import os
import subprocess
import sys

import pytest

from pcc_node.operating import devicelock


@pytest.fixture
def marker_directory(tmp_path, monkeypatch):
    monkeypatch.setattr(devicelock, "DEFAULT_DIRECTORY", str(tmp_path))
    return tmp_path


def test_stop_is_clear_until_written_and_writing_twice_is_a_noop(marker_directory):
    assert devicelock.read_stop_state() == "clear"
    devicelock.write_stop()
    assert devicelock.read_stop_state() == "stopped"
    devicelock.write_stop()
    assert devicelock.read_stop_state() == "stopped"


def test_stop_survives_a_fresh_process_and_clears_for_another(tmp_path, monkeypatch):
    monkeypatch.setattr(devicelock, "DEFAULT_DIRECTORY", str(tmp_path / ".pcc-node" / "device-locks"))
    env = dict(os.environ, HOME=str(tmp_path), PYTHONDONTWRITEBYTECODE="1")
    env["PYTHONPATH"] = os.pathsep.join(path for path in sys.path if path)
    script = "from pcc_node.operating.devicelock import read_stop_state; print(read_stop_state())"

    def fresh_state():
        done = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True,
                              env=env, timeout=30, check=True)
        return done.stdout.strip()

    devicelock.write_stop()
    assert fresh_state() == "stopped"
    devicelock.clear_stop()
    assert fresh_state() == "clear"


@pytest.mark.parametrize("kind", ["directory", "symlink"])
def test_nonregular_stop_is_unavailable(marker_directory, kind):
    marker = marker_directory / "stop"
    if kind == "directory":
        marker.mkdir()
    else:
        target = marker_directory / "target"
        target.touch()
        marker.symlink_to(target)
    assert devicelock.read_stop_state() == "unavailable"


def test_breakers_are_per_serial_and_can_be_reset(marker_directory):
    devicelock.write_breaker("s1")
    assert devicelock.breaker_open("s1") is True
    assert devicelock.breaker_open("s2") is False
    devicelock.reset_breaker("s1")
    assert devicelock.breaker_open("s1") is False


def test_record_state_reads_the_most_advanced_state_without_creating_one(marker_directory, monkeypatch):
    monkeypatch.setattr(devicelock, "read_device_identity", lambda *args, **kwargs: "s1")
    lock = devicelock.HostDeviceLock("http://localhost:1234", serial="s1")
    try:
        assert lock.record_state("job") is None
        assert list((marker_directory / "jobs").iterdir()) == []
        lock.reserve("job")
        assert lock.record_state("job") == "reserved"
        lock.mark_start_sent("job")
        assert lock.record_state("job") == "start_sent"
        lock.mark_terminal("job", "ok")
        assert lock.record_state("job") == "terminal"
    finally:
        lock.close()
