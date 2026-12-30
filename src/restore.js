import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { storeStaged } from "./capture.js";
import {
  blobId,
  findUnchanged,
  readIndex,
  toLf,
  writeBlobs,
  writeIndex,
} from "./git.js";
import {
  checkPath,
  fail,
  HOME_DIR,
  IN,
  inspect,
  isAccessError,
  isInside,
  isSameFolder,
  isWindows,
  isWithin,
  lock,
  mapLimit,
  matcher,
  pathFrom,
  pathKey,
  remove,
  replace,
  sha256,
  toPattern,
} from "./helpers.js";

const KEPT_BACKUPS = 20;

/** "a/b/c.js" becomes ["a", "a/b"]. */
const parentsOf = (name) => {
  const parts = name.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
};

/** Refuses the restore because of one path. */
const refuse = (name, reason) =>
  fail(
    `${name} ${reason}. Nothing was changed.\nTo restore the rest, add: -x "${toPattern(name)}"`,
  );

// The content of a file is compared by its hash, and a link by its target.
const LINK = "link:";
const linkId = (target) => LINK + target.replaceAll(path.sep, "/");
const isLink = (id) => id.startsWith(LINK);

/** Describes what is on disk where an entry belongs. Null if nothing is. */
async function look(file, entry) {
  const info = await inspect(file);
  if (!info) return null;
  const { mode } = info;
  if (info.isDirectory()) return { isFolder: true };
  if (info.isSymbolicLink()) return { id: linkId(await readlink(file)), mode };
  if (!info.isFile()) return { isSpecial: true };
  // Without permission to create links, the target is kept as text.
  for (const id of [entry.link && linkId(entry.link), entry.was]) {
    if (!id || !isLink(id)) continue;
    if (info.size !== Buffer.byteLength(id) - LINK.length) continue;
    if (linkId(await readFile(file, "utf8")) === id) return { id, mode };
  }
  const content = createHash("sha256");
  let hasCrlf = false;
  for await (const part of createReadStream(file)) {
    content.update(part);
    hasCrlf ||= part.includes("\r\n");
  }
  return { id: content.digest("hex"), mode, hasCrlf };
}

/** Runs `work`, and names the file if the system refuses access to it. */
async function reading(name, work) {
  try {
    return await work();
  } catch (error) {
    if (!isAccessError(error)) throw error;
    return fail(
      `Cannot read ${name} (${error.code}). Nothing was changed.\nClose the program that is using it and try again.`,
    );
  }
}

async function readAll(vault, entry) {
  const parts = [];
  for await (const part of vault.readFile(entry)) parts.push(part);
  return Buffer.concat(parts);
}

/** Decides what an entry should look like on disk in this copy. */
async function goalOf(entry, current, vault) {
  if (entry.link !== undefined) return { id: linkId(entry.link) };
  // git added the CRLF on Windows. Follow the file that is replaced here, or
  // the system if there is none.
  const useLf = entry.crlf && (current?.id ? !current.hasCrlf : !isWindows);
  if (!useLf) return { id: entry.hash };
  return { id: sha256(toLf(await readAll(vault, entry))), useLf };
}

/** Compares an entry with the disk. Returns null if there is nothing to do. */
async function planStep(entry, root, vault) {
  const { path: name, deleted, mode } = entry;
  const current = await reading(name, () => look(path.join(root, name), entry));
  if (current?.isSpecial) refuse(name, "is not a normal file here");
  const step = { path: name, entry, current };
  if (deleted) return current?.id ? { ...step, action: "delete" } : null;
  const goal = await goalOf(entry, current, vault);
  if (!current?.id) return { ...step, action: "add", ...goal };
  const isSameMode =
    isWindows || mode === undefined || ((current.mode ^ mode) & 0o100) === 0;
  if (current.id === goal.id && isSameMode) return null;
  return { ...step, action: "update", ...goal };
}

/** The version that git would have of a file as it is on disk. */
async function versionOnDisk(entry, none, vault) {
  const { mode, link, crlf, deleted } = entry;
  if (deleted) return none;
  if (link !== undefined) return `120000 ${blobId(Buffer.from(link), none)}`;
  const content = await readAll(vault, entry);
  const id = blobId(crlf ? toLf(content) : content, none);
  return `${mode & 0o100 ? "100755" : "100644"} ${id}`;
}

/**
 * Compares an entry with the staging area. A version there would be lost if it
 * is not in the last commit or the snapshot, and no restore wrote it.
 */
async function planStaging(entry, { versions, committed, none }, vault) {
  const { path: name, staged, wasStaged } = entry;
  const current = versions.get(name) ?? none;
  const last = committed.get(name) ?? current;
  let goal = last;
  if (staged?.deleted) goal = none;
  else if (staged) {
    goal = `${staged.mode} ${blobId(await readAll(vault, staged), none)}`;
  }
  const isLost =
    ![goal, last, wasStaged].includes(current) &&
    current !== (await versionOnDisk(entry, none, vault));
  const isStaged = current !== last;
  return { current, goal, isStaged, isChanged: current !== goal, isLost };
}

/** False for an entry that only says what is staged, or that a file is gone. */
const hasFile = ({ deleted, onlyStaged }) => !deleted && !onlyStaged;

/** Refuses snapshots whose entries contradict each other or leave the root. */
function checkEntries(entries) {
  const kept = new Map();
  for (const entry of entries) {
    const { path: name } = entry;
    checkPath(name);
    if (!hasFile(entry)) continue;
    const other = kept.get(pathKey(name));
    if (other) refuse(name, `and ${other} are the same file on this system`);
    kept.set(pathKey(name), name);
  }
  for (const name of kept.values()) {
    const parent = parentsOf(name).find((folder) => kept.has(pathKey(folder)));
    if (parent) fail(`The snapshot has ${parent} both as a file and a folder.`);
  }
}

/** Stops if a file is where a folder must be, or the other way around. */
async function checkObstacles(root, steps) {
  // Deletions come first, so what they remove is no obstacle.
  const deletions = steps.filter((step) => step.action === "delete");
  const deleted = new Set(deletions.map((step) => pathKey(step.path)));
  const checked = new Set();
  for (const { path: name, current } of steps) {
    for (const folder of parentsOf(name)) {
      if (checked.has(folder)) continue;
      checked.add(folder);
      const info = await inspect(path.join(root, folder));
      if (!info || deleted.has(pathKey(folder))) break;
      if (info.isSymbolicLink()) refuse(folder, "is a link to another folder");
      if (!info.isDirectory()) {
        refuse(folder, "is a file here, but a folder in the snapshot");
      }
    }
    if (!current?.isFolder) continue;
    const found = await readdir(path.join(root, name), {
      recursive: true,
      withFileTypes: true,
    });
    const files = found
      .filter((file) => !file.isDirectory())
      .map((file) => path.join(path.relative(root, file.parentPath), file.name))
      .map((file) => pathKey(file.replaceAll(path.sep, "/")));
    if (files.length === 0 || files.some((file) => !deleted.has(file))) {
      refuse(name, "is a folder here, but a file in the snapshot");
    }
  }
}

/**
 * Finds the files whose present content may be saved nowhere: the snapshot was
 * not made from it, and no restore wrote it.
 */
async function findConflicts(steps, root) {
  const doubtful = steps.filter(
    ({ current, entry }) => current?.id && current.id !== entry.was,
  );
  const based = doubtful.filter(
    ({ entry }) => entry.base && entry.was === undefined,
  );
  const files = based.filter(({ current }) => !isLink(current.id));
  const unchanged = new Set(
    await findUnchanged(
      root,
      new Map(files.map((step) => [step.path, step.entry.base])),
    ).catch(() => []),
  );
  for (const { path: name, current, entry } of based) {
    const target = Buffer.from(current.id.slice(LINK.length));
    if (isLink(current.id) && blobId(target, entry.base) === entry.base) {
      unchanged.add(name);
    }
  }
  return doubtful
    .map((step) => step.path)
    .filter((name) => !unchanged.has(name));
}

/**
 * Compares a snapshot with the files in `root` and changes nothing. `only` are
 * the paths to restore, or none for all. `own` lists the folders of this tool.
 */
export async function planRestore({
  snapshot,
  root,
  repo,
  vault,
  only = [],
  exclude = [],
  own = [],
}) {
  const { files } = snapshot;
  for (const name of only) {
    if (!files.some((entry) => isInside(entry.path, name))) {
      fail(`${name} is not in this snapshot.`);
    }
  }
  const isExcluded = matcher(exclude);
  const wanted = [];
  const excluded = [];
  for (const entry of files) {
    const name = entry.path;
    if (only.length > 0 && !only.some((item) => isInside(name, item))) continue;
    if (isExcluded(name) && !only.includes(name)) excluded.push(name);
    else wanted.push(entry);
  }
  checkEntries(wanted);
  for (const { path: name } of wanted) {
    if (own.some((folder) => isWithin(path.join(root, name), folder))) {
      refuse(name, `would change the data of ${IN} itself`);
    }
  }

  // After "Name.js" became "name.js", both names lead to the same file here.
  const kept = new Set(
    files.filter(hasFile).map((entry) => pathKey(entry.path)),
  );
  const isOnDisk = (entry) =>
    hasFile(entry) || (entry.deleted && !kept.has(pathKey(entry.path)));

  const hasStaging = snapshot.staging && repo && isSameFolder(root, repo);
  const index = hasStaging ? await readIndex(root) : null;
  const entries = index ? wanted : wanted.filter(isOnDisk);
  const planned = await mapLimit(entries, async (entry) => {
    const step = isOnDisk(entry) && (await planStep(entry, root, vault));
    const staging = index && (await planStaging(entry, index, vault));
    if (!step && !staging?.isChanged) return null;
    return { path: entry.path, entry, ...step, staging };
  });
  const steps = planned.filter(Boolean);
  const onDisk = steps.filter(({ action }) => action);
  await checkObstacles(root, onDisk);
  const lost = steps.filter(({ staging }) => staging?.isLost);
  const conflicts = new Set([
    ...(await findConflicts(onDisk, root)),
    ...lost.map((step) => step.path),
  ]);
  return {
    steps,
    same: entries.length - steps.length,
    excluded,
    conflicts: [...conflicts],
    isMerging: Boolean(hasStaging && !index),
  };
}

/** Writes the new content of a step to a temporary file. */
async function prepare(
  { path: name, entry, current, useLf },
  file,
  root,
  vault,
) {
  if (entry.link !== undefined) {
    const target = path.resolve(root, path.dirname(name), entry.link);
    const info = await stat(target).catch(() => null);
    try {
      await symlink(entry.link, file, info?.isDirectory() ? "dir" : "file");
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      await writeFile(file, entry.link); // as git does without link support
    }
    return;
  }
  const content = useLf
    ? toLf(await readAll(vault, entry))
    : vault.readFile(entry);
  await writeFile(file, content, { mode: entry.mode });
  if (!isWindows && current?.id) {
    // Keep who may read the file. Only the executable bit is taken over.
    const readable = current.mode & 0o666;
    const executable = entry.mode & 0o100 ? (readable & 0o444) >> 2 : 0;
    await chmod(file, readable | executable);
  }
}

async function prepareAll(steps, stage, root, vault) {
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  const staged = await mapLimit(steps, async (step, index) => {
    const { id, entry, staging } = step;
    const file = path.join(stage, String(index));
    if (id) await prepare(step, file, root, vault);
    if (!staging?.isChanged || !entry.staged?.hash) return null;
    await writeFile(`${file}-staged`, vault.readFile(entry.staged));
    return pathFrom(root, `${file}-staged`);
  });
  await writeBlobs(root, staged.filter(Boolean));
}

async function removeEmptyParents(root, name) {
  for (const folder of parentsOf(name).reverse()) {
    try {
      await rmdir(path.join(root, folder));
    } catch {
      return; // not empty
    }
  }
}

/** Deletes, then moves the prepared files, and then sets the staging area. */
async function carryOut(steps, stage, root) {
  const writing = async ({ path: name }, work) => {
    try {
      await work(path.join(root, name));
    } catch (error) {
      throw Object.assign(error, { file: name });
    }
  };
  const deletions = steps.filter((step) => step.action === "delete");
  for (const step of deletions) await writing(step, remove);
  for (const step of deletions) await removeEmptyParents(root, step.path);
  for (const [index, step] of steps.entries()) {
    if (!step.id) continue;
    await writing(step, async (file) => {
      await mkdir(path.dirname(file), { recursive: true });
      await replace(path.join(stage, String(index)), file);
    });
  }
  const restaged = steps
    .filter(({ staging }) => staging?.isChanged)
    .map(({ path: name, staging }) => [name, staging.goal]);
  await writeIndex(root, restaged);
}

/**
 * Stores what a step replaces. `staged` describes the present staged version.
 * Stops if the file changed since it was planned.
 */
async function backUp(step, staged, root, vault) {
  const { path: name, entry, action, current, id = null, staging } = step;
  const saved = { path: name, staged, wasStaged: staging?.goal };
  if (!action) return { ...saved, onlyStaged: true };
  saved.was = id;
  const file = path.join(root, name);
  let now;
  if (current?.id && !isLink(current.id)) {
    const content = await reading(name, () =>
      vault.putFile(createReadStream(file)),
    );
    now = content.hash;
    Object.assign(saved, { mode: current.mode & 0o777, ...content });
  } else {
    now = (await look(file, entry))?.id;
    if (now) saved.link = now.slice(LINK.length);
    else saved.deleted = true;
  }
  if (now !== current?.id) {
    fail(`${name} was changed just now. Nothing was restored. Try again.`);
  }
  return saved;
}

/** The backups of the restores in this folder, the last one first. */
export async function backupsOf(backups, root) {
  const { snapshots } = await backups.list();
  return snapshots
    .filter(({ project }) => isSameFolder(project.root, root))
    .sort((a, b) => b.version - a.version);
}

/** Takes the files back to what the backup holds. */
async function putBack(backup, stage, root, backups) {
  const { steps } = await planRestore({
    snapshot: backup,
    root,
    vault: backups,
  });
  await prepareAll(steps, stage, root, backups);
  await carryOut(steps, stage, root);
  for (const { path: name, deleted } of backup.files) {
    if (deleted) await removeEmptyParents(root, name);
  }
}

/**
 * Carries out a plan from planRestore, and puts everything back if a step
 * fails. Returns the backup, if any. In an undo, `vault` is also `backups`.
 */
export async function restore({ plan, snapshot, root, vault, backups }) {
  const { steps } = plan;
  const isUndo = vault === backups;
  if (steps.length === 0) {
    if (isUndo) await backups.remove([snapshot.key]);
    return null;
  }

  // git status does not look inside .git, so the temporary files stay unseen.
  const gitFolder = path.join(root, ".git");
  const stage = (await inspect(gitFolder))?.isDirectory()
    ? path.join(gitFolder, HOME_DIR.slice(1))
    : path.join(root, `${HOME_DIR}-tmp`);
  const release = await lock(`${stage}.lock`, root);
  try {
    await prepareAll(steps, stage, root, vault);
    const earlier = await backupsOf(backups, root);
    const { snapshot: backup } = await backups.saveFrom(async () => {
      const versions = steps.map(({ staging }) =>
        staging?.isStaged ? staging.current : undefined,
      );
      const staged = await storeStaged(root, versions, backups);
      const files = await mapLimit(steps, (step, index) =>
        backUp(step, staged[index], root, backups),
      );
      const time = new Date().toISOString();
      const staging = steps.some((step) => step.staging);
      const project = { root, ids: [] };
      return { snapshot: { time, project, staging, files } };
    });
    try {
      await carryOut(steps, stage, root);
    } catch (error) {
      const problem = error.file
        ? `Cannot write ${error.file} (${error.code ?? error.message})`
        : `Cannot change the staging area (${error.message.split("\n")[0]})`;
      try {
        await putBack(backup, stage, root, backups);
      } catch (second) {
        fail(
          `${problem}, and some files could not be put back (${second.message}).\nClose other programs, then run: ${IN} undo`,
        );
      }
      await backups.remove([backup.key]);
      fail(
        `${problem}. Nothing was changed.\nClose the program that is using it and try again.`,
      );
    }
    // An undo uses up its backup, so that the next one goes further back.
    const old = isUndo ? [snapshot, backup] : earlier.slice(KEPT_BACKUPS - 1);
    if (old.length > 0) await backups.remove(old.map(({ key }) => key));
    return backup;
  } finally {
    // What cannot be removed now is removed by the next restore.
    await rm(stage, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => {},
    );
    await release();
  }
}
