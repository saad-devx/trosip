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
  splitList,
} from "./helpers.js";
import { listNames, logSetting, logSettings } from "./logger.js";
import { openStorage } from "./storage.js";
import { openVault } from "./vault.js";

const isText = (value) => typeof value === "string" && value !== "";

const LIST = {
  type: "a list of text",
  isValid: (value) => Array.isArray(value) && value.every(isText),
};
// A project file comes with the repository, so it may only choose files. It
// must not decide where snapshots are stored.
const PROJECT_SETTINGS = { exclude: LIST, include: LIST };
const SETTINGS = {
  store: { type: "a folder or a mongodb:// address", isValid: isText },
  ...PROJECT_SETTINGS,
  relay: {
    type: "on or off",
    isValid: (value) => ["on", "off"].includes(value),
  },
};

export const homeFolder = () =>
  path.resolve(process.env[HOME_VAR] || path.join(os.homedir(), HOME_DIR));

const defaultStore = (home) => path.join(home, "store");

const configFile = (home) => path.join(home, "config.json");

/** A folder as an absolute path. A URL is left as it is. */
function locate(store, base) {
  if (store.includes("://")) return store;
  const expanded = store.replace(/^~(?=$|[\\/])/, () => os.homedir());
  return path.resolve(base, expanded);
}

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
  return check(settings, allowed, file);
}

export async function loadConfig(home) {
  const settings = await readSettings(configFile(home), SETTINGS);
  return {
    store: settings.store ? locate(settings.store, home) : defaultStore(home),
    exclude: settings.exclude ?? [],
    include: settings.include ?? [],
    relay: settings.relay ?? "on",
  };
}

/** Changes the given settings. A null value removes the setting. */
export async function saveConfig(home, changes) {
  const settings = await readSettings(configFile(home), SETTINGS);
  const merged = Object.entries({ ...settings, ...changes });
  const kept = Object.fromEntries(merged.filter(([, value]) => value !== null));
  check(kept, SETTINGS, "Not saved");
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
async function open(location, home) {
  const storage = await openStorage(location);
  try {
    return await openVault({ home, storage });
  } catch (error) {
    await storage.close();
    throw error;
  }
}

/** Stops if a new store cannot be used, or has other files in it. */
async function checkStore(store, home) {
  if (path.isAbsolute(store)) {
    await mkdir(store, { recursive: true });
    const found = await readdir(store);
    if (found.length > 0 && !found.includes("format")) {
      fail(
        `${store} has other files in it: ${listNames(found)}. Choose a folder only for snapshots, such as ${path.join(store, PACKAGE)}`,
      );
    }
  }
  const vault = await open(store, home);
  await vault.close();
}

/**
 * Opens the store of the settings, and the backups for undo on this computer.
 * `own` lists the folders that no snapshot may contain.
 */
export async function openStore(home) {
  const config = await loadConfig(home);
  const { store } = config;
  const isDefault = store === defaultStore(home);
  if (!isDefault && path.isAbsolute(store) && !existsSync(store)) {
    // Creating it would hide that a drive is not connected.
    fail(
      `The snapshot store ${store} does not exist. Connect the drive, or choose another folder: ${CONFIG} store <folder>`,
    );
  }
  const folders = [home, store].filter((place) => path.isAbsolute(place));
  const own = await Promise.all(folders.map(realPath));
  const backups = await open(path.join(home, "undo"), home);
  const vault = await open(store, home);
  return { config, vault, backups, own };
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

/** Shows all settings or one of them, or changes one. */
export async function configure([name, ...values], { cwd, home, ui }) {
  const before = await loadConfig(home);
  if (name === undefined) return logSettings(ui, configFile(home), before);
  if (!Object.hasOwn(SETTINGS, name)) {
    const names = Object.keys(SETTINGS).join(", ");
    fail(`"${name}" is not a setting. Use one of: ${names}`);
  }
  if (values.length > 0) {
    let value = readValue(name, values, before);
    if (name === "store" && value) {
      value = locate(value, cwd);
      await checkStore(value, home);
    }
    await saveConfig(home, { [name]: value });
  }
  const config = await loadConfig(home);
  // The default store does not exist before the first snapshot.
  const isUsed =
    before.store !== defaultStore(home) || existsSync(before.store);
  const isLeft = isUsed && before.store !== config.store;
  return logSetting(ui, name, config, isLeft && before.store);
}
