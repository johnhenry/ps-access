// Device descriptors: everything about a controller that is a number on the wire. Pure data, no
// I/O and no imports, shared by the CLI and the browser.
//
// The codec (access-protocol.mjs), the render's input decoder (controller-render.mjs) and the
// PC bridge (bridge-core.mjs) read their offsets from here. A second controller, or a firmware
// revision that moves a field, should need a new descriptor rather than new code. The values are
// documented in PROTOCOL.md, and test/golden/ pins the bytes they produce.

const freeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === "object") freeze(v);
  return Object.freeze(o);
};

export const ACCESS_CONTROLLER = freeze({
  id: "access-controller",
  name: "PlayStation Access Controller",
  vendorId: 0x054c, // Sony
  productId: 0x0e5f, // Access Controller

  // Feature reports that carry the profiles (USB only).
  transport: {
    commandReportId: 0x60, // host -> device
    dataReportId: 0x61, // device -> host
    bluetoothOnlyReportId: 99, // present only over Bluetooth, where the profile channel is absent
    commandPayloadSize: 63, // bytes after the report id in a command packet
    packetCount: 18, // packets per profile: 18 * 56 = 1008 >= 956
    chunkSize: 56, // profile bytes per packet
    readPayloadOffset: 4, // in a data response, which has the report id at byte 0
    remainingOffset: 2, // in a data response: packets still to be drained
    writePayloadOffset: 2, // in a write packet, which has no report id
    crcOffset: 6, // in the last write packet: CRC-32 of the profile, u32 LE
    // Byte 0 of a command. Slot N (1-based) is read with readProfile + N - 1 and written with
    // writeProfile + N; setActive takes N in byte 1.
    opcodes: { readProfile: 0x10, writeProfile: 0x08, setActive: 0x05 },
  },

  // Input report. Offsets exclude the report id (WebHID's event.data).
  input: {
    reportId: 0x01,
    size: 63,
    stick: { x: 0, y: 1, center: 128, range: 128, deadzone: 0.16 },
    // Physical buttons in index order: 0-7 perimeter 1-8, 8 center, 9 stick-click.
    buttons: [
      { byte: 15, mask: 0x01 }, { byte: 15, mask: 0x02 }, { byte: 15, mask: 0x04 }, { byte: 15, mask: 0x08 },
      { byte: 15, mask: 0x10 }, { byte: 15, mask: 0x20 }, { byte: 15, mask: 0x40 }, { byte: 15, mask: 0x80 },
      { byte: 16, mask: 0x01 },
      { byte: 16, mask: 0x02 },
    ],
    activeProfile: 39, // 1-based slot the controller has selected
  },

  // Layout of one stored profile.
  profile: {
    size: 956,
    count: 3, // on-device slots
    sentinel: { offset: 0, value: 0x02 },
    name: { offset: 4, maxChars: 40 }, // UTF-16LE, NUL-terminated
    uuid: { offset: 84, size: 16 },
    buttons: { offset: 100, count: 10, stride: 5, map1: 0, map2: 1 },
    toggles: { offset: 150, firstButtonBit: 0, firstPortBit: 9 }, // u16 LE: button b, port p
    ports: {
      offset: 152, count: 5, stride: 45,
      type: 0, // offsets below are within one port record
      types: { none: 0x00, stick: 0x01, analogButton: 0x02, button: 0x03 },
      stick: { assignment: 1, orientation: 2, sensitivity: 5, deadzone: 8, deadzoneSize: 6 },
      button: { map1: 2, map2: 3 },
    },
    timestamp: { offset: 948 }, // i64 LE, ms since the epoch
  },
});

// The input-report bytes that hold physical buttons (for highlighting them in a raw view).
export function buttonBytes(device = ACCESS_CONTROLLER) {
  return new Set(device.input.buttons.map((b) => b.byte));
}

// Decode a raw input report (report id already stripped) into
// { buttons: Set of physical indices, axes: [x, y] in -1..1, profile: active slot or 0 if unknown }.
export function decodeInputReport(data, device = ACCESS_CONTROLLER, deadzone = device.input.stick.deadzone) {
  const { stick, buttons: layout, activeProfile } = device.input;
  const buttons = new Set();
  layout.forEach(({ byte, mask }, i) => { if (data[byte] & mask) buttons.add(i); });
  const axis = (v) => { const a = (v - stick.center) / stick.range; return Math.abs(a) < deadzone ? 0 : a; };
  const slot = data[activeProfile];
  return {
    buttons,
    axes: [axis(data[stick.x]), axis(data[stick.y])],
    profile: slot >= 1 && slot <= device.profile.count ? slot : 0,
  };
}
