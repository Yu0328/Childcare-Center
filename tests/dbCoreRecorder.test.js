import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { addRecord, putRecord, deleteRecord, setWriteRecorder } from '../src/storage/dbCore.js';
import { clearAllData } from '../src/storage/db.js';

describe('setWriteRecorder', () => {
  beforeEach(() => clearAllData());
  afterEach(() => { setWriteRecorder(null); vi.restoreAllMocks(); });

  it('新增、修改、刪除都交給 recorder', async () => {
    const calls = [];
    setWriteRecorder(call => { calls.push(call); });
    const added = await addRecord('children', { name: '小明', birthDate: '2024-01-01' });
    await putRecord('children', { ...added, name: '小明明' });
    await deleteRecord('children', added.id);

    expect(calls.map(c => c.store)).toEqual(['children', 'children', 'children']);
    expect(calls[0].before).toBeNull();
    expect(calls[0].after).toMatchObject({ id: added.id, uid: added.uid, name: '小明' });
    expect(calls[1].before).toMatchObject({ id: added.id, name: '小明' });
    expect(calls[1].after).toMatchObject({ id: added.id, name: '小明明' });
    expect(calls[2].before).toMatchObject({ id: added.id, name: '小明明' });
    expect(calls[2].after).toBeNull();
  });

  it('沒設定 recorder 時 putRecord 不多讀一次', async () => {
    const added = await addRecord('children', { name: '小明', birthDate: '2024-01-01' });
    const open = vi.spyOn(indexedDB, 'open');
    await putRecord('children', { ...added, name: '小華' });
    expect(open).toHaveBeenCalledTimes(1);
  });
});
