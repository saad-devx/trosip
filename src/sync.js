import { findSnapshot } from "./git.js";
import { fail, isExpected, isReference, mapLimit } from "./helpers.js";
import { logNewId, logNotSynced, logSynced, showTransfer } from "./logger.js";
import { chunksIn, newId } from "./vault.js";

// With a database, every command works with the store on this computer, which
// is synced before or after. It lists the snapshots of all computers, but has
// the content of theirs only if it was needed here. A deleted one leaves a mark
// in the database, or another computer would upload it again.

const LATER = ". Press Ctrl+C to do it later";

const LOOKING = "Looking in the DB...";

const sizesOf = ({ files }) => new Map(files.flatMap(chunksIn));

/** Copies the content of a snapshot that is missing in the other store. */
async function copy(snapshot, from, to, watch) {
  const sizes = sizesOf(snapshot);
  const missing = await to.missing([...sizes.keys()]);
  const total = missing.reduce((sum, hash) => sum + sizes.get(hash), 0);
  let done = 0;
  await mapLimit(missing, async (hash) => {
    const size = sizes.get(hash);
    await to.putPacked(hash, size, await from.packed(hash));
    done += size;
    watch(done, total);
  });
}

const isHere = async (local, snapshot) =>
  (await local.missing([...sizesOf(snapshot).keys()])).length === 0;

/** Removes those of the snapshots whose content only a database has. */
export async function forgetRemote(local, snapshots) {
  const keys = [];
  for (const snapshot of snapshots) {
    if (!snapshot.remote || (await isHere(local, snapshot))) continue;
    keys.push(snapshot.key);
  }
  if (keys.length > 0) await local.remove(keys);
  return snapshots.filter(({ key }) => !keys.includes(key));
}

/** Two computers can choose the same id, so the time has to match too. */
function isIn(list) {
  const idOf = ({ key, time }) => `${key} ${time}`;
  const ids = new Set(list.map(idOf));
  return (snapshot) => ids.has(idOf(snapshot));
}

const keysOf = (list) => list.map(({ key }) => key);
const toMark = ({ key, time }) => ({ key, time, deleted: true });
const toRemote = (snapshot) => ({ ...snapshot, remote: true });

/**
 * Syncs the store on this computer with a database. `open` opens the database,
 * which happens only when it is needed. If there is a problem with it, `pull`
 * and `push` only report that, except with `isStrict`. With `isPaused`, they
 * do nothing. With `isRemoteOnly`, uploaded content does not stay here.
 */
export function syncWith({
  open,
  local,
  ui,
  isStrict = false,
  isPaused = false,
  isRemoteOnly = false,
}) {
  let remote;
  let left = []; // what the database does not have
  let there = []; // what it has
  let hasFailed = false;

  /** Takes over what changed in the database, and what was deleted here. */
  async function pull(text) {
    ui.progress(text);
    remote ??= await open();
    const [mine, theirs] = await Promise.all([local.list(), remote.list()]);

    const gone = theirs.snapshots.filter(isIn(mine.deleted));
    if (gone.length > 0) {
      await remote.write(gone.map(toMark));
      await remote.remove([]); // their content
    }
    const goneThere = mine.snapshots.filter(isIn(theirs.deleted));
    const dropped = keysOf([...mine.deleted, ...goneThere]);
    if (dropped.length > 0) await local.remove(dropped);

    there = theirs.snapshots;
    const known = [...there, ...theirs.deleted];
    const isThere = isIn(known);
    const others = mine.snapshots.filter((snapshot) => !isThere(snapshot));
    left = await forgetRemote(local, others);
    const taken = keysOf(known);
    for (const [index, snapshot] of left.entries()) {
      const { key } = snapshot;
      if (!taken.includes(key)) continue;
      const id = newId([...taken, ...keysOf(mine.snapshots)]);
      left[index] = { ...snapshot, key: id };
      await local.write([left[index]]);
      await local.remove([key]);
      logNewId(ui, key, id);
    }
    const wasHere = isIn([...mine.snapshots, ...mine.deleted]);
    const added = there.filter((snapshot) => !wasHere(snapshot));
    await local.write(added.map(toRemote));
    ui.progress(null);
  }

  /** Deletes the content here that the database has. */
  async function dropContent() {
    const isThere = isIn(there);
    there = [];
    const { snapshots } = await local.list();
    const own = snapshots.filter((each) => !each.remote && isThere(each));
    await local.write(own.map(toRemote));
    await local.remove([], isThere);
  }

  /** Uploads what the last `pull` did not find in the database. */
  async function push() {
    for (const [index, snapshot] of left.entries()) {
      const place = left.length > 1 ? ` (${index + 1} of ${left.length})` : "";
      const what = () => `Uploading ${snapshot.key}${place}`;
      const watch = showTransfer(ui, what, LATER);
      await remote.saveFrom(async () => {
        await copy(snapshot, local, remote, watch);
        return { snapshot };
      });
      there.push(snapshot);
    }
    if (left.length > 0 || isStrict) logSynced(ui, left.length);
    left = [];
    if (isRemoteOnly && there.length > 0) await dropContent();
  }

  const attempt = (work) => async () => {
    if (isPaused || hasFailed) return;
    try {
      await work();
    } catch (error) {
      if (isStrict || !isExpected(error)) throw error;
      hasFailed = true;
      logNotSynced(ui, error.message);
    }
  };

  return {
    pull: attempt(() => pull(LOOKING)),
    push: attempt(push),

    /** Both, for what a command has just saved. */
    upload: attempt(async () => {
      await pull(`Syncing${LATER}`);
      await push();
    }),

    /** Tells whether the content of a snapshot is on this computer. */
    isHere: (snapshot) => isHere(local, snapshot),

    /** Downloads the content of a snapshot if it is not here. */
    async fetch(snapshot) {
      if (await isHere(local, snapshot)) return;
      const { key } = snapshot;
      const reason = `The content of ${key} is only in the DB.`;
      if (hasFailed) fail(reason); // the problem was reported already
      try {
        ui.progress(LOOKING);
        remote ??= await open();
        const watch = showTransfer(ui, () => `Downloading ${key}`);
        await copy(snapshot, remote, local, watch);
      } catch (error) {
        if (!isExpected(error)) throw error;
        fail(`${reason} ${error.message}`);
      }
    },

    /** Marks snapshots as deleted here, until the next `pull`. */
    bury: (snapshots) => local.write(snapshots.map(toMark)),

    close: async () => remote?.close(),
  };
}

/** Finds a saved snapshot, if needed with a look in the database. */
export async function find(text, { cwd, vault, sync }) {
  const search = async () =>
    findSnapshot(text, (await vault.list()).snapshots, cwd);
  // A name alone means its newest version, which another computer can have.
  const found = !sync || isReference(text) ? await search() : null;
  if (!sync || (found && (await sync.isHere(found)))) return found;
  await sync.pull();
  return search();
}
