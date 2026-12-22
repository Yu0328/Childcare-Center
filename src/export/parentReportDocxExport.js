import {
  AlignmentType, Document, Header, HeightRule, HorizontalPositionRelativeFrom, ImageRun, Packer,
  Paragraph, ShadingType, Table, TableCell, TableRow, TableLayoutType, TextRun, TextWrappingSide,
  TextWrappingType, VerticalAlign, VerticalMergeType, VerticalPositionRelativeFrom, WidthType,
} from 'docx';
import { TIERS, DOMAINS, getIndicator, compareIndicatorCodesForTier } from '../data/indicators.js';
import { downloadBlob } from './downloadBlob.js';
import { blobToArrayBuffer } from '../storage/dbCore.js';
import {
  FONT, DEFAULT_TEXT_SIZE, PAGE_SIZE, HEADER_ICON_EMU, EMU_PER_PIXEL,
  textParagraph, textParagraphs, emptyParagraph, headerIconRunBehindText,
} from './docxShared.js';
import { toRocDate } from './rocDate.js';
import { calculateAgeInMonths } from '../domain/ageTier.js';
import { validCaptionGroups } from '../domain/highlightCaptions.js';
import { CENTER } from '../centers.js';

// This document type ("每月課程計畫表" / "每月嬰幼兒適性發展紀錄表") is issued under a different
// institution name than 適性總表's C表 sample — copied verbatim from the real reference PDF header.
// Per 公托, from src/centers.js.
const INSTITUTION_NAME = CENTER.institution;

// Page margins in twips, copied from the real reference sample's <w:pgMar> — narrower and uniform
// on all four sides, unlike 適性總表's C表 margins. Do not reuse docxExport.js's PAGE_MARGIN.
const PAGE_MARGIN = { top: 720, right: 720, bottom: 720, left: 720, header: 851, footer: 992 };

// Title size in half-points: 36 half-points = 18pt (適性總表 uses 34 = 17pt — different, verified
// against the real sample, do not "fix" to match).
const TITLE_SIZE = 36;

// 課程計畫表 column widths in DXA, copied from the real sample's <w:tblGrid>: 發展領域｜指標｜
// 活動名稱/能力指標｜課程實施日期｜說明.
const COURSE_PLAN_COLUMN_WIDTHS = [1489, 1122, 2966, 1570, 3616];
const COURSE_PLAN_TABLE_WIDTH_DXA = COURSE_PLAN_COLUMN_WIDTHS.reduce((sum, w) => sum + w, 0);
const TABLE_CELL_MARGIN_DXA = 115;

// Domain cell shading fills, read directly from the real sample's <w:shd w:fill="...">, keyed by
// the same domain id (1-5) used in src/data/indicators.js. Do not invent different colors — these
// are the actual template's colors, not a UI aesthetic choice.
const DOMAIN_FILL_COLORS = { 1: 'FBE4D5', 2: 'FFE1FF', 3: 'FFF2CC', 4: 'BDD6EE', 5: '9CC2E5' };

// Every full-width section header bar in the SECOND table (適性發展紀錄表 domain bars, 行為觀察
// bars, and the 點滴分享 bar) is the same single fill in the real samples — verified against the
// reference sample's OOXML, where all six such bar rows carry w:fill="F7CAAC", and confirmed by
// pixel-sampling the rendered reference PDF. The per-domain DOMAIN_FILL_COLORS palette above
// applies ONLY to the 課程計畫表 table's 發展領域 column; do not reuse it for these bars.
const SECTION_HEADER_FILL = 'F7CAAC';

// "19-24個月" (as stored in TIERS[].label) -> "(19~24 個月)", matching the real sample's title
// formatting exactly (tilde instead of hyphen, a space before 個月, wrapped in parentheses).
function parentReportTierLabel(tierCode) {
  const tier = TIERS.find(t => t.code === tierCode);
  if (!tier) return '';
  return `(${tier.label.replace(/(\d+)-(\d+)個月/, '$1~$2 個月')})`;
}

// Mirrors docxExport.js's buildIndicatorRowGroups: groups CoursePlanEntries so the 發展領域 column
// can merge across every entry that shares a domain, and the 指標/活動名稱 columns can merge across
// every occurrence row of one entry. Domain is looked up via the entry's own indicatorCode (not
// stored redundantly on the entry) so it always reflects the current indicator reference data.
export function buildCoursePlanRowGroups(entries, occurrencesByEntryId, tier) {
  // Fix 3: entries can arrive in arbitrary (e.g. IndexedDB insertion) order with domains
  // interleaved. The vertical-merge grouping below assumes same-domain entries are already
  // contiguous, so sort a COPY (never mutate the caller's array) by domain, then within the
  // domain by compareIndicatorCodesForTier (report tier first, earlier-tier entries after),
  // before grouping. Unresolvable codes sort to the end.
  const compareCodes = compareIndicatorCodesForTier(tier);
  const domainOf = entry => getIndicator(entry.indicatorCode)?.domain ?? Infinity;
  const sortedEntries = [...entries].sort((a, b) =>
    domainOf(a) !== domainOf(b) ? domainOf(a) - domainOf(b) : compareCodes(a.indicatorCode, b.indicatorCode)
  );

  let previousDomain = null;

  return sortedEntries.map(entry => {
    const indicator = getIndicator(entry.indicatorCode);
    const domain = indicator ? indicator.domain : null;
    const isFirstEntryOfDomain = domain !== previousDomain;
    previousDomain = domain;

    const occurrences = occurrencesByEntryId[entry.id] || [];
    const rows =
      occurrences.length === 0
        ? [{ date: '', status: null, absent: false, courseChanged: false, note: '' }]
        : occurrences.map(o => ({ date: o.date, status: o.status, absent: o.absent, courseChanged: o.courseChanged, note: o.note }));

    return { entry, indicator, domain, rows, isFirstEntryOfDomain };
  });
}

const CENTERED = { alignment: AlignmentType.CENTER };

function cellWidth(index) {
  return { size: COURSE_PLAN_COLUMN_WIDTHS[index], type: WidthType.DXA };
}

function coursePlanHeaderRow() {
  // The 課程實施日期 header is four separate short paragraphs in the real sample, not one long
  // string left to wrap: at this column's width (1570 DXA) a single string wraps mid-word into
  // "課程實施日／期【已發展／○】" instead of the sample's clean 課程／實施日期／【已發展○】／【發展中△】.
  const labels = ['發展領域', '指標', '活動名稱/能力指標', '課程\n實施日期\n【已發展○】\n【發展中△】', '說明'];
  return new TableRow({
    children: labels.map((label, index) =>
      new TableCell({
        width: cellWidth(index),
        verticalAlign: VerticalAlign.CENTER,
        children: label.split('\n').map(line => textParagraph(line, CENTERED)),
      })
    ),
  });
}

function mergedCell(index, children, isFirstRowOfMerge, extra = {}) {
  return new TableCell({
    width: cellWidth(index),
    verticalAlign: VerticalAlign.CENTER,
    verticalMerge: isFirstRowOfMerge ? VerticalMergeType.RESTART : VerticalMergeType.CONTINUE,
    children: isFirstRowOfMerge ? children : [emptyParagraph()],
    ...extra,
  });
}

// achieved/"developing" occurrences print a plain "MM/DD" + status glyph; an absent or
// course-changed occurrence instead prints the same "MM/DD" (no glyph) with a strikethrough run,
// per the real sample. 發展中△、請假、or 更換課程 occurrences also print in red, matching the
// browser UI's .entry-row__date--flag treatment, so they stand out from a plain 已發展○ row in the
// printed document too.
function isStruckRow(row) {
  return Boolean(row.absent || row.courseChanged);
}

function isFlaggedRow(row) {
  return Boolean(row.absent || row.courseChanged || row.status === 'developing');
}

// Mirrors docxExport.js's FLAGGED_STATUS_LABELS/formatNoteCell: 請假/更換課程 prints in the 說明
// column itself rather than relying on the strikethrough alone to convey why. absent wins if
// somehow both are set (mutually exclusive in the UI, but matches aggregateCoursePlan.js's rule).
const FLAGGED_STATUS_LABELS = { absent: '請假', courseChanged: '更換課程' };

function flaggedLabelFor(row) {
  if (row.absent) return FLAGGED_STATUS_LABELS.absent;
  if (row.courseChanged) return FLAGGED_STATUS_LABELS.courseChanged;
  return null;
}

function formatNoteText(row) {
  const label = flaggedLabelFor(row);
  if (!label) return String(row.note ?? '');
  const note = String(row.note ?? '').trim();
  if (!note || note === label) return label;
  return `${label}　${row.note}`;
}

function occurrenceDateRun(row) {
  if (!row.date) return new TextRun({ text: '', font: { ascii: FONT, eastAsia: FONT, hAnsi: FONT, cs: FONT }, size: DEFAULT_TEXT_SIZE });
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(row.date);
  const formatted = match ? `${match[2]}/${match[3]}` : row.date;
  const glyph = isStruckRow(row) ? '' : row.status === 'developed' ? '○' : row.status === 'developing' ? '△' : '';
  return new TextRun({
    text: `${formatted}${glyph}`,
    font: { ascii: FONT, eastAsia: FONT, hAnsi: FONT, cs: FONT },
    size: DEFAULT_TEXT_SIZE,
    ...(isStruckRow(row) ? { strike: true } : {}),
    ...(isFlaggedRow(row) ? { color: 'FF0000' } : {}),
  });
}

// One paragraph per typed line, each keeping a flagged row's strikethrough/red.
function occurrenceNoteParagraphs(row) {
  return formatNoteText(row).split('\n').map(line => new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({
      text: line,
      font: { ascii: FONT, eastAsia: FONT, hAnsi: FONT, cs: FONT },
      size: DEFAULT_TEXT_SIZE,
      ...(isStruckRow(row) ? { strike: true } : {}),
      ...(isFlaggedRow(row) ? { color: 'FF0000' } : {}),
    })],
  }));
}

function coursePlanBodyRow(group, row, { isFirstRowOfDomain, isFirstRowOfEntry, fillHeight }) {
  const domainName = group.indicator ? group.indicator.domainName : '';
  const description = group.entry.indicatorText || '';
  // Fix 2: domain shading spans the entire row in the real sample, not just the 發展領域 column —
  // applied to all five columns, including the two vertically-merged columns (1指標, 2活動名稱)
  // that previously had none.
  const domainShading = { shading: { type: ShadingType.CLEAR, color: 'auto', fill: DOMAIN_FILL_COLORS[group.domain] || 'FFFFFF' } };

  return new TableRow({
    cantSplit: true, // a split last row left a near-empty page holding only its final line
    ...(fillHeight ? { height: { value: fillHeight, rule: HeightRule.ATLEAST } } : {}),
    children: [
      mergedCell(0, [textParagraph(domainName, { bold: true, ...CENTERED })], isFirstRowOfDomain, domainShading),
      mergedCell(1, [textParagraph(group.entry.indicatorCode, CENTERED)], isFirstRowOfEntry, domainShading),
      mergedCell(2, [
        textParagraph(`【${group.entry.activityName}】`, CENTERED),
        ...textParagraphs(description, CENTERED),
      ], isFirstRowOfEntry, domainShading),
      new TableCell({
        width: cellWidth(3),
        verticalAlign: VerticalAlign.CENTER,
        ...domainShading,
        children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [occurrenceDateRun(row)] })],
      }),
      new TableCell({
        width: cellWidth(4),
        verticalAlign: VerticalAlign.CENTER,
        ...domainShading,
        children: occurrenceNoteParagraphs(row),
      }),
    ],
  });
}

// ── Filling a short 課程計畫表 down to the page bottom ──────────────────────────────────────
// Word has no "stretch this table to the page" setting, so the rows' natural heights are
// estimated here: a 12pt 標楷體 full-width character is 240 twips wide (half that for ASCII), and
// each line is LINE_TWIPS tall. When the whole table fits on the first page, every body row gets
// the same minimum height H — the tallest H that still fits — so short rows grow evenly while
// rows already taller than H stay as they are. A table that runs past one page is left alone.
// The constants were measured in Word COM on rendered exports (2026-11-04): a 4-line entry adds
// 63.6pt (so 15.6pt a line plus ~0.5pt of border per row); the table's first body row starts
// ~177pt down the page (page header + the 4-line column-header row); the page body ends at
// 841.9 − 36 = 805.9pt. Seen there, the trailing section-break paragraph needs no room of its own.
const LINE_TWIPS = 312;
const ROW_BORDER_TWIPS = 10;
const TABLE_BODY_TOP_TWIPS = 3540;
const PAGE_BODY_BOTTOM_TWIPS = 16118;
// One line of slack, so a slightly short estimate (an unexpected wrap) still stays on page one.
const FILL_TARGET_TWIPS = PAGE_BODY_BOTTOM_TWIPS - TABLE_BODY_TOP_TWIPS - LINE_TWIPS;

function textWidthTwips(text) {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) < 0x2000 ? 120 : 240;
  return width;
}

export function estimateLines(text, columnIndex) {
  const usable = COURSE_PLAN_COLUMN_WIDTHS[columnIndex] - 2 * TABLE_CELL_MARGIN_DXA;
  return String(text ?? '').split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(textWidthTwips(line) / usable)), 0);
}

// Returns the minimum body-row height (twips) that fills the page, or null when the table
// doesn't fit on one page (or there's nothing to fill). A row set to "at least h" renders
// max(its text, h) plus its border.
export function coursePlanFillHeight(groups) {
  const estimated = groups.map(group => ({
    rows: group.rows.map(row => Math.max(1, estimateLines(formatNoteText(row), 4)) * LINE_TWIPS),
    // The 活動名稱 cell spans all of this entry's rows: 【name】 plus its 指標內容 lines.
    merged: (estimateLines(`【${group.entry.activityName}】`, 2) + estimateLines(group.entry.indicatorText || '', 2)) * LINE_TWIPS,
  }));
  const total = h => estimated.reduce((sum, g) => sum + g.rows.length * ROW_BORDER_TWIPS +
    Math.max(g.rows.reduce((s, r) => s + Math.max(r, h), 0), g.merged), 0);
  if (groups.length === 0 || total(0) > FILL_TARGET_TWIPS) return null;
  let low = 0;
  let high = FILL_TARGET_TWIPS;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (total(mid) <= FILL_TARGET_TWIPS) low = mid;
    else high = mid;
  }
  return low;
}

export function buildCoursePlanTable(entries, occurrencesByEntryId, tier) {
  const groups = buildCoursePlanRowGroups(entries, occurrencesByEntryId, tier);
  const fillHeight = coursePlanFillHeight(groups);

  const bodyRows = groups.flatMap((group, groupIndex) =>
    group.rows.map((row, rowIndex) =>
      coursePlanBodyRow(group, row, {
        isFirstRowOfDomain: group.isFirstEntryOfDomain && rowIndex === 0,
        isFirstRowOfEntry: rowIndex === 0,
        fillHeight,
      })
    )
  );

  return new Table({
    width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
    columnWidths: COURSE_PLAN_COLUMN_WIDTHS,
    layout: TableLayoutType.FIXED,
    alignment: AlignmentType.CENTER,
    margins: { left: TABLE_CELL_MARGIN_DXA, right: TABLE_CELL_MARGIN_DXA, marginUnitType: WidthType.DXA },
    rows: [coursePlanHeaderRow(), ...bodyRows],
  });
}

export function groupEntriesByDomain(entries) {
  const order = [];
  const byDomain = new Map();
  for (const entry of entries) {
    if (!byDomain.has(entry.domain)) {
      byDomain.set(entry.domain, []);
      order.push(entry.domain);
    }
    byDomain.get(entry.domain).push(entry);
  }
  // Domain-number order (身體動作 first), matching the on-screen tab — not the order entries were typed.
  return order.sort((a, b) => a - b).map(domain => ({ domain, entries: byDomain.get(domain) }));
}

function fullWidthCell(children, fill) {
  return new TableCell({
    width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
    ...(fill ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill } } : {}),
    children,
  });
}

// Every F7CAAC section bar is kept on the same page as the row under it, so a bar never sits
// alone at the foot of a page with its content starting on the next one.
const SECTION_HEADER_TEXT = { bold: true, keepNext: true, ...CENTERED };

function domainHeaderRow(label, fill) {
  return new TableRow({ children: [fullWidthCell([textParagraph(label, SECTION_HEADER_TEXT)], fill)] });
}

// First-line indent (each paragraph's first line indented, matching the essay-style prose in the
// real sample) — 480 twips ≈ two 標楷體 full-width characters at 12pt. One paragraph per typed line.
function narrativeParagraphs(text) {
  return String(text ?? '').split('\n').map(line => new Paragraph({
    indent: { firstLine: 480 },
    children: [new TextRun({ text: line, font: { ascii: FONT, eastAsia: FONT, hAnsi: FONT, cs: FONT }, size: DEFAULT_TEXT_SIZE })],
  }));
}

function referencedIndicatorLines(courseEntryIds, coursePlanEntriesById) {
  return courseEntryIds
    .map(id => coursePlanEntriesById.get(id))
    .filter(Boolean)
    .map(entry => {
      const indicator = getIndicator(entry.indicatorCode);
      return textParagraph(`${entry.indicatorCode}　${indicator ? indicator.description : ''}`);
    });
}

export function buildDevelopmentRecordTable(developmentRecordEntries, behaviorObservations, coursePlanEntries) {
  const coursePlanEntriesById = new Map(coursePlanEntries.map(e => [e.id, e]));
  const domainGroups = groupEntriesByDomain(developmentRecordEntries);

  const rows = domainGroups.flatMap(({ domain, entries }) => {
    const domainName = DOMAINS.find(d => d.id === domain)?.name;
    return [
      domainHeaderRow(domainName || '', SECTION_HEADER_FILL),
      new TableRow({
        children: [
          fullWidthCell(
            // A blank line between one entry's 指標＋內容 and the next, so they don't run together.
            entries.flatMap((entry, index) => [
              ...(index > 0 ? [emptyParagraph()] : []),
              ...referencedIndicatorLines(entry.courseEntryIds, coursePlanEntriesById),
              ...narrativeParagraphs(entry.narrative),
            ])
          ),
        ],
      }),
    ];
  });

  const behaviorRows = behaviorObservations.flatMap(observation => [
    domainHeaderRow(observation.title ? `行為觀察－${observation.title}` : '行為觀察', SECTION_HEADER_FILL),
    new TableRow({ children: [fullWidthCell(narrativeParagraphs(observation.narrative))] }),
  ]);

  return new Table({
    width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
    // Explicit columnWidths (rather than docx's default of inferring one from the widest row) is
    // required here: when both developmentRecordEntries and behaviorObservations are empty (a
    // parent report section with no data yet), rows is [], and docx's inference does
    // Array(Math.max(...[])) === Array(-Infinity), which throws RangeError: Invalid array length.
    columnWidths: [COURSE_PLAN_TABLE_WIDTH_DXA],
    layout: TableLayoutType.FIXED,
    alignment: AlignmentType.CENTER,
    margins: { left: TABLE_CELL_MARGIN_DXA, right: TABLE_CELL_MARGIN_DXA, marginUnitType: WidthType.DXA },
    rows: [...rows, ...behaviorRows],
  });
}

// Fix M: an entry's photo row used to always render 3 cells (missing photos became empty
// placeholder cells, an empty gap in the printed page). Now it renders exactly
// entry.photos.length cells, evenly filling the full row width.
//
// The table's <w:tblGrid> is declared ONCE (via HIGHLIGHT_COLUMN_WIDTHS below) and shared by
// EVERY row in the table per OOXML rules - the header bar, every entry's photo row and caption
// row, and the 家長回饋 rows all reference the same grid, even though entries have different
// photo counts. A first attempt kept the grid at 3 columns (matching the old fixed 3-photo
// layout) and tried to force an even 50/50 split for a 2-photo row purely via each cell's own
// explicit `width`, on the theory that Word "generally respects a cell's own explicit width".
// Empirically (rendered to PDF via Word COM and visually inspected - see Fix M's report) that
// was WRONG for a 2-of-3 vs 1-of-3 gridSpan split: Word resolved the actual cell boundary
// somewhere between the tcW-implied 50% and the gridSpan-implied 66.7%, so the wider-looking
// cell's declared-half-width image left a visible gap before the border, and the narrower cell's
// image got auto-shrunk to fit - neither photo actually filled its cell.
//
// The reliable fix is to never ask Word to reconcile a mismatch between a cell's own width and
// its gridSpan's grid-column-sum in the first place: use a 6-column grid instead of 3. 6 divides
// evenly by every supported photo count (1, 2, 3), so every cell's declared `width` can be set to
// EXACTLY the sum of the grid columns its columnSpan covers - no mismatch, no reconciliation, no
// gap. 1 photo -> columnSpan 6 (all of it, unchanged full-width behavior); 2 photos -> columnSpan
// 3 + 3 (an exact half each); 3 photos -> columnSpan 2 + 2 + 2 (an exact third each, pixel-for-
// pixel equivalent to the old fixed 3-column layout). Every other cell in this table that used to
// span the old grid's 3 columns (header bar, caption row, 家長回饋 rows) must now span all 6.
const HIGHLIGHT_GRID_COLUMN_COUNT = 6;
const HIGHLIGHT_COLUMN_WIDTHS = (() => {
  const base = Math.floor(COURSE_PLAN_TABLE_WIDTH_DXA / HIGHLIGHT_GRID_COLUMN_COUNT);
  const widths = Array(HIGHLIGHT_GRID_COLUMN_COUNT).fill(base);
  widths[HIGHLIGHT_GRID_COLUMN_COUNT - 1] += COURSE_PLAN_TABLE_WIDTH_DXA - base * HIGHLIGHT_GRID_COLUMN_COUNT;
  return widths;
})();
const DXA_PER_PIXEL = 1440 / 96; // 1 inch = 1440 twips = 96 CSS/OOXML reference pixels
// Every photo fits the same box, sized so a full A4 page holds exactly three entries of three
// photos (nine) — the size asked for, close to the real samples' ~5.7×7.6cm. The arithmetic, from
// a Word-rendered export: the table body runs from ~2.9cm (below the two-line page header) to the
// 1.27cm bottom margin, ~25.5cm; each entry is its photo row (photo + ~0.1cm) plus a one-line
// caption row (~0.55cm). 3 × (H + 0.65) ≤ 25.5 → H ≤ 7.85cm; 7.8 leaves a hair of slack. The
// width is the 3-photo cell (6.33cm) minus its 0.2cm side margins. A two-line caption pushes the
// third entry of that page over.
const PX_PER_CM = 96 / 2.54;
const PHOTO_MAX_WIDTH_PX = 5.9 * PX_PER_CM;
const PHOTO_MAX_HEIGHT_PX = 7.8 * PX_PER_CM;

// For an entry with `photoCount` photos (1, 2, or 3), splits the 6-column grid into `photoCount`
// equal-size groups of adjacent columns and returns each cell's columnSpan plus its width in DXA
// (the exact sum of the grid columns that group covers, per the reasoning above).
function highlightPhotoCellSpecs(photoCount) {
  const groupSize = HIGHLIGHT_GRID_COLUMN_COUNT / photoCount;
  return Array.from({ length: photoCount }, (_, i) => {
    const columns = HIGHLIGHT_COLUMN_WIDTHS.slice(i * groupSize, (i + 1) * groupSize);
    return { columnSpan: columns.length, widthDxa: columns.reduce((sum, w) => sum + w, 0) };
  });
}


// cellWidthDxa is the ACTUAL width this cell will render at for this row (varies by how many
// photos the entry has - see highlightEntryRows), not always the 3-column width, so the embedded
// image's transformation is sized to match rather than leaving blank space in a wider cell.
// columnSpan is omitted (undefined) for the 0-photo placeholder-cell case, preserving the
// pre-Fix-M behavior of 3 plain 1-grid-column cells.
async function highlightPhotoCell(photo, cellWidthDxa, columnSpan) {
  if (!photo) {
    return new TableCell({ width: { size: cellWidthDxa, type: WidthType.DXA }, columnSpan, children: [emptyParagraph()] });
  }
  const data = await blobToArrayBuffer(photo.blob);
  // Fitted inside the real samples' photo size rather than stretched to the cell: filling the cell
  // made a lone photo the full 19cm page width and a pair ~9.5cm each. A narrower cell (3 photos)
  // still shrinks it further. Unknown dimensions (legacy import) print square.
  const aspect = photo.width ? photo.height / photo.width : 1;
  const maxWidthPx = Math.min(cellWidthDxa / DXA_PER_PIXEL, PHOTO_MAX_WIDTH_PX);
  const displayWidthPx = Math.min(maxWidthPx, PHOTO_MAX_HEIGHT_PX / aspect);
  const displayHeightPx = displayWidthPx * aspect;

  return new TableCell({
    width: { size: cellWidthDxa, type: WidthType.DXA },
    columnSpan,
    // A landscape photo next to a portrait one is shorter than its row; keep it mid-cell.
    verticalAlign: VerticalAlign.CENTER,
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        // Keeps this photo row on the same page as the caption row under it.
        keepNext: true,
        children: [
          new ImageRun({
            type: 'jpg',
            data,
            transformation: { width: displayWidthPx, height: displayHeightPx },
          }),
        ],
      }),
    ],
  });
}

async function highlightEntryRows(entry) {
  const photoCount = entry.photos.length;
  // Pre-existing edge case: legacy/imported data can have an entry with 0 photos even though the
  // UI itself requires at least one (see highlightsTabView.js's "請至少上傳一張照片" guard, added
  // after some data already existed without it). Preserve 3 empty placeholder cells for that case
  // - laid out on the same 2-grid-column-per-cell split as a real 3-photo row, so the row's
  // columnSpans still sum to the shared 6-column grid like every other row in the table - rather
  // than dividing COURSE_PLAN_TABLE_WIDTH_DXA by zero below.
  const cellSpecs = highlightPhotoCellSpecs(photoCount === 0 ? 3 : photoCount);
  const photoCells = photoCount === 0
    ? await Promise.all(cellSpecs.map(spec => highlightPhotoCell(undefined, spec.widthDxa, spec.columnSpan)))
    : await Promise.all(entry.photos.map((photo, i) => highlightPhotoCell(photo, cellSpecs[i].widthDxa, cellSpecs[i].columnSpan)));
  const groups = photoCount > 0 && validCaptionGroups(entry);
  return [
    new TableRow({ children: photoCells }),
    new TableRow({
      children: groups
        ? splitCaptionCells(groups, cellSpecs)
        : [
          new TableCell({
            columnSpan: HIGHLIGHT_GRID_COLUMN_COUNT,
            width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
            children: textParagraphs(entry.caption, { bold: true, ...CENTERED }),
          }),
        ],
    }),
  ];
}

// 分開描述: one caption cell per photo group, spanning exactly its photos' grid columns, so each
// text wraps and centers under its own photos, with the table's normal line between them — see
// docs/superpowers/specs/2026-10-31-highlight-split-captions-design.md.
function splitCaptionCells(groups, cellSpecs) {
  let photoIndex = 0;
  return groups.map(group => {
    const specs = cellSpecs.slice(photoIndex, (photoIndex += group.size));
    return new TableCell({
      columnSpan: specs.reduce((sum, spec) => sum + spec.columnSpan, 0),
      width: { size: specs.reduce((sum, spec) => sum + spec.widthDxa, 0), type: WidthType.DXA },
      children: textParagraphs(group.text, { bold: true, ...CENTERED }),
    });
  });
}

// The design spec requires a 家長回饋／簽名欄 block ("簽名欄留空白，供列印後手寫"). In both real
// samples it is the tail of the SAME table as 點滴分享: an F7CAAC bar reading 家長回饋, then one
// full-width cell holding empty paragraphs (the blank handwriting area — this is what gives the
// cell its height; the samples set no explicit trHeight) closed by a 家長簽名： line. The samples
// had five; staff asked for 15 so parents have room to write.
export function parentFeedbackRows() {
  return [
    new TableRow({
      children: [
        new TableCell({
          columnSpan: HIGHLIGHT_GRID_COLUMN_COUNT,
          width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
          shading: { type: ShadingType.CLEAR, color: 'auto', fill: SECTION_HEADER_FILL },
          children: [textParagraph('家長回饋', SECTION_HEADER_TEXT)],
        }),
      ],
    }),
    new TableRow({
      children: [
        new TableCell({
          columnSpan: HIGHLIGHT_GRID_COLUMN_COUNT,
          width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
          children: [
            ...Array.from({ length: 15 }, () => emptyParagraph()),
            textParagraph('家長簽名：', { bold: true }),
          ],
        }),
      ],
    }),
  ];
}

export async function buildHighlightsTable(highlightEntries) {
  const headerRow = new TableRow({
    children: [
      new TableCell({
        columnSpan: HIGHLIGHT_GRID_COLUMN_COUNT,
        width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
        shading: { type: ShadingType.CLEAR, color: 'auto', fill: SECTION_HEADER_FILL },
        children: [textParagraph('點滴分享', SECTION_HEADER_TEXT)],
      }),
    ],
  });

  const entryRowGroups = await Promise.all(highlightEntries.map(highlightEntryRows));

  return new Table({
    width: { size: COURSE_PLAN_TABLE_WIDTH_DXA, type: WidthType.DXA },
    columnWidths: HIGHLIGHT_COLUMN_WIDTHS,
    layout: TableLayoutType.FIXED,
    alignment: AlignmentType.CENTER,
    margins: { left: TABLE_CELL_MARGIN_DXA, right: TABLE_CELL_MARGIN_DXA, marginUnitType: WidthType.DXA },
    rows: [headerRow, ...entryRowGroups.flat(), ...parentFeedbackRows()],
  });
}

// Positions the icon (via headerIconRunBehindText's "behind text" wrapping, so the icon can float
// close to the title without ever cutting through a glyph) near the start of the centered title
// — the first character, "屏" of INSTITUTION_NAME — rather than far off to the left as
// docxExport.js's 適性總表 header does. Chosen by visual iteration against a rendered sample (see
// Fix B's report), not derived by calculation: exact glyph-start position depends on Word's own
// font rendering, which can't be computed exactly from docx.js's declarative model.
const HEADER_ICON_OFFSET_EMU = { horizontal: -325000, vertical: -40000 };

// The real samples carry two different titles: 每月課程計畫表 + the tier label over the first
// form, and 每月嬰幼兒適性發展紀錄表 (no tier label) over the second one, which starts on a fresh
// page. That is why this document is built as two sections with a header each, rather than one.
function pageHeader({ child, report, title }) {
  const referenceDate = /^\d{1,3}年\d{1,2}月$/.test(report.period)
    ? (() => {
        const [, y, m] = /^(\d{1,3})年(\d{1,2})月$/.exec(report.period);
        return `${Number(y) + 1911}-${String(Number(m)).padStart(2, '0')}-01`;
      })()
    : null;
  const actualAgeText =
    referenceDate && child.birthDate ? `${calculateAgeInMonths(child.birthDate, referenceDate)}個月` : '';

  return new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          headerIconRunBehindText(HEADER_ICON_OFFSET_EMU),
          new TextRun({
            text: `${INSTITUTION_NAME}${title}`,
            font: { ascii: FONT, eastAsia: FONT, hAnsi: FONT, cs: FONT },
            bold: true,
            size: TITLE_SIZE,
          }),
        ],
      }),
      textParagraph(
        `幼兒姓名：${child.name} 出生年月日：${toRocDate(child.birthDate)} 實際月齡：${actualAgeText}　紀錄時間：${report.period}`,
        { bold: true, ...CENTERED }
      ),
    ],
  });
}

// 家長簽名 lives inside the 家長回饋 cell (see parentFeedbackRows); only the staff signature line
// sits outside the table, as a single left-aligned body paragraph — matching both real samples.
function signatureParagraphs() {
  return [
    textParagraph('托育人員：　　　　　主任簽名：', { bold: true }),
    emptyParagraph(),
  ];
}

export async function generateParentReportDocxBlob({
  child, report, coursePlanEntries, courseOccurrencesByEntryId,
  developmentRecordEntries, behaviorObservations, highlightEntries,
}) {
  const coursePlanTable = buildCoursePlanTable(coursePlanEntries, courseOccurrencesByEntryId, report.tier);
  const developmentRecordTable = buildDevelopmentRecordTable(developmentRecordEntries, behaviorObservations, coursePlanEntries);
  const highlightsTable = await buildHighlightsTable(highlightEntries);

  const sectionProperties = { page: { size: PAGE_SIZE, margin: PAGE_MARGIN } };
  const coursePlanTitle = `每月課程計畫表${parentReportTierLabel(report.tier)}`;

  const doc = new Document({
    sections: [
      {
        properties: sectionProperties,
        headers: { default: pageHeader({ child, report, title: coursePlanTitle }) },
        children: [coursePlanTable],
      },
      {
        // A second section starts on a new page by default, which is what puts 適性發展紀錄表 at
        // the top of its own page under its own title, exactly as in the real samples.
        properties: sectionProperties,
        headers: { default: pageHeader({ child, report, title: '每月嬰幼兒適性發展紀錄表' }) },
        children: [
          developmentRecordTable,
          highlightsTable,
          ...signatureParagraphs(),
        ],
      },
    ],
  });

  return Packer.toBlob(doc);
}

export function downloadParentReportDocx(blob, filename) {
  downloadBlob(blob, filename);
}
