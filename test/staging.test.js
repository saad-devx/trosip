import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { sha256 } from "../src/helpers.js";
import {
  apply,
  git,
  lastBackup,
  parallel,
  planUndo,
  read,
  run,
  save,
  tempDir,
  twoCopies,
  undo,
  write,
} from "./helpers.js";

const TRACKED = [
  "both.txt",
  "edited.txt",
  "folder",
  "gone.txt",
  "removed.txt",
  "run.sh",
  "same.txt",
  "staged then gone.txt",
  "staged.txt",
  "späß/日本 語.txt",
  "untracked again.txt",
];
const FILES = Object.fromEntries(TRACKED.map((name) => [name, "old"]));

/** Makes every kind of change, each in a file of its own. */
async function changeAll(repo, text = "new") {
  const set = (names, version) =>
    write(
      repo,
      Object.fromEntries(names.map((n) => [n, `${text} ${version} ${n}`])),
    );
  const twice = ["both.txt", "new both.txt", "späß/日本 語.txt"];
  const gone = ["new gone.txt", "staged then gone.txt"];
  const staged = ["staged.txt", "new.txt", ...twice, ...gone];
  await git(repo, "rm", "-q", "removed.txt", "folder");
  await git(repo, "rm", "-q", "--cached", "untracked again.txt");
  set([...staged, "folder/file.txt"], 1);
  write(repo, { "empty.txt": "", link: "staged.txt" });
  await git(repo, "add", ...staged, "folder/file.txt", "empty.txt");
  fs.chmodSync(path.join(repo, "run.sh"), 0o755);
  await git(repo, "add", "--chmod=+x", "run.sh");
  // Without link support, git keeps a link as a file that holds its target.
  await git(repo, "config", "core.symlinks", "false");
  const id = (await git(repo, "hash-object", "-w", "link")).trim();
  await git(repo, "update-index", "--add", "--cacheinfo", `120000,${id},link`);
  set([...twice, "edited.txt", "untracked.txt"], 2);
  for (const name of [...gone, "gone.txt"]) fs.rmSync(path.join(repo, name));
}

const lines = async (repo, ...args) =>
  (await git(repo, "-c", "core.quotePath=false", ...args))
    .replaceAll('"', "")
    .split("\n")
    .filter(Boolean)
    .sort();

const statusOf = (repo) =>
  lines(repo, "status", "--short", "--untracked-files=all");
const indexOf = (repo) => lines(repo, "ls-files", "--stage");

/** What git says about a copy, and the staged content of every file. */
const stateOf = async (repo) => ({
  status: await statusOf(repo),
  index: await indexOf(repo),
});

const staged = (repo, name) => git(repo, "show", `:${name}`);

/** Stages some content of a.txt, but leaves another one on disk. */
async function stage(repo, content, onDisk = "one\n") {
  write(repo, { "a.txt": content });
  await git(repo, "add", "a.txt");
  write(repo, { "a.txt": onDisk });
}

/** Starts a merge that stops with a conflict in a.txt. b.txt is staged. */
async function startMerge(repo) {
  const commit = async (branch, content) => {
    await git(repo, "checkout", "-q", "-B", branch, "main");
    write(repo, { "a.txt": content });
    await git(repo, "commit", "-q", "-a", "-m", branch);
  };
  await commit("theirs", "theirs");
  await commit("ours", "ours");
  await git(repo, "merge", "-q", "theirs").catch(() => {});
  write(repo, { "b.txt": "b" });
  await git(repo, "add", "b.txt");
}

describe("staging area", parallel, () => {
  test("a clean copy gets the same status and the same staged content", async (t) => {
    const { here, there, vault } = await twoCopies(t, FILES);
    await changeAll(here);
    await git(there, "config", "core.symlinks", "false");
    const state = await stateOf(here);
    assert.deepEqual(state.status, [
      " D gone.txt",
      " M edited.txt",
      "?? untracked again.txt",
      "?? untracked.txt",
      "A  empty.txt",
      "A  folder/file.txt",
      "A  link",
      "A  new.txt",
      "AD new gone.txt",
      "AM new both.txt",
      "D  folder",
      "D  removed.txt",
      "D  untracked again.txt",
      "M  run.sh",
      "M  staged.txt",
      "MD staged then gone.txt",
      "MM both.txt",
      "MM späß/日本 語.txt",
    ]);

    const index = fs.readFileSync(path.join(here, ".git/index"));
    const snapshot = await save(vault, here);
    assert.ok(fs.readFileSync(path.join(here, ".git/index")).equals(index));
    assert.deepEqual((await apply(vault, snapshot, there)).plan.conflicts, []);
    assert.deepEqual(await stateOf(there), state);
    assert.equal(read(there, "both.txt"), "new 2 both.txt");

    // Once more there is nothing to do.
    assert.deepEqual((await apply(vault, snapshot, there)).plan.steps, []);
  });

  for (const isClean of [true, false]) {
    test(`undo returns to ${isClean ? "a clean copy" : "other staged work"}`, async (t) => {
      const { here, there, vault } = await twoCopies(t, FILES);
      await changeAll(here);
      if (!isClean) await changeAll(there, "mine");
      const state = await stateOf(there);
      await apply(vault, await save(vault, here), there);
      assert.notDeepEqual(await stateOf(there), state);
      // git now deletes what was staged before, so the backup must have it.
      await git(there, "prune", "--expire=now");
      assert.deepEqual((await undo(vault, there)).plan.conflicts, []);
      assert.deepEqual(await stateOf(there), state);
      if (!isClean) assert.equal(read(there, "both.txt"), "mine 2 both.txt");
    });
  }

  test("a restore in the same folder brings the staging area back", async (t) => {
    const { here, vault } = await twoCopies(t, FILES);
    await changeAll(here);
    const state = await stateOf(here);
    const snapshot = await save(vault, here);
    await git(here, "reset", "-q", "--hard");
    await apply(vault, snapshot, here);
    assert.deepEqual(await stateOf(here), state);
    await git(here, "reset", "-q");
    const { plan } = await apply(vault, snapshot, here);
    assert.ok(plan.steps.length > 0, "the files are the same, but not staged");
    assert.deepEqual(await stateOf(here), state);
  });

  test("a repository without commits", async (t) => {
    const { vault } = await twoCopies(t);
    const [here, there] = [tempDir(t), tempDir(t)];
    for (const repo of [here, there]) {
      await git(repo, "init", "-q", "-b", "main", "--template=");
      await git(repo, "config", "core.autocrlf", "false");
    }
    await stage(here, "staged", "on disk");
    write(here, { "b.txt": "not staged" });
    const before = await stateOf(there);
    await apply(vault, await save(vault, here), there);
    const state = await stateOf(there);
    assert.deepEqual(state.status, ["?? b.txt", "AM a.txt"]);
    assert.deepEqual(state, await stateOf(here));
    await undo(vault, there);
    assert.deepEqual(await stateOf(there), before);
  });

  test("in a copy at another commit, unstaged means as in that commit", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "a.txt": "one\n",
      "b.txt": "one\n",
    });
    write(here, { "a.txt": "new" });
    await git(here, "rm", "-q", "b.txt");
    const snapshot = await save(vault, here);
    write(there, { "a.txt": "theirs" });
    await git(there, "commit", "-q", "-a", "-m", "theirs");
    await stage(there, "staged by them", "theirs");
    await apply(vault, snapshot, there);
    assert.deepEqual(await statusOf(there), [" M a.txt", "D  b.txt"]);
    assert.equal(await staged(there, "a.txt"), "theirs");
  });

  test("files that are not restored stay as they are", async (t) => {
    const names = ["a.txt", "b.txt", "c.txt"];
    const files = (text) => Object.fromEntries(names.map((n) => [n, text]));
    const { here, there, vault } = await twoCopies(t, files("old"));
    write(here, files("new"));
    const snapshot = await save(vault, here);
    write(there, { ...files("mine"), "other.txt": "mine" });
    await git(there, "add", ".");
    await apply(vault, snapshot, there, { only: ["a.txt"] });
    const others = ["A  other.txt", "M  b.txt", "M  c.txt"];
    assert.deepEqual(await statusOf(there), [" M a.txt", ...others]);
    await apply(vault, snapshot, there, { exclude: ["b.txt"] });
    const status = [" M a.txt", " M c.txt", "A  other.txt", "M  b.txt"];
    assert.deepEqual(await statusOf(there), status);
    assert.equal(await staged(there, "b.txt"), "mine");
  });

  const versions = {
    "of someone else": ["mine", true],
    "that is on disk in the snapshot": ["on disk", false],
    "that is staged in the snapshot": ["staged", false],
    "of the last commit": ["one\n", false],
  };
  for (const [name, [content, isLost]] of Object.entries(versions)) {
    test(`a staged version ${name} ${isLost ? "needs a yes" : "can be replaced"}`, async (t) => {
      const { here, there, vault } = await twoCopies(t);
      await stage(here, "staged", "on disk");
      await stage(there, content);
      const { plan } = await apply(vault, await save(vault, here), there);
      assert.deepEqual(plan.conflicts, isLost ? ["a.txt"] : []);
    });
  }

  test("line endings alone do not make a staged version different", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const content = "one\r\ntwo\r\n";
    for (const repo of [here, there]) {
      await git(repo, "config", "core.autocrlf", "true");
      write(repo, { "a.txt": content });
    }
    await git(there, "add", "a.txt");
    const unstaged = await save(vault, here);
    const { plan } = await apply(vault, unstaged, there);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(await stateOf(there), await stateOf(here));

    await stage(here, "staged\r\n", "on disk\r\n");
    await apply(vault, await save(vault, here), there);
    assert.deepEqual(await stateOf(there), await stateOf(here));
    assert.equal(await staged(there, "a.txt"), "staged\n");
  });

  test("staged content is not converted", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const content = "with\r\nCRLF\r\n";
    await stage(here, content, "on disk");
    await git(there, "config", "core.autocrlf", "true");
    await apply(vault, await save(vault, here), there);
    assert.equal(await staged(there, "a.txt"), content);
  });

  test("undo asks before it replaces what was staged after the restore", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    await stage(here, "staged", "on disk");
    await apply(vault, await save(vault, here), there);
    assert.deepEqual((await planUndo(vault, there)).conflicts, []);
    await stage(there, "later", "on disk");
    assert.deepEqual((await planUndo(vault, there)).conflicts, ["a.txt"]);
  });

  test("undo keeps later edits in a file that was only staged", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    write(there, { "a.txt": "new" });
    await git(here, "add", "a.txt");
    await apply(vault, await save(vault, here), there);
    assert.deepEqual(await statusOf(there), ["M  a.txt"]);
    write(there, { "a.txt": "edited later" });
    const { plan } = await undo(vault, there);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(await statusOf(there), [" M a.txt"]);
    assert.equal(read(there, "a.txt"), "edited later");
  });

  test("undo keeps what was staged if the restore only changed the file", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    await stage(here, "staged", "on disk");
    await stage(there, "staged", "mine");
    await apply(vault, await save(vault, here), there);
    await undo(vault, there);
    assert.equal(await staged(there, "a.txt"), "staged");
    assert.equal(read(there, "a.txt"), "mine");
  });

  test("a file added with add -N counts as not staged", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "n.txt": "new" });
    await git(here, "add", "-N", "n.txt");
    const snapshot = await save(vault, here);
    assert.equal(snapshot.files[0].staged, undefined);
    await apply(vault, snapshot, there);
    assert.deepEqual(await statusOf(there), ["?? n.txt"]);
    await git(there, "add", "-N", "n.txt");
    assert.deepEqual((await apply(vault, snapshot, there)).plan.conflicts, []);
  });

  test("an excluded file is left out with its staged version", async (t) => {
    const { here, vault } = await twoCopies(t);
    write(here, { ".env": "SECRET=1", "a.txt": "new" });
    await git(here, "add", ".");
    write(here, { ".env": "SECRET=2" });
    const { files } = await save(vault, here, { exclude: [".env"] });
    assert.deepEqual(
      files.map((file) => file.path),
      ["a.txt"],
    );
    const hashes = [sha256("SECRET=1"), sha256("SECRET=2")];
    assert.deepEqual(await vault.missing(hashes), hashes);
  });

  test("large staged content", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const content = randomBytes(9_000_000);
    await stage(here, content, "small");
    await apply(vault, await save(vault, here), there);
    assert.deepEqual(await stateOf(there), await stateOf(here));
  });

  test("a folder inside a repository, and a snapshot without staging area", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    await stage(here, "staged", "on disk");
    const snapshot = await save(vault, here);
    write(there, { "sub/a.txt": "sub" });
    await git(there, "add", ".");
    const index = await indexOf(there);
    await apply(vault, snapshot, path.join(there, "sub"));
    assert.equal(read(there, "sub/a.txt"), "on disk");
    const { staging, ...without } = snapshot;
    assert.equal(staging, true);
    await apply(vault, without, there);
    assert.equal(read(there, "a.txt"), "on disk");
    assert.deepEqual(await indexOf(there), index);
    await undo(vault, there);
    assert.deepEqual(await indexOf(there), index);
  });

  test("a merge conflict in the project that is saved", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    await startMerge(here);
    const home = tempDir(t);
    const { code, stdout } = await run("out", [], { cwd: here, home });
    assert.equal(code, 0);
    assert.match(stdout, /^Saved \S+ ours@1/);
    const told = stdout.split("\n").filter((line) => /conflict/.test(line));
    assert.equal(told.length, 1, stdout);
    const snapshot = await save(vault, here);
    assert.equal(snapshot.staging, undefined);
    assert.ok(snapshot.files.every((file) => file.staged === undefined));
    await stage(there, "mine");
    await apply(vault, snapshot, there);
    assert.equal(await staged(there, "a.txt"), "mine");
    assert.equal(read(there, "a.txt"), read(here, "a.txt"));

    // The files are the same afterwards, but now it is known what is staged.
    await git(here, "reset", "-q");
    const after = await run("out", [], { cwd: here, home });
    assert.match(after.stdout, /^Saved \S+ ours@2/);
  });

  test("a merge conflict in the project that is restored into", async (t) => {
    const { here, there } = await twoCopies(t);
    await stage(here, "staged", "on disk");
    const home = tempDir(t);
    await run("out", [], { cwd: here, home });
    await startMerge(there);
    const index = await indexOf(there);
    const at = { cwd: there, home };
    const { code, stdout } = await run("in", ["main", "-y"], at);
    assert.equal(code, 0);
    assert.match(stdout, /staging area was not changed.*conflict/);
    assert.equal(read(there, "a.txt"), "on disk");
    assert.deepEqual(await indexOf(there), index);
  });

  test("a new snapshot is saved if only the staging area changed", async (t) => {
    const { here } = await twoCopies(t);
    const at = { cwd: here, home: tempDir(t) };
    const saved = async () => (await run("out", [], at)).stdout.split(":")[0];
    write(here, { "a.txt": "new" });
    assert.match(await saved(), /^Saved \S+ main@1$/);
    await git(here, "add", "a.txt");
    assert.match(await saved(), /^Saved \S+ main@2$/);
    assert.match(await saved(), /^No changes since \S+ main@2/);
    await git(here, "reset", "-q");
    assert.match(await saved(), /^Saved \S+ main@3$/);
  });

  test("the commands ask, report and undo", async (t) => {
    const { here, there } = await twoCopies(t);
    const home = tempDir(t);
    const into = (...args) => run("in", args, { cwd: there, home });
    await stage(here, "staged");
    await run("out", [], { cwd: here, home });
    await stage(there, "mine");

    const refused = await into("main");
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /would replace: a\.txt.*-y/s);
    assert.equal(await staged(there, "a.txt"), "mine");
    const agreed = await into("main", "-y");
    assert.match(agreed.stdout, /1 changed in the staging area: a\.txt/);
    assert.equal(await staged(there, "a.txt"), "staged");
    assert.match((await into("main")).stdout, /already applied/);
    const undone = await into("undo");
    assert.match(undone.stdout, /1 changed in the staging area: a\.txt/);
    assert.equal(await staged(there, "a.txt"), "mine");
  });

  test("if the staging area cannot be changed, the files are put back", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    await stage(here, "staged", "on disk");
    write(here, { "b.txt": "new" });
    const snapshot = await save(vault, here);
    const state = await stateOf(there);
    const lock = path.join(there, ".git/index.lock");
    fs.writeFileSync(lock, "");
    await assert.rejects(
      apply(vault, snapshot, there),
      /staging area.*index\.lock.*Nothing was changed/,
    );
    fs.rmSync(lock);
    assert.deepEqual(await stateOf(there), state);
    assert.equal(read(there, "a.txt"), "one\n");
    assert.equal(await lastBackup(vault, there), undefined);
  });
});
