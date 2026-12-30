import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CONFIG,
  fail,
  HOME_DIR,
  HOME_VAR,
  ifMissing,
  PACKAGE,
  PROJECT_FILE,
  realPath,
  showStore,
  splitList,
} from "./helpers.js";
import { listNames, logSetting, logSettings } from "./logger.js";
import { openStorage } from "./storage.js";
import { forgetRemote, syncWith } from "./sync.js";
import { openVault } from "./vault.js";

const isText = (value) => typeof value === "string" && value !== "";
const isAddress = (value) => isText(value) && value.includes("://");

const LIST = {
  type: "a list of text",
  isValid: (value) => Array.isArray(value) && value.every(isText),
};
// A project file comes with the repository, so it may only choose files. It
// must not decide where snapshots are stored.
const PROJECT_SETTINGS = { exclude: LIST, include: LIST };
const SETTINGS = {
  store: {
    type: `a folder. For a database, use: ${CONFIG} remote "mongodb://..."`,
    isValid: (value) => isText(value) && !isAddress(value),
  },
  remote: { type: "a mongodb:// address", isValid: isAddress },
  ...PROJECT_SETTINGS,
  relay: {
    type: "on or off",
    isValid: (value) => ["on", "off"].includes(value),
  },
};
// The settings file also says if the store or the remote is off.
const IN_FILE = {
  ...SETTINGS,
  off: {
    type: "store or remote",
    isValid: (value) => ["store", "remote"].includes(value),
  },
};

export const homeFolder = () =>
  path.resolve(process.env[HOME_VAR] || path.join(os.homedir(), HOME_DIR));

const defaultStore = (home) => path.join(home, "store");

const configFile = (home) => path.join(home, "config.json");

/** A folder as an absolute path. */
const locate = (folder, base) =>
  path.resolve(
    base,
    folder.replace(/^~(?=$|[\\/])/, () => os.homedir()),
  );

function check(settings, allowed, where) {
  for (const [name, value] of Object.entries(settings)) {
    if (!Object.hasOwn(allowed, name)) {
      const names = Object.keys(allowed).join(", ");
      fail(`${where}: "${name}" is not a setting here. Use: ${names}`);
    }
    if (!allowed[name].isValid(value)) {
      fail(`${where}: "${name}" must be ${allowed[name].type}`);
    }
  }
  return settings;
}

async function readSettings(file, allowed) {
  const text = await readFile(file, "utf8").catch(ifMissing("{}"));
  let settings;
  try {
    // PowerShell writes a byte order mark that JSON.parse rejects.
    settings = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    fail(`${file} is not valid JSON: ${error.message}`);
  }
  // In version 0.3, a database was set as the store.
  if (isAddress(settings.store)) {
    const { store: remote, ...others } = settings;
    settings = { ...others, remote };
  }
  return check(settings, allowed, file);
}

const withDefaults = (settings, home) => ({
  store: settings.store ? locate(settings.store, home) : defaultStore(home),
  remote: settings.remote ?? null,
  off: settings.off ?? null,
  exclude: settings.exclude ?? [],
  include: settings.include ?? [],
  relay: settings.relay ?? "on",
});

export const loadConfig = async (home) =>
  withDefaults(await readSettings(configFile(home), IN_FILE), home);

/** Changes the given settings. A null value removes the setting. */
export async function saveConfig(home, changes) {
  const settings = await readSettings(configFile(home), IN_FILE);
  const merged = Object.entries({ ...settings, ...changes });
  const kept = Object.fromEntries(merged.filter(([, value]) => value !== null));
  check(kept, IN_FILE, "Not saved");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = configFile(home);
  await writeFile(file, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
  await chmod(file, 0o600); // an existing file keeps its mode otherwise
}

/** Reads the patterns that a project keeps in its own top folder. */
export async function projectConfig(root) {
  const file = path.join(root, PROJECT_FILE);
  const { exclude = [], include = [] } = await readSettings(
    file,
    PROJECT_SETTINGS,
  );
  return { exclude, include };
}

/** Opens a store at a folder path or a URL. */
async function open(location, home, relock) {
  const storage = await openStorage(location);
  try {
    return await openVault({ home, storage, relock });
  } catch (error) {
    await storage.close();
    throw error;
  }
}

/** Opens the store on this computer. */
async function openLocal(store, home) {
  if (store !== defaultStore(home) && !existsSync(store)) {
    // Creating it would hide that a drive is not connected.
    fail(
      `The snapshot store ${store} does not exist.\nConnect the drive, or choose another folder: ${CONFIG} store <folder>`,
    );
  }
  return open(store, home);
}

/** Stops if a new folder cannot be used, or has other files in it. */
async function checkFolder(store, home) {
  await mkdir(store, { recursive: true });
  const found = await readdir(store);
  if (found.length > 0 && !found.includes("format")) {
    fail(
      `${store} has other files in it: ${listNames(found)}\nChoose a folder only for snapshots, such as ${path.join(store, PACKAGE)}`,
    );
  }
  await open(store, home);
}

/**
 * Opens the store of the settings, and the backups for undo. With a database,
 * `sync` connects it with the store. `own` lists the folders that no snapshot
 * may contain.
 */
export async function openStore(home, ui) {
  const config = await loadConfig(home);
  const { store, remote, off } = config;
  const vault = await openLocal(store, home);
  const own = await Promise.all([home, store].map(realPath));
  const backups = await open(path.join(home, "undo"), home);
  const sync =
    remote &&
    syncWith({
      open: () => open(remote, home),
      local: vault,
      ui,
      isPaused: off === "remote",
      isRemoteOnly: off === "store",
    });
  return { config, vault, sync, backups, own };
}

/** Syncs with the database. `accept` is called when it is known to work. */
async function syncNow({ store, remote, off }, home, ui, accept) {
  if (!remote) {
    fail(
      `There is no DB to sync with. Set one with: ${CONFIG} remote "mongodb://..."`,
    );
  }
  const sync = syncWith({
    open: () => open(remote, home, accept !== undefined),
    local: await openLocal(store, home),
    ui,
    isStrict: true,
    isRemoteOnly: off === "store",
  });
  try {
    await sync.pull();
    await accept?.();
    await sync.push();
  } finally {
    await sync.close();
  }
}

/** Removes from a store what only the database can restore. Returns the rest. */
async function leave(store, home) {
  if (!existsSync(store)) return [];
  const local = await open(store, home);
  return forgetRemote(local, (await local.list()).snapshots);
}

/** Reads what the user typed for a setting. Null means the default. */
function readValue(name, values, before) {
  if (values.length === 1 && values[0] === "default") return null;
  if (SETTINGS[name] === LIST) {
    return [...new Set([...before[name], ...values.flatMap(splitList)])];
  }
  if (values.length === 1) return values[0];
  return fail(`"${name}" takes one value. Put quotes around one with a space.`);
}

/** Changes the store or the remote, or turns one of them on or off. */
async function setPlace(name, value, before, { cwd, home, ui }) {
  const isSwitch = value === "on" || value === "off";
  const changes = isSwitch ? {} : { [name]: value };
  if (!isSwitch && value !== null) check(changes, SETTINGS, "Not saved");
  if (changes.store) changes.store = locate(value, cwd);
  // Only one of them can be off, and without a database it is not the store.
  if (value === "off") changes.off = name;
  else if (before.off === name || (name === "remote" && value === null)) {
    changes.off = null;
  }
  const after = withDefaults({ ...before, ...changes }, home);
  const isSame = showStore(before[name] ?? "") === showStore(after[name] ?? "");
  let left = isSame ? null : before[name];
  const change = async () => {
    await saveConfig(home, changes);
    logSetting(ui, ["store", "remote"], after, left);
  };

  const isSynced =
    name === "store" ? value === "off" : value !== "off" && value !== null;
  if (isSynced) return syncNow(after, home, ui, change);
  if (changes.store) await checkFolder(after.store, home);
  if (left) {
    const kept = await leave(before.store, home);
    if (name === "store" && kept.length === 0) left = null;
  }
  return change();
}

/** Shows all settings or one of them, changes one, or syncs. */
export async function configure([name, ...values], { cwd, home, ui }) {
  const before = await loadConfig(home);
  if (name === undefined) return logSettings(ui, configFile(home), before);
  if (name === "sync") {
    if (values.length === 0) return syncNow(before, home, ui);
    fail(
      `To stop syncing: ${CONFIG} remote off\nTo start again: ${CONFIG} remote on`,
    );
  }
  if (!Object.hasOwn(SETTINGS, name)) {
    const names = Object.keys(SETTINGS).join(", ");
    fail(`"${name}" is not a setting.\nUse one of: ${names}`);
  }
  if (values.length === 0) return logSetting(ui, [name], before);

  const value = readValue(name, values, before);
  if (name === "store" || name === "remote") {
    return setPlace(name, value, before, { cwd, home, ui });
  }
  await saveConfig(home, { [name]: value });
  logSetting(ui, [name], await loadConfig(home));
}
