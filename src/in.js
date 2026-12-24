import { existsSync } from "node:fs";
import os from "node:os";
import { projectConfig } from "./config.js";
import {
  findSnapshot,
  knownCommits,
  notFound,
  ofProject,
  projectAt,
} from "./git.js";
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
  logDamaged,
  logEmpty,
  logRestored,
  logUndone,
  logUnmatched,
} from "./logger.js";
import { backupsOf, planRestore, restore } from "./restore.js";
import { isCode, receive } from "./share.js";

/**
 * Gets a yes or no. A script cannot answer, so there the command stops and
 * says which option answers the question.
 */
async function confirm(question, byDefault, forScripts, { options, ui }) {
  if (options.yes) return true;
  if (!ui.interactive) fail(forScripts);
  return ui.ask(question, byDefault);
}

/** Finds the project to restore into. Returns null if the user says no. */
async function choosePlace(snapshot, context) {
  const here = await projectAt(context.cwd);
  if ((await ofProject([snapshot], here)).length > 0) return here;

  const { name, root, ids } = snapshot.project;
  const files = snapshot.files.map((file) => file.path);
  const fact = `This snapshot is from "${name}" and has ${count(files.length, "file")}: ${listNames(files)}`;
  const offer = (place, byDefault) =>
    confirm(
      `${fact}\nRestore it into ${place}?`,
      byDefault,
      `${fact}\nRun this inside the project, or add -y to restore it into ${place}`,
      context,
    );
  const there = root && existsSync(root) ? await projectAt(root) : null;
  const isThere = there && (ids.length === 0 || isSameProject({ ids }, there));
  if (isThere && (await offer(there.root, true))) return there;

  // It is probably a mistake to put the files into another project, or between
  // the personal files of the user.
  const isUnlikely =
    isThere ||
    here.repo !== null ||
    isSameFolder(here.root, await realPath(os.homedir()));
  return (await offer(here.root, !isUnlikely)) ? here : null;
}

/** Asks before a restore or an undo replaces content that is saved nowhere. */
async function confirmConflicts({ conflicts }, isUndo, context) {
  if (conflicts.length === 0) return true;
  const files = listNames(conflicts, 10);
  const [problem, question, advice] = isUndo
    ? [
        "These files were edited after the restore, and the edits would be lost",
        "Undo anyway?",
        "Add -y to undo anyway.",
      ]
    : [
        "These files have content here that this would replace",
        `Replace them? You can undo it with: ${IN} undo`,
        `Add -y to replace them, or -x <file> to keep one. You can undo it with: ${IN} undo`,
      ];
  return confirm(
    `${problem}:\n  ${files}\n${question}`,
    false,
    `${problem}: ${files}. ${advice}`,
    context,
  );
}

function declined({ ui }) {
  ui.say("Nothing was changed.");
  return 1;
}

async function restoreSnapshot(snapshot, names, context) {
  const { cwd, config, vault, backups, own, options, ui } = context;
  const place = await choosePlace(snapshot, context);
  if (!place) return declined(context);

  // Names are relative to the present folder if that is part of the project.
  const { root, repo } = place;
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

  const head = snapshot.git?.head;
  const isKnown =
    !repo || !head || (await knownCommits(repo, [head])).has(head);
  logRestored(ui, { snapshot, root, plan, isKnown, isElsewhere });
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
  logUndone(ui, root, plan);
  return 0;
}

/** Deletes snapshots. `damaged` are the keys of those that cannot be read. */
async function deleteSnapshots(snapshots, damaged, context) {
  const lines = [
    ...describe(snapshots, true),
    ...damaged.map((key) => `${key}  cannot be read`),
  ].join("\n  ");
  const agreed = await confirm(
    `Delete for good?\n  ${lines}\n`,
    false,
    "Deleting needs a confirmation. Add -y to delete without a question.",
    context,
  );
  if (!agreed) return declined(context);
  const keys = [...snapshots.map(({ key }) => key), ...damaged];
  await context.vault.remove(keys);
  const labels = [...snapshots.map(labelOf), ...damaged];
  context.ui.say(`Deleted ${labels.join(", ")}`);
  return 0;
}

async function deleteNamed(names, context) {
  const { snapshots, damaged } = await context.vault.list();
  const found = new Set();
  for (const name of names) {
    if (damaged.includes(name)) continue;
    const snapshot = await findSnapshot(name, snapshots, context.cwd);
    found.add(snapshot ?? notFound(name));
  }
  const keys = damaged.filter((key) => names.includes(key));
  return deleteSnapshots([...found], keys, context);
}

/** Lists the snapshots of this project, or lets the user pick one. */
async function choose(context) {
  const { cwd, options, vault, ui } = context;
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
  const choice = await ui.pick(`Pick a snapshot to ${action}`, lines);
  if (choice === null) return 0;
  return options.delete
    ? deleteSnapshots([mine[choice]], [], context)
    : restoreSnapshot(mine[choice], [], context);
}

/** Restores, receives, lists or deletes snapshots, or undoes a restore. */
export async function runIn(args, context) {
  const { cwd, options, vault } = context;
  const [first, ...names] = args;
  if (first === undefined) return choose(context);
  if (options.delete) return deleteNamed(args, context);
  if (first === "undo") return undo(names, context);
  const { snapshots } = await vault.list();
  const known = await findSnapshot(first, snapshots, cwd);
  if (!known && !isCode(first)) notFound(first);
  const snapshot = known ?? (await receive(first, context));
  return restoreSnapshot(snapshot, names, context);
}
