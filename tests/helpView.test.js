import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHelpView } from '../src/ui/helpView.js';
import { HELP_CHAPTERS, HELP_VIDEOS, HELP_VIDEO_OUTDATED } from '../src/ui/helpContent.js';

const phone = () => vi.stubGlobal('matchMedia', query => ({ matches: query.includes('max-width') }));
const heads = container => [...container.querySelectorAll('.help-ch__head')];
const allDemos = HELP_CHAPTERS.flatMap(chapter => chapter.demos || []);

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('renderHelpView', () => {
  it('shows every chapter, all closed — the video comes first', async () => {
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    expect(heads(container).map(h => h.querySelector('.help-ch__title').firstChild.textContent)).toEqual(
      HELP_CHAPTERS.map(c => c.title)
    );
    expect(heads(container).map(h => h.getAttribute('aria-expanded'))).toEqual(
      HELP_CHAPTERS.map(() => 'false')
    );
    expect(container.querySelector('.help-video').compareDocumentPosition(container.querySelector('.help-chapters')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('opens and closes a chapter from its header, leaving the others alone', async () => {
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    const [first, second] = heads(container);
    first.click();
    second.click();
    expect(second.getAttribute('aria-expanded')).toBe('true');
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector(`#${second.getAttribute('aria-controls')}`).inert).toBe(false);
    second.click();
    expect(second.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector(`#${second.getAttribute('aria-controls')}`).inert).toBe(true);
  });

  it('defaults to 電腦版 on a computer and 手機版 on a phone', async () => {
    const desk = document.createElement('div');
    await renderHelpView(desk, { onBack: () => {} });
    expect(desk.querySelector('.help-view').dataset.mode).toBe('desk');

    phone();
    const onPhone = document.createElement('div');
    await renderHelpView(onPhone, { onBack: () => {} });
    expect(onPhone.querySelector('.help-view').dataset.mode).toBe('phone');
  });

  it('the 手機版／電腦版 switch redraws the demos and is remembered', async () => {
    // A demo whose steps are the same in both modes, so step numbers line up.
    const demo = allDemos.find(
      d => !d.modes && d.steps.every(s => !s.modes) && d.steps.some(s => typeof s.cap !== 'string' && s.cap.desk !== s.cap.phone)
    );
    const step = demo.steps.findIndex(s => typeof s.cap !== 'string' && s.cap.desk !== s.cap.phone);
    const captionOf = container =>
      container.querySelector(`.help-demo[data-demo="${demo.id}"] .help-demo__steps [data-go="${step}"]`).textContent;

    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    expect(captionOf(container)).toContain(demo.steps[step].cap.desk);
    container.querySelector('.help-seg [data-mode="phone"]').click();
    expect(container.querySelector('.help-view').dataset.mode).toBe('phone');
    expect(container.querySelector('.help-seg [data-mode="phone"]').getAttribute('aria-checked')).toBe('true');
    expect(captionOf(container)).toContain(demo.steps[step].cap.phone);

    const again = document.createElement('div');
    await renderHelpView(again, { onBack: () => {} });
    expect(again.querySelector('.help-view').dataset.mode).toBe('phone');
  });

  it('hides a demo meant for the other kind of device', async () => {
    const phoneOnly = allDemos.find(d => d.modes && d.modes.length === 1 && d.modes[0] === 'phone');
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    expect(container.querySelector(`.help-demo[data-demo="${phoneOnly.id}"]`).hidden).toBe(true);
    container.querySelector('.help-seg [data-mode="phone"]').click();
    expect(container.querySelector(`.help-demo[data-demo="${phoneOnly.id}"]`).hidden).toBe(false);
  });

  it('← 返回首頁 calls onBack', async () => {
    const container = document.createElement('div');
    let backed = false;
    await renderHelpView(container, { onBack: () => { backed = true; } });
    container.querySelector('[data-action="back"]').click();
    expect(backed).toBe(true);
  });

  it('keeps the 此功能僅網頁版提供 note only in the offline build', async () => {
    const offline = document.createElement('div');
    await renderHelpView(offline, { onBack: () => {} });
    expect(offline.textContent).toContain('此功能僅網頁版提供');
    const hosted = document.createElement('div');
    await renderHelpView(hosted, { onBack: () => {}, hosted: true });
    expect(hosted.textContent).not.toContain('此功能僅網頁版提供');
  });

  it('shows the video for the chosen 手機版／電腦版, with its chapter list', async () => {
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    const cover = () => container.querySelector('.help-video__cover');
    expect(cover().href).toBe(`https://youtu.be/${HELP_VIDEOS.desk.id}`);
    expect(container.querySelector('.help-video__chapters').textContent).toContain('1:02管理幼兒');

    container.querySelector('.help-seg [data-mode="phone"]').click();
    expect(cover().href).toBe(`https://youtu.be/${HELP_VIDEOS.phone.id}`);
    expect(container.querySelector('.help-video__chapters').textContent).toContain('1:01管理幼兒');
  });

  it('offline: the video and every 看影片的這一段 open YouTube in a new tab at that time', async () => {
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {} });
    const jump = container.querySelector('#help-panel-children .help-video__jump');
    expect(jump.href).toBe(`https://youtu.be/${HELP_VIDEOS.desk.id}?t=62`);
    expect(jump.target).toBe('_blank');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    container.querySelector('.help-video__cover').dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(container.querySelector('.help-video iframe')).toBeNull();
  });

  it('on the web: plays in the page, and 看影片的這一段 jumps the player to that chapter', async () => {
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {}, hosted: true });
    container.querySelector('.help-video__cover').click();
    const src = () => container.querySelector('.help-video iframe').src;
    expect(src()).toContain(`https://www.youtube-nocookie.com/embed/${HELP_VIDEOS.desk.id}?`);
    expect(src()).toContain('autoplay=1');

    container.querySelector('#help-panel-children .help-video__jump').click();
    expect(src()).toContain('start=62');
  });
});

describe('helpView: videos re-recorded 2026-11', () => {
  it('points at the new videos and notes only the backup chapter (登出 changed) as an older screen', async () => {
    const { renderHelpView } = await import('../src/ui/helpView.js');
    expect(HELP_VIDEOS.desk.id).toBe('RnWRISdx9Ns');
    expect(HELP_VIDEOS.phone.id).toBe('45E3rnpWprg');
    const container = document.createElement('div');
    await renderHelpView(container, { onBack: () => {}, hosted: true });
    expect(container.querySelectorAll('.help-video__outdated').length).toBe(HELP_VIDEO_OUTDATED.size * 2); // one note per video (desk + phone)
  });
});
