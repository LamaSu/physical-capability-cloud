"""Operate one device: its loop, run through the run gate, with the gateway stop kept fresh.

``run`` builds one device's operating loop from its binding and runs
:func:`~pcc_node.operating.loop.run_loop` through
:class:`~pcc_node.operating.gate.GatedRuntime`, so every claim and every run start
needs a fresh, clear stop reading (the process stop, the durable host stop and the
gateway's ``emergencyStop``), and a closed device breaker.

A binding names one device::

    {
      "deviceId": "plate-reader-1",
      "serial": "SN-0001",                         # the serial fixed at registration
      "capabilityTypes": {"lab.absorbance": "runPlate"},
      "device": {
        "url": "http://192.168.1.50:8080",
        "status": {"path": "/status", "field": "state", "idle": ["idle"]},
        "stop": {"method": "POST", "path": "/runs/{runId}/stop"},
        "operations": {"runPlate": {...}}         # runtime.OperationBinding
      }
    }

The device stop is required here (``device_stop_undeclared``): an operated device
must have a way to stop a run it has started.

Three daemon threads run beside the loop, and all are joined before ``run`` returns:

- **poll**: from the first claim on, reads the gateway stop about every
  ``OPERATE_POLL_S / 2``, counted from each send, so a reading stays fresh while a
  run is in progress and the loop is not listing. One listing at most is in flight
  at a time, the one ``claim_next`` sends included.
- **watch**: about every ``OPERATE_POLL_S``, cancels the run in progress, by its own
  token, when the stop reading is not exactly ``clear``.
- **heartbeat**: tells the gateway the kernel is alive (never accepting jobs through
  the heartbeat), at most once a minute, and at once after each run result:
  ``error`` after a failed run or while the breaker is open, otherwise ``online``.

An exception in any of them cancels a run in progress, stops the loop and makes
``run`` return 1.
"""

from __future__ import annotations

import threading
import time
from typing import Any, Callable, Dict, List, Optional

from pcc_node.ws_client import PCCGatewayClient

from .devicelock import HostDeviceLock
from .gate import OPERATE_POLL_S, CircuitBreaker, GatedRuntime, StopReader
from .jobport import GatewayJobPort
from .loop import run_loop
from .profile import build_r0_plate_reader_profile
from .runtime import AdapterRuntime, BindingError, DeviceStatus, DeviceStop, OperationBinding, _check_base_url

#: At most one heartbeat a minute, except right after a run result.
HEARTBEAT_S = 60.0


def _text(value: Any) -> bool:
    return isinstance(value, str) and bool(value)


def validate_binding(binding: Any) -> Dict[str, Any]:
    """Return the binding unchanged if one device can be operated from it, or raise BindingError."""
    if not isinstance(binding, dict):
        raise BindingError("binding must be an object")
    device = binding.get("device")
    try:
        if not isinstance(device, dict) or "stop" not in device:
            raise BindingError("no device stop")
        DeviceStop.from_dict(device["stop"])
    except Exception:
        raise BindingError("device_stop_undeclared") from None
    if not _text(binding.get("deviceId")):
        raise BindingError("binding.deviceId must be a non-empty string")
    if not _text(binding.get("serial")):
        raise BindingError("binding.serial must be the device's registered serial")
    operations = device.get("operations")
    if not isinstance(operations, dict) or not operations:
        raise BindingError("device.operations must bind at least one operation")
    types = binding.get("capabilityTypes")
    if not isinstance(types, dict) or not types:
        raise BindingError("binding.capabilityTypes must map at least one capability type to an operation")
    for cap_type, operation in types.items():
        if not _text(cap_type) or not _text(operation):
            raise BindingError("binding.capabilityTypes must map non-empty strings to non-empty strings")
        if operation not in operations:
            raise BindingError(f"binding.capabilityTypes.{cap_type} names no operation in device.operations")
    _check_base_url(device.get("url"))
    status = device.get("status")
    if not isinstance(status, dict):
        raise BindingError("device.status must be an object")
    DeviceStatus.from_dict(status)
    for name, operation in operations.items():
        if not _text(name) or not isinstance(operation, dict):
            raise BindingError("device.operations must map operation names to bindings")
        OperationBinding.from_dict(name, operation)
    return binding


class _OperatingPort(GatewayJobPort):
    """The gateway port, with one stop listing in flight at most and a marker set as a claim begins."""

    def __init__(self, *args: Any, claiming: threading.Event, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._listing = threading.Lock()
        self._claiming = claiming
        self._listings_closed = False

    def refresh_stop(self):
        with self._listing:
            if self._listings_closed:
                status, body = 0, None
                if self._observer is not None:
                    self._observer(status, body, self._clock())
                return status, body
            return super().refresh_stop()

    def claim_next(self, kernel_id: str):
        self._claiming.set()  # before the claim's own listing is sent
        return super().claim_next(kernel_id)

    def close_listings(self) -> None:
        """Send no listing from now on; a listing already in flight ends on its own."""
        self._listings_closed = True


def _heartbeat_wait(wake: threading.Event, seconds: float) -> bool:
    """Wait until the next heartbeat pass, or until woken by a run result or shutdown."""
    woken = wake.wait(seconds)
    wake.clear()
    return woken


def run(
    binding: Any,
    gateway_base: str,
    api_key: str,
    kernel_id: str,
    public_hex: str,
    secret_hex: str,
    stop_event: threading.Event,
    *,
    request: Optional[Callable[..., Any]] = None,
    heartbeat_client: Any = None,
    process_stop: Optional[threading.Event] = None,
    clock: Callable[[], float] = time.monotonic,
    unix_clock: Callable[[], float] = time.time,
    message: Callable[[str], Any] = print,
) -> int:
    """Operate one device until ``stop_event`` is set: 0 on a clean stop, 1 after ``message(error)``."""
    try:
        return _operate(binding, gateway_base, api_key, kernel_id, public_hex, secret_hex, stop_event,
                        request=request, heartbeat_client=heartbeat_client, process_stop=process_stop,
                        clock=clock, unix_clock=unix_clock)
    except Exception as error:
        message(str(error))
        return 1


def _operate(binding, gateway_base, api_key, kernel_id, public_hex, secret_hex, stop_event, *, request,
             heartbeat_client, process_stop, clock, unix_clock) -> int:
    binding = validate_binding(binding)
    device = binding["device"]
    profile = build_r0_plate_reader_profile(kernel_id=kernel_id, device_id=binding["deviceId"])
    inner = AdapterRuntime.from_profile(device, public_hex, secret_hex, clock=clock)
    lock = HostDeviceLock(device["url"], serial=binding["serial"])
    try:
        return _operate_locked(binding, gateway_base, api_key, kernel_id, public_hex, secret_hex, stop_event,
                               profile, inner, lock, request=request, heartbeat_client=heartbeat_client,
                               process_stop=process_stop, clock=clock, unix_clock=unix_clock)
    finally:
        lock.close()


def _operate_locked(binding, gateway_base, api_key, kernel_id, public_hex, secret_hex, stop_event, profile,
                    inner, lock, *, request, heartbeat_client, process_stop, clock, unix_clock) -> int:
    reader = StopReader(process_stop if process_stop is not None else stop_event,
                        local_state=lock.stop_state, clock=clock)
    claiming = threading.Event()
    port_kwargs: Dict[str, Any] = {"observer": reader.observe, "clock": clock, "claiming": claiming}
    if request is not None:
        port_kwargs["request"] = request
    port = _OperatingPort(gateway_base, api_key, kernel_id, binding["capabilityTypes"], public_hex, secret_hex,
                          **port_kwargs)
    reader.refresh_poll = port.refresh_stop
    breaker = CircuitBreaker(binding["serial"])
    client = heartbeat_client if heartbeat_client is not None else PCCGatewayClient(gateway_base, api_key,
                                                                                     kernel_id)

    done = threading.Event()
    wake = threading.Event()
    mutex = threading.Lock()
    results = {"pending": False, "failed": False}
    failures: List[BaseException] = []

    def on_result(result: Any) -> None:
        with mutex:
            results["pending"] = True
            results["failed"] = getattr(result, "ok", None) is not True
        wake.set()

    gated = GatedRuntime(profile, inner, reader, breaker, clock=clock, unix_clock=unix_clock,
                         result_observer=on_result)

    def poll() -> None:
        claiming.wait()
        while not done.is_set():
            sent = clock()
            port.refresh_stop()
            done.wait(max(0.0, sent + OPERATE_POLL_S / 2 - clock()))

    def watch() -> None:
        while not done.wait(OPERATE_POLL_S):
            token = gated.current_run()
            if token is not None and reader.check(poll=False) != "clear":
                gated.cancel_run(token)

    def heartbeat() -> None:
        last: Optional[float] = None
        while not done.is_set():
            with mutex:
                after_result, results["pending"] = results["pending"], False
                failed = results["failed"]
            took = 0.0
            now = clock()
            if after_result or last is None or now - last >= HEARTBEAT_S:
                status = "error" if failed or breaker.is_open() else "online"
                client.send_heartbeat(status, accepting_jobs=False)
                last = now
                took = max(0.0, clock() - now)
            if done.is_set():
                return
            _heartbeat_wait(wake, max(0.0, OPERATE_POLL_S - took))

    def guarded(body: Callable[[], None]) -> Callable[[], None]:
        def target() -> None:
            try:
                body()
            except BaseException as why:
                with mutex:
                    failures.append(why)
                try:
                    gated.cancel()
                except BaseException as also:
                    with mutex:
                        failures.append(also)
                finally:
                    stop_event.set()
        return target

    threads = [threading.Thread(target=guarded(body), name=f"pcc-operate-{name}-{binding['deviceId']}",
                                daemon=True)
               for name, body in (("poll", poll), ("watch", watch), ("heartbeat", heartbeat))]
    loop_error: Optional[BaseException] = None
    try:
        for thread in threads:
            thread.start()
        try:
            run_loop(profile, gated, port, gate=gated, lock=lock, stop_event=stop_event,
                     idle_sleep=OPERATE_POLL_S)
        except Exception as why:
            loop_error = why
    finally:
        done.set()
        claiming.set()
        wake.set()
        port.close_listings()
        for thread in threads:
            if thread.ident is not None:
                thread.join()
    with mutex:
        failure = failures[0] if failures else loop_error
    if isinstance(failure, Exception):
        raise failure
    if failure is not None:
        raise RuntimeError(f"operating thread stopped: {failure!r}")
    return 0
