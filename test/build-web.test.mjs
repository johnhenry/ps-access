// The deployed web configurator loads ~8 unbundled ES modules. Served from fixed paths with
// `no-cache`, a load that straddles a deploy can pair a new xmb.js with an old hid-web.mjs
// ("does not provide an export named ..."). The web build puts every module in a directory named
// for the content hash of the module set, so one load can only ever see one version, and the
// versioned files can be cached forever.
//
//   npm test                                  (offline)
//   PS_CDP=http://127.0.0.1:<port> npm test   (also loads the built site in a Chrome you started)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWeb } from '../scripts/build-web.mjs';
import { openTab, waitFor } from './cdp-lite.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(join(tmpdir(), 'psa-'));
const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));

function built() {
  const out = tmp();
  const { hash } = buildWeb({ src: join(REPO, 'web'), out });
  return { out, hash };
}

test('modules move into v/<hash>/ and every page points at them', () => {
  const { out, hash } = built();
  try {
    assert.match(hash, /^[0-9a-f]{10}$/);
    const dir = join(out, 'v', hash);
    for (const f of ['xmb.js', 'monitor.js', 'access-protocol.mjs', 'device-descriptor.mjs', 'hid-web.mjs', 'controller-render.mjs', 'profile-library.mjs', 'bridge-map.mjs', 'bridge-core.mjs']) {
      assert.ok(existsSync(join(dir, f)), `${f} missing from v/${hash}/`);
      assert.ok(!existsSync(join(out, f)), `${f} also left unversioned at the root`);
    }
    assert.ok(readFileSync(join(out, 'index.html'), 'utf8').includes(`src="./v/${hash}/xmb.js"`));
    assert.ok(readFileSync(join(out, 'monitor.html'), 'utf8').includes(`src="./v/${hash}/monitor.js"`));
    for (const html of readdirSync(out).filter((f) => f.endsWith('.html'))) {
      assert.ok(!/<script[^>]*src="\.\/[^"]*\.m?js"/.test(readFileSync(join(out, html), 'utf8').replace(new RegExp(`./v/${hash}/`, 'g'), '')) , `${html} still has an unversioned module script`);
    }
    // the things that must stay at fixed URLs
    for (const f of ['sw.js', 'manifest.webmanifest', 'icon.svg', 'serve.json', 'index.html']) assert.ok(existsSync(join(out, f)), `${f} must stay at the root`);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('the import graph inside v/<hash>/ is relative, query-free and complete', () => {
  const { out, hash } = built();
  try {
    const dir = join(out, 'v', hash);
    const re = /(?:^|\n)\s*(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
    let n = 0;
    for (const f of walk(dir)) {
      for (const m of readFileSync(f, 'utf8').matchAll(re)) {
        const spec = m[1] || m[2];
        assert.ok(spec.startsWith('./'), `${f}: ${spec} is not relative`);
        assert.ok(!/[?#]/.test(spec), `${f}: ${spec} has a query (breaks module identity)`);
        assert.ok(existsSync(resolve(dirname(f), spec)), `${f}: ${spec} does not resolve inside the versioned directory`);
        n++;
      }
    }
    assert.ok(n >= 10, `only ${n} imports checked: the regex is vacuous`);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('the hash is deterministic and changes when any module changes', () => {
  const a = built(); const b = built();
  const src = tmp();
  try {
    assert.equal(a.hash, b.hash, 'same input, different hash');
    cpSync(join(REPO, 'web'), src, { recursive: true });
    writeFileSync(join(src, 'hid-web.mjs'), readFileSync(join(src, 'hid-web.mjs'), 'utf8') + '\n// changed\n');
    const out = tmp();
    const c = buildWeb({ src, out });
    assert.notEqual(c.hash, a.hash, 'a changed module must change the version');
    rmSync(out, { recursive: true, force: true });
  } finally { for (const d of [a.out, b.out, src]) rmSync(d, { recursive: true, force: true }); }
});

test('serve.json: versioned modules immutable for a year; html, sw.js, manifest stay no-cache', () => {
  const { out } = built();
  try {
    const cfg = JSON.parse(readFileSync(join(out, 'serve.json'), 'utf8'));
    const cc = (source) => cfg.headers.find((h) => h.source === source)?.headers.find((x) => x.key === 'Cache-Control')?.value;
    assert.match(cc('v/**'), /max-age=31536000.*immutable/);
    for (const s of ['*.html', 'sw.js', '*.webmanifest']) assert.equal(cc(s), 'no-cache', s);
    assert.deepEqual(cfg.headers.map((h) => h.source).sort(), ['*.html', '*.webmanifest', 'sw.js', 'v/**']);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

const CDP = process.env.PS_CDP;
test('a browser load requests only versioned module URLs and boots without console errors', { skip: !CDP && 'set PS_CDP', timeout: 90000 }, async () => {
  const { out, hash } = built();
  const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = join(out, u.pathname === '/' ? 'index.html' : u.pathname);
    if (!p.startsWith(out) || !existsSync(p) || statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' }); res.end(readFileSync(p));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tab = await openTab(CDP);
  try {
    const urls = [], errors = [];
    await tab.send('Network.enable'); await tab.send('Runtime.enable'); await tab.send('Log.enable');
    tab.on('Network.requestWillBeSent', (p) => urls.push(p.request.url));
    tab.on('Runtime.exceptionThrown', (p) => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
    tab.on('Log.entryAdded', (p) => { if (p.entry.level === 'error' && !/favicon|sw\.js/.test(p.entry.url || '')) errors.push(p.entry.text + ' ' + p.entry.url); });
    await tab.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await waitFor(() => urls.filter((u) => /\.m?js(\?|$)/.test(u)).length >= 6, 30000, 200, 'modules requested');
    await new Promise((r) => setTimeout(r, 2000));
    const js = urls.filter((u) => /\.m?js(\?|$)/.test(u) && !/\/sw\.js/.test(u));
    assert.ok(js.length >= 6, `only ${js.length} modules requested`);
    assert.deepEqual(js.filter((u) => !u.includes(`/v/${hash}/`)), [], 'every module URL must carry the version');
    assert.deepEqual(errors, []);
  } finally { await tab.close(); server.close(); rmSync(out, { recursive: true, force: true }); }
});
