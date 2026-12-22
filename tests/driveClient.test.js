import { describe, it, expect, vi } from 'vitest';
import {
  createDriveClient, mapWithConcurrency, DriveFormatError, AuthExpiredError, FOLDER_NAME,
} from '../src/sync/driveClient.js';

// Polyfill Blob.text() for test environments (jsdom) that don't support it yet.
if (typeof Blob !== 'undefined' && !Blob.prototype.text) {
  Blob.prototype.text = async function () {
    if (this.stream) return this.stream().getReader().read().then(r => new TextDecoder().decode(r.value));
    // Fallback for environments without stream()
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(this);
    });
  };
}

const auth = { getAccessToken: async () => 'tok' };

// A scripted fetch: each entry matches on a substring of the URL and returns a canned response.
function scriptedFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    const route = routes.find(
      r => String(url).includes(r.match) && (!r.method || r.method === (options.method || 'GET'))
    );
    if (!route) throw new Error(`unscripted request: ${url}`);
    return {
      ok: route.status === undefined || route.status < 400,
      status: route.status || 200,
      headers: new Headers({ Date: 'Sat, 13 Sep 2026 06:32:00 GMT', ...(route.headers || {}) }),
      json: async () => route.json,
      blob: async () => route.blob,
    };
  };
  return { fetchImpl, calls };
}

describe('mapWithConcurrency', () => {
  it('不超過並行上限，且回傳每一項的結果', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async n => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 1));
      inFlight -= 1;
      return n * 2;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(results.map(r => r.value)).toEqual([2, 4, 6, 8, 10, 12, 14]);
  });

  it('單一項失敗不會中斷其他項（一張壞照片不該拖垮整批）', async () => {
    const results = await mapWithConcurrency(['a', 'bad', 'c'], 2, async item => {
      if (item === 'bad') throw new Error('boom');
      return item.toUpperCase();
    });
    expect(results.map(r => r.ok)).toEqual([true, false, true]);
    expect(results[1].error.message).toBe('boom');
    expect(results[2].value).toBe('C');
  });
});

describe('ensureFolder', () => {
  it('資料夾不存在時建立資料夾與守門檔', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      { match: 'files?q=', json: { files: [] } },
      { match: 'drive/v3/files', method: 'POST', json: { id: 'new-folder' } },
      { match: 'upload/drive/v3/files', method: 'POST', json: { id: 'manifest-file' } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    expect(await drive.ensureFolder()).toBe('new-folder');
    expect(calls.some(c => c.url.includes(encodeURIComponent(FOLDER_NAME)))).toBe(true);
  });

  it('兩台裝置同時第一次登入、各建了一個資料夾時，都改用最早建立的那個，並丟掉自己剛建的空資料夾', async () => {
    let folderQueries = 0;
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      url = String(url);
      const method = options.method || 'GET';
      calls.push({ url, method, body: options.body });
      const reply = json => ({ ok: true, status: 200, headers: new Headers(), json: async () => json });
      if (url.includes(encodeURIComponent(FOLDER_NAME))) {
        folderQueries += 1;
        // first look: nothing yet; after creating: the other device's folder was created first
        return reply({ files: folderQueries === 1 ? [] : [{ id: 'theirs' }, { id: 'mine' }] });
      }
      if (url.includes('drive/v3/files?fields=id') && method === 'POST') return reply({ id: 'mine' });
      if (url.includes('upload/drive/v3/files') && method === 'POST') return reply({ id: 'manifest-mine' });
      if (url.includes('/files/mine') && method === 'PATCH') return reply({});
      if (url.includes(encodeURIComponent('sync-manifest.json'))) return reply({ files: [{ id: 'manifest-theirs' }] });
      if (url.includes('manifest-theirs?alt=media')) return reply({ formatVersion: 1 });
      throw new Error(`unscripted request: ${method} ${url}`);
    };
    const drive = createDriveClient({ auth, fetchImpl });

    expect(await drive.ensureFolder()).toBe('theirs');
    expect(calls.some(c => c.url.includes('/files/mine') && c.method === 'PATCH' && c.body.includes('"trashed":true'))).toBe(true);
    expect(calls.filter(c => c.url.includes(encodeURIComponent(FOLDER_NAME))).every(c => c.url.includes('orderBy=createdTime'))).toBe(true);
  });

  it('資料夾存在且守門檔正常時直接回傳 folderId', async () => {
    const { fetchImpl } = scriptedFetch([
      { match: encodeURIComponent(FOLDER_NAME), json: { files: [{ id: 'folder-1' }] } },
      { match: encodeURIComponent('sync-manifest.json'), json: { files: [{ id: 'manifest-1' }] } },
      { match: 'manifest-1?alt=media', json: { formatVersion: 1 } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    expect(await drive.ensureFolder()).toBe('folder-1');
  });

  it('資料夾存在但守門檔不見了（裡面還有資料）→ 停止同步並報格式錯誤', async () => {
    const { fetchImpl } = scriptedFetch([
      { match: encodeURIComponent(FOLDER_NAME), json: { files: [{ id: 'folder-1' }] } },
      { match: encodeURIComponent('sync-manifest.json'), json: { files: [] } },
      { match: encodeURIComponent("'folder-1' in parents"), json: { files: [{ id: 'rec-1' }] } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    await expect(drive.ensureFolder()).rejects.toBeInstanceOf(DriveFormatError);
  });

  it('資料夾是空的、只是當初建立時守門檔沒寫成功 → 補寫守門檔後正常繼續，不會永遠卡在格式錯誤', async () => {
    // 第一次同步建完資料夾、還沒寫守門檔就斷線，下次同步就會看到「有資料夾、沒守門檔」。資料夾裡什麼都
    // 沒有時，沒有任何資料會因為補寫而被誤判，直接補上即可；否則這台裝置會永遠停在「雲端資料夾異常」。
    const { fetchImpl, calls } = scriptedFetch([
      { match: encodeURIComponent(FOLDER_NAME), json: { files: [{ id: 'folder-1' }] } },
      { match: encodeURIComponent('sync-manifest.json'), json: { files: [] } },
      { match: encodeURIComponent("'folder-1' in parents"), json: { files: [] } },
      { match: 'upload/drive/v3/files', method: 'POST', json: { id: 'manifest-file' } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    expect(await drive.ensureFolder()).toBe('folder-1');
    expect(calls.some(c => c.url.includes('upload/drive/v3/files') && c.method === 'POST')).toBe(true);
  });

  it('守門檔的 formatVersion 不認識 → 報格式錯誤', async () => {
    const { fetchImpl } = scriptedFetch([
      { match: encodeURIComponent(FOLDER_NAME), json: { files: [{ id: 'folder-1' }] } },
      { match: encodeURIComponent('sync-manifest.json'), json: { files: [{ id: 'manifest-1' }] } },
      { match: 'manifest-1?alt=media', json: { formatVersion: 99 } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    await expect(drive.ensureFolder()).rejects.toBeInstanceOf(DriveFormatError);
  });
});

describe('listCloud', () => {
  it('跨頁抓完所有檔案，分開記錄與照片，並取雲端時間', async () => {
    let page = 0;
    const fetchImpl = async url => {
      if (String(url).includes('/changes/startPageToken')) return { ok: true, status: 200, json: async () => ({ startPageToken: '1' }) };
      page += 1;
      const body = page === 1
        ? {
            nextPageToken: 'page2',
            files: [{
              id: 'f1', name: 'rec-u1.json',
              appProperties: { cformUid: 'u1', cformStore: 'children', cformHash: 'h1' },
            }],
          }
        : {
            files: [{ id: 'f2', name: 'photo-p1.jpg', appProperties: { cformPhotoUid: 'p1' } }],
          };
      expect(String(url)).toContain('files?q=');
      return {
        ok: true, status: 200,
        headers: new Headers({ Date: 'Sat, 13 Sep 2026 06:32:00 GMT' }),
        json: async () => body,
      };
    };

    const drive = createDriveClient({ auth, fetchImpl });
    const { records, photos, cloudNow } = await drive.listCloud('folder-1');
    expect(records.get('u1')).toEqual({ store: 'children', hash: 'h1', fileId: 'f1' });
    expect(photos.get('p1')).toEqual({ fileId: 'f2' });
    expect(new Date(cloudNow).toISOString()).toBe('2026-09-13T06:32:00.000Z');
  });
});

describe('uploadRecord / downloadRecord / trashFile', () => {
  it('新記錄用 POST 建檔，並把 uid/store/hash 存進 appProperties', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      { match: 'upload/drive/v3/files', method: 'POST', json: { id: 'new-file' } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    const result = await drive.uploadRecord('folder-1', {
      uid: 'u1', store: 'children', hash: 'h1', payload: { uid: 'u1', name: '測試童' },
    });
    expect(result).toEqual({ fileId: 'new-file' });
    const sent = await calls[0].body.text();
    expect(sent).toContain('"cformUid":"u1"');
    expect(sent).toContain('"cformHash":"h1"');
  });

  it('已存在的記錄用 PATCH 更新同一個檔案（讓 Drive 自己留版本歷史）', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      { match: 'upload/drive/v3/files/existing', method: 'PATCH', json: { id: 'existing' } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    await drive.uploadRecord('folder-1', {
      uid: 'u1', store: 'children', hash: 'h2', payload: {}, fileId: 'existing',
    });
    expect(calls[0].method).toBe('PATCH');
  });

  it('下載記錄回傳解析後的內容', async () => {
    const { fetchImpl } = scriptedFetch([
      { match: 'files/f1?alt=media', json: { uid: 'u1', name: '測試童' } },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    expect(await drive.downloadRecord('f1')).toEqual({ uid: 'u1', name: '測試童' });
  });

  it('刪除是丟垃圾桶（保留 Drive 的 30 天還原空間），不是永久刪除', async () => {
    const { fetchImpl, calls } = scriptedFetch([{ match: 'files/f1', method: 'PATCH', json: {} }]);
    const drive = createDriveClient({ auth, fetchImpl });
    await drive.trashFile('f1');
    expect(calls[0].method).toBe('PATCH');
    expect(calls[0].body).toContain('"trashed":true');
  });

  it('401 一律當成登入失效', async () => {
    const { fetchImpl } = scriptedFetch([{ match: 'files/f1?alt=media', status: 401, json: {} }]);
    const drive = createDriveClient({ auth, fetchImpl });
    await expect(drive.downloadRecord('f1')).rejects.toBeInstanceOf(AuthExpiredError);
  });

  it('403 是權限問題才當成登入失效', async () => {
    const { fetchImpl } = scriptedFetch([{
      match: 'files/f1?alt=media', status: 403,
      json: { error: { errors: [{ reason: 'insufficientPermissions' }] } },
    }]);
    const drive = createDriveClient({ auth, fetchImpl });
    await expect(drive.downloadRecord('f1')).rejects.toBeInstanceOf(AuthExpiredError);
  });

  // Too many requests at once (a first sync's burst) is also a 403; it clears on its own, so it must
  // not send the teacher to sign in again.
  it.each([[403, 'userRateLimitExceeded'], [429, 'rateLimitExceeded']])('%i 是請求太多：等一下自動再試，成功就當沒事', async (status, reason) => {
    let refusals = 2;
    const fetchImpl = async () => (refusals-- > 0
      ? new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status })
      : new Response('{"uid":"u1"}'));
    const waits = [];
    const drive = createDriveClient({ auth, fetchImpl, wait: async ms => { waits.push(ms); } });
    expect(await drive.downloadRecord('f1')).toEqual({ uid: 'u1' });
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThan(waits[0]);
  });

  it('一直是請求太多：等超過一分鐘（Google 的配額週期）才放棄，當成一般失敗', async () => {
    let waited = 0;
    const { fetchImpl } = scriptedFetch([{
      match: 'files/f1?alt=media', status: 403,
      json: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } },
    }]);
    const drive = createDriveClient({ auth, fetchImpl, wait: async ms => { waited += ms; } });
    const error = await drive.downloadRecord('f1').catch(err => err);
    expect(error).not.toBeInstanceOf(AuthExpiredError);
    expect(error.message).toBe('DRIVE_403');
    expect(waited).toBeGreaterThan(60000);
  });
});

describe('ownsFolder', () => {
  it('ownedByMe 為 true 才算自己的；404 與空值是 false', async () => {
    const { fetchImpl, calls } = scriptedFetch([
      { match: '/files/mine', json: { id: 'mine', ownedByMe: true } },
      { match: '/files/theirs', json: { id: 'theirs', ownedByMe: false } },
      { match: '/files/gone', status: 404, json: {} },
    ]);
    const drive = createDriveClient({ auth, fetchImpl });
    expect(await drive.ownsFolder('mine')).toBe(true);
    expect(calls[0].url).toContain('fields=id,ownedByMe');
    expect(await drive.ownsFolder('theirs')).toBe(false);
    expect(await drive.ownsFolder('gone')).toBe(false);
    expect(await drive.ownsFolder(null)).toBe(false);
    expect(calls).toHaveLength(3);
  });
});

describe('Drive 請求逾時', () => {
  it('30 秒沒有回應就放棄，當成網路錯誤（不是登入失效）', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = (url, { signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
      const drive = createDriveClient({ auth, fetchImpl });
      const result = drive.ownsFolder('folder-1').then(() => 'resolved', error => error);
      await vi.advanceTimersByTimeAsync(29000);
      let settled = false;
      result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AuthExpiredError);
    } finally { vi.useRealTimers(); }
  });
});
