// Everything that reads or writes Word files, with the docx and jszip libraries: more than half of
// the app's code. Screens reach it only through ui/loadWord.js, so the hosted build can keep it in
// a file of its own (scripts/build-web.mjs); the offline build bundles it like the rest.
export { generateDocxBlob, downloadDocx } from './export/docxExport.js';
export { generateParentReportDocxBlob, downloadParentReportDocx } from './export/parentReportDocxExport.js';
export { generateMonthlyPlanDocxBlob } from './export/monthlyPlanDocxExport.js';
export { parseDocxImport } from './import/docxImport.js';
export { parseParentReportDocxImport } from './import/parentReportDocxImport.js';
export { parseMonthlyPlanDocxImport } from './import/monthlyPlanDocxImport.js';
export { parseUnifiedDocxImport } from './import/unifiedDocxImport.js';
