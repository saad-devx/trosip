import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { capture } from "../src/capture.js";
import { main } from "../src/cli.js";
import { findRepo } from "../src/git.js";
import { HOME_VAR } from "../src/helpers.js";
import { backupsOf, planRestore, restore } from "../src/restore.js";
import { openStorage } from "../src/storage.js";
import { openVault } from "../src/vault.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** A temporary folder that is removed when the test ends. */
export function tempDir(t, prefix = "snap-test-") {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
  );
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }),
  );
  return dir;
}

export function write(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

export const read = (dir, name) =>
  fs.readFileSync(path.join(dir, name), "utf8");

export const exists = (dir, name) => fs.existsSync(path.join(dir, name));

// In a terminal, the test runner asks for colors, which would change all texts.
delete process.env.FORCE_COLOR;
delete process.env.NO_COLOR;

// The tests, and the commands they start, must not depend on the git settings
// of this machine. git accepts /dev/null on Windows too. With fixed dates, two
// repositories with the same files always have the same first commit, which
// makes them copies of one project. After a commit, git would tidy up in the
// background, and copying the repository at that moment can fail.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

/** True if file permissions do not apply to the user who runs the tests. */
export const isRoot = process.getuid?.() === 0;

/** Makes a file unreadable, as another program can. Returns how to end it. */
export function holdFile(file) {
  if (process.platform === "win32") {
    const EXCLUSIVE = 0x10000000; // libuv: open without sharing
    const fd = fs.openSync(file, fs.constants.O_RDWR | EXCLUSIVE);
    return () => fs.closeSync(fd);
  }
  const { mode } = fs.statSync(file);
  fs.chmodSync(file, 0);
  return () => fs.chmodSync(file, mode);
}

export async function git(cwd, ...args) {
  return (await promisify(execFile)("git", args, { cwd })).stdout;
}

/** Creates a git repository with one commit holding the given files. */
export async function makeRepo(
  t,
  files = { "a.txt": "one\n" },
  { remote } = {},
) {
  const dir = tempDir(t);
  await git(dir, "init", "-q", "-b", "main", "--template=");
  await git(dir, "config", "core.autocrlf", "false");
  if (remote) await git(dir, "remote", "add", "origin", remote);
  write(dir, files);
  await git(dir, "add", "-A", "-f");
  await git(dir, "commit", "-q", "-m", "first");
  return dir;
}

export async function makeVault(t, home = tempDir(t)) {
  const storage = await openStorage(path.join(home, "store"));
  return openVault({ home, storage });
}

/** Captures and saves the changes in a repository, as the command does. */
export async function save(vault, cwd, options = {}) {
  const lists = { paths: [], exclude: [], include: [] };
  const { snapshot } = await capture({ cwd, vault, ...lists, ...options });
  return vault.save(snapshot);
}

/** Two copies of the same project, as on two machines. */
export async function twoCopies(t, files) {
  const here = await makeRepo(t, files);
  const there = path.join(tempDir(t), "copy");
  fs.cpSync(here, there, { recursive: true });
  const backups = await makeVault(t);
  return { here, there, vault: { ...(await makeVault(t)), backups } };
}

/** Restores a snapshot, whatever it replaces. */
export async function apply(vault, snapshot, root, options = {}) {
  const { backups = vault } = vault;
  const repo = await findRepo(root);
  const plan = await planRestore({ snapshot, root, repo, vault, ...options });
  const backup = await restore({ plan, snapshot, root, vault, backups });
  return { plan, backup };
}

export const lastBackup = async ({ backups }, root) =>
  (await backupsOf(backups, root))[0];

export const planUndo = async (vault, root) =>
  planRestore({
    snapshot: await lastBackup(vault, root),
    root,
    repo: await findRepo(root),
    vault: vault.backups,
  });

export const undo = async (vault, root) =>
  apply(vault.backups, await lastBackup(vault, root), root);

function findMongod() {
  const root = path.join(process.env.ProgramFiles ?? "", "MongoDB", "Server");
  const versions = fs.existsSync(root) ? fs.readdirSync(root) : [];
  const files = versions.map((name) => path.join(root, name, "bin/mongod.exe"));
  return ["mongod", ...files].find(
    (file) => spawnSync(file, ["--version"]).status === 0,
  );
}

/**
 * Starts a MongoDB server only for the tests, on a free port and with an empty
 * folder. Returns null if MongoDB is not installed.
 */
export async function startMongo() {
  const program = findMongod();
  if (!program) return null;
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-test-db-"));
  const options = `--port ${port} --bind_ip 127.0.0.1 --wiredTigerCacheSizeGB 0.25`;
  const server = spawn(program, ["--dbpath", dir, ...options.split(" ")], {
    stdio: "ignore",
  });
  const kill = () => server.kill();
  process.on("exit", kill);
  let number = 0;
  return {
    /** The address of a new, empty database. */
    url: () => `mongodb://127.0.0.1:${port}/test-${++number}`,
    async stop() {
      process.off("exit", kill);
      kill();
      if (server.exitCode === null) await once(server, "exit");
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

/** The tests of a file spend their time in child processes, so overlap them. */
export const parallel = { concurrency: 6 };

/** Runs one of the commands. `side` is "out", "in" or "config". */
export function run(side, args, { cwd, home, root = ROOT, env }) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [path.join(root, "bin", `${side}.js`), ...args],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, [HOME_VAR]: home, ...env },
      },
      (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin.end();
  });
}

/**
 * Runs a command in this process, as if a person sat at a terminal and gave
 * these answers. What it copies goes to `copied` and not to the clipboard.
 */
export async function answer(side, args, { cwd, home, ...answers }) {
  const { ask = [], pick = [], copied = [] } = answers;
  const said = [];
  const asked = [];
  const say = (text) => said.push(text);
  const ui = {
    interactive: true,
    say,
    warn: say,
    error: say,
    gap: () => {},
    progress: () => {},
    copy: async (text) => copied.push(text) > 0,
    ask: async (question, byDefault) => {
      asked.push({ question, byDefault });
      return ask.length > 0 ? ask.shift() : byDefault;
    },
    pick: async (title, lines, keys) => {
      asked.push({ title, lines, keys });
      return pick.shift() ?? {};
    },
  };
  const code = await main(side, args, { cwd, home, ui });
  return { code, asked, copied, text: said.join("\n") };
}

/** For `pick` in `answer`: Enter on a line. */
export const enter = (index) => ({ index, key: "return" });

/** Starts one of the commands and leaves it running. */
export function start(side, args, { cwd, home }) {
  return spawn(
    process.execPath,
    [path.join(ROOT, "bin", `${side}.js`), ...args],
    {
      cwd,
      env: { ...process.env, [HOME_VAR]: home },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}
