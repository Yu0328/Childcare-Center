// Browser globals the app's src/ expects, for plain Node. Each is shimmed only when absent.
if (!globalThis.localStorage) {
  const m = new Map();
  globalThis.localStorage = {
    getItem: k => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => void m.set(String(k), String(v)),
    removeItem: k => void m.delete(String(k)),
    clear: () => m.clear(),
    key: i => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}
if (!globalThis.FileReader) {
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then(r => { this.result = r; this.onload?.({ target: this }); }, e => this.onerror?.(e));
    }
  };
}
if (!globalThis.indexedDB) await import('fake-indexeddb/auto');
