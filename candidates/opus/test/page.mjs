// Runs web/ui.mjs, unchanged, against a stub DOM. It proves the page's wiring, not its pixels.
import { parentPort, workerData } from 'node:worker_threads';

class El {
  constructor(tag) { Object.assign(this, { tagName: tag.toUpperCase(), dataset: {}, children: [], textContent: '', hidden: false, disabled: false, value: '' }); }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; }
  getContext() { return new Proxy({}, { get: (t, k) => t[k] ?? (() => {}), set: (t, k, v) => { t[k] = v; return true; } }); }
  click() { return this.onclick?.(); }
}
const byId = new Map();
const body = new El('body');
const data = new Map();
const request = (result) => { const r = { result }; queueMicrotask(() => { r.onupgradeneeded?.(); r.onsuccess?.(); }); return r; };
const kv = { get: (k) => request(data.get(k)), put: (v, k) => request(data.set(k, structuredClone(v)) && undefined), delete: (k) => request(data.delete(k) && undefined) };
const plain = globalThis.fetch;
Object.assign(globalThis, {
  document: { body, getElementById: (id) => byId.get(id) ?? byId.set(id, new El('div')).get(id), createElement: (t) => new El(t) },
  location: new URL(workerData.url),
  indexedDB: { open: () => request({ createObjectStore() {}, transaction: () => ({ objectStore: () => kv }) }) },
  addEventListener: () => {},
  requestAnimationFrame: (f) => setTimeout(f, 50),
  fetch: (u, o) => plain(String(u).startsWith('/') ? workerData.origin + u : u, o),
});
await import('../web/ui.mjs');
setInterval(() => parentPort.postMessage({ phase: body.dataset.phase, status: byId.get('status').textContent, last: worldchain.last, dropped: worldchain.dropped }), 100);
