// Finds the child an imported docx belongs to. Names compare without whitespace — a name typed
// with a stray space prints into the Word header, but the importer stops reading the name at the
// first space. A child saved with no 出生日期 exports none, so the teacher has to pick one in the
// preview; such a child matches on name alone.
const bareName = name => String(name ?? '').replace(/\s+/g, '');

export function findExistingChild(children, { name, birthDate }) {
  const wanted = bareName(name);
  const sameName = children.filter(c => bareName(c.name) === wanted);
  return sameName.find(c => c.birthDate === birthDate) ?? sameName.find(c => !c.birthDate);
}
