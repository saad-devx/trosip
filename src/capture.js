import { createReadStream } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { projectConfig } from "./config.js";
import {
  findConverted,
  isIgnored,
  isLoose,
  LINE_ENDING_LIMIT,
  projectAt,
  readBlobs,
  readStatus,
} from "./git.js";
import {
  cleanPattern,
  fail,
  GENERATED,
  inspect,
  isAccessError,
  isInside,
  isWindows,
  isWithin,
  mapLimit,
  matcher,
  OUT,
  toName,
  toPattern,
  toProjectPath,
} from "./helpers.js";

const GONE = "000000"; // the mode of a file that does not exist
const SYSTEM_FILES = [".DS_Store", "Icon\r", "Thumbs.db", "desktop.ini"];

/** "a/dist/b/c.js" becomes "a/dist". Returns undefined for other paths. */
function generatedFolder(file) {
  const parts = file.split("/");
  const index = parts.findIndex((part) => GENERATED.has(part));
  return index === -1 ? undefined : parts.slice(0, index + 1).join("/");
}

/** Yields every file in a folder. `skip` receives the folders to leave out. */
async function* walk(root, folder, skip = () => false) {
  const entries = await readdir(path.join(root, folder), {
    withFileTypes: true,
  });
  for (const entry of entries) {
    const file = path.posix.join(folder, entry.name);
    if (!entry.isDirectory()) yield file;
    else if (entry.name !== ".git" && !skip(file)) {
      yield* walk(root, file, skip);
    }
  }
}

/** Gives what readStatus does, for a folder that is not in a repository. */
async function listFolders(root, targets) {
  const untracked = [];
  const ignoredFolders = [];
  const skip = (folder) => {
    const isSkipped = path.posix.basename(folder) === "node_modules";
    if (isSkipped) ignoredFolders.push(folder);
    return isSkipped;
  };
  for (const target of targets) {
    const info = await inspect(path.join(root, target));
    if (!info?.isDirectory()) {
      untracked.push(target);
      continue;
    }
    for await (const file of walk(root, target, skip)) untracked.push(file);
  }
  const nothing = { tracked: new Map(), ignored: [], repositories: [] };
  return { ...nothing, untracked, ignoredFolders };
}

/** Finds which files belong in the snapshot, without reading them. */
async function select({ root, status, names, targets, exclude, include, own }) {
  const files = new Map();
  const excluded = new Set();
  const folders = new Set();
  const isExcluded = matcher(exclude);
  const isIncluded = matcher(include);
  // The key must never end up in a snapshot, which can be shared.
  const isOwn = (file) =>
    own.some((folder) => isWithin(path.join(root, file), folder));

  const add = (file, details) => {
    if (files.has(file) || isOwn(file)) return;
    if (SYSTEM_FILES.includes(path.posix.basename(file))) return;
    if (isExcluded(file)) excluded.add(file);
    else files.set(file, details);
  };
  const detailsOf = (file) => {
    if (status.tracked.has(file)) return status.tracked.get(file);
    if (isIgnored(status, file)) return { ignored: true };
    return status.untracked.includes(file) ? {} : { unchanged: true };
  };

  const places = [];
  for (const [index, target] of targets.entries()) {
    const info = await inspect(path.join(root, target));
    if (info && !info.isDirectory()) {
      // Naming a file is a clear request, so exclude patterns do not apply.
      if (!isOwn(target)) files.set(target, detailsOf(target));
      continue;
    }
    // What is gone can still be named, to save that it was deleted.
    const isKnown = () =>
      [...status.tracked.keys()].some((file) => isInside(file, target));
    if (!info && !isKnown()) {
      fail(
        `${names[index]} does not exist. A name for the snapshot goes before -i`,
      );
    }
    places.push(target);
  }

  const isWanted = (file) => places.some((place) => isInside(file, place));
  for (const [file, details] of status.tracked) {
    if (isWanted(file)) add(file, details);
  }
  for (const file of status.untracked) if (isWanted(file)) add(file, {});

  for (const file of status.ignored) {
    if (!isWanted(file)) continue;
    // A pattern such as "dist/*" makes git list the files in dist one by one.
    const folder = generatedFolder(file);
    const isNamed = places.some(
      (place) => isInside(place, folder) && isInside(file, place),
    );
    if (!folder || isNamed || isIncluded(file)) add(file, { ignored: true });
    else folders.add(folder);
  }
  for (const folder of status.ignoredFolders) {
    const named = places.filter((place) => isInside(place, folder));
    for (const place of named) {
      for await (const file of walk(root, place)) add(file, { ignored: true });
    }
    if (named.length > 0 || !isWanted(folder)) continue;
    const isPartlyIncluded =
      isIncluded(folder) ||
      include.some((pattern) => isInside(cleanPattern(pattern), folder));
    if (!isPartlyIncluded) folders.add(generatedFolder(folder) ?? folder);
    else {
      for await (const file of walk(root, folder)) {
        if (isIncluded(file)) add(file, { ignored: true });
      }
    }
  }

  // "node_modules" says enough, however many there are.
  const shorten = (folder) => {
    const name = path.posix.basename(folder);
    return GENERATED.has(name) ? name : folder;
  };
  const skipped = {
    folders: [...new Set([...folders].map(shorten))].sort(),
    excluded: [...excluded].sort(),
    repositories: status.repositories.filter(isWanted).sort(),
  };
  return { files, skipped };
}

/** Stores versions from the staging area, and describes those that are given. */
export async function storeStaged(root, versions, vault) {
  const parsed = versions.map((version) => version?.split(" "));
  const present = parsed.filter((version) => version && version[0] !== GONE);
  const blobs = await readBlobs(
    root,
    present.map(([, id]) => id),
  );
  return mapLimit(parsed, async (version) => {
    if (!version) return undefined;
    const [mode, id] = version;
    if (mode === GONE) return { deleted: true };
    return { mode, ...(await vault.putFile([blobs.get(id)])) };
  });
}

/** Stores one file and describes it. Returns null if there is nothing to keep. */
async function store(root, name, details, vault) {
  const { mode, base, ignored, staged, isGone } = details;
  const file = path.join(root, name);
  const info = isGone ? null : await inspect(file);
  if (!info || info.isDirectory()) {
    if (!base && !staged) return null;
    return { path: name, deleted: true, base, staged };
  }
  const entry = { path: name, base, ignored, staged };
  if (info.isSymbolicLink()) {
    const target = await readlink(file);
    return { ...entry, link: target.replaceAll(path.sep, "/") };
  }
  if (!info.isFile()) return null; // a socket or a device
  // Without link support, git writes a link as a file that holds its target.
  if (mode === "120000") {
    return { ...entry, link: await readFile(file, "utf8") };
  }

  let hasCrlf = false;
  let isBinary = false;
  const content = await vault.putFile(createReadStream(file), (chunk) => {
    hasCrlf ||= chunk.includes("\r\n");
    isBinary ||= chunk.includes(0);
  });
  // Windows has no executable bit on disk. git knows it from the staging area.
  const permissions = mode === "100755" ? 0o755 : 0o644;
  return {
    ...entry,
    mode: isWindows ? permissions : info.mode & 0o777,
    ...content,
    crlf: hasCrlf && !isBinary && content.size <= LINE_ENDING_LIMIT,
  };
}

/**
 * Stores the content of all wanted files and describes them as a snapshot.
 * `own` lists the folders of this tool. No folder may lead through a link.
 */
export async function capture(options) {
  const { cwd, paths, name, exclude, include, own, vault } = options;
  const { root, repo, ids } = await projectAt(cwd);
  if (!repo && paths.length === 0) {
    fail(
      `This folder is not in a git repository, so say what to save: ${OUT} -i <files or folders>\nFor the whole folder: ${OUT} -i .`,
    );
  }
  const names = paths.length > 0 ? paths : [root];
  const targets = await Promise.all(
    names.map((place) => toProjectPath(root, cwd, place)),
  );
  const [status, settings] = await Promise.all([
    repo ? readStatus(root) : listFolders(root, targets),
    projectConfig(root),
  ]);
  const { files, skipped } = await select({
    root,
    status,
    names,
    targets,
    exclude: [...exclude, ...settings.exclude],
    include: [...include, ...settings.include],
    own: own ?? [],
  });

  const hasStaging = repo !== null && !status.isMerging;
  const versions = [...files.values()].map(({ staged }) => staged);
  const staged = hasStaging ? await storeStaged(root, versions, vault) : [];
  const stored = await mapLimit([...files], async ([file, details], index) => {
    // After "Name.js" became "name.js", Windows finds a file under both names.
    const isGone = details.mode === GONE && !isLoose(status, file);
    const all = { ...details, isGone, staged: staged[index] };
    try {
      return await store(root, file, all, vault);
    } catch (error) {
      if (!isAccessError(error)) throw error;
      return fail(
        `Cannot read ${file} (${error.code}).\nClose the program that is using it, or leave it out: ${OUT} -x "${toPattern(file)}"`,
      );
    }
  });
  const entries = stored
    .filter(Boolean)
    .sort((a, b) => (a.path < b.path ? -1 : 1));

  // If git added the CRLF, a restore on another system writes LF.
  const texts = entries.filter(({ crlf }) => crlf).map((entry) => entry.path);
  const converted = new Set(repo ? await findConverted(root, texts) : []);
  const counts = { changed: 0, new: 0, deleted: 0, ignored: 0, unchanged: 0 };
  for (const entry of entries) {
    entry.crlf = converted.has(entry.path) || undefined;
    if (entry.deleted) counts.deleted++;
    else if (entry.ignored) counts.ignored++;
    else if (files.get(entry.path).unchanged) counts.unchanged++;
    else if (entry.base) counts.changed++;
    else counts.new++;
  }

  const project = { name: path.basename(root) || root, root, ids };
  const { branch, head } = status;
  const commit = head && `commit-${head.slice(0, 7)}`;
  return {
    snapshot: {
      name: toName(name ?? branch ?? commit ?? project.name),
      time: new Date().toISOString(),
      project,
      git: repo && { branch, head },
      ...(hasStaging && { staging: true }),
      files: entries,
    },
    counts,
    skipped,
    isMerging: status.isMerging,
  };
}
