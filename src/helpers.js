import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Names

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const command = (file) =>
  Object.keys(pkg.bin).find((name) => pkg.bin[name].endsWith(file));

// To rename a command, edit "bin" in package.json. All messages follow.
export const OUT = command("out.js");
export const IN = command("in.js");
export const CONFIG = command("config.js");
export const PACKAGE = pkg.name;
export const VERSION = pkg.version;

// Changing one of these hides the snapshots that exist.
export const HOME_DIR = ".trosip";
export const HOME_VAR = "TROSIP_HOME";
export const PROJECT_FILE = ".trosip.json";

// Folders with output that a tool can create again.
export const GENERATED = new Set(
  `.cache .gradle .next .nuxt .output .parcel-cache .svelte-kit .terraform
   .turbo .venv __pycache__ bower_components build coverage dist node_modules
   obj out target venv`.split(/\s+/),
);

export const isWindows = process.platform === "win32";
const ignoresCase = isWindows || process.platform === "darwin";

// Errors

/** An error meant for the user. It is printed without a stack trace. */
export class UserError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function fail(message, code) {
  throw new UserError(message, code);
}

/** False for an error in this program, which is shown with its stack trace. */
export const isExpected = (error) =>
  error instanceof UserError ||
  Boolean(error.syscall) ||
  error.name.startsWith("Mongo");

/** True if the system refused access, often because another program has it. */
export const isAccessError = ({ code }) =>
  ["EACCES", "EBUSY", "EPERM"].includes(code);

/** For catch(): returns `value` if a file does not exist. */
export const ifMissing = (value) => (error) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return value;
  throw error;
};

// Data

export const sha256 = (bytes) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * Runs `work` for every item, eight at a time, and keeps the order. After an
 * error it starts no more, and waits for those that still run.
 */
export async function mapLimit(items, work) {
  const results = [];
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      const index = next++;
      try {
        results[index] = await work(items[index], index);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (errors.length > 0) throw errors[0];
  return results;
}

// Snapshots

const cleanName = (text) =>
  text
    .replace(/[^\p{L}\p{M}\p{N}._/#+]+/gu, "-")
    .replace(/^[^\p{L}\p{N}_]+|[-/.]+$/gu, "");

export const isName = (text) => text !== "" && cleanName(text) === text;

/** Turns text into a name that can be typed in every shell. */
export const toName = (text) =>
  cleanName(text) ||
  fail(`"${text}" cannot be a name. Choose another one: ${OUT} <name>`);

/** True for "name@version" and for an id. Both mean a saved snapshot. */
export const isReference = (text) => /@\d+$|^x[0-9a-f]{6}$/.test(text);

/** Every copy of a project has the same ids. Without any, the folder counts. */
export const isSameProject = (a, b) =>
  a.ids.some((id) => b.ids.includes(id)) ||
  Boolean(a.root && b.root && isSameFolder(a.root, b.root));

// Paths

/** Follows all links. A part that does not exist is kept as it is. */
export async function realPath(file) {
  try {
    return await realpath(file);
  } catch {
    const parent = path.dirname(file);
    if (parent === file) return file;
    return path.join(await realPath(parent), path.basename(file));
  }
}

export const isSameFolder = (a, b) => path.relative(a, b) === "";

/** A store without its password and options, if it is a URL. */
export const showStore = (store) =>
  store.replace(/^([a-z][a-z0-9+.-]+:\/\/)(?:.*@)?([^?]*).*$/is, "$1$2");

/** Two paths with the same key are the same file on this system. */
export const pathKey = (name) =>
  ignoresCase ? name.normalize("NFC").toLowerCase() : name;

/** Tells whether a project path is a folder or anything inside it. */
export const isInside = (file, folder) =>
  folder === "" || file === folder || file.startsWith(`${folder}/`);

/** The path of a file from the project root, with "/". Null if it is outside. */
export function pathFrom(root, file) {
  const relative = path.relative(root, file);
  const isOutside =
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative);
  return isOutside ? null : relative.replaceAll(path.sep, "/");
}

/** Tells whether an absolute path is a folder or anything inside it. */
export const isWithin = (file, folder) =>
  pathFrom(pathKey(folder), pathKey(file)) !== null;

/** Converts what the user typed in `cwd` to a path from the project root. */
export async function toProjectPath(root, cwd, name) {
  const file = path.resolve(cwd, name);
  // If the name itself is a link, the link is meant and not where it leads.
  const folder = await realPath(path.dirname(file));
  return (
    pathFrom(root, path.join(folder, path.basename(file))) ??
    fail(`${name} is outside the project ${root}`)
  );
}

// Some file systems ignore these characters, so ".g<200c>it" means ".git".
const INVISIBLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const NOT_ON_WINDOWS =
  /[<>:"|?*\\\u0001-\u001f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/**
 * Refuses a path that leaves the project or writes into .git. A snapshot can
 * come from another person, and git runs files in .git/hooks.
 */
export function checkPath(name, platform = process.platform) {
  const refuse = (reason) =>
    fail(`The snapshot has a path that ${reason}: ${JSON.stringify(name)}`);

  if (typeof name !== "string" || name.includes("\0")) refuse("is not valid");
  for (const part of name.split("/")) {
    if (["", ".", ".."].includes(part)) refuse("is not valid");
    const plain = part.replace(INVISIBLE, "").replace(/[. ]+$/, "");
    if (/^(\.git|git~1)$/i.test(plain)) refuse("belongs to git");
    if (platform === "win32" && NOT_ON_WINDOWS.test(part)) {
      fail(
        `The snapshot has a path that cannot exist on Windows. To restore the rest, add: -x "${toPattern(name)}"`,
      );
    }
  }
}

// Patterns, for -x and the exclude and include settings

const withSlashes = (pattern) =>
  pattern.replaceAll("\\", "/").replace(/\/+$/, "");

/** The pattern as a plain project path, without "./" or a slash at the ends. */
export const cleanPattern = (pattern) =>
  withSlashes(pattern).replace(/^\.?\//, "");

function toRegExp(pattern) {
  const fromRoot = withSlashes(pattern).includes("/");
  const body = cleanPattern(pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
      if (token === "**/") return "(?:.*/)?";
      if (token === "**") return ".*";
      return token === "*" ? "[^/]*" : "[^/]";
    });
  const start = fromRoot ? "^" : "^(?:.*/)?";
  return new RegExp(`${start}${body}(?:/.*)?$`, ignoresCase ? "si" : "s");
}

/**
 * Returns a function that tells whether a project path matches any pattern. A
 * pattern without a slash matches at any depth, others from the project root.
 */
export function matcher(patterns) {
  const all = patterns.map(toRegExp);
  return (file) => all.some((regexp) => regexp.test(file));
}

/** The patterns that match none of the paths, probably because of a typo. */
export const unmatched = (patterns, files) =>
  patterns.filter((pattern) => !files.some(matcher([pattern])));

/** Splits a list the user typed. PowerShell passes a,b on as "a b". */
export const splitList = (text) => text.split(/[\s,]+/).filter(Boolean);

/** Writes a file name as a pattern that can be typed in every shell. */
export const toPattern = (name) => name.replace(/[\s,"$`!%]/g, "?");

// Files

/** Describes a file without following links. Null if there is none. */
export const inspect = (file) => lstat(file).catch(ifMissing(null));

/** On Windows a virus scanner or an editor can hold a file for a moment. */
async function patiently(work) {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await work();
    } catch (error) {
      if (!isWindows || !isAccessError(error) || wait > 1000) throw error;
      await sleep(wait);
    }
  }
}

export const remove = (file) => patiently(() => unlink(file));

/** Renames a file over another one. */
export const replace = (from, to) =>
  patiently(async () => {
    try {
      await rename(from, to);
    } catch (error) {
      // Windows also refuses to replace a file that is marked read-only.
      if (isWindows && isAccessError(error)) {
        await chmod(to, 0o666).catch(() => {});
      }
      throw error;
    }
  });

const LOCK_WAIT = 15_000;

function isRunning(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Calls `take` until it returns true, or fails with `problem`. */
export async function takeLock(take, problem) {
  const deadline = Date.now() + LOCK_WAIT;
  while (!(await take())) {
    if (Date.now() > deadline) fail(problem);
    await sleep(50);
  }
}

/** Waits until no other process holds the lock file. Returns how to free it. */
export async function lock(file, what) {
  const take = async () => {
    try {
      await writeFile(file, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      // Windows reports EPERM while a deleted file is still being removed.
      const isHeld =
        error.code === "EEXIST" || (isWindows && error.code === "EPERM");
      if (!isHeld) throw error;
    }
    const owner = Number(await readFile(file, "utf8").catch(() => 0));
    if (owner && !isRunning(owner)) await rm(file, { force: true });
    return false;
  };
  await takeLock(
    take,
    `${what} is in use by another process.\nIf nothing else is running, delete ${file}`,
  );
  return () => rm(file, { force: true });
}
