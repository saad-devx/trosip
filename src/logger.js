import { spawn } from "node:child_process";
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

// Every color has one meaning. In a file or a pipe, the text has none.
const paint =
  (format) =>
  (text, stream = process.stdout) =>
    util.styleText(format, text, { stream });
const id = paint("cyan"); // and codes
const done = paint("green");
const info = paint("blueBright"); // there was nothing to do
const warning = paint(["bold", "yellow"]);
const error = paint(["bold", "red"]);
const strong = paint("bold");
const quiet = paint("dim");

// Names in a snapshot can come from someone else, and control characters in
// them could change what the terminal shows. Only the codes from above stay.
const clean = (text) =>
  text.replace(
    /\x1b\[(?:[12]|22|3[12369]|94)m|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,
    (found) => (found.length > 1 ? found : "?"),
  );

/** Prepares text for a terminal. All ids and codes in it stand out. */
const show = (text, stream) =>
  clean(text).replace(
    /(?<=^|\W|\dm)(?:x[0-9a-f]{6}|t[0-9a-f]{40,})(?!\w)/g,
    (found) => id(found, stream),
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
export function table(rows, showFirst = String) {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column].length)),
  );
  return rows.map((row) => {
    const [first, ...rest] = row.map((cell, i) => cell.padEnd(widths[i]));
    return [showFirst(first), ...rest].join("  ").trimEnd();
  });
}

/** The id comes first, because it is what the user should type. */
export const labelOf = ({ key, name, version }) => `${key} ${name}@${version}`;

/** The size of all files in a snapshot, before compression. */
const sizeOf = ({ files }) =>
  formatSize(files.reduce((sum, { size = 0 }) => sum + size, 0));

const titleOf = (snapshot) =>
  `${strong(labelOf(snapshot))} ${quiet(`(${sizeOf(snapshot)})`)}`;

// Messages that more than one line or command needs

const columns = (rows) =>
  table(rows, (first) => strong(first))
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
  [`${OUT} -s x7def10`, "Send the saved snapshot with this ID"],
  ...standard(OUT),
])}

Together: ${OUT} [name] [-i <paths>] [-x <patterns>] [-s]
Long forms: --include, --exclude, --share, --help, --version

Every snapshot gets an ID, such as x7def10, and ${OUT} copies it. Without a name, it
is named after the branch, and its versions count up: main@1, main@2.

Changed, new and deleted files are saved, and also files that git ignores, such
as .env. Ignored folders, such as node_modules, are not.

Settings: ${CONFIG} -h`,

  in: () => `${IN} restores work that ${OUT} saved.

${columns([
  [IN, "List the snapshots of this project and pick one"],
  [`${IN} x7def10`, "Restore the snapshot with this ID, of any project"],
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

In the list, Enter restores a snapshot and Space copies its ID.

It restores into the project you are in. If the snapshot is from another one, it
asks first.

Settings: ${CONFIG} -h`,

  config: () => `${CONFIG} shows and changes the settings of ${OUT} and ${IN}.

${columns([
  [CONFIG, "Show all settings"],
  [`${CONFIG} store D:/snapshots`, "Keep snapshots in another folder"],
  [`${CONFIG} remote "mongodb://..."`, "Sync them with a MongoDB database"],
  [`${CONFIG} remote off`, `Stop syncing, until: ${CONFIG} remote on`],
  [`${CONFIG} sync`, "Sync once, also with the remote off"],
  [`${CONFIG} store off`, "Keep them only in the database"],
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
  if (unused.length > 0) ui.warn(`No file matches: -x ${listNames(unused)}`);
}

/** Names files or folders below a message, if there are any. */
function logNames(ui, what, names, color = String) {
  if (names.length > 0) ui.say(color(`  ${what}: ${listNames(names)}`));
}

/** Files such as .env stand out if they are about to be sent. */
function logIgnored(ui, { files }, isShared) {
  const names = files.filter((file) => file.ignored).map((file) => file.path);
  const color = isShared ? warning : String;
  logNames(ui, `${names.length} ignored by git`, names, color);
}

/** Says what was saved. `file` is the name, if there is also such a file. */
export function logSaved(ui, saved, { exclude, share }, file) {
  const { snapshot, counts, skipped, isSaved, isMerging } = saved;
  const { excluded, folders, repositories } = skipped;
  const isEmpty = snapshot.files.length === 0;
  const kinds = Object.entries(counts)
    .filter(([kind, number]) => number > 0 && kind !== "ignored")
    .map(([kind, number]) => `${number} ${kind}`);

  if (isEmpty) ui.say(`${info("Nothing to save")}: there are no changes.`);
  else if (isSaved) {
    const label = strong(labelOf(snapshot));
    const age = formatAge(snapshot.time);
    ui.say(`${info("No changes")} since ${label}, saved ${age}`);
  } else {
    ui.say(`${done("Saved")} ${titleOf(snapshot)}`);
    if (kinds.length > 0) ui.say(`  ${kinds.join(", ")}`);
  }
  if (!isSaved || share) {
    logIgnored(ui, snapshot, share);
    logNames(ui, "Left out", excluded, quiet);
    logNames(ui, "Skipped repositories", repositories, quiet);
    logNames(ui, "Skipped folders", folders, quiet);
    const other = folders.find((folder) => !GENERATED.has(folder));
    if (other) {
      const command = `${CONFIG} include "${toPattern(other)}"`;
      ui.say(quiet(`  To save one too: ${command}`));
    }
  }
  logUnmatched(ui, exclude, [...excluded, ...folders]);
  if (isMerging) {
    ui.warn("The staging area was not saved, because of a merge conflict.");
  }
  if (file && !isEmpty) {
    ui.warn(
      `${file} is used as the name. To save only this path: ${OUT} -i ${file}`,
    );
  }
}

/** Copies the id of what was saved, and says what it is for. */
export async function logNext(ui, { key }) {
  const copied = (await ui.copy(key)) ? "ID copied. " : "";
  ui.gap();
  ui.say(`${copied}Restore with: ${strong(`${IN} ${key}`)}`);
}

/** Copies the id that the user chose from the list. */
export async function logCopied(ui, { key }) {
  if (await ui.copy(key)) ui.say(`${done("Copied")} ${strong(key)}`);
  else ui.say(`This system cannot copy it. The ID is ${key}`);
}

/** Says what an earlier snapshot is about to send. */
export function logSharing(ui, snapshot) {
  const names = snapshot.files.map((file) => file.path);
  ui.say(`${info("Sharing")} ${titleOf(snapshot)}`);
  logNames(ui, count(names.length, "file"), names);
  logIgnored(ui, snapshot, true);
}

/** Shows and copies the code, and says what to do with it. */
export async function logCode(ui, code, hasRelay, { relay }) {
  ui.gap();
  ui.say("On the other machine, run:");
  ui.gap();
  ui.say(`  ${strong(`${IN} ${code}`)}`);
  ui.gap();
  if (!hasRelay) {
    const reason =
      relay === "off" ? "No relay is used" : "No relay can be reached";
    ui.say(`${reason}, so both machines must be in the same network.`);
  }
  const subject = (await ui.copy(code)) ? "Code copied. It" : "The code";
  ui.say(`${subject} works once, while this waits. Press Ctrl+C to stop.`);
}

export const showTransfer =
  (ui, what, hint = "") =>
  (moved, total) => {
    const percent = Math.floor((100 * moved) / total);
    ui.progress(`${what()}: ${percent}% of ${formatSize(total)}${hint}`);
  };

/** `way` tells how the data went: directly, or through a relay. */
export function logSent(ui, way) {
  ui.gap();
  ui.say(`${done("Sent")} ${way}`);
}

export function logReceived(ui, snapshot, isNew) {
  const title = titleOf(snapshot);
  ui.say(
    isNew
      ? `${done("Received")} ${title}`
      : `${info("Received before")}: ${title}`,
  );
}

/** Says what a restore or an undo did with each file. */
function logSteps(ui, { steps, same, isMerging }) {
  const log = (what, isMeant) => {
    const names = steps.filter(isMeant).map((step) => step.path);
    logNames(ui, `${names.length} ${what}`, names);
  };
  log("updated", ({ action }) => action === "update");
  log("added", ({ action }) => action === "add");
  log("deleted", ({ action }) => action === "delete");
  log("changed in staging", ({ staging }) => staging?.isChanged);
  if (same > 0) ui.say(quiet(`  ${same} already the same`));
  if (isMerging) {
    ui.warn("The staging area was not changed, because of a merge conflict.");
  }
}

/** `elsewhere` is the project, if it is not the one around this folder. */
export function logRestored(
  ui,
  { snapshot, plan, isOwn, elsewhere, lacksCommit },
) {
  const label = strong(labelOf(snapshot));
  const origin = isOwn ? "" : ` from ${snapshot.project.name}`;
  const place = elsewhere ? ` in ${elsewhere}` : "";
  const isDone = plan.steps.length > 0;
  ui.gap();
  if (isDone) ui.say(`${done("Restored")} ${label}${origin}${place}`);
  else ui.say(`${label} is ${info("already applied")}${place || " here"}`);
  logNames(ui, "Left out", plan.excluded, quiet);
  if (!isDone) return;
  logSteps(ui, plan);
  if (lacksCommit) {
    const commit = snapshot.git.head.slice(0, 7);
    ui.warn(`It builds on commit ${commit}, which this copy does not have.`);
  }
  ui.gap();
  const where = elsewhere ? ` (in ${elsewhere})` : "";
  ui.say(`Undo with: ${strong(`${IN} undo`)}${where}`);
}

export function logUndone(ui, plan) {
  ui.say(`${done("Undid")} the last restore`);
  logSteps(ui, plan);
}

export const logDeleted = (ui, labels) =>
  ui.say(
    `${done("Deleted")} ${labels.map((label) => strong(label)).join(", ")}`,
  );

export const logDeclined = (ui) => ui.say(info("Nothing was changed."));

export function logDamaged(ui, keys) {
  ui.warn(
    `Some snapshots are damaged. Delete them with: ${IN} -d ${keys.join(" ")}`,
  );
}

/** Says that there is nothing to list. `others` counts other projects. */
export function logEmpty(ui, others) {
  const where = others > 0 ? " of this project" : "";
  ui.say(`${info("No snapshots")}${where} yet. Save one with: ${strong(OUT)}`);
  if (others > 0) {
    const what = count(others, "snapshot");
    ui.say(`${what} of other projects: ${strong(`${IN} -a`)}`);
  }
}

/** Says how a sync ended. The address of the database is in the settings. */
export function logSynced(ui, number) {
  const what = number > 1 ? ` ${number} snapshots` : "";
  if (number === 0) ui.say(`${info("In sync")} with DB`);
  else ui.say(`${done("Uploaded")}${what} to DB`);
}

export function logNotSynced(ui, reason) {
  ui.warn(`Not synced. ${reason}\nThe next ${OUT} or ${IN} tries again.`);
}

export function logNewId(ui, before, now) {
  ui.warn(`${before} is now ${now}. Another computer had used the same ID.`);
}

function settingsOf({ store, remote, off, exclude, include, relay }) {
  const place = (name, value) => (off === name ? `off (${value})` : value);
  return [
    ["store", place("store", store)],
    ["remote", remote ? place("remote", showStore(remote)) : "none"],
    ["exclude", exclude.join(", ") || "nothing"],
    ["include", include.join(", ") || "nothing"],
    ["relay", relay],
  ];
}

export function logSettings(ui, file, config) {
  ui.say(`Settings in ${file}`);
  ui.gap();
  ui.say(columns(settingsOf(config)));
  ui.gap();
  ui.say(`Change one with: ${CONFIG} <setting> <value>`);
  ui.say(`See what is possible: ${CONFIG} -h`);
}

/** Shows some settings. `previous` is the place with the earlier snapshots. */
export function logSetting(ui, names, config, previous) {
  const rows = settingsOf(config).filter(([name]) => names.includes(name));
  ui.say(table(rows, (first) => strong(first)).join("\n"));
  if (previous) ui.say(`Earlier snapshots stay in ${showStore(previous)}`);
}

// Terminal

const CLIPBOARD = {
  win32: [["clip"]],
  darwin: [["pbcopy"]],
  linux: [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "-ib"]],
};

/** Copies text with the first program that works. False if none does. */
export async function copyText(
  text,
  programs = CLIPBOARD[process.platform] ?? [],
) {
  for (const [program, ...args] of programs) {
    const child = spawn(program, args, {
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 2000,
      windowsHide: true,
    });
    child.stdin.on("error", () => {}); // it may end before it reads
    child.stdin.end(text);
    const result = await new Promise((resolve) => {
      child.on("error", resolve).on("exit", resolve);
    });
    if (result === 0) return true;
  }
  return false;
}

const KEYS = { return: "Enter", space: "Space", escape: "Esc" };

/** Everything the commands need from the terminal. */
export function terminal({
  input = process.stdin,
  output = process.stdout,
  errors = process.stderr,
  env = process.env,
  copy = copyText,
} = {}) {
  // False in a script, a pipe or CI, where nobody can answer a question.
  const interactive = Boolean(input.isTTY && output.isTTY && !env.CI);
  let hasProgress = false;
  let needsGap = Boolean(output.isTTY);

  /** Shows a line on a terminal until something else is written. */
  function progress(text) {
    if (!output.isTTY || (text === null && !hasProgress)) return;
    output.write(`\r\x1b[2K${show(quiet(text ?? ""), output)}`);
    hasProgress = text !== null;
  }

  function write(stream, text) {
    progress(null);
    stream.write(`${show(text, stream)}\n`);
    needsGap = Boolean(output.isTTY);
  }

  /** On a terminal, separates two parts of the output with an empty line. */
  function gap() {
    if (needsGap) write(output, "");
    needsGap = false;
  }

  /** Writes a part of its own that starts with a colored label. */
  function logPart(label, text) {
    gap();
    write(errors, `${label} ${text}`);
    gap();
  }

  return {
    interactive,
    say: (text) => write(output, text),
    warn: (text) => logPart(warning("Warning:", errors), text),
    error: (text) => logPart(error("Error:", errors), text),
    gap,
    progress,

    /** Only a person at a terminal can want something on the clipboard. */
    copy: async (text) => interactive && copy(text),

    /** Asks a yes or no question. Ctrl+C and the end of input mean no. */
    async ask(question, byDefault) {
      gap();
      const reader = createInterface({ input, output });
      const closed = new Promise((resolve) => {
        reader.once("close", () => resolve("no"));
      });
      const hint = byDefault ? "[Y/n]" : "[y/N]";
      const answer = await Promise.race([
        reader
          .question(`${show(strong(question), output)} ${hint} `)
          .catch(() => "no"),
        closed,
      ]);
      reader.close();
      output.write("\n");
      const text = answer.trim().toLowerCase();
      return text === "" ? byDefault : text === "y" || text === "yes";
    },

    /**
     * Lets the user choose a line. `uses` says which keys end that, and what
     * for. Returns the index of the line and the key, or neither.
     */
    async pick(title, lines, uses) {
      const room = Math.max(3, (output.rows ?? 24) - 6);
      const height = Math.min(lines.length, room);
      const width = (output.columns ?? 80) - 1;
      let index = 0;
      let top = 0;

      const draw = () => {
        top = Math.max(Math.min(top, index), index - height + 1);
        for (let row = top; row < top + height; row++) {
          const isChosen = row === index;
          const line = `${isChosen ? ">" : " "} ${lines[row]}`.slice(0, width);
          const text = show(isChosen ? strong(line) : line, output);
          output.write(`\x1b[2K${text}\n`);
        }
      };

      const hint = Object.entries({ ...uses, escape: "cancel" })
        .map(([key, use]) => `${KEYS[key]}: ${use}`)
        .join("   ");
      gap();
      write(output, `${strong(title)}\n${quiet(hint)}\n`);
      draw();
      emitKeypressEvents(input);
      input.setRawMode(true);
      input.resume();
      const { promise, resolve } = Promise.withResolvers();
      const onKey = (_, { name, ctrl }) => {
        if (uses[name]) resolve({ index, key: name });
        else if (name === "escape" || name === "q" || (ctrl && name === "c")) {
          resolve({});
        } else if (name === "up" || name === "down") {
          const next = index + (name === "up" ? -1 : 1);
          index = Math.min(Math.max(next, 0), lines.length - 1);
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
        gap();
      }
    },
  };
}
