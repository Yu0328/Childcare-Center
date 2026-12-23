import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { logProblem, problemReport, setAppVersion } from '../src/ui/problemLog.js';
import { oneAtATime } from '../src/ui/oneAtATime.js';
import { renderHelpView } from '../src/ui/helpView.js';
import { mountApp } from '../src/app.js';

const errorWith = (message, stack = '') => Object.assign(new TypeError(message), { stack });

describe('問題資訊', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('記下動作、錯誤種類、訊息和程式位置，附上公托和版本', () => {
    setAppVersion('abc123');
    logProblem('匯出總表', errorWith("Cannot read properties of undefined (reading 'x')", 'TypeError\n    at foo (https://a.b/yuying/index.html:12:345)'));
    const report = problemReport();
    for (const text of ['yuying', 'abc123', '匯出總表', 'TypeError', "reading 'x'", 'index.html:12:345']) expect(report).toContain(text);
  });

  it('不留下幼兒姓名、生日、紀錄內容或電腦使用者名稱', () => {
    logProblem('匯出', errorWith('讀取「Amy 說「hi」 Bob」的紀錄失敗：陳小安 2024-06-20'));
    logProblem('匯入', errorWith('Unexpected token, ..."name":"Cathy","birthDate":"2024-06-21"... is not valid JSON'));
    logProblem('載入', errorWith('boom', 'Error: David\n    at x (file:///C:/Users/Teacher/Desktop/TableC.html:9:8)\nrun@file:///C:/Users/Teacher/a.js:7:6'));
    const kept = problemReport() + localStorage.getItem('c-form-problems');
    for (const secret of ['Amy', 'Bob', 'hi', '陳小安', '2024', 'Cathy', 'David', 'Teacher', 'Desktop']) expect(kept).not.toContain(secret);
    expect(kept).toContain('TableC.html:9:8');
    expect(kept).toContain('a.js:7:6');
  });

  it('網址結尾是 / 時（老師平常開的網址），位置還是記得到', () => {
    logProblem('匯出', errorWith('boom', 'TypeError: boom\n    at a (https://x.io/Childcare-Center/yuying/:41:907)\n    at async https://x.io/Childcare-Center/yuying/:42:11\nb@https://x.io/Childcare-Center/yuying/:43:12'));
    expect(problemReport()).toContain(':41:907 < :42:11 < :43:12');
  });

  it('相同的只加次數；最多留 20 種，丟最舊的', () => {
    for (let i = 0; i < 50; i += 1) logProblem('同步', errorWith('Failed to fetch'));
    expect(problemReport()).toContain('50 次');
    for (let i = 0; i < 20; i += 1) logProblem(`動作${i}`, errorWith('x'));
    expect(JSON.parse(localStorage.getItem('c-form-problems'))).toHaveLength(20);
    expect(problemReport()).not.toContain('同步');
  });

  it('不是 Error 的、存不進去的、存壞的，都不會再出錯', () => {
    logProblem('a', undefined);
    logProblem('b', 'text');
    localStorage.setItem('c-form-problems', '{bad');
    expect(() => logProblem('c', new Error('x'))).not.toThrow();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(() => logProblem('d', new Error('x'))).not.toThrow();
  });

  it('按鈕自己沒接住的錯誤、整頁沒接住的錯誤都會記下', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await oneAtATime(async () => { throw new RangeError('one'); })({});
    mountApp(document.createElement('div'));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new SyntaxError('two') }));
    window.dispatchEvent(Object.assign(new Event('error'), { error: new EvalError('three') }));
    for (const name of ['RangeError', 'SyntaxError', 'EvalError']) expect(problemReport()).toContain(name);
  });

  it('操作說明最下面看得到內容，按了就複製；不能複製時選取文字', async () => {
    logProblem('匯出總表', errorWith('boom'));
    const container = document.createElement('div');
    document.body.append(container);
    await renderHelpView(container, { onBack: () => {} });
    const text = container.querySelector('.help-problem textarea');
    expect(text.value).toContain('匯出總表');
    const writeText = vi.fn().mockResolvedValue();
    vi.stubGlobal('navigator', { userAgent: 'test', clipboard: { writeText } });
    container.querySelector('[data-action="copy-problems"]').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('已複製'));
    expect(writeText).toHaveBeenCalledWith(text.value);
    writeText.mockRejectedValue(new Error('denied'));
    container.querySelector('[data-action="copy-problems"]').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('請自行複製'));
    expect(text.selectionEnd).toBe(text.value.length);
    vi.unstubAllGlobals();
    container.remove();
  });
});
