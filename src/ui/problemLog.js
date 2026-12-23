import { CENTER } from '../centers.js';

// What went wrong on this device, for the teacher to copy and send (操作說明, at the bottom) — the
// screens themselves only say 「失敗，請再試一次」. Never sent anywhere by itself, and holds nothing
// about the children: see scrub().
const KEY = `${CENTER.storagePrefix}-problems`;
const MAX_KINDS = 20;

let version = '';
export const setAppVersion = value => { version = value; };

// An error message can quote what was being read (a name, a line of a backup): quoted parts, everything
// that isn't plain English and long numbers (birthdates) are dropped.
const scrub = text => String(text)
  .replace(/「.*」|".*"/gs, '…')
  .replace(/[^\x20-\x7e]+/g, '…')
  .replace(/\d{4,}(-\d+)*/g, '#')
  .slice(0, 200);

// Only `file:line:column` of each step: a path can hold the computer's user name. The hosted page has no
// file name (its address ends in /).
const places = stack => [...String(stack ?? '').matchAll(/\/([\w.-]*:\d+:\d+)\)?\s*$/gm)].map(match => match[1]).slice(0, 4);

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

// Must never throw: it runs inside the handling of another error.
export function logProblem(action, err) {
  try {
    const problem = { action, name: scrub(err?.name ?? typeof err), message: scrub(err?.message ?? ''), at: places(err?.stack), version };
    const same = other => ['action', 'name', 'message', 'version'].every(key => other[key] === problem[key]) && String(other.at) === String(problem.at);
    const all = read();
    const count = (all.find(same)?.count ?? 0) + 1;
    localStorage.setItem(KEY, JSON.stringify([...all.filter(other => !same(other)), { ...problem, count, time: new Date().toISOString() }].slice(-MAX_KINDS)));
  } catch {
    // storage blocked or full — nothing to keep it in
  }
}

export function problemReport() {
  const problems = read().reverse().map(({ time, action, name, message, at, count, version: when }) =>
    `${new Date(time).toLocaleString('zh-TW', { hour12: false })}｜${action}｜${count} 次｜版本 ${when}\n  ${name}: ${message}\n  ${at.join(' < ')}`);
  return [`公托：${CENTER.id}`, `版本：${version}`, `瀏覽器：${navigator.userAgent}`, '', ...(problems.length > 0 ? problems : ['沒有記錄到問題'])].join('\n');
}
