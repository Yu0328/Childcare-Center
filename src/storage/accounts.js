import { setActiveDbName, deleteDatabase, newUid } from './dbCore.js';
import { readSyncFolderId, clearSyncFolderId } from './syncStateDb.js';
import { readSyncMode } from '../sync/googleAuth.js';
import { CENTER } from '../centers.js';

// Which database each identity on this device uses: { identity, guestDb, pendingDb, users: { [sub]: { dbName, name, declinedGuest } } }.
// identity is 'guest', 'pending' (old data not yet matched to an account) or a Google sub.
// Data is never copied between databases, only re-pointed here.
export const ACCOUNTS_KEY = `${CENTER.storagePrefix}-accounts`;

// This tab's own identity, so reloading this tab reopens its account rather than whichever one another tab signed in last.
const TAB_IDENTITY_KEY = `${CENTER.storagePrefix}-tab-identity`;

function read() { return JSON.parse(localStorage.getItem(ACCOUNTS_KEY)); }
function write(table) { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(table)); }
// A guest database can be adopted by an account, so the next guest needs a fresh name.
function newGuestDb() { return `${CENTER.dbName}-guest-${newUid()}`; }

export function initAccounts() {
  if (!read()) {
    // Data synced in Google mode belongs to whichever account owns that folder — keep it out of
    // the guest's reach until that account signs in. Anything else was already visible as guest.
    write(readSyncMode() === 'google' && readSyncFolderId(CENTER.dbName)
      ? { identity: 'pending', pendingDb: CENTER.dbName, guestDb: newGuestDb(), users: {} }
      : { identity: 'guest', guestDb: CENTER.dbName, pendingDb: null, users: {} });
    // A tab identity from before the migration names databases of the old layout: the migrated one wins.
    rememberTabIdentity(currentIdentity());
  }
  setActiveDbName(dbForIdentity(startIdentity()));
}

export function rememberTabIdentity(identity) {
  try { sessionStorage.setItem(TAB_IDENTITY_KEY, identity); } catch { /* storage blocked: falls back to the device-wide identity */ }
}

// The identity this tab had before its reload. If the table no longer has it (cleared), the guest —
// never the device-wide identity, which may be another person. A tab with none uses the device-wide one.
export function startIdentity() {
  let saved = null;
  try { saved = sessionStorage.getItem(TAB_IDENTITY_KEY); } catch { /* as above */ }
  if (!saved) return currentIdentity();
  return dbForIdentity(saved) ? saved : 'guest';
}

export function currentIdentity() { return read().identity; }

export function dbForIdentity(identity = currentIdentity()) {
  const table = read();
  if (identity === 'guest') return table.guestDb;
  if (identity === 'pending') return table.pendingDb;
  return table.users[identity]?.dbName;
}

// Which identity owns a database, and its name. Another tab may have signed in someone else since
// this tab opened, so a tab asks by the database it has open, not by the device-wide identity.
export function accountForDb(dbName) {
  const table = read();
  if (dbName === table.guestDb) return { identity: 'guest', name: '' };
  if (dbName === table.pendingDb) return { identity: 'pending', name: '' };
  const found = Object.entries(table.users).find(([, user]) => user.dbName === dbName);
  return found ? { identity: found[0], name: found[1].name } : { identity: null, name: '' };
}

export function useGuest() {
  const table = read();
  write({ ...table, identity: 'guest' });
  return table.guestDb;
}

export async function claimAccount({ sub, name, ownsFolder }) {
  const table = read();
  let isNew = false;
  // name undefined = not known here (an old reload stash): keep the stored one.
  if (table.users[sub]) {
    if (name !== undefined) table.users[sub].name = name;
  } else {
    // ownsFolder answers false for a folder this account can't see; any other error (offline,
    // 5xx) fails the sign-in before anything is written, or the owner would be stuck with an empty database.
    const owns = table.pendingDb ? await ownsFolder(readSyncFolderId(table.pendingDb)) : false;
    let dbName;
    if (owns) {
      dbName = table.pendingDb;
      table.pendingDb = null;
    } else {
      dbName = `${CENTER.dbName}-u-${sub}`;
      isNew = true;
    }
    table.users[sub] = { dbName, name: name ?? '', declinedGuest: null };
  }
  table.identity = sub;
  write(table);
  return { dbName: table.users[sub].dbName, isNew };
}

export function guestDecision(sub, fingerprint) {
  return read().users[sub]?.declinedGuest === fingerprint ? 'skip' : 'ask';
}

export function declineGuest(sub, fingerprint) {
  const table = read();
  table.users[sub].declinedGuest = fingerprint;
  write(table);
}

// The caller counts the account's unsynced changes: deleting that database would lose them.
export async function adoptGuest(sub, { accountUnsynced }) {
  if (accountUnsynced > 0) return 'blocked';
  const table = read();
  const old = table.users[sub]?.dbName;
  table.users[sub] = { ...table.users[sub], dbName: table.guestDb };
  table.guestDb = newGuestDb();
  // Re-point first: a crash before the delete leaves an orphan database, never a pointer to a deleted one.
  write(table);
  if (old && old !== table.users[sub].dbName) {
    await deleteDatabase(old);
    clearSyncFolderId(old);
  }
  return 'adopted';
}

export async function clearAccount(sub) {
  const table = read();
  const { dbName } = table.users[sub];
  await deleteDatabase(dbName);
  clearSyncFolderId(dbName);
  delete table.users[sub];
  table.identity = 'guest';
  write(table);
}

export function otherAccounts(sub) {
  return Object.entries(read().users)
    .filter(([other]) => other !== sub)
    .map(([other, { name, dbName }]) => ({ sub: other, name, dbName }));
}
