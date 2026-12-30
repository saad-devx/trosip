import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectConfig } from "./config.js";
import { knownCommits, notFound, ofProject, projectAt } from "./git.js";
import {
  fail,
  IN,
  isSameFolder,
  isSameProject,
  pathFrom,
  realPath,
  toProjectPath,
} from "./helpers.js";
import {
  count,
  describe,
  labelOf,
  listNames,
  logCopied,
  logDamaged,
  logDeclined,
  logDeleted,
  logEmpty,
  logRestored,
  logUndone,
  logUnmatched,
  table,
} from "./logger.js";
import { backupsOf, planRestore, restore } from "./restore.js";
import { isCode, receive } from "./share.js";
import { find } from "./sync.js";

/**
 * Asks before something is lost. A script cannot answer, so there the command
 * stops and gives the advice.
 */
async function confirm(fact, question, advice, { options, ui }) {
  if (options.yes) return true;
  if (!ui.interactive) fail(`${fact}\n${advice}`);
  ui.warn(fact);
  return ui.ask(question, false);
}

/**
 * Finds the project to restore into, which is the one around the present
 * folder. If the snapshot is from another one, the user decides. Returns null
 * if they cancel.
 */
async function choosePlace(snapshot, { cwd, options, ui }) {
  const here = await projectAt(cwd);
  const isOwn = (await ofProject([snapshot], here)).length > 0;
  if (isOwn || options.yes) return { ...here, isOwn };

  const { name, root, ids } = snapshot.project;
  const files = snapshot.files.map((file) => file.path);
  const fact = `${labelOf(snapshot)} is from another project: ${name}\n  ${count(files.length, "file")}: ${listNames(files)}`;
  if (!ui.interactive) fail(`${fact}\nAdd -y to restore it into ${here.root}`);
  ui.warn(fact);

  // On another computer, the same path leads to nothing or to something else.
  const there = root && existsSync(root) ? await projectAt(root) : null;
  if (there && (ids.length === 0 || isSameProject({ ids }, there))) {
    const places = [
      { ...here, note: "here" },
      { ...there, note: "where it was saved", isOwn: true },
    ];
    if (!here.repo) places.reverse();
    const lines = table(
      places.map((place) => [
        `${path.basename(place.root)} (${place.note})`,
        place.root,
      ]),
    );
    const uses = { return: "restore" };
    const { index } = await ui.pick("Where should it go?", lines, uses);
    return places[index] ?? null;
  }
  // It is rarely meant to go into another repository, or between the personal
  // files of the user.
  const isHome = isSameFolder(here.root, await realPath(os.homedir()));
  const byDefault = !here.repo && !isHome;
  const agreed = await ui.ask(`Restore it into ${here.root}?`, byDefault);
  return agreed ? here : null;
}

/** Asks before a restore or an undo replaces content that is saved nowhere. */
async function confirmConflicts({ conflicts }, isUndo, context) {
  if (conflicts.length === 0) return true;
  const files = listNames(conflicts, 10);
  return isUndo
    ? confirm(
        `Edits made after the restore would be lost:\n  ${files}`,
        "Undo anyway?",
        "Add -y to undo anyway.",
        context,
      )
    : confirm(
        `${count(conflicts.length, "file")} with other content would be replaced:\n  ${files}`,
        "Replace? You can undo it.",
        "Add -y to replace, or -x <file> to keep one.",
        context,
      );
}

function declined({ ui }) {
  logDeclined(ui);
  return 1;
}

async function restoreSnapshot(snapshot, names, context) {
  const { cwd, config, vault, sync, backups, own, options, ui } = context;
  const place = await choosePlace(snapshot, context);
  if (!place) return declined(context);
  await sync?.fetch(snapshot);

  // Names are relative to the present folder if that is part of the project.
  const { root, repo, isOwn } = place;
  const isElsewhere = pathFrom(root, cwd) === null;
  const base = isElsewhere ? root : cwd;
  const only = await Promise.all(
    names.map((name) => toProjectPath(root, base, name)),
  );
  const project = await projectConfig(root);
  const exclude = [...config.exclude, ...project.exclude, ...options.exclude];
  const plan = await planRestore({
    snapshot,
    root,
    repo,
    vault,
    only,
    exclude,
    own,
  });
  logUnmatched(ui, options.exclude, plan.excluded);
  if (!(await confirmConflicts(plan, false, context))) return declined(context);
  await restore({ plan, snapshot, root, vault, backups });

  const head = isOwn && repo && snapshot.git?.head;
  const lacksCommit = head && !(await knownCommits(repo, [head])).has(head);
  const elsewhere = isElsewhere && root;
  logRestored(ui, { snapshot, plan, isOwn, elsewhere, lacksCommit });
  return 0;
}

async function undo(names, context) {
  const { cwd, backups, options, ui } = context;
  if (names.length > 0 || options.exclude.length > 0) {
    fail("Only a whole restore can be undone.");
  }
  const { root, repo } = await projectAt(cwd);
  const [backup] = await backupsOf(backups, root);
  if (!backup) fail(`There is nothing to undo in ${root}`);
  const vault = backups;
  const plan = await planRestore({ snapshot: backup, root, repo, vault });
  if (!(await confirmConflicts(plan, true, context))) return declined(context);
  await restore({ plan, snapshot: backup, root, vault, backups });
  logUndone(ui, plan);
  return 0;
}

/** Deletes snapshots. `damaged` are the keys of those that cannot be read. */
async function deleteSnapshots(snapshots, damaged, context) {
  const { vault, sync, ui } = context;
  const lines = [
    ...describe(snapshots, true),
    ...damaged.map((key) => `${key}  cannot be read`),
  ].join("\n  ");
  const labels = [...snapshots.map(labelOf), ...damaged];
  const agreed = await confirm(
    `${count(labels.length, "snapshot")} would be deleted for good:\n  ${lines}`,
    "Delete?",
    "Add -y to delete.",
    context,
  );
  if (!agreed) return declined(context);
  await sync?.bury(snapshots);
  const keys = sync ? [] : snapshots.map(({ key }) => key);
  await vault.remove([...keys, ...damaged]);
  logDeleted(ui, labels);
  await sync?.pull(); // this also deletes them in the database
  return 0;
}

async function deleteNamed(names, context) {
  const { damaged } = await context.vault.list();
  const found = new Map();
  for (const name of names) {
    if (damaged.includes(name)) continue;
    const snapshot = (await find(name, context)) ?? notFound(name);
    found.set(snapshot.key, snapshot);
  }
  const keys = damaged.filter((key) => names.includes(key));
  return deleteSnapshots([...found.values()], keys, context);
}

/** Lists the snapshots of this project. At a terminal, one can be chosen. */
async function choose(context) {
  const { cwd, options, vault, sync, ui } = context;
  await sync?.pull();
  const { snapshots, damaged } = await vault.list();
  if (damaged.length > 0) logDamaged(ui, damaged);
  const mine = options.all
    ? snapshots
    : await ofProject(snapshots, await projectAt(cwd));
  if (mine.length === 0) {
    logEmpty(ui, snapshots.length);
    return 0;
  }
  const lines = describe(mine, options.all);
  if (!ui.interactive) {
    if (options.delete) fail(`Name the snapshot to delete: ${IN} -d <id>`);
    for (const line of lines) ui.say(line);
    return 0;
  }
  const action = options.delete ? "delete" : "restore";
  const uses = { return: action, space: "copy the ID" };
  const { index, key } = await ui.pick(
    `Pick a snapshot to ${action}`,
    lines,
    uses,
  );
  if (index === undefined) return 0;
  if (key === "space") {
    await logCopied(ui, mine[index]);
    return 0;
  }
  return options.delete
    ? deleteSnapshots([mine[index]], [], context)
    : restoreSnapshot(mine[index], [], context);
}

/** Restores, receives, lists or deletes snapshots, or undoes a restore. */
export async function runIn(args, context) {
  const { options, sync } = context;
  const [first, ...names] = args;
  if (first === undefined) return choose(context);
  if (options.delete) return deleteNamed(args, context);
  if (first === "undo") return undo(names, context);
  if (!isCode(first)) {
    const snapshot = (await find(first, context)) ?? notFound(first);
    return restoreSnapshot(snapshot, names, context);
  }
  const snapshot = await receive(first, context);
  const code = await restoreSnapshot(snapshot, names, context);
  await sync?.upload();
  return code;
}
