// Preload (node --import) that replaces node-hid with controllers that exist only in memory, so
// the CLI's device commands can run without hardware. FAKE_HID is a JSON array with one entry per
// controller: { path, serialNumber, deny: open fails, ignoreWrites: accepts writes, keeps old data }.
// Contents persist in FAKE_HID_STATE (a JSON file: { [path]: [hex, hex, hex] }) between runs.
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const source = `export default globalThis.__fakeHid;`;
registerHooks({
  resolve: (spec, ctx, next) => (spec === 'node-hid' ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(spec, ctx)),
});

const found = JSON.parse(process.env.FAKE_HID || '[]');
const stateFile = process.env.FAKE_HID_STATE;
const golden = JSON.parse(readFileSync(new URL('./golden/access-controller.json', import.meta.url), 'utf8'));
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};

class HID {
  constructor(path) {
    this.dev = found.find((d) => d.path === path);
    if (!this.dev || this.dev.deny) throw new Error(`cannot open device with path ${path}`); // node-hid's wording
    this.slots = (state[path] ||= golden.profiles.map((p) => p.raw));
    this.queue = [];
  }
  sendFeatureReport([id, op, ...rest]) {
    if (id !== 0x60) throw new Error(`unexpected report ${id}`);
    if (op >= 0x10 && op <= 0x12) {
      const raw = Buffer.from(this.slots[op - 0x10], 'hex');
      this.queue = Array.from({ length: 18 }, (_, i) => { const r = Buffer.alloc(64); r[0] = 0x61; raw.copy(r, 4, i * 56, i * 56 + 56); return r; });
    } else if (op >= 0x09 && op <= 0x0b) {
      if (rest[0] === 0) this.incoming = Buffer.alloc(18 * 56);
      Buffer.from(rest.slice(1, 57)).copy(this.incoming, rest[0] * 56);
      if (rest[0] === 17) {
        if (!this.dev.ignoreWrites) this.slots[op - 0x09] = this.incoming.subarray(0, 956).toString('hex');
        this.queue = [Buffer.from([0x61, 0, 1, 0]), Buffer.from([0x61, 0, 0, 0])];
      }
    }
  }
  getFeatureReport() { return this.queue.shift(); }
  close() { if (stateFile) writeFileSync(stateFile, JSON.stringify(state)); }
}
globalThis.__fakeHid = { HID, devices: () => found.map(({ path, serialNumber }) => ({ path, serialNumber, vendorId: 0x054c, productId: 0x0e5f, product: 'Access Controller', manufacturer: 'Sony' })) };
