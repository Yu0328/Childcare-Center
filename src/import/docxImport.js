import JSZip from 'jszip';
import { decodeXmlText } from './xmlText.js';
import { getIndicator, normalizeIndicatorCode, unresolvedIndicatorWarning } from '../data/indicators.js';

// One line per paragraph: a typed multi-line note is exported one paragraph per line (see
// docxShared.js textParagraphs), and a legacy multi-paragraph note shouldn't run together either.
function cellText(cellXml) {
  return [...cellXml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
    .map(p => [...p[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(match => decodeXmlText(match[1])).join('').trim())
    .join('\n')
    .trim();
}

function cellsForRow(rowXml) {
  return [...rowXml.matchAll(/<w:tc>([\s\S]*?)<\/w:tc>/g)].map(match => cellText(match[1]));
}

function rowsOf(documentXml) {
  return [...documentXml.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)].map(match => match[0]);
}

function extractHeaderText(headerXml) {
  const paragraphs = [...headerXml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)].map(match =>
    [...match[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(t => decodeXmlText(t[1])).join('')
  );
  return paragraphs.join(' ');
}

// ROC "113/11/01" -> "2024-11-01"
function rocDateToIso(rocDate) {
  const match = /^(\d{1,3})\/(\d{1,2})\/(\d{1,2})$/.exec(rocDate.trim());
  if (!match) return null;
  const [, rocYear, month, day] = match;
  return `${Number(rocYear) + 1911}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

// "實施時間" appears in real legacy files in several shapes: the canonical full-width "114年08月",
// a dot-separated single value "114.8", a dot-separated RANGE "114.8-115.04" (a record spanning
// several months, common in real total-form headers), or a same-year shorthand RANGE
// "115.3 月-7 月" where only the start repeats the "月" character and the end is just a bare month
// number with no year of its own (implicitly the same year as the start). The separator between
// the two dates tolerates the fullwidth "－" and "~"/"～" as well as the ASCII hyphen, since real
// files use all of them. A matched range is returned in the app's own "起年月-迄年月" range shape
// (see aggregateCoursePlan.js's combinedPeriodRange), keeping the file's own start-before-end
// order rather than re-sorting, since the source document already states it correctly either way.
export function parsePeriodFromHeaderText(headerText) {
  // A canonical-format RANGE ("114年08月-115年04月") — what this app's own exporter writes when
  // form.period is itself already a range (see aggregateCoursePlan.js / formListView.js) — must be
  // checked before the single canonicalMatch below, or that pattern greedily matches just the
  // first "年...月" pair and silently drops everything after the dash on re-import.
  const canonicalRangeMatch = /實施時間[：:]\s*(\d{1,3})年\s*(\d{1,2})月\s*[-－~～]\s*(\d{1,3})年\s*(\d{1,2})月/.exec(headerText);
  if (canonicalRangeMatch) {
    const [, y1, m1, y2, m2] = canonicalRangeMatch;
    const start = `${y1}年${m1.padStart(2, '0')}月`;
    const end = `${y2}年${m2.padStart(2, '0')}月`;
    return start === end ? start : `${start}-${end}`;
  }

  const rangeMatch = /實施時間[：:]\s*(\d{1,3})\.(\d{1,2})\s*[-－~～]\s*(\d{1,3})\.(\d{1,2})/.exec(headerText);
  if (rangeMatch) {
    const [, y1, m1, y2, m2] = rangeMatch;
    const start = `${y1}年${m1.padStart(2, '0')}月`;
    const end = `${y2}年${m2.padStart(2, '0')}月`;
    return start === end ? start : `${start}-${end}`;
  }

  const sameYearShorthandMatch = /實施時間[：:]\s*(\d{1,3})\.(\d{1,2})\s*月\s*[-－~～]\s*(\d{1,2})\s*月/.exec(headerText);
  if (sameYearShorthandMatch) {
    const [, year, m1, m2] = sameYearShorthandMatch;
    const start = `${year}年${m1.padStart(2, '0')}月`;
    const end = `${year}年${m2.padStart(2, '0')}月`;
    return start === end ? start : `${start}-${end}`;
  }

  const dotMatch = /實施時間[：:]\s*(\d{1,3})\.(\d{1,2})/.exec(headerText);
  if (dotMatch) return `${dotMatch[1]}年${dotMatch[2].padStart(2, '0')}月`;

  const canonicalMatch = /實施時間[：:]\s*(\d{1,3})年\s*(\d{1,2})月/.exec(headerText);
  if (canonicalMatch) return `${canonicalMatch[1]}年${canonicalMatch[2].padStart(2, '0')}月`;

  return null;
}

function parseHeaderInfo(headerText) {
  // Stops at whitespace or the next label, which some files run straight into the name with no
  // space — the full "出生…" label, not a bare 出, so a name containing 出 isn't cut short.
  const nameMatch = /幼兒姓名[：:]\s*([^\s　]+?)(?=[\s　]|出生(?:日期|年月日)|$)/.exec(headerText);
  const birthMatch = /出生日期[：:]\s*(\d{1,3}\/\d{1,2}\/\d{1,2})/.exec(headerText);

  return {
    name: nameMatch ? nameMatch[1] : null,
    birthDate: birthMatch ? rocDateToIso(birthMatch[1]) : null,
    period: parsePeriodFromHeaderText(headerText),
  };
}

async function findHeaderInfo(zip) {
  const headerFileNames = Object.keys(zip.files).filter(name => /^word\/header\d*\.xml$/.test(name));
  for (const name of headerFileNames) {
    const xml = await zip.file(name).async('text');
    const text = extractHeaderText(xml);
    if (text.includes('幼兒姓名')) {
      return parseHeaderInfo(text);
    }
  }
  return { name: null, birthDate: null, period: null };
}

function inferTier(rawEntries) {
  const counts = new Map();
  for (const entry of rawEntries) {
    if (!entry.indicatorCode || entry.isRemark) continue; // a 備註 row is often another tier's code by design
    // The indicator's own tier, not the raw code prefix: a 25個月以上 file is mostly Ⅶ-coded
    // extension items, and "Ⅶ" is not a tier (see CODE_PREFIX_TIER in indicators.js).
    const prefix = getIndicator(entry.indicatorCode)?.tier ?? entry.indicatorCode.split('-')[0];
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [prefix, count] of counts) {
    if (count > bestCount) {
      best = prefix;
      bestCount = count;
    }
  }
  return best;
}

// The exporter prints a flagged (請假/更換課程) row's date with no ○/△ and prefixes its note with
// the label instead (see docxExport.js formatNoteCell) — reverse that here. A note that was empty
// or already exactly the label prints identically, so either comes back as an empty note.
const FLAGGED_NOTE_LABELS = [['請假', 'absent'], ['更換課程', 'courseChanged']];

function statusAndNote(dateCell, note) {
  if (dateCell.includes('○')) return { status: 'developed', note };
  if (!dateCell.includes('△')) {
    for (const [label, status] of FLAGGED_NOTE_LABELS) {
      if (note.startsWith(label)) return { status, note: note.slice(label.length).replace(/^[\s　]+/, '') };
    }
  }
  return { status: 'developing', note };
}

// A real legacy sample (陳小安C表-2.docx, 林浩宇-C表-...彙整.docx) has 6 columns: 發展領域/領域範疇/
// 指標項次/發展活動/課程實施日期/課程實施記錄, code at index 2. Our own exporter (see docxExport.js)
// now also writes a 備註 column right after 領域範疇 (7 columns total), shifting code/date/note each
// one index over — so a document re-imported after being exported by this app needs the later
// indices, while a real legacy document (no 備註 column) still needs the original ones. The 備註
// column's own content isn't reconstructed on import — it's not this row's own record.
function parseBodyRows(documentXml) {
  const bodyRows = rowsOf(documentXml).slice(2); // the first two rows are the fixed table header
  const rawEntries = [];
  let lastCode = null;
  let inRemarkSection = false;

  for (const rowXml of bodyRows) {
    const cells = cellsForRow(rowXml);

    // Our own exporter's 備註 section (see docxExport.js remarkRow): 發展領域/領域範疇 merge into
    // one "備註" label cell, so each row has 5 cells — label, code, description, date, note. The
    // label only prints on the first row; every 5-cell row after it belongs to the section too.
    if (cells.length === 5 && (inRemarkSection || cells[0] === '備註')) {
      inRemarkSection = true;
      const [, codeCell, description, dateCell, noteCell] = cells;
      if (!codeCell && !description && !dateCell && !noteCell) continue; // the always-present blank row
      const dateMatch = /^(\d{1,2})\/(\d{1,2})/.exec(dateCell);
      const indicatorCode = normalizeIndicatorCode(codeCell);
      rawEntries.push({
        indicatorCode,
        month: dateMatch ? Number(dateMatch[1]) : null,
        day: dateMatch ? Number(dateMatch[2]) : null,
        ...statusAndNote(dateCell, noteCell),
        // Only a code with no indicator of its own prints its activityName in the description
        // column (see generateDocxBlob), so that's the only case it needs restoring.
        activityName: getIndicator(indicatorCode) ? undefined : description || undefined,
        isRemark: true,
      });
      continue;
    }
    if (cells.length < 6) continue;

    const hasRemarkColumn = cells.length >= 7;
    const codeIndex = hasRemarkColumn ? 3 : 2;
    const dateIndex = hasRemarkColumn ? 5 : 4;
    const noteIndex = hasRemarkColumn ? 6 : 5;

    const code = cells[codeIndex] ? normalizeIndicatorCode(cells[codeIndex]) : lastCode;
    lastCode = code;

    const dateCell = cells[dateIndex];
    const note = cells[noteIndex];
    if (!dateCell && !note) continue; // an unfilled placeholder row

    const dateMatch = /^(\d{1,2})\/(\d{1,2})/.exec(dateCell);
    if (!dateMatch) continue; // no usable date on this row

    rawEntries.push({
      indicatorCode: code,
      month: Number(dateMatch[1]),
      day: Number(dateMatch[2]),
      ...statusAndNote(dateCell, note),
    });
  }

  return rawEntries;
}

// The table only stores "MM/DD" per entry, no year. Years are inferred by starting from the
// form's recorded 紀錄年月 and rolling forward one year every time a later row's month is smaller
// than the previous row's — i.e. assuming entries are recorded in chronological order over time.
// That assumption only holds *within one indicator's own entries* (rows are grouped by indicator,
// so indicator B's first entry can easily have an earlier month than indicator A's last entry
// without any year having passed) — so the month/year tracking is scoped per indicator code.
function resolveEntryDates(rawEntries, periodYear, periodStartMonth, periodEnd) {
  const currentYearByIndicator = new Map();
  const lastMonthByIndicator = new Map();

  return rawEntries.map(({ indicatorCode, month, day, status, note, activityName, isRemark }) => {
    const indicator = getIndicator(indicatorCode);
    // A 備註 row can be undated (the remark form doesn't require one), and belongs to this form
    // itself whatever its code — see the tier comment below.
    // Its date can't use the per-indicator rolling below either: 備註 rows aren't in the main
    // table's chronological order, and are mostly a previous tier's entries from before this
    // period — so each takes the latest year that doesn't put it after the period's end.
    if (isRemark) {
      const year = month === null ? null : month > periodEnd.month ? periodEnd.year - 1 : periodEnd.year;
      const date = year === null ? '' : `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return { indicatorCode, date, status, note, description: indicator ? indicator.description : null, tier: null, activityName, isRemark };
    }

    // An indicator's first entry in a period spanning a new year ("114年09月-115年02月"): a month
    // before the start month can only be in the following year.
    const firstEntryYear = periodEnd.year > periodYear && month < periodStartMonth ? periodYear + 1 : periodYear;
    let currentYear = currentYearByIndicator.get(indicatorCode) ?? firstEntryYear;
    const lastMonth = lastMonthByIndicator.get(indicatorCode) ?? null;

    if (lastMonth !== null && month < lastMonth) currentYear += 1;

    currentYearByIndicator.set(indicatorCode, currentYear);
    lastMonthByIndicator.set(indicatorCode, month);

    return {
      indicatorCode,
      date: `${currentYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      status,
      note,
      description: indicator ? indicator.description : null,
      // The entry's own tier, read off its indicator code — not necessarily the document's
      // overall (majority-vote) tier: a child not yet developed into every current-tier
      // indicator can have entries genuinely recorded against an earlier tier's codes.
      // A 備註 row stays with this form (null → the form's own tier on import): it came from this
      // form's 備註 section, and its code not being one of this tier's is what puts it back there.
      tier: isRemark ? null : indicator ? indicator.tier : null,
      ...(isRemark ? { activityName, isRemark } : {}),
    };
  });
}

// `data` is whatever JSZip.loadAsync accepts directly — a File/Blob (as handed over by a file
// input, in the browser) or an ArrayBuffer (as built by hand in tests).
export async function parseDocxImport(data) {
  const zip = await JSZip.loadAsync(data);
  const documentXml = await zip.file('word/document.xml').async('text');

  const headerInfo = await findHeaderInfo(zip);
  const rawEntries = parseBodyRows(documentXml);
  const tier = inferTier(rawEntries);

  const warnings = [];
  if (!headerInfo.name) warnings.push('無法從檔案中判斷幼兒姓名，請手動輸入');
  if (!headerInfo.birthDate) warnings.push('無法從檔案中判斷出生日期，請手動輸入');
  if (!tier) warnings.push('無法從檔案中判斷月齡階段，請手動選擇');
  if (!headerInfo.period) warnings.push('無法從檔案中判斷紀錄年月，日期年份可能不準確，請確認每一筆日期');

  const periodStartMatch = /^(\d+)年(\d+)月/.exec(headerInfo.period ?? '');
  const periodYear = periodStartMatch ? Number(periodStartMatch[1]) + 1911 : new Date().getFullYear();
  const periodStartMonth = periodStartMatch ? Number(periodStartMatch[2]) : 1;
  // A range period's end ("114年08月-115年04月" → 115年04月); a single month is its own end.
  const periodEndMatch = /(\d+)年(\d+)月$/.exec(headerInfo.period ?? '');
  const periodEnd = periodEndMatch
    ? { year: Number(periodEndMatch[1]) + 1911, month: Number(periodEndMatch[2]) }
    : { year: periodYear, month: 12 };
  const entries = resolveEntryDates(rawEntries, periodYear, periodStartMonth, periodEnd);

  const unresolvedCodes = [...new Set(entries.filter(entry => !entry.description && !entry.isRemark).map(entry => entry.indicatorCode))];
  if (unresolvedCodes.length > 0) {
    warnings.push(unresolvedIndicatorWarning(unresolvedCodes));
  }

  return {
    child: { name: headerInfo.name, birthDate: headerInfo.birthDate },
    tier,
    period: headerInfo.period,
    entries,
    warnings,
  };
}
