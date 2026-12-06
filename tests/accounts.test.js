import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  initAccounts, currentIdentity, dbForIdentity, useGuest, claimAccount,
  guestDecision, declineGuest, adoptGuest, clearAccount, otherAccounts, startIdentity,
} from '../src/storage/accounts.js';
import { activeDbName, setActiveDbName, withDatabase, deleteDatabase } from '../src/storage/dbCore.js';
import { addChild, listChildren } from '../src/storage/db.js';
import { syncFolderKey, readSyncFolderId } from '../src/storage/syncStateDb.js';
import { SYNC_MODE_KEY } from '../src/sync/googleAuth.js';
import { CENTER } from '../src/centers.js';

const owns = folder => async id => id === folder;
const namesIn = dbName => withDatabase(dbName, async () => (await listChildren()).map(c => c.name));

describe('accounts', () => {
  const touched = new Set();
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setActiveDbName(CENTER.dbName);
  });
  afterEach(async () => {
    setActiveDbName(CENTER.dbName);
    touched.add(CENTER.dbName);
    for (const name of touched) await deleteDatabase(name);
    touched.clear();
  });

  function syncedGoogle(folder = 'folder-1') {
    localStorage.setItem(SYNC_MODE_KEY, 'google');
    localStorage.setItem(syncFolderKey(CENTER.dbName), folder);
  }

  it('migrate: 分頁裡留著舊的分頁身分（guest）也以剛轉換出來的身分為準', () => {
    sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 'guest');
    syncedGoogle();
    initAccounts();
    expect(currentIdentity()).toBe('pending');
    expect(activeDbName()).toBe(CENTER.dbName);
  });

  it('startIdentity：分頁記住的帳號已不在對照表，退回訪客，不退回整台裝置的身分', async () => {
    initAccounts();
    await claimAccount({ sub: 'x', name: 'X', ownsFolder: owns(null) });
    sessionStorage.setItem(`${CENTER.storagePrefix}-tab-identity`, 'y-cleared');
    expect(currentIdentity()).toBe('x');
    expect(startIdentity()).toBe('guest');
  });

  it('migrate: 沒同步過 → 舊資料庫當訪客', () => {
    initAccounts();
    expect(currentIdentity()).toBe('guest');
    expect(dbForIdentity()).toBe(CENTER.dbName);
    expect(activeDbName()).toBe(CENTER.dbName);
  });

  it('migrate: 訪客模式但同步過 → 舊資料庫當訪客', () => {
    localStorage.setItem(SYNC_MODE_KEY, 'guest');
    localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-1');
    initAccounts();
    expect(currentIdentity()).toBe('guest');
    expect(dbForIdentity('guest')).toBe(CENTER.dbName);
  });

  it('migrate: google 模式且同步過 → 待認領，先照舊開舊資料庫', () => {
    syncedGoogle();
    initAccounts();
    expect(currentIdentity()).toBe('pending');
    expect(activeDbName()).toBe(CENTER.dbName);
    const guestDb = useGuest();
    expect(guestDb).not.toBe(CENTER.dbName);
    expect(guestDb.startsWith(`${CENTER.dbName}-guest-`)).toBe(true);
    expect(currentIdentity()).toBe('guest');
    // useGuest leaves switching to the caller.
    expect(activeDbName()).toBe(CENTER.dbName);
  });

  it('之後每次只讀表，不重新遷移', () => {
    initAccounts();
    syncedGoogle();
    initAccounts();
    expect(currentIdentity()).toBe('guest');
  });

  it('claimAccount：擁有資料夾的帳號接手舊資料庫', async () => {
    syncedGoogle('folder-1');
    initAccounts();
    expect(await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('folder-1') }))
      .toEqual({ dbName: CENTER.dbName, isNew: false });
    expect(currentIdentity()).toBe('s1');
    expect(dbForIdentity()).toBe(CENTER.dbName);
    // A second account can no longer claim it.
    expect(await claimAccount({ sub: 's2', name: '乙', ownsFolder: owns('folder-1') }))
      .toEqual({ dbName: `${CENTER.dbName}-u-s2`, isNew: true });
  });

  it('claimAccount：資料夾不符 → 新資料庫，舊的繼續待認領', async () => {
    syncedGoogle('folder-1');
    initAccounts();
    expect(await claimAccount({ sub: 's2', name: '乙', ownsFolder: owns('other') }))
      .toEqual({ dbName: `${CENTER.dbName}-u-s2`, isNew: true });
    expect(await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('folder-1') }))
      .toEqual({ dbName: CENTER.dbName, isNew: false });
  });

  it('claimAccount：ownsFolder 丟錯（網路、權限）就讓登入失敗，什麼都不記', async () => {
    syncedGoogle('folder-1');
    initAccounts();
    const before = localStorage.getItem(`${CENTER.storagePrefix}-accounts`);
    const offline = async () => { throw new Error('offline'); };
    await expect(claimAccount({ sub: 's1', name: '甲', ownsFolder: offline })).rejects.toThrow('offline');
    expect(localStorage.getItem(`${CENTER.storagePrefix}-accounts`)).toBe(before);
    expect(dbForIdentity('pending')).toBe(CENTER.dbName);
    expect(dbForIdentity('s1')).toBeUndefined();
  });

  it('同一個 sub 再登入一律用原本的資料庫', async () => {
    syncedGoogle('folder-1');
    initAccounts();
    await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('folder-1') });
    useGuest();
    localStorage.setItem(syncFolderKey(CENTER.dbName), 'folder-new');
    let asked = false;
    const result = await claimAccount({
      sub: 's1', name: '甲2', ownsFolder: async () => { asked = true; return false; },
    });
    expect(result).toEqual({ dbName: CENTER.dbName, isNew: false });
    expect(asked).toBe(false);
    expect(currentIdentity()).toBe('s1');
    expect(otherAccounts('x')).toEqual([{ sub: 's1', name: '甲2', dbName: CENTER.dbName }]);
  });

  it('guestDecision：拒絕過且指紋相同不再問，指紋變了再問', async () => {
    initAccounts();
    await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('none') });
    expect(guestDecision('s1', 'fp1')).toBe('ask');
    declineGuest('s1', 'fp1');
    expect(guestDecision('s1', 'fp1')).toBe('skip');
    expect(guestDecision('s1', 'fp2')).toBe('ask');
  });

  it('adoptGuest：帳號舊資料庫有沒同步的資料時拒絕', async () => {
    initAccounts();
    const { dbName } = await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('none') });
    touched.add(dbName);
    await withDatabase(dbName, () => addChild({ name: '帳號童', birthDate: '2024-01-01' }));
    await withDatabase(CENTER.dbName, () => addChild({ name: '訪客童', birthDate: '2024-01-01' }));

    expect(await adoptGuest('s1', { accountUnsynced: 2 })).toBe('blocked');
    expect(dbForIdentity('s1')).toBe(dbName);
    expect(dbForIdentity('guest')).toBe(CENTER.dbName);
    expect(await namesIn(dbName)).toEqual(['帳號童']);
    expect(await namesIn(CENTER.dbName)).toEqual(['訪客童']);
  });

  it('adoptGuest：訪客資料庫歸帳號，帳號舊資料庫被刪，訪客換新空資料庫', async () => {
    initAccounts();
    const { dbName } = await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('none') });
    touched.add(dbName);
    localStorage.setItem(syncFolderKey(dbName), 'folder-s1');
    await withDatabase(dbName, () => addChild({ name: '帳號童', birthDate: '2024-01-01' }));
    await withDatabase(CENTER.dbName, () => addChild({ name: '訪客童', birthDate: '2024-01-01' }));

    expect(await adoptGuest('s1', { accountUnsynced: 0 })).toBe('adopted');
    expect(dbForIdentity('s1')).toBe(CENTER.dbName);
    expect(await namesIn(CENTER.dbName)).toEqual(['訪客童']);
    expect(await namesIn(dbName)).toEqual([]);
    expect(readSyncFolderId(dbName)).toBeNull();
    const newGuest = dbForIdentity('guest');
    touched.add(newGuest);
    expect(newGuest).not.toBe(CENTER.dbName);
    expect(await namesIn(newGuest)).toEqual([]);
  });

  it('clearAccount：刪資料庫、移出對照表、回到訪客', async () => {
    initAccounts();
    const { dbName } = await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('none') });
    touched.add(dbName);
    localStorage.setItem(syncFolderKey(dbName), 'folder-s1');
    await withDatabase(dbName, () => addChild({ name: '帳號童', birthDate: '2024-01-01' }));

    await clearAccount('s1');
    expect(await namesIn(dbName)).toEqual([]);
    expect(readSyncFolderId(dbName)).toBeNull();
    expect(otherAccounts('x')).toEqual([]);
    expect(currentIdentity()).toBe('guest');
  });

  it('otherAccounts 不含自己', async () => {
    initAccounts();
    await claimAccount({ sub: 's1', name: '甲', ownsFolder: owns('none') });
    await claimAccount({ sub: 's2', name: '乙', ownsFolder: owns('none') });
    expect(otherAccounts('s1')).toEqual([{ sub: 's2', name: '乙', dbName: `${CENTER.dbName}-u-s2` }]);
  });
});
