// Its own module so screens that only show a date don't pull in the docx library.
// 2024-11-01 -> 113/11/01
export function toRocDate(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate ?? ''));
  if (!match) return String(isoDate ?? '');
  return `${Number(match[1]) - 1911}/${match[2]}/${match[3]}`;
}
