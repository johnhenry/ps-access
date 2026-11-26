// A dependency-free Chrome DevTools Protocol client (Node's global WebSocket),
// for the two places that need a real browser: the versioned-assets load test
// and the phone-touch play test. Both attach to a Chrome the CALLER started
// (SNAKE_CDP=http://127.0.0.1:<port>); neither launches one, so neither can
// leave one behind.

/** @param {string} base e.g. http://127.0.0.1:9338 */
export async function openTab(base, url = 'about:blank') {
  const r = await fetch(`${base}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  const t = await r.json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  /** @type {Map<number, {res: Function, rej: Function}>} */
  const pending = new Map();
  /** @type {Map<string, Function[]>} */
  const handlers = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    if (msg.id && pending.has(msg.id)) {
      const p = /** @type {any} */ (pending.get(msg.id)); pending.delete(msg.id);
      msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result);
    } else if (msg.method) {
      for (const h of handlers.get(msg.method) || []) h(msg.params);
    }
  };
  return {
    /** @param {string} method @param {object} [params] */
    send(method, params = {}) {
      return new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
    },
    /** @param {string} method @param {(p: any) => void} fn */
    on(method, fn) { handlers.set(method, [...(handlers.get(method) || []), fn]); },
    /** @param {string} expression */
    async eval(expression) {
      const r = /** @type {any} */ (await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }));
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async close() { try { await fetch(`${base}/json/close/${t.id}`); } catch {} ws.close(); },
  };
}

/** Poll `fn` until truthy or `ms` elapses.
 * @param {() => any} fn @param {number} [ms] @param {number} [step] @param {string} [what] */
export async function waitFor(fn, ms = 20000, step = 100, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waitFor timed out: ${what}`);
    await new Promise((r) => setTimeout(r, step));
  }
}
