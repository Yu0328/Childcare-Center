import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { addRecords, runRequest, setWriteListener, setWriteRecorder } from '../src/storage/dbCore.js';
import { clearAllData } from '../src/storage/db.js';

const stored = () => runRequest('planSlots', 'readonly', store => store.getAll());

describe('addRecords', () => {
  beforeEach(clearAllData);
  afterEach(() => { setWriteListener(null); setWriteRecorder(null); });

  it('照順序寫入，每筆都有 id、uid 和修改時間；只通知同步一次，復原紀錄每筆都有', async () => {
    let notified = 0;
    const recorded = [];
    setWriteListener(() => { notified += 1; });
    setWriteRecorder(change => { recorded.push(change); });
    const added = await addRecords('planSlots', [{ planId: 1, weekday: 1 }, { planId: 1, weekday: 2, uid: 'mine', updatedAt: '2026-01-01' }]);
    expect(await stored()).toEqual(added);
    expect(added.map(r => r.weekday)).toEqual([1, 2]);
    expect(added[0].uid && added[0].updatedAt).toBeTruthy();
    expect(added[1]).toMatchObject({ uid: 'mine', updatedAt: '2026-01-01' });
    expect(notified).toBe(1);
    expect(recorded).toEqual(added.map(after => ({ store: 'planSlots', before: null, after })));
  });

  it('其中一筆寫不進去就全部不寫', async () => {
    await expect(addRecords('planSlots', [{ id: 7, planId: 1 }, { id: 7, planId: 1 }])).rejects.toBeTruthy();
    expect(await stored()).toEqual([]);
  });

  it('沒有東西要寫時不通知', async () => {
    let notified = 0;
    setWriteListener(() => { notified += 1; });
    expect(await addRecords('planSlots', [])).toEqual([]);
    expect(notified).toBe(0);
  });
});
