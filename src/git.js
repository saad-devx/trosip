import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  fail,
  IN,
  isInside,
  isSameProject,
  mapLimit,
  realPath,
  UserError,
} from "./helpers.js";

/** Larger files are never treated as text with convertible line endings. */
export const LINE_ENDING_LIMIT = 16 * 1024 * 1024;

const NOTHING = /^0+$/; // the blob id where there is no file

/** Runs a git command such as "rev-parse HEAD". No argument has a space. */
function git(cwd, command, { input, env, encoding = "utf8" } = {}) {
  const args = command.split(" ");
  return new Promise((resolve, reject) => {
    const options = {
      cwd,
      encoding,
      maxBuffer: Infinity,
      windowsHide: true,
      // English messages, and no index lock that could block another git.
      env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...env },
    };
    const child = execFile("git", args, options, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === "ENOENT") {
        return reject(new UserError("git was not found. Install it first."));
      }
      const reason = String(stderr).trim() || error.message;
      reject(new UserError(`git ${args[0]} failed: ${reason}`));
    });
    child.stdin.on("error", () => {}); // git may exit before it reads everything
    child.stdin.end(input);
  });
}

/** The top folder of the repository around a folder, or null. */
export async function findRepo(folder) {
  try {
    const output = await git(folder, "rev-parse --show-toplevel");
    return await realPath(path.resolve(output.replace(/\n$/, "")));
  } catch (error) {
    if (/not a git repository/i.test(error.message)) return null;
    throw error;
  }
}

/**
 * Reads every difference between the last commit and the files on disk. A
 * version in the staging area is written as "mode id", as git does.
 */
export async function readStatus(root) {
  // "matching" gives an ignored folder once, and not every file in it.
  const output = await git(
    root,
    "status --porcelain=v2 --branch -z --no-renames --untracked-files=all --ignored=matching",
  );
  const status = {
    branch: null,
    head: null,
    tracked: new Map(),
    untracked: [],
    ignored: [],
    ignoredFolders: [],
    repositories: [],
    isMerging: false,
  };
  for (const line of output.split("\0")) {
    const fields = line.split(" ");
    const [type, name, value] = fields;
    const from = (index) => fields.slice(index).join(" ");
    if (type === "#") {
      if (name === "branch.oid" && value !== "(initial)") status.head = value;
      if (name === "branch.head" && value !== "(detached)") {
        status.branch = value;
      }
    } else if (type === "1" || type === "u") {
      // 1 XY sub mH mI mW hH hI path
      // u XY sub m1 m2 m3 mW h1 h2 h3 path, where 2 is the current branch
      const [mode, base, file] = // mode is the one on disk
        type === "1"
          ? [fields[5], fields[6], from(8)]
          : [fields[6], fields[8], from(10)];
      status.isMerging ||= type === "u";
      if (value[0] === "S") status.repositories.push(file);
      else {
        status.tracked.set(file, {
          mode,
          base: NOTHING.test(base) ? undefined : base,
          staged: name[0] === "." ? undefined : `${fields[4]} ${fields[7]}`,
        });
      }
    } else if (type === "?" || type === "!") {
      const file = from(1);
      if (!file.endsWith("/")) {
        (type === "?" ? status.untracked : status.ignored).push(file);
      } else {
        const list = type === "?" ? status.repositories : status.ignoredFolders;
        list.push(file.slice(0, -1));
      }
    }
  }
  return status;
}

/** Tells whether a file is on disk although the staging area does not have it. */
export const isLoose = (status, file) =>
  status.untracked.includes(file) || isIgnored(status, file);

export const isIgnored = ({ ignored, ignoredFolders }, file) =>
  ignored.includes(file) ||
  ignoredFolders.some((folder) => isInside(file, folder));

/**
 * Reduces a remote URL to host and path, without a user name or token. A place
 * on this computer or in its network starts with "path:".
 */
export function remoteId(url) {
  const match =
    !/^file:/i.test(url) &&
    (/^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url) ??
      /^(?:[^/]*@)?([^/:\\]{2,}):(.+)$/.exec(url));
  const place = match ? `${match[1]}/${match[2]}` : `path:${url}`;
  return place
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
}

/** Values that are the same for every copy of the repository. */
async function projectIds(root) {
  const orNone = () => ""; // no remotes, or no commits
  const urls = await git(
    root,
    "config -z --get-regexp ^remote\\..*\\.url$",
  ).catch(orNone);
  const ids = urls
    .split("\0")
    .filter(Boolean)
    .map((entry) => remoteId(entry.slice(entry.indexOf("\n") + 1)));
  if (ids.length > 0) return [...new Set(ids)];
  const first = await git(root, "rev-list --max-parents=0 HEAD").catch(orNone);
  return first
    .split("\n")
    .filter(Boolean)
    .map((commit) => `commit:${commit}`);
}

/** Returns those of the given commits that this repository has. */
export async function knownCommits(root, commits) {
  const asked = commits.filter(Boolean);
  if (asked.length === 0) return new Set();
  const output = await git(root, "cat-file --batch-check", {
    input: `${asked.join("\n")}\n`,
    env: { GIT_NO_LAZY_FETCH: "1" }, // a partial clone would ask its server
  });
  const lines = output.split("\n").map((line) => line.split(" "));
  return new Set(
    lines.filter(([, type]) => type === "commit").map(([id]) => id),
  );
}

/** The project around a folder: its repository, or else the folder itself. */
export async function projectAt(folder) {
  const repo = await findRepo(folder);
  const root = repo ?? (await realPath(folder));
  return { root, repo, ids: repo ? await projectIds(repo) : [] };
}

/**
 * Selects the snapshots of a project. A copy can have another remote, for
 * example after a fork, but it still has the commits of the snapshots.
 */
export async function ofProject(snapshots, { root, repo, ids }) {
  const heads = snapshots.map((snapshot) => snapshot.git?.head);
  const known = repo ? await knownCommits(repo, heads) : new Set();
  return snapshots.filter(
    ({ project }, index) =>
      isSameProject(project, { root, ids }) || known.has(heads[index]),
  );
}

/**
 * Finds a snapshot by its id, by "name@version", or by its name alone. Of
 * several, the first one counts, so `snapshots` must begin with the newest. For
 * names, the project around `cwd` comes first. Null if there is none.
 */
export async function findSnapshot(text, snapshots, cwd) {
  const exact = snapshots.find(({ key }) => key === text);
  if (exact) return exact;
  const [, name, version] = /^([^@]+)(?:@(\d+))?$/.exec(text) ?? [];
  const named = snapshots.filter(
    (snapshot) =>
      snapshot.name === name &&
      (!version || snapshot.version === Number(version)),
  );
  if (named.length === 0) return null;
  const mine = await ofProject(named, await projectAt(cwd));
  if (mine.length > 0) return mine[0];

  const [newest] = named;
  const { project } = newest;
  if (!named.every((other) => isSameProject(other.project, project))) {
    const projects = new Set(named.map((other) => other.project.name));
    fail(
      `Several projects have a snapshot "${text}": ${[...projects].join(", ")}\nUse the ID from the list: ${IN} -a`,
    );
  }
  return newest;
}

export const notFound = (text) =>
  fail(`There is no snapshot "${text}"\nSee them all with: ${IN} -a`);

/** Reads the content of blobs. Returns a map from id to content. */
export async function readBlobs(root, ids) {
  const blobs = new Map();
  if (ids.length === 0) return blobs;
  const options = { input: `${ids.join("\n")}\n`, encoding: "buffer" };
  const output = await git(root, "cat-file --batch", options);
  for (let start = 0; start < output.length;) {
    const from = output.indexOf("\n", start) + 1;
    const [id, , size] = output.toString("latin1", start, from).split(" ");
    start = from + Number(size) + 1;
    blobs.set(id, output.subarray(from, start - 1));
  }
  return blobs;
}

/** Adds files to the storage of git, exactly as they are. */
export const writeBlobs = (root, files) =>
  blobIds(root, files, "hash-object -w --no-filters");

/**
 * Reads the version of each file in the staging area, and the committed version
 * of those that differ. `none` means no file. Null during a merge conflict.
 */
export async function readIndex(root) {
  const [files, changes, format] = await Promise.all([
    git(root, "ls-files --stage -z"),
    git(root, "diff --cached --raw --no-abbrev --no-renames -z"),
    git(root, "rev-parse --show-object-format"),
  ]);
  const versions = new Map();
  // mode id stage<tab>path
  for (const [, version, stage, file] of files.matchAll(
    /(\d+ \w+) (\d)\t([^\0]+)\0/g,
  )) {
    if (stage !== "0") return null;
    versions.set(file, version);
  }
  const committed = new Map();
  // :mode mode id id status<nul>path, first of the commit and then staged
  for (const [, mode, id, file] of changes.matchAll(
    /:(\d+) \d+ (\w+) \w+ \w\0([^\0]+)\0/g,
  )) {
    committed.set(file, `${mode} ${id}`);
  }
  const none = `000000 ${"0".repeat(format.startsWith("sha256") ? 64 : 40)}`;
  return { versions, committed, none };
}

/** Sets versions in the staging area, all or none of them. */
export async function writeIndex(root, versions) {
  if (versions.length === 0) return;
  const lines = versions.map(([file, version]) => `${version}\t${file}\0`);
  const input = lines.join("");
  await git(root, "update-index --add -z --index-info", { input });
}

/** The blob id of some content. `like` is an id or a version in the repository. */
export const blobId = (content, like) =>
  createHash(like.length < 64 ? "sha1" : "sha256")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");

export const toLf = (content) =>
  Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1");

/** Asks git for the blob id of each file on disk. */
async function blobIds(root, files, command = "hash-object") {
  // The paths go to git one per line, so one with a line break is left out.
  const asked = files.filter((file) => !file.includes("\n"));
  if (asked.length === 0) return new Map();
  const input = `${asked.join("\n")}\n`;
  const output = await git(root, `${command} --stdin-paths`, { input });
  const ids = output.trim().split("\n");
  return new Map(asked.map((file, index) => [file, ids[index]]));
}

/**
 * Finds the files that have CRLF on disk but LF inside git. On Windows this is
 * the effect of core.autocrlf, and not something the user wrote.
 */
export async function findConverted(root, files) {
  const asked = [...(await blobIds(root, files))];
  const converted = await mapLimit(asked, async ([file, id]) => {
    const content = await readFile(path.join(root, file));
    return blobId(content, id) !== id && blobId(toLf(content), id) === id;
  });
  return asked.filter((_, index) => converted[index]).map(([file]) => file);
}

/**
 * Tells which files have the content of a blob, given as a map from path to
 * id. Line endings and filters such as Git LFS make no difference.
 */
export async function findUnchanged(root, blobs) {
  const files = [...blobs.keys()];
  const found = await Promise.all([
    blobIds(root, files, "hash-object --no-filters"),
    blobIds(root, files, "-c core.autocrlf=input hash-object"),
  ]);
  return files.filter((file) =>
    found.some((ids) => ids.get(file) === blobs.get(file)),
  );
}
