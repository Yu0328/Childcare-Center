import { describe, it, expect, beforeAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { CENTERS } from '../src/centers.js';

// Runs the real web build once — the per-centre pages and the old-URL page are plain text, so
// checking the written files is the honest test.
const wordFileOf = id => readdirSync(`site/${id}`).filter(name => name.startsWith('word-'))[0];

describe('build-web', () => {
  beforeAll(() => {
    execFileSync('node', ['scripts/build-web.mjs'], { stdio: 'pipe' });
  }, 120000);

  it('writes one self-contained folder per centre with its own name and logo', () => {
    for (const c of CENTERS) {
      const html = readFileSync(`site/${c.id}/index.html`, 'utf-8');
      expect(html).toContain(`<title>${c.title}</title>`);
      expect(html).toContain(`content="${c.shortName}"`);
      const manifest = JSON.parse(readFileSync(`site/${c.id}/manifest.json`, 'utf-8'));
      expect(manifest.name).toBe(c.title);
      expect(manifest.short_name).toBe(c.shortName);
      expect(manifest.scope).toBe('./');
      expect(existsSync(`site/${c.id}/icons/icon-512.png`)).toBe(true);
      // iPhone rounds its home-screen icon itself and fills transparent corners black, so it gets a square one.
      expect(html).toContain('<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">');
      expect(existsSync(`site/${c.id}/icons/apple-touch-icon.png`)).toBe(true);
      const badge = readFileSync(`assets/centers/${c.id}/word-badge.png`).toString('base64');
      expect(readFileSync(`site/${c.id}/${wordFileOf(c.id)}`, 'utf-8')).toContain(badge);
      expect(html).not.toContain(badge);
    }
  });

  it("names each centre's cache by its id and only clears that centre's old caches", () => {
    for (const c of CENTERS) {
      const sw = readFileSync(`site/${c.id}/sw.js`, 'utf-8');
      expect(sw).toMatch(new RegExp(`const CACHE_NAME = 'c-form-site-${c.id}-[0-9a-f]{12}'`));
      expect(sw).toContain(`key.startsWith('c-form-site-${c.id}-')`);
      expect(sw).toContain("cache: 'reload'");
    }
  });

  it('Word 功能自成一個檔，不碰資料庫；頁面、離線快取和舊網址都指到它', () => {
    for (const c of CENTERS) {
      const name = wordFileOf(c.id);
      const word = readFileSync(`site/${c.id}/${name}`, 'utf-8');
      const html = readFileSync(`site/${c.id}/index.html`, 'utf-8');
      // Its own copy of the storage code would hold its own idea of which database is open.
      expect(word).not.toContain('indexedDB');
      expect(html.length).toBeLessThan(700000);
      expect(html.split(`./${name}`).length - 1).toBeGreaterThanOrEqual(2);
      expect(readFileSync(`site/${c.id}/sw.js`, 'utf-8')).toContain(`const WORD = './${name}'`);
    }
    expect(readFileSync('site/sw.js', 'utf-8')).toContain(`'yuying/${wordFileOf('yuying')}'`);
  });

  it.each([[true, 0], [false, 1]])('更新時 Word 檔已經有（%s）就不重新下載', async (have, downloads) => {
    const handlers = {};
    const cache = { put: vi.fn(async () => {}), addAll: vi.fn(async () => {}) };
    new Function('self', 'caches', 'Request', readFileSync('site/yuying/sw.js', 'utf-8'))(
      { addEventListener: (type, fn) => { handlers[type] = fn; }, location: new URL('https://x.test/yuying/sw.js') },
      { match: async () => (have ? 'old copy' : undefined), open: async () => cache },
      class { constructor(url) { this.url = url; } },
    );
    await new Promise(resolve => handlers.install({ waitUntil: done => done.then(resolve) }));
    expect(cache.addAll.mock.calls[0][0].filter(r => r.url.includes('word-'))).toHaveLength(downloads);
    expect(cache.put).toHaveBeenCalledTimes(have ? 1 : 0);
  });

  it.each(CENTERS.map(c => c.id))('%s：先用自己快取裡的版本，不等網路；沒有才上網抓；錯誤頁不存', async id => {
    const handlers = {};
    const put = vi.fn();
    const fetched = vi.fn(async () => ({ ok: networkOk, clone: () => 'copy' }));
    let networkOk = false;
    let own = { from: 'own' };
    new Function('self', 'caches', 'fetch', readFileSync(`site/${id}/sw.js`, 'utf-8'))(
      { addEventListener: (type, fn) => { handlers[type] = fn; }, location: new URL('https://x.test/app/sw.js') },
      // The old URL's cache also holds a yuying/index.html, never refreshed: matching every cache would serve it.
      { match: async () => ({ from: 'some other cache' }), open: async () => ({ put, match: async () => own }) },
      fetched,
    );
    const request = { method: 'GET', url: 'https://x.test/app/index.html' };
    const respond = () => new Promise(resolve => handlers.fetch({ request, respondWith: resolve }));

    expect(await respond()).toEqual({ from: 'own' });
    expect(fetched).not.toHaveBeenCalled();
    own = undefined;
    expect((await respond()).ok).toBe(false);
    expect(put).not.toHaveBeenCalled();
    networkOk = true;
    expect((await respond()).ok).toBe(true);
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });

  // Pages open from the cache, so a deploy whose cache name stayed the same would never reach anyone —
  // whatever changed: script, styles, security policy, manifest or icon.
  it('快取名稱由頁面、manifest、圖示的全部內容決定', () => {
    for (const c of CENTERS) {
      const hash = createHash('sha256');
      for (const file of ['index.html', 'manifest.json', 'icons/icon-192.png']) hash.update(readFileSync(`site/${c.id}/${file}`));
      expect(readFileSync(`site/${c.id}/sw.js`, 'utf-8')).toContain(`'c-form-site-${c.id}-${hash.digest('hex').slice(0, 12)}'`);
    }
  });

  it('更新時不重抓只有安裝才用到的大圖示', () => {
    for (const c of CENTERS) {
      const sw = readFileSync(`site/${c.id}/sw.js`, 'utf-8');
      expect(sw).toContain('icons/icon-192.png');
      expect(sw).not.toContain('icon-512');
      expect(sw).not.toContain('apple-touch-icon');
    }
  });

  // Runs the built worker's own fetch handler with a faked network and cache.
  it.each(['site/sw.js'])('%s：伺服器回錯誤頁時改用快取，錯誤頁不存進快取', async path => {
    const handlers = {};
    const put = vi.fn();
    let networkOk = false;
    const page = ok => ({ ok, clone: () => 'copy' });
    const cached = { from: 'cache' };
    new Function('self', 'caches', 'fetch', readFileSync(path, 'utf-8'))(
      { addEventListener: (type, fn) => { handlers[type] = fn; }, location: new URL('https://x.test/app/sw.js') },
      { match: async () => cached, open: async () => ({ put }) },
      async () => page(networkOk),
    );
    const request = { method: 'GET', url: 'https://x.test/app/index.html' };
    const respond = () => new Promise(resolve => handlers.fetch({ request, respondWith: resolve }));

    expect(await respond()).toBe(cached);
    expect(put).not.toHaveBeenCalled();
    networkOk = true;
    expect((await respond()).ok).toBe(true);
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });

  it('puts the move notice at the old URL, sending people on to 育英', () => {
    const html = readFileSync('site/index.html', 'utf-8');
    expect(html).toContain("'yuying/'");
    expect(html).toContain('c-form-moved-seen');
    const sw = readFileSync('site/sw.js', 'utf-8');
    expect(sw).toMatch(/const CACHE_NAME = 'c-form-root-[0-9a-f]{12}'/);
    expect(sw).toContain("key.startsWith('c-form-cache-')");
    // Opens offline before yuying's own service worker ever installed, and never stores a stale HTTP-cache copy.
    expect(sw).toContain("'yuying/index.html'");
    expect(sw).toContain("'yuying/icons/icon-512.png'");
    expect(sw).toContain("cache: 'reload'");
  });
});
