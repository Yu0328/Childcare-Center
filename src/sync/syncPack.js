// Shortcuts around "one Drive file per record". The files stay the only truth: anything here that is
// missing, old or damaged only means the slower way is taken.
// See docs/superpowers/specs/2026-12-23-sync-pack-design.md.

export const PACK_NAME = 'sync-pack.json.gz';
const PACK_VERSION = 1;
// More files than this that the sync state can't explain: not worth remembering.
const MAX_REMEMBERED = 500;

export const canPack = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

const pipe = async (data, transform) =>
  new Uint8Array(await new Response(new Response(data).body.pipeThrough(transform)).arrayBuffer());

// { token, records: [[fileId, uid, store, hash, payload]], photos: [[fileId, photoUid]] }
export const encodePack = content =>
  pipe(JSON.stringify({ version: PACK_VERSION, ...content }), new CompressionStream('gzip'));

// null for anything that isn't a whole pack this version can read.
export async function decodePack(bytes) {
  try {
    const { version, token, records, photos } = JSON.parse(new TextDecoder().decode(await pipe(bytes, new DecompressionStream('gzip'))));
    if (version !== PACK_VERSION || !Array.isArray(records) || !Array.isArray(photos)) return null;
    return { token, records, photos };
  } catch {
    return null;
  }
}

export const recordProps = (uid, store, hash) => ({ cformUid: uid, cformStore: store, cformHash: hash });
export const photoProps = photoUid => ({ cformPhotoUid: photoUid });

const propsOfRow = row => (row.store === 'photo' ? photoProps(row.uid) : recordProps(row.uid, row.store, row.hash));
const sameProps = (a, b) => a.cformUid === b.cformUid && a.cformStore === b.cformStore
  && a.cformHash === b.cformHash && a.cformPhotoUid === b.cformPhotoUid;

// The sync state already names nearly every file in the folder, so remembering a listing across page
// openings takes only what the state gets wrong: `add` (files it doesn't have right) and `skip` (rows
// whose file is not in the folder). null when that is too much.
export function diffListing(files, state) {
  const add = [];
  const explained = new Set();
  const byFile = new Map([...state.values()].map(row => [row.fileId, row]));
  for (const [fileId, props] of files) {
    const row = byFile.get(fileId);
    if (row) explained.add(row.uid);
    if (!row || !sameProps(propsOfRow(row), props)) add.push([fileId, props]);
  }
  const skip = [...state.keys()].filter(uid => !explained.has(uid));
  return add.length + skip.length > MAX_REMEMBERED ? null : { add, skip };
}

export function rebuildListing(state, { add, skip }) {
  const skipped = new Set(skip);
  const files = new Map();
  for (const row of state.values()) if (!skipped.has(row.uid)) files.set(row.fileId, propsOfRow(row));
  for (const [fileId, props] of add) files.set(fileId, props);
  return files;
}
