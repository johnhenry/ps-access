// PlayStation Access Controller profile protocol.
//
// Pure, I/O-free. Works in Node and the browser (operates on Uint8Array / DataView).
// Transcribed and verified against jfedor's web editor (https://www.jfedor.org/ps-access/),
// credited in PROTOCOL.md. No PS5 required.

// Every offset, size and opcode comes from a device descriptor (device-descriptor.mjs). The
// functions take one as their last argument and default to the Access Controller.
import { ACCESS_CONTROLLER } from "./device-descriptor.mjs";

// ---- Access Controller constants, for callers that only deal with that device ----
export const VENDOR_ID = ACCESS_CONTROLLER.vendorId;
export const PRODUCT_ID = ACCESS_CONTROLLER.productId;
export const REPORT_ID_CMD = ACCESS_CONTROLLER.transport.commandReportId; // host -> device command channel
export const REPORT_ID_DATA = ACCESS_CONTROLLER.transport.dataReportId; // device -> host data channel
export const BT_ONLY_REPORT_ID = ACCESS_CONTROLLER.transport.bluetoothOnlyReportId; // absent over USB (profile channel is USB-only)
export const CMD_PAYLOAD_SIZE = ACCESS_CONTROLLER.transport.commandPayloadSize; // bytes after the report id in a 0x60 packet
export const PACKETS_PER_PROFILE = ACCESS_CONTROLLER.transport.packetCount;
export const REMAINING_OFFSET = ACCESS_CONTROLLER.transport.remainingOffset; // "packets left" byte of a 0x61 response
export const PROFILE_SIZE = ACCESS_CONTROLLER.profile.size; // bytes of a single profile blob
export const PROFILE_COUNT = ACCESS_CONTROLLER.profile.count; // on-device profile slots (1..3)
export const CMD_SET_ACTIVE = ACCESS_CONTROLLER.transport.opcodes.setActive;

// ---- CRC-32 (standard zlib/IEEE, port of crc.js) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, length = bytes.length) {
  let c = 0xffffffff;
  for (let n = 0; n < length; n++) c = CRC_TABLE[(c ^ bytes[n]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- Enum tables (from index.html dropdowns) ----
// Button action codes (used for physical buttons and expansion-port-as-button).
export const ACTIONS = {
  0: "nothing", 1: "circle", 2: "cross", 3: "triangle", 4: "square",
  5: "up", 6: "down", 7: "left", 8: "right", 9: "L1", 10: "R1",
  11: "L2", 12: "R2", 13: "L3", 14: "R3", 15: "options", 16: "create",
  17: "PS", 18: "touchpad",
};
// Stick assignment for ports configured as a stick (stored value = code - 100).
export const STICKS = { 1: "left stick", 2: "right stick" };
// Built-in stick orientation.
export const ORIENTATIONS = {
  0: "stick below", 1: "stick on the right", 2: "stick above", 3: "stick on the left",
};
// Stick tuning. The device stores 0 for "firmware default"; these are the values jfedor's
// editor writes as the PS5 "default" preset. Exact value semantics are not publicly
// documented, so the UI exposes these as adjustable/experimental.
export const STICK_DEFAULT_SENSITIVITY = 3;
export const STICK_DEFAULT_DEADZONE = [0x80, 0x80, 0xc4, 0xc4, 0xe1, 0xe1];

export const ACTION_BY_NAME = invert(ACTIONS);
export const STICK_BY_NAME = invert(STICKS);
export const ORIENTATION_BY_NAME = invert(ORIENTATIONS);
function invert(o) {
  const r = {};
  for (const [k, v] of Object.entries(o)) r[v.toLowerCase()] = Number(k);
  return r;
}

// Decode a 956-byte profile blob into an editable object. Keeps the raw bytes so a
// write can preserve fields we don't model (stick sensitivity/deadzone, uuid, etc.).
export function parseProfile(bytes, device = ACCESS_CONTROLLER) {
  const L = device.profile;
  const P = L.ports;
  const u8 = u8of(bytes);
  if (u8.length < L.size) throw new Error(`profile too short: ${u8.length}`);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const sentinel = dv.getUint8(L.sentinel.offset);
  if (sentinel !== L.sentinel.value) {
    throw new Error(`expected byte ${L.sentinel.offset} == 0x${hex2(L.sentinel.value)}, got 0x${sentinel.toString(16)}`);
  }

  let name = "";
  for (let i = 0; i < L.name.maxChars; i++) {
    const c = dv.getUint16(L.name.offset + 2 * i, true);
    if (c === 0) break;
    name += String.fromCharCode(c);
  }

  const toggleBits = dv.getUint16(L.toggles.offset, true);
  const buttons = [];
  for (let b = 0; b < L.buttons.count; b++) {
    const base = L.buttons.offset + b * L.buttons.stride;
    buttons.push({
      map1: dv.getUint8(base + L.buttons.map1),
      map2: dv.getUint8(base + L.buttons.map2),
      toggle: (toggleBits & (1 << (L.toggles.firstButtonBit + b))) !== 0,
    });
  }

  const ports = [];
  for (let p = 0; p < P.count; p++) {
    const base = P.offset + p * P.stride;
    const type = dv.getUint8(base + P.type);
    if (type === P.types.none) {
      ports.push({ kind: "none" });
    } else if (type === P.types.stick) {
      ports.push({
        kind: "stick",
        stick: dv.getUint8(base + P.stick.assignment), // 1=left, 2=right
        orientation: dv.getUint8(base + P.stick.orientation),
        sensitivity: dv.getUint8(base + P.stick.sensitivity), // 0 = firmware default
        deadzone: [...u8.slice(base + P.stick.deadzone, base + P.stick.deadzone + P.stick.deadzoneSize)], // 0 = firmware default
      });
    } else if (type === P.types.analogButton || type === P.types.button) {
      ports.push({
        kind: "button",
        analog: type === P.types.analogButton,
        map1: dv.getUint8(base + P.button.map1),
        map2: dv.getUint8(base + P.button.map2),
        toggle: (toggleBits & (1 << (L.toggles.firstPortBit + p))) !== 0,
      });
    } else {
      throw new Error(`unexpected expansion-port type 0x${type.toString(16)} on port ${p}`);
    }
  }

  const uuid = [...u8.slice(L.uuid.offset, L.uuid.offset + L.uuid.size)]
    .map(hex2)
    .join("");
  const timestamp = Number(dv.getBigInt64(L.timestamp.offset, true));

  return { name, uuid, timestamp, buttons, ports, _raw: u8.slice(0, L.size) };
}

// Build a 956-byte profile blob from an object. Starts from `_raw` when present so
// unmodeled fields (stick sensitivity/deadzone) survive a round trip. Pass a Date.now()
// value as `now` to refresh the timestamp (caller supplies it; the lib stays pure).
export function buildProfile(profile, { now = null, regenerateUuid = false, randomBytes = null } = {}, device = ACCESS_CONTROLLER) {
  const L = device.profile;
  const P = L.ports;
  const out = profile._raw ? u8of(profile._raw).slice(0, L.size) : new Uint8Array(L.size);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[L.sentinel.offset] = L.sentinel.value;

  if (profile.name != null) {
    for (let i = 0; i < L.name.maxChars; i++) {
      dv.setUint16(L.name.offset + 2 * i, i < profile.name.length ? profile.name.charCodeAt(i) : 0, true);
    }
  }

  if (regenerateUuid) {
    const rnd = randomBytes || defaultRandom(L.uuid.size);
    out.set(rnd.slice(0, L.uuid.size), L.uuid.offset);
  }

  let toggleBits = 0;
  const buttons = profile.buttons || [];
  for (let b = 0; b < L.buttons.count; b++) {
    const base = L.buttons.offset + b * L.buttons.stride;
    const btn = buttons[b];
    if (btn) {
      dv.setUint8(base + L.buttons.map1, btn.map1 & 0xff);
      dv.setUint8(base + L.buttons.map2, btn.map2 & 0xff);
      if (btn.toggle) toggleBits |= 1 << (L.toggles.firstButtonBit + b);
    }
  }

  const ports = profile.ports || [];
  for (let p = 0; p < P.count; p++) {
    const base = P.offset + p * P.stride;
    const port = ports[p];
    if (!port) continue;
    if (port.kind === "none") {
      dv.setUint8(base + P.type, P.types.none);
    } else if (port.kind === "stick") {
      dv.setUint8(base + P.type, P.types.stick);
      dv.setUint8(base + P.stick.assignment, port.stick & 0xff);
      dv.setUint8(base + P.stick.orientation, port.orientation & 0xff);
      // Stick tuning. 0 = firmware default. Written explicitly when the model carries them
      // (so edits persist); otherwise the bytes from _raw are kept as-is.
      if (port.sensitivity != null) dv.setUint8(base + P.stick.sensitivity, port.sensitivity & 0xff);
      if (Array.isArray(port.deadzone)) {
        for (let i = 0; i < P.stick.deadzoneSize; i++) dv.setUint8(base + P.stick.deadzone + i, port.deadzone[i] & 0xff);
      }
    } else if (port.kind === "button") {
      dv.setUint8(base + P.type, port.analog ? P.types.analogButton : P.types.button);
      dv.setUint8(base + P.button.map1, port.map1 & 0xff);
      dv.setUint8(base + P.button.map2, port.map2 & 0xff);
      if (port.toggle) toggleBits |= 1 << (L.toggles.firstPortBit + p);
    }
  }

  dv.setUint16(L.toggles.offset, toggleBits, true);
  if (now != null) dv.setBigInt64(L.timestamp.offset, BigInt(now), true);
  return out;
}

// ---- Transport packet builders (platform-agnostic) ----

// 0x60 command requesting profile N (1..3) be streamed back on 0x61.
export function buildReadCommand(profileNumber, device = ACCESS_CONTROLLER) {
  checkProfileNumber(profileNumber, device);
  const buf = new Uint8Array(device.transport.commandPayloadSize);
  buf[0] = device.transport.opcodes.readProfile + (profileNumber - 1);
  return buf;
}

// 0x60 command that switches the controller's *active* profile (1..3) — the same thing the
// device's profile button does. Reverse-engineered by probing the command channel while
// watching input-report byte 39: opcode 0x05 with the 1-based profile number in byte 1.
export function buildSetActiveCommand(profileNumber, device = ACCESS_CONTROLLER) {
  checkProfileNumber(profileNumber, device);
  const buf = new Uint8Array(device.transport.commandPayloadSize);
  buf[0] = device.transport.opcodes.setActive;
  buf[1] = profileNumber;
  return buf;
}

// Reassemble a 956-byte profile from the 18 raw 0x61 responses. Each response is the
// full report (report id at [0]); payload starts at transport.readPayloadOffset.
export function assembleProfile(packets, device = ACCESS_CONTROLLER) {
  const T = device.transport;
  const size = device.profile.size;
  const out = new Uint8Array(size);
  for (let i = 0; i < T.packetCount; i++) {
    const pkt = u8of(packets[i]);
    for (let j = 0; j < T.chunkSize; j++) {
      const idx = i * T.chunkSize + j;
      if (idx < size) out[idx] = pkt[T.readPayloadOffset + j] ?? 0;
    }
  }
  return out;
}

// Build the 18 0x60 write packets for profile N from a 956-byte blob. CRC32 (LE) of the
// whole blob is embedded at offset 6 of the final packet. Returns CMD_PAYLOAD_SIZE buffers
// (no report id prefix — the transport adds 0x60).
export function buildWritePackets(profileNumber, profileBytes, device = ACCESS_CONTROLLER) {
  checkProfileNumber(profileNumber, device);
  const T = device.transport;
  const size = device.profile.size;
  const data = u8of(profileBytes);
  if (data.length < size) throw new Error(`profile too short: ${data.length}`);
  const crc = crc32(data, size);
  const packets = [];
  for (let i = 0; i < T.packetCount; i++) {
    const buf = new Uint8Array(T.commandPayloadSize);
    const dv = new DataView(buf.buffer);
    buf[0] = T.opcodes.writeProfile + profileNumber;
    buf[1] = i;
    for (let j = 0; j < T.chunkSize; j++) {
      const idx = i * T.chunkSize + j;
      if (idx < size) buf[T.writePayloadOffset + j] = data[idx];
    }
    if (i === T.packetCount - 1) dv.setUint32(T.crcOffset, crc, true);
    packets.push(buf);
  }
  return packets;
}

// ---- helpers ----
function hex2(n) {
  return n.toString(16).padStart(2, "0");
}
function checkProfileNumber(n, device) {
  const { count } = device.profile;
  if (!Number.isInteger(n) || n < 1 || n > count) {
    throw new Error(`profile number must be 1..${count}, got ${n}`);
  }
}
function u8of(x) {
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (Array.isArray(x)) return Uint8Array.from(x);
  throw new Error("expected bytes");
}
function defaultRandom(n) {
  const a = new Uint8Array(n);
  if (typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(a);
  return a;
}

// Human-readable summary used by the CLI and (optionally) the UI.
export function describeProfile(p) {
  const lines = [`name: ${JSON.stringify(p.name)}`, `uuid: ${p.uuid}`];
  p.buttons.forEach((b, i) => {
    const m = ACTIONS[b.map1] ?? `?${b.map1}`;
    const m2 = b.map2 ? ` + ${ACTIONS[b.map2] ?? b.map2}` : "";
    lines.push(`  button ${i + 1}: ${m}${m2}${b.toggle ? " [toggle]" : ""}`);
  });
  p.ports.forEach((pt, i) => {
    let desc;
    if (pt.kind === "none") desc = "—";
    else if (pt.kind === "stick") {
      const tuned = pt.sensitivity || (pt.deadzone || []).some((x) => x);
      desc = `${STICKS[pt.stick] ?? "?"} (${ORIENTATIONS[pt.orientation] ?? "?"})` +
        (tuned ? ` [sens=${pt.sensitivity}, deadzone=${(pt.deadzone || []).map((x) => x.toString(16)).join(" ")}]` : "");
    }
    else desc = `${ACTIONS[pt.map1] ?? "?"}${pt.map2 ? " + " + (ACTIONS[pt.map2] ?? pt.map2) : ""}${pt.analog ? " [analog]" : ""}${pt.toggle ? " [toggle]" : ""}`;
    lines.push(`  port ${i}${i === 0 ? " (built-in stick)" : ""}: ${desc}`);
  });
  return lines.join("\n");
}
