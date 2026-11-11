// Word stores & < > " ' inside <w:t> as &amp; &lt; &gt; &quot; &apos; (plus &#NNN;/&#xHH; for
// anything else). The importers scan the raw XML with regexes, so each <w:t> body comes back
// still encoded — this puts the real characters back before the text is stored.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXmlText(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|#x([0-9a-fA-F]+)|#(\d+));/g, (match, name, hex, dec) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(Number(dec));
    return NAMED[name];
  });
}
