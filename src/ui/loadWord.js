export const WORD_NOT_LOADED = 'Word 功能下載失敗，請確認網路連線後重新整理頁面';

export const loadWord = () => import('../word.js').catch(() => { throw new Error(WORD_NOT_LOADED); });
