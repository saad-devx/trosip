import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import * as util from "node:util";
import {
  CONFIG,
  GENERATED,
  IN,
  OUT,
  PROJECT_FILE,
  showStore,
  toPattern,
  unmatched,
} from "./helpers.js";

// Text

/** Bold on a terminal, unchanged in a file or a pipe. */
const strong = (text) => util.styleText("bold", text);

// Names in a snapshot can come from someone else, and control characters in
// them could change what the terminal shows. Only the codes for bold stay.
const clean = (text) =>
  text.replace(/\x1b\[(?:1|22)m|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, (found) =>
    found.length > 1 ? found : "?",
  );

export const count = (number, noun) =>
  `${number} ${noun}${number === 1 ? "" : "s"}`;

export function formatSize(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  const digits = bytes < 10 && !Number.isInteger(bytes) ? 1 : 0;
  return `${Number(bytes.toFixed(digits))} ${units[unit]}`;
}

export function formatAge(time, now = Date.now()) {
  const minutes = (now - Date.parse(time)) / 60_000;
  if (minutes < 0.5) return "just now";
  if (minutes < 60) return `${count(Math.floor(minutes) || 1, "minute")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${count(hours, "hour")} ago`;
  if (hours < 30 * 24) return `${count(Math.floor(hours / 24), "day")} ago`;
  return time.slice(0, 10);
}

export function listNames(names, limit = 5) {
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`;
}

/** Pads the cells of each row so that the columns line up. */
function table(rows) {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column].length)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column]))
      .join("  ")
      .trimEnd(),
  );
}

/** The id comes first, because it is what the user should type. */
export const labelOf = ({ key, name, version }) => `${key} ${name}@${version}`;

/** The size of all files in a snapshot, before compression. */
const sizeOf = ({ files }) =>
  formatSize(files.reduce((sum, { size = 0 }) => sum + size, 0));

// Messages that more than one line or command needs

const columns = (rows) =>
  table(rows)
    .map((line) => `  ${line}`)
    .join("\n");

const standard = (command) => [
  [`${command} -h`, "Show this help"],
  [`${command} -v`, "Show the version"],
];

export const HELP = {
  out: () => `${OUT} saves uncommitted work. ${IN} restores it.

${columns([
  [OUT, "Save every change in this project"],
  [`${OUT} login-page`, "Save them under this name"],
  [`${OUT} -i src/app.js docs`, "Save only these files and folders"],
  [`${OUT} -x ".env,*.log"`, "Save, but leave these out"],
  [`${OUT} -s`, "Save, and send it to another machine"],
  [`${OUT} -s x7def10`, "Send the saved snapshot with this id"],
  ...standard(OUT),
])}

Together: ${OUT} [name] [-i <paths>] [-x <patterns>] [-s]
Long forms: --include, --exclude, --share, --help, --version

Every snapshot gets an id, such as x7def10. Without a name, it is named after
the branch, and its versions count up: main@1, main@2.

Changed, new and deleted files are saved, and also files that git ignores, such
as .env. Ignored folders, such as node_modules, are not.

Settings: ${CONFIG} -h`,

  in: () => `${IN} restores work that ${OUT} saved.

${columns([
  [IN, "List the snapshots of this project and pick one"],
  [`${IN} x7def10`, "Restore the snapshot with this id, of any project"],
  [`${IN} x7def10 src/app.js`, "Restore only these files and folders"],
  [`${IN} x7def10 -x .env`, "Restore, but leave these out"],
  [`${IN} login-page`, "Restore the newest version of this name"],
  [`${IN} login-page@1`, "Restore this version"],
  [`${IN} <code>`, "Receive a snapshot from another machine"],
  [`${IN} undo`, "Undo the last restore, then the one before it"],
  [`${IN} -d x7def10`, "Delete a snapshot"],
  [`${IN} -a`, "List the snapshots of all projects"],
  [`${IN} -y ...`, "Answer yes to every question, for scripts"],
  ...standard(IN),
])}

Long forms: --exclude, --delete, --all, --yes, --help, --version

Settings: ${CONFIG} -h`,

  config: () => `${CONFIG} shows and changes the settings of ${OUT} and ${IN}.

${columns([
  [CONFIG, "Show all settings"],
  [`${CONFIG} store D:/snapshots`, "Keep snapshots in another folder"],
  [`${CONFIG} store "mongodb://..."`, "Keep them in a MongoDB database"],
  [`${CONFIG} exclude ".env,*.pem"`, "Never save or restore these"],
  [`${CONFIG} include certs`, "Always save this folder, also if ignored"],
  [`${CONFIG} relay off`, "Send only inside the same network"],
  [`${CONFIG} <setting> default`, "Go back to the default"],
  ...standard(CONFIG),
])}

exclude and include add to their lists. A project can have lists of its own in
${PROJECT_FILE}.`,
};

/** One line for each snapshot. */
export const describe = (snapshots, isOfAllProjects) =>
  table(
    snapshots.map((snapshot) => {
      const { key, name, version, time, project, files } = snapshot;
      const names = files.map((file) => file.path);
      return [
        key,
        `${name}@${version}`,
        ...(isOfAllProjects ? [project.name] : []),
        formatAge(time),
        count(files.length, "file"),
        sizeOf(snapshot),
        listNames(names, 3),
      ];
    }),
  );

/** A typing error in a pattern could otherwise share a file unnoticed. */
export function logUnmatched(ui, patterns, files) {
  const unused = unmatched(patterns, files);
  if (unused.length > 0) ui.say(`No file matches: -x ${listNames(unused)}`);
}

function logIgnored(ui, { files }) {
  const names = files.filter((file) => file.ignored).map((file) => file.path);
  if (names.length > 0) {
    ui.say(`Includes files that git ignores: ${listNames(names)}`);
  }
}

/** Says what was saved. `file` is the name, if there is also such a file. */
export function logSaved(ui, saved, { exclude, share }, file) {
  const { snapshot, counts, skipped, isSaved, isMerging } = saved;
  const { time, files } = snapshot;
  const label = labelOf(snapshot);
  const kinds = Object.entries(counts)
    .filter(([, number]) => number > 0)
    .map(([kind, number]) => `${number} ${kind}`);
  const summary = `${kinds.join(", ")} (${sizeOf(snapshot)})`;

  if (files.length === 0) ui.say("Nothing to save: there are no changes.");
  else if (!isSaved) ui.say(`Saved ${strong(label)}: ${summary}`);
  else {
    ui.say(
      `No changes since ${strong(label)}, saved ${formatAge(time)}: ${summary}`,
    );
  }
  if (files.length > 0 && file) {
    ui.say(
      `${file} is used as the name. To save only this path: ${OUT} -i ${file}`,
    );
  }
  logIgnored(ui, snapshot);
  if (isMerging) {
    ui.say("What is staged was not saved, because of a merge conflict.");
  }

  const { excluded, folders, repositories } = skipped;
  if (excluded.length > 0) {
    ui.say(`Left out as you asked: ${listNames(excluded)}`);
  }
  logUnmatched(ui, exclude, [...excluded, ...folders]);
  if (repositories.length > 0) {
    ui.say(
      `Skipped, because each is a repository of its own: ${listNames(repositories)}`,
    );
  }
  if (folders.length > 0) {
    const other = folders.find((folder) => !GENERATED.has(folder));
    const advice = other
      ? `. To always save one: ${CONFIG} include "${toPattern(other)}"`
      : "";
    ui.say(`Skipped ignored folders: ${listNames(folders)}${advice}`);
  }
  if (files.length > 0 && !share) ui.say(`Restore with: ${IN} ${snapshot.key}`);
}

/** Says what an earlier snapshot is about to send. */
export function logSharing(ui, snapshot) {
  const files = count(snapshot.files.length, "file");
  const label = strong(labelOf(snapshot));
  ui.say(`Sharing ${label}: ${files} (${sizeOf(snapshot)})`);
  logIgnored(ui, snapshot);
}

/** Shows the code, and what the other machine has to do with it. */
export function logCode(ui, code, hasRelay, { relay }) {
  ui.say(`\nOn the other machine, run:\n\n  ${strong(`${IN} ${code}`)}\n`);
  if (!hasRelay) {
    const reason =
      relay === "off" ? "No relay is used" : "No relay can be reached";
    ui.say(`${reason}, so both machines must be in the same network.`);
  }
  ui.say("The code works once, while this waits. Press Ctrl+C to stop.");
}

export const showTransfer = (ui, verb, channel) => (done, total) => {
  const percent = Math.floor((100 * done) / total);
  ui.progress(`${verb} ${channel.way()}: ${percent}% of ${formatSize(total)}`);
};

/** Without a `way`, the snapshot was received before. */
export function logReceived(ui, snapshot, way) {
  const label = strong(labelOf(snapshot));
  const from = `"${snapshot.project.name}" (${sizeOf(snapshot)})`;
  if (way) ui.say(`Received ${label} ${way}: ${from}`);
  else ui.say(`This code was used before. Its snapshot is ${label}`);
}

/** Says what a restore or an undo did with each file. */
function logSteps(ui, { steps, same, isMerging }) {
  const log = (done, isMeant) => {
    const names = steps.filter(isMeant).map((step) => step.path);
    if (names.length === 0) return;
    ui.say(`  ${names.length} ${done}: ${listNames(names, 10)}`);
  };
  log("updated", ({ action }) => action === "update");
  log("added", ({ action }) => action === "add");
  log("deleted", ({ action }) => action === "delete");
  log("changed in the staging area", ({ staging }) => staging?.isChanged);
  if (same > 0) ui.say(`  ${same} already the same`);
  if (isMerging) {
    ui.say("The staging area was not changed, because of a merge conflict.");
  }
}

export function logRestored(
  ui,
  { snapshot, root, plan, isKnown, isElsewhere },
) {
  const label = strong(labelOf(snapshot));
  if (plan.excluded.length > 0) {
    ui.say(`Not restored, as you asked: ${listNames(plan.excluded)}`);
  }
  if (plan.steps.length === 0) {
    ui.say(`${label} is already applied in ${root}`);
    return;
  }
  ui.say(`Restored ${label} in ${root}`);
  logSteps(ui, plan);
  if (!isKnown) {
    ui.say(
      `Note: it was made on top of commit ${snapshot.git.head.slice(0, 7)}, which this copy does not have. Changes from that commit are missing here.`,
    );
  }
  ui.say(`Undo with: ${IN} undo${isElsewhere ? `, in ${root}` : ""}`);
}

export function logUndone(ui, root, plan) {
  ui.say(`Undone in ${root}`);
  logSteps(ui, plan);
}

export function logDamaged(ui, keys) {
  ui.warn(
    `Some snapshots are damaged and cannot be read. Delete them with: ${IN} -d ${keys.join(" ")}`,
  );
}

/** Says that there is nothing to list. `others` counts other projects. */
export function logEmpty(ui, others) {
  if (others === 0) ui.say(`No snapshots yet. Save one with: ${OUT}`);
  else {
    ui.say(`No snapshots of this project yet. Save one with: ${OUT}`);
    ui.say(`There are ${others} from other projects: ${IN} -a`);
  }
}

const settingsOf = ({ store, exclude, include, relay }) => [
  ["store", showStore(store)],
  ["exclude", exclude.join(", ") || "nothing"],
  ["include", include.join(", ") || "nothing"],
  ["relay", relay],
];

export function logSettings(ui, file, config) {
  ui.say(`Settings in ${file}`);
  ui.say(columns(settingsOf(config)));
  ui.say(`Change one with: ${CONFIG} <setting> <value>, see ${CONFIG} -h`);
}

/** Shows one setting. `previous` is the store with the earlier snapshots. */
export function logSetting(ui, name, config, previous) {
  const row = settingsOf(config).find(([other]) => other === name);
  ui.say(row.join("  "));
  if (previous) {
    ui.say(`The snapshots you saved before stay in ${showStore(previous)}`);
  }
}

// Terminal

/** Everything the commands need from the terminal. */
export function terminal({
  input = process.stdin,
  output = process.stdout,
  errors = process.stderr,
  env = process.env,
} = {}) {
  let hasProgress = false;

  /** Shows a line on a terminal until something else is written. */
  function progress(text) {
    if (!output.isTTY || (text === null && !hasProgress)) return;
    output.write(`\r\x1b[2K${clean(text ?? "")}`);
    hasProgress = text !== null;
  }

  function write(stream, text) {
    progress(null);
    stream.write(`${clean(text)}\n`);
  }

  return {
    /** False in a script, a pipe or CI, where nobody can answer a question. */
    interactive: Boolean(input.isTTY && output.isTTY && !env.CI),
    say: (text) => write(output, text),
    warn: (text) => write(errors, text),
    progress,

    /** Asks a yes or no question. Ctrl+C and the end of input mean no. */
    async ask(question, byDefault) {
      progress(null);
      const reader = createInterface({ input, output });
      const closed = new Promise((resolve) => {
        reader.once("close", () => resolve("no"));
      });
      const hint = byDefault ? "[Y/n]" : "[y/N]";
      const answer = await Promise.race([
        reader.question(`${clean(question)} ${hint} `).catch(() => "no"),
        closed,
      ]);
      reader.close();
      const text = answer.trim().toLowerCase();
      return text === "" ? byDefault : text === "y" || text === "yes";
    },

    /** Lets the user choose a line. Returns its index, or null. */
    async pick(title, lines) {
      const room = Math.max(3, (output.rows ?? 24) - 4);
      const height = Math.min(lines.length, room);
      const width = (output.columns ?? 80) - 1;
      let choice = 0;
      let top = 0;

      const draw = () => {
        top = Math.max(Math.min(top, choice), choice - height + 1);
        for (let row = top; row < top + height; row++) {
          const isChosen = row === choice;
          const text = `${isChosen ? ">" : " "} ${clean(lines[row])}`;
          const line = text.slice(0, width);
          output.write(`\x1b[2K${isChosen ? strong(line) : line}\n`);
        }
      };

      output.write(`${title} (up, down, Enter, or Esc to cancel)\n`);
      draw();
      emitKeypressEvents(input);
      input.setRawMode(true);
      input.resume();
      const { promise, resolve } = Promise.withResolvers();
      const onKey = (_, { name, ctrl }) => {
        if (name === "return") resolve(choice);
        else if (name === "escape" || name === "q" || (ctrl && name === "c")) {
          resolve(null);
        } else if (name === "up" || name === "down") {
          const next = choice + (name === "up" ? -1 : 1);
          choice = Math.min(Math.max(next, 0), lines.length - 1);
          output.write(`\x1b[${height}A`);
          draw();
        }
      };
      input.on("keypress", onKey);
      try {
        return await promise;
      } finally {
        input.off("keypress", onKey);
        input.setRawMode(false);
        input.pause();
      }
    },
  };
}
