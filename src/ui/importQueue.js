import { showToast } from './toast.js';
import { WORD_NOT_LOADED } from './loadWord.js';
import { logProblem } from './problemLog.js';

// Processes a multi-file selection one at a time: parses the next file, shows its own
// preview/confirm screen, and — whether the user confirms or cancels that one — moves on to
// the next file in the queue, rather than dropping back to the list until every selected file
// has had its own turn. A file that fails to parse is skipped (not aborting the rest of the
// batch); every skipped filename is reported together in one summary once the whole queue
// finishes, since the preview screens that follow would otherwise overwrite a per-file error
// before the person ever saw it. A successful import instead gets its own toast the instant it
// happens (see toast.js) — the screen jumps straight to the next file's preview (or back to the
// list, on the last file), so a summary shown only at the very end would be too late for anyone
// to connect it back to which confirm click it was for.
// Says why a file was skipped, so the teacher knows what to do about it.
function skipReason(file, err) {
  if (/\.doc$/i.test(file.name)) return '舊版 .doc 檔，請用 Word 另存為 .docx 再匯入';
  if (err?.message === WORD_NOT_LOADED) return WORD_NOT_LOADED;
  if (err?.message === '無法辨識檔案類型') return '看不出是哪一種表單';
  return '檔案可能已損壞，或不是 Word 的 .docx 檔';
}

export async function processImportQueue(files, { parseFn, renderPreview, container, backToList }) {
  const queue = Array.from(files);
  const skipped = [];

  async function next(index) {
    if (index >= queue.length) {
      await backToList();
      if (skipped.length > 0) {
        const importErrorEl = container.querySelector('[data-error="import"]');
        if (importErrorEl) importErrorEl.textContent = `以下檔案無法讀取，已略過：${skipped.join('、')}`;
      }
      return;
    }

    const file = queue[index];
    let parsed;
    try {
      parsed = await parseFn(file);
    } catch (err) {
      logProblem('讀取 Word', err);
      skipped.push(`${file.name}（${skipReason(file, err)}）`);
      await next(index + 1);
      return;
    }

    renderPreview(container, {
      parsed,
      onCancel: () => next(index + 1),
      onImported: () => {
        showToast(`已成功匯入：${file.name}`);
        next(index + 1);
      },
    });
  }

  await next(0);
}
