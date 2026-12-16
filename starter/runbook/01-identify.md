# Phase 1: identify

**Goal:** know exactly what the device is and how to reach it, from the device itself. Find the facts yourself (class A), then have the human confirm your findings before applying configuration or registering the device.

## 1. Ask the device
Most instruments describe themselves. Try its own API first, then its manual, then the nameplate.
```bash
DEVICE=http://127.0.0.1:8765          # the device's address, WITH its port
curl -sf "$DEVICE/health"; echo
curl -sf "$DEVICE/info";   echo        # make, model, serial, firmware, capabilities
curl -sf "$DEVICE/status"; echo        # idle or busy
```
The endpoints differ by device. Read the manual (`DEVICE_MANUAL.md`, the vendor PDF, or the device's own `/docs`), and use whatever it documents.

**Always write the device address with an explicit port** (`http://host:8080`, not `http://host`). It pins every request to that one host.

## 2. If the device can't say what it is
Use your own model to read the device's description, photo, nameplate or screen. Cross-check the make, model and firmware against the manual or a read-only device probe, and choose `adapterType` from the actual remote interface. State your confidence and any uncertainty. If firmware cannot be read, keep it `null`; never invent a version or substitute a placeholder.

Show the human the make, model, firmware and `adapterType`, with their sources and any unknowns, and ask them to confirm. Do this for facts from the device's API too. Wait for confirmation before applying configuration or registering the device.

## 3. Record what you found
Later phases read it from `.pcc/device.json`. Write only what the device, manual or label told you. **Never invent a serial number or firmware version:** unknown is `null`.
```bash
cat >| .pcc/device.json <<'EOF'
{"make": "Veriswell Instruments", "model": "SIM-PR1", "serial": "SIM-0001",
 "firmware": "1.4.2", "url": "http://127.0.0.1:8765", "protocol": "generic-http", "adapterType": "generic-http",
 "class": "lab_instrument", "sources": ["GET /info", "DEVICE_MANUAL.md"]}
EOF
```
`protocol` is how pcc-node talks to it: `octoprint`, `ipp`, or `generic-http` for anything with its own HTTP API. `adapterType` is the gateway adapter kind: `octoprint`, `modbus`, `opcua`, `sila`, `ipp` or `generic-http`. Choose it from the device's actual interface; never default an unknown kind. `class` is one of `lab_instrument`, `robot`, `printer`, `process_agent` or `other`.

In phase 5, send the confirmed `model`, `firmware` and `adapterType` from this record to `POST /api/setup/register-device`, along with that phase's required fields. Replace the phase 5 example's identity values with these confirmed values, and include `firmware` even when it is `null`. Unreadable firmware stays `null` in the record and request.

**Done when:** make, model, serial and firmware are recorded (or `null`, with the reason), the human has confirmed the findings and `adapterType`, and the device answers at the recorded address.

```bash
bin/pcc-report identify ok "SIM-PR1 plate reader identified from GET /info; reachable at its URL"
```
**Next:** [intake](02-intake.md).
