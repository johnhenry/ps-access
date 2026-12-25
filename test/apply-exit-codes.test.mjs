// The non-interactive contract of `ps-access apply`, as documented in docs/headless-linux.md
// (issue #9): 0 when the profile was written, 1 for every failure, with the reason on stderr.
// Runs the real CLI against the in-memory controller in fake-node-hid.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const FAKE = new URL('./fake-node-hid.mjs', import.meta.url).href;
const ONE = [{ path: '/dev/hidraw3', serialNumber: 'AAA' }];
const GOLDEN = JSON.parse(readFileSync(new URL('./golden/access-controller.json', import.meta.url), 'utf8')).profiles.map((p) => p.raw);
const opts = { skip: !registerHooks && 'needs module.registerHooks (Node 22.15 or later)' };

// A copy of the package, because the CLI writes captures/ next to cli.mjs.
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'psa-cli-'));
  const state = `${dir}-state.json`; // what the fake controller holds
  t.after(() => { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); rmSync(state, { force: true }); });
  for (const f of ['package.json', 'cli.mjs', 'bridge.mjs', 'lib', 'web']) cpSync(join(REPO, f), join(dir, f), { recursive: true });
  const run = (hid, ...args) => {
    const r = spawnSync(process.execPath, ['--import', FAKE, join(dir, 'cli.mjs'), ...args], {
      encoding: 'utf8', cwd: tmpdir(), env: { ...process.env, FAKE_HID: JSON.stringify(hid), FAKE_HID_STATE: state },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const writes = () => (existsSync(join(dir, 'captures')) ? readdirSync(join(dir, 'captures')) : []);
  return { dir, state, run, writes };
}

test('0: the profile was written, after a backup', opts, (t) => {
  const { run, writes, dir } = setup(t);
  const r = run(ONE, 'apply', 'toggle-triggers', '1', '--device', '/dev/hidraw3');
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out, /Applied "Toggles" to slot 1/);
  assert.equal(writes().length, 1);
  const backup = JSON.parse(readFileSync(join(dir, 'captures', writes()[0]), 'utf8'));
  assert.deepEqual(backup.profiles.map((p) => p.rawHex), GOLDEN);
});

test('1: no controller', opts, (t) => {
  const { run } = setup(t);
  const r = run([], 'apply', 'toggle-triggers', '1');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: No Access Controller connected/);
  // how a script can tell without parsing the message
  const l = run([], 'list', '--json');
  assert.deepEqual([l.code, JSON.parse(l.out)], [0, []]);
});

test('1: the controller is there but may not be opened', opts, (t) => {
  const { run, writes } = setup(t);
  const r = run([{ ...ONE[0], deny: true }], 'apply', 'toggle-triggers', '1');
  assert.equal(r.code, 1);
  assert.equal(r.err, 'error: cannot open device with path /dev/hidraw3\n');
  assert.deepEqual(writes(), []);
});

test('1: bad usage, a profile that cannot be read, and several controllers without --device', opts, (t) => {
  const { run, writes } = setup(t);
  for (const [args, re] of [
    [['apply'], /^error: usage: apply/],
    [['apply', 'toggle-triggers', '4'], /^error: usage: apply/],
    [['apply', '/no/such/profile.json', '1'], /^error: ENOENT/],
  ]) {
    const r = run(ONE, ...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, re);
  }
  const two = run([...ONE, { path: '/dev/hidraw4', serialNumber: 'BBB' }], 'apply', 'toggle-triggers', '1');
  assert.equal(two.code, 1);
  assert.match(two.err, /^error: Multiple controllers connected/);
  assert.deepEqual(writes(), []);
});

test('1: no backup, no write', { skip: opts.skip || (process.getuid?.() === 0 && 'root ignores file modes') }, (t) => {
  const { run, dir, state } = setup(t);
  chmodSync(dir, 0o555); // like a root-owned global install, or the Nix store
  const r = run(ONE, 'apply', 'toggle-triggers', '1');
  assert.equal(r.code, 1);
  assert.match(r.err, /^error: (EACCES|EROFS).*captures/);
  assert.deepEqual(JSON.parse(readFileSync(state, 'utf8'))['/dev/hidraw3'], GOLDEN, 'nothing was written to the controller');
});

test('a mismatch after the write still exits 0: compare with diff', opts, (t) => {
  const { run } = setup(t);
  const stuck = [{ ...ONE[0], ignoreWrites: true }];
  const r = run(stuck, 'apply', 'toggle-triggers', '1');
  assert.equal(r.code, 0);
  assert.match(r.out, /\(no change\)/, 'apply shows what changed, which here is nothing');
  const d = run(stuck, 'diff', '1', 'toggle-triggers');
  assert.equal(d.code, 0);
  assert.doesNotMatch(d.out, /\(no change\)/);
});

test('diff says "(no change)" once a profile file or preset has been applied', opts, (t) => {
  const { run, dir } = setup(t);
  const file = join(dir, 'p.json');
  assert.equal(run(ONE, 'export', '2', file).code, 0);
  for (const src of [file, 'toggle-triggers']) {
    assert.doesNotMatch(run(ONE, 'diff', '1', src).out, /\(no change\)/);
    assert.equal(run(ONE, 'apply', src, '1').code, 0);
    assert.equal(run(ONE, 'diff', '1', src).out.trim(), '(no change)');
  }
});

test('--all stops at the first controller that fails, with exit code 1', opts, (t) => {
  const { run, writes } = setup(t);
  const r = run([ONE[0], { path: '/dev/hidraw4', serialNumber: 'BBB', deny: true }], 'apply', 'toggle-triggers', '1', '--all');
  assert.equal(r.code, 1);
  assert.match(r.out, /slot 1 on \[0\]/);
  assert.match(r.err, /hidraw4/);
  assert.equal(writes().length, 1);
});

test('an unknown command prints the help and exits 0', opts, (t) => {
  const { run } = setup(t);
  const r = run([], 'aply', 'x', '1');
  assert.equal(r.code, 0);
  assert.match(r.out, /^ps-access — /);
});

test('the example files name the controller the way the descriptor does', async () => {
  const { ACCESS_CONTROLLER: d } = await import('../web/device-descriptor.mjs');
  const id = (n) => n.toString(16).padStart(4, '0');
  for (const f of ['70-ps-access.rules', '71-ps-access-apply.rules']) {
    const text = readFileSync(join(REPO, 'examples/linux', f), 'utf8');
    assert.ok(text.includes(`ATTRS{idVendor}=="${id(d.vendorId)}", ATTRS{idProduct}=="${id(d.productId)}"`), f);
  }
});
