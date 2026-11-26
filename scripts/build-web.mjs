#!/usr/bin/env node
// Build the deployable site (dist/) from web/ without touching web/.
//
//   node scripts/build-web.mjs [web] [dist]
//
// The page loads ~8 unbundled ES modules. This moves them into dist/v/<hash>/, where <hash> is
// the content hash of the module set, and points the pages at that directory. Imports between
// modules are relative, so the directory prefix is inherited and each module keeps exactly one
// URL; a deploy that changes any module changes every module URL, so one page load can only see
// one version, and v/** is served immutable. Pages, sw.js, the manifest and the icon stay at
// fixed URLs (the service worker needs the root for its scope) and stay no-cache.
// See test/build-web.test.mjs.
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEEP_AT_ROOT = new Set(['sw.js']);

export function buildWeb({ src, out }) {
  cpSync(src, out, { recursive: true });
  const mods = readdirSync(out).filter((f) => /\.m?js$/.test(f) && !KEEP_AT_ROOT.has(f)).sort();
  if (mods.length < 6) throw new Error(`expected the web modules in ${src}, found ${mods.length}`);
  const h = createHash('sha256');
  for (const f of mods) h.update(f).update('\0').update(readFileSync(join(out, f))).update('\0');
  const hash = h.digest('hex').slice(0, 10);
  const dir = join(out, 'v', hash);
  mkdirSync(dir, { recursive: true });
  for (const f of mods) renameSync(join(out, f), join(dir, f));
  for (const page of readdirSync(out).filter((f) => f.endsWith('.html'))) {
    const p = join(out, page);
    let html = readFileSync(p, 'utf8');
    for (const f of mods) html = html.split(`src="./${f}"`).join(`src="./v/${hash}/${f}"`);
    writeFileSync(p, html);
  }
  writeFileSync(join(out, 'serve.json'), JSON.stringify({
    headers: [
      { source: '*.html', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: 'sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: '*.webmanifest', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
      { source: 'v/**', headers: [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }] },
    ],
  }, null, 2) + '\n');
  return { hash, modules: mods };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const src = resolve(process.argv[2] || join(root, 'web'));
  const out = resolve(process.argv[3] || join(root, 'dist'));
  rmSync(out, { recursive: true, force: true });
  const { hash, modules } = buildWeb({ src, out });
  console.log(`built ${out}: ${modules.length} modules in v/${hash}/`);
}
