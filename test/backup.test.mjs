// The web configurator must not write to a controller before the user has been offered a backup
// (issue #6), and the file it hands over must be one the CLI and the Library can read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupFileName, backupText, createBackupGuard } from '../web/backup.mjs';
import { decodeShare, fromFileText } from '../web/profile-library.mjs';

const golden = JSON.parse(readFileSync(new URL('./golden/access-controller.json', import.meta.url), 'utf8'));
const RAWS = golden.profiles.map((g) => Uint8Array.from(Buffer.from(g.raw, 'hex')));
const AT = new Date('2026-01-02T03:04:05.678Z');

function setup(answers, { readAll = async () => RAWS } = {}) {
  const log = [];
  const beforeWrite = createBackupGuard({
    ask: async () => { const a = answers.shift(); log.push(`ask:${a}`); return a; },
    readAll: async (d) => { log.push('read'); return readAll(d); },
    download: (name, text) => log.push({ name, text }),
    now: () => AT,
  });
  return { log, beforeWrite };
}

test('backup: reads the controller, downloads the file, then lets this and later writes through', async () => {
  const { log, beforeWrite } = setup(['backup']);
  const device = {};
  assert.equal(await beforeWrite(device, 'Left hand'), true);
  assert.deepEqual(log.slice(0, 2), ['ask:backup', 'read']);
  assert.equal(log[2].name, 'ps-access-backup-Left_hand-2026-01-02T03-04-05-678Z.json');
  assert.equal(log[2].text, backupText(RAWS, AT));
  assert.equal(await beforeWrite(device, 'Left hand'), true);
  assert.equal(log.length, 3, 'asked once');
});

test('skip: writes without a file and is not asked again', async () => {
  const { log, beforeWrite } = setup(['skip']);
  const device = {};
  assert.equal(await beforeWrite(device), true);
  assert.equal(await beforeWrite(device), true);
  assert.deepEqual(log, ['ask:skip']);
});

test('cancel blocks the write and the next save asks again; so does an unknown answer', async () => {
  const { log, beforeWrite } = setup(['cancel', undefined, 'skip']);
  const device = {};
  assert.equal(await beforeWrite(device), false);
  assert.equal(await beforeWrite(device), false);
  assert.equal(await beforeWrite(device), true);
  assert.deepEqual(log, ['ask:cancel', 'ask:undefined', 'ask:skip']);
});

test('a failed read rejects, downloads nothing, and does not count as answered', async () => {
  const { log, beforeWrite } = setup(['backup', 'cancel'], { readAll: async () => { throw new Error('unplugged'); } });
  const device = {};
  await assert.rejects(beforeWrite(device), /unplugged/);
  assert.equal(await beforeWrite(device), false);
  assert.deepEqual(log, ['ask:backup', 'read', 'ask:cancel']);
});

test('each controller is asked about separately', async () => {
  const { log, beforeWrite } = setup(['skip', 'cancel']);
  assert.equal(await beforeWrite({}), true);
  assert.equal(await beforeWrite({}), false);
  assert.equal(log.length, 2);
});

test('the file has the CLI backup format: exact bytes per slot, readable by the CLI and the Library', () => {
  const text = backupText(RAWS, AT);
  const obj = JSON.parse(text);
  assert.deepEqual(Object.keys(obj), ['device', 'vidpid', 'savedAt', 'profiles']);
  assert.deepEqual([obj.device, obj.vidpid, obj.savedAt], ['PlayStation Access Controller', '054c:0e5f', AT.toISOString()]);
  assert.deepEqual(obj.profiles, golden.profiles.map((g, i) => ({ slot: i + 1, rawHex: g.raw, decoded: g.decoded })));
  const dir = mkdtempSync(join(tmpdir(), 'psa-backup-'));
  try {
    const file = join(dir, 'b.json');
    writeFileSync(file, text);
    for (const slot of [1, 2, 3]) {
      const out = execFileSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'share', file, String(slot)], { encoding: 'utf8' });
      assert.deepEqual(decodeShare(out.trim().split('#p=')[1]), JSON.parse(JSON.stringify(fromFileText(text, slot - 1))));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the filename is safe whatever the controller is called', () => {
  assert.equal(backupFileName('a/b: "c"', AT), 'ps-access-backup-a_b_c_-2026-01-02T03-04-05-678Z.json');
  assert.equal(backupFileName('', AT), 'ps-access-backup-controller-2026-01-02T03-04-05-678Z.json');
});
