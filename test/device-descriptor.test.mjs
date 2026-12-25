// The codec, the render's decoder and the PC bridge read their layout from
// web/device-descriptor.mjs. Two things to hold:
//   1. For the current controller nothing changed: golden/access-controller.json was captured
//      from the code before the descriptor existed, and every byte still matches.
//   2. The descriptor is really what they read: a made-up device with every field moved
//      round-trips through the same functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as P from '../web/access-protocol.mjs';
import { ACCESS_CONTROLLER, buttonBytes } from '../web/device-descriptor.mjs';
import { decodePhysical, PHYS_NAMES } from '../web/controller-render.mjs';
import { decodeInput, PHYS_BUTTONS } from '../web/bridge-core.mjs';
import { readProfileRaw, writeProfileRaw, setActiveProfile } from '../web/hid-web.mjs';

const golden = JSON.parse(readFileSync(new URL('./golden/access-controller.json', import.meta.url), 'utf8'));
const hex = (b) => Buffer.from(b).toString('hex');
const bytes = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
const strip = (p) => JSON.parse(JSON.stringify(p, (k, v) => (k === '_raw' ? undefined : v)));

test('golden: ids, sizes and one-packet commands', () => {
  for (const [k, v] of Object.entries(golden.constants)) assert.equal(P[k], v, k);
  assert.deepEqual([1, 2, 3].map((n) => hex(P.buildReadCommand(n))), golden.readCommands);
  assert.deepEqual([1, 2, 3].map((n) => hex(P.buildSetActiveCommand(n))), golden.setActiveCommands);
  assert.equal(PHYS_BUTTONS, 10);
  assert.equal(PHYS_NAMES.length, 10);
  assert.deepEqual([...buttonBytes()], [15, 16]);
});

test('golden: decode, rebuild and packetize a profile byte for byte', () => {
  assert.equal(golden.profiles.length, 3);
  for (const g of golden.profiles) {
    const raw = bytes(g.raw);
    const decoded = P.parseProfile(raw);
    assert.deepEqual(strip(decoded), g.decoded);
    assert.equal(hex(P.buildProfile(decoded)), g.rebuilt);
    const randomBytes = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    assert.equal(hex(P.buildProfile({ ...g.edited, _raw: raw }, { now: golden.now, regenerateUuid: true, randomBytes })), g.editedBytes);
    assert.equal(hex(P.buildProfile(g.edited, { now: golden.now })), g.fromScratch);
    assert.equal(P.crc32(raw), g.crc32);
    assert.deepEqual([1, 2, 3].map((n) => P.buildWritePackets(n, raw).map(hex)), g.writePackets);
  }
});

test('golden: decode input reports, for the render and for the bridge', () => {
  assert.ok(golden.reports.length > 20);
  for (const g of golden.reports) {
    const d = bytes(g.data);
    const phys = decodePhysical(d);
    assert.deepEqual({ buttons: [...phys.buttons], axes: phys.axes, profile: phys.profile }, { buttons: g.buttons, axes: g.axes, profile: g.profile }, g.data);
    const inp = decodeInput(d);
    assert.deepEqual(Object.keys(inp), ['buttons', 'axes']);
    assert.deepEqual({ buttons: [...inp.buttons], axes: inp.axes }, g.bridge, g.data);
    assert.deepEqual(decodeInput(d, 0.5).axes, g.bridgeDeadzone05, g.data);
  }
});

test('golden: what goes over the wire through the WebHID transport', async () => {
  const g = golden.profiles[0];
  const sent = [];
  const queue = [];
  const device = {
    async sendFeatureReport(id, data) { sent.push([id, hex(data)]); },
    async receiveFeatureReport(id) { assert.equal(id, 0x61); return new DataView(queue.shift().buffer); },
  };
  writeStatus(queue, [2, 1, 0, 9]);
  await writeProfileRaw(device, 2, bytes(g.raw));
  assert.deepEqual(sent, g.writePackets[1].map((p) => [0x60, p]));
  assert.equal(queue.length, 1, 'draining stops at the first response with nothing remaining');

  sent.length = queue.length = 0;
  const raw = bytes(g.raw);
  for (let i = 0; i < 18; i++) { const r = new Uint8Array(64); r[0] = 0x61; r.set(raw.subarray(i * 56, i * 56 + 56), 4); queue.push(r); }
  assert.equal(hex(await readProfileRaw(device, 3)), g.raw);
  assert.deepEqual(sent, [[0x60, golden.readCommands[2]]]);

  sent.length = 0;
  await setActiveProfile(device, 1);
  assert.deepEqual(sent, [[0x60, golden.setActiveCommands[0]]]);
});
function writeStatus(queue, remaining) {
  for (const r of remaining) queue.push(Uint8Array.from([0x61, 0, r, 0]));
}

// A device that does not exist, with every offset, count and code different from the real one.
const OTHER = {
  id: 'other', name: 'Other', vendorId: 1, productId: 2,
  transport: {
    commandReportId: 0x70, dataReportId: 0x71, bluetoothOnlyReportId: 98, commandPayloadSize: 40,
    packetCount: 11, chunkSize: 30, readPayloadOffset: 6, remainingOffset: 3, writePayloadOffset: 5, crcOffset: 33,
    opcodes: { readProfile: 0x20, writeProfile: 0x30, setActive: 0x07 },
  },
  input: {
    reportId: 2, size: 12, stick: { x: 3, y: 4, center: 100, range: 100, deadzone: 0.25 },
    buttons: [{ byte: 7, mask: 0x80 }, { byte: 8, mask: 0x10 }, { byte: 9, mask: 0x04 }], activeProfile: 11,
  },
  profile: {
    size: 322, count: 5, sentinel: { offset: 1, value: 0x07 }, name: { offset: 10, maxChars: 12 }, uuid: { offset: 40, size: 8 },
    buttons: { offset: 60, count: 3, stride: 7, map1: 2, map2: 4 }, toggles: { offset: 90, firstButtonBit: 4, firstPortBit: 8 },
    ports: {
      offset: 100, count: 2, stride: 30, type: 3, types: { none: 9, stick: 8, analogButton: 7, button: 6 },
      stick: { assignment: 10, orientation: 11, sensitivity: 12, deadzone: 20, deadzoneSize: 4 }, button: { map1: 14, map2: 15 },
    },
    timestamp: { offset: 200 },
  },
};

test('the codec follows the descriptor it is given', () => {
  const model = {
    name: 'Other pad!', uuid: '0102030405060708', timestamp: 1234,
    buttons: [{ map1: 1, map2: 2, toggle: true }, { map1: 3, map2: 4, toggle: false }, { map1: 5, map2: 6, toggle: true }],
    ports: [{ kind: 'stick', stick: 2, orientation: 3, sensitivity: 4, deadzone: [5, 6, 7, 8] }, { kind: 'button', analog: true, map1: 9, map2: 10, toggle: true }],
  };
  const raw = P.buildProfile(model, { now: 1234, regenerateUuid: true, randomBytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) }, OTHER);
  assert.equal(raw.length, 322);
  const at = { 1: 7, 10: 0x4f, 40: 1, 62: 1, 64: 2, 69: 3, 71: 4, 90: 0x50, 91: 0x02, 103: 8, 110: 2, 111: 3, 112: 4, 120: 5, 123: 8, 133: 7, 144: 9, 145: 10 };
  for (const [o, v] of Object.entries(at)) assert.equal(raw[o], v, `byte ${o}`);
  assert.deepEqual(strip(P.parseProfile(raw, OTHER)), model);
  assert.throws(() => P.parseProfile(new Uint8Array(322), OTHER), /byte 1 == 0x07, got 0x0/);
  assert.throws(() => P.parseProfile(new Uint8Array(321), OTHER), /too short/);

  const packets = P.buildWritePackets(5, raw, OTHER);
  assert.equal(packets.length, 11);
  assert.deepEqual([packets[3].length, packets[3][0], packets[3][1]], [40, 0x35, 3]);
  assert.equal(new DataView(packets[10].buffer).getUint32(33, true), P.crc32(raw));
  const responses = packets.map((_, i) => { const r = new Uint8Array(40); r.set(raw.subarray(i * 30, i * 30 + 30), 6); return r; });
  assert.equal(hex(P.assembleProfile(responses, OTHER)), hex(raw));
  assert.deepEqual([...P.buildReadCommand(4, OTHER).subarray(0, 2)], [0x23, 0]);
  assert.deepEqual([...P.buildSetActiveCommand(4, OTHER).subarray(0, 2)], [7, 4]);
  assert.throws(() => P.buildReadCommand(6, OTHER), /1\.\.5/);
  assert.throws(() => P.buildReadCommand(4), /1\.\.3/);
});

test('the render and the bridge follow the descriptor they are given', () => {
  const d = new Uint8Array(12); d[3] = 150; d[4] = 80; d[7] = 0x80; d[9] = 0x04; d[11] = 5;
  const phys = decodePhysical(d, OTHER);
  assert.deepEqual([[...phys.buttons], phys.axes, phys.profile], [[0, 2], [0.5, 0], 5]);
  const inp = decodeInput(d, undefined, OTHER);
  assert.deepEqual([[...inp.buttons], inp.axes], [[0, 2], [0.5, 0]]);
  assert.deepEqual(decodeInput(d, 0.1, OTHER).axes, [0.5, -0.2]);
  assert.deepEqual([...buttonBytes(OTHER)], [7, 8, 9]);
});

test('the shared descriptor cannot be edited by accident', () => {
  assert.throws(() => { ACCESS_CONTROLLER.profile.ports.stick.deadzone = 0; }, TypeError);
});
