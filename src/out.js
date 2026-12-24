import { existsSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { capture } from "./capture.js";
import { findSnapshot, notFound } from "./git.js";
import {
  byVersion,
  fail,
  IN,
  isReference,
  isSameProject,
  matcher,
  OUT,
  toName,
} from "./helpers.js";
import { logSaved, logSharing, logUnmatched } from "./logger.js";
import { share } from "./share.js";

const workOf = ({ git, staging, files }) =>
  JSON.parse(JSON.stringify([git?.head, staging, files]));

/** Saves the changes, unless the newest version already has the same. */
function saveChanges(name, { cwd, options, config, vault, own }) {
  return vault.saveFrom(async () => {
    const captured = await capture({
      cwd,
      name,
      vault,
      paths: options.include,
      exclude: [...config.exclude, ...options.exclude],
      include: config.include,
      own,
    });
    const { snapshot } = captured;
    const { snapshots } = await vault.list();
    const [latest] = snapshots
      .filter((other) => other.name === snapshot.name)
      .filter((other) => isSameProject(other.project, snapshot.project))
      .sort(byVersion);
    if (!latest || !isDeepStrictEqual(workOf(latest), workOf(snapshot))) {
      return captured;
    }
    return { ...captured, snapshot: latest, isSaved: true };
  });
}

/** Sends a snapshot that was saved before, without what is excluded. */
async function sendSaved(name, context) {
  const { cwd, config, options, vault, ui } = context;
  if (options.include.length > 0) {
    fail(`-i is only for saving. To leave files out of ${name}, use -x`);
  }
  const { snapshots } = await vault.list();
  const snapshot = (await findSnapshot(name, snapshots, cwd)) ?? notFound(name);
  const isExcluded = matcher([...config.exclude, ...options.exclude]);
  const files = snapshot.files.filter((file) => !isExcluded(file.path));
  if (files.length === 0) fail("There is nothing left to share.");
  logSharing(ui, { ...snapshot, files });
  const names = snapshot.files.map((file) => file.path);
  logUnmatched(ui, options.exclude, names);
  await share({ ...snapshot, files }, context);
}

/** Saves the changes, or with -s and a version sends what was saved before. */
export async function runOut(names, context) {
  const { cwd, options, ui } = context;
  const [name, ...others] = names;
  if (others.length > 0) {
    const words = names.join(" ");
    fail(
      `A name is one word, such as ${toName(words)}. To save only some files: ${OUT} -i ${words}`,
    );
  }
  if (name !== undefined && isReference(name)) {
    if (!options.share) {
      fail(
        `${name} means a saved snapshot. To send it: ${OUT} -s ${name}. To save a new one, type only its name.`,
      );
    }
    await sendSaved(name, context);
    return 0;
  }
  if (name === "undo") {
    fail(`A snapshot cannot be called undo. To undo a restore: ${IN} undo`);
  }

  ui.progress("Saving...");
  const saved = await saveChanges(name, context);
  const isFile = name !== undefined && existsSync(path.resolve(cwd, name));
  logSaved(ui, saved, options, isFile && name);
  if (options.share) {
    if (saved.snapshot.files.length === 0) {
      fail(`To send a snapshot that was saved before: ${OUT} -s <id>`);
    }
    await share(saved.snapshot, context);
  }
  return 0;
}
