import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { isWindows, splitList } from "../src/helpers.js";
import { planRestore, restore } from "../src/restore.js";
import {
  apply,
  exists,
  git,
  holdFile,
  isRoot,
  lastBackup,
  makeVault,
  parallel,
  read,
  save,
  tempDir,
  twoCopies,
  undo,
  write,
} from "./helpers.js";

const actions = ({ steps }) =>
  Object.fromEntries(steps.map((step) => [step.path, step.action]));

/** Every file in a folder except git's own, with its content. */
function contents(root) {
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name))
      .map((file) => [path.relative(root, file).replaceAll("\\", "/"), file])
      .filter(([name]) => !name.startsWith(".git/"))
      .map(([name, file]) => [name, fs.readFileSync(file, "latin1")])
      .sort(),
  );
}

/**
 * Makes one file readable but impossible to replace, until the returned
 * function runs. On Windows another program holds it open, as an editor would.
 */
async function block(root, name) {
  const file = path.join(root, name);
  if (isWindows) {
    const holder = spawn("powershell", [
      "-NoProfile",
      "-Command",
      `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'open'; [Console]::In.ReadLine()`,
    ]);
    await once(holder.stdout, "data");
    return async () => {
      holder.stdin.end();
      await once(holder, "exit");
    };
  }
  fs.chmodSync(path.dirname(file), 0o555);
  return () => fs.chmodSync(path.dirname(file), 0o755);
}

describe("restore", parallel, () => {
  test("brings changed, new and deleted files to another copy", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "changed.js": "old",
      "deleted.js": "old",
      "same.js": "same",
    });
    const image = randomBytes(5000);
    write(here, { "changed.js": "new", "img/logo.png": image, ".env": "K=1" });
    fs.rmSync(path.join(here, "deleted.js"));
    const { plan } = await apply(vault, await save(vault, here), there);
    assert.deepEqual(actions(plan), {
      ".env": "add",
      "changed.js": "update",
      "deleted.js": "delete",
      "img/logo.png": "add",
    });
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(contents(there), contents(here));
    assert.ok(fs.readFileSync(path.join(there, "img/logo.png")).equals(image));
  });

  test("a file of several chunks is restored", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const large = randomBytes(6_000_000);
    write(here, { "large.bin": large });
    await apply(vault, await save(vault, here), there);
    assert.ok(fs.readFileSync(path.join(there, "large.bin")).equals(large));
  });

  test("the same snapshot can be applied again and again", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "b.txt": "b" });
    const snapshot = await save(vault, here);
    for (let round = 0; round < 3; round++) {
      write(there, { "a.txt": `edit ${round}` });
      fs.rmSync(path.join(there, "b.txt"), { force: true });
      await apply(vault, snapshot, there);
      assert.deepEqual(contents(there), { "a.txt": "new", "b.txt": "b" });
    }
  });

  test("files that already match are not written again", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    write(there, { "a.txt": "new" });
    const file = path.join(there, "a.txt");
    fs.utimesSync(file, 1000, 1000);
    const { plan, backup } = await apply(vault, await save(vault, here), there);
    assert.deepEqual([plan.steps.length, plan.same], [0, 1]);
    assert.equal(fs.statSync(file).mtimeMs, 1_000_000);
    assert.equal(backup, null, "nothing was replaced, so there is no backup");
  });

  test("deleting the last file of a folder removes the folder", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "gone/deep/a.js": "x",
      "kept/a.js": "x",
    });
    write(there, { "kept/local.txt": "mine" });
    fs.rmSync(path.join(here, "gone"), { recursive: true });
    fs.rmSync(path.join(here, "kept"), { recursive: true });
    await apply(vault, await save(vault, here), there);
    assert.equal(exists(there, "gone"), false);
    assert.deepEqual(contents(there), { "kept/local.txt": "mine" });
  });

  test("a file can become a folder, and a folder can become a file", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      one: "file",
      "two/a.txt": "x",
      "two/sub/b.txt": "x",
    });
    fs.rmSync(path.join(here, "one"));
    fs.rmSync(path.join(here, "two"), { recursive: true });
    write(here, { "one/inside.txt": "x", two: "file" });
    await apply(vault, await save(vault, here), there);
    assert.deepEqual(contents(there), { "one/inside.txt": "x", two: "file" });
    await undo(vault, there);
    assert.deepEqual(contents(there), {
      one: "file",
      "two/a.txt": "x",
      "two/sub/b.txt": "x",
    });
  });

  test("an undo that has nothing to change still goes further back", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    for (const text of ["first", "second"]) {
      write(here, { "a.txt": text });
      await apply(vault, await save(vault, here), there);
    }
    write(there, { "a.txt": "first" });
    const { plan } = await undo(vault, there);
    assert.deepEqual([plan.steps.length, plan.same], [0, 1]);
    await undo(vault, there);
    assert.equal(read(there, "a.txt"), "one\n");
  });

  test("undo puts back exactly what was there", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "changed.js": "old",
      "deleted.js": "old",
    });
    write(here, { "changed.js": "new", "added/new.js": "new" });
    fs.rmSync(path.join(here, "deleted.js"));
    write(there, { "changed.js": "my own edit", "untouched.txt": "mine" });
    const before = contents(there);
    await apply(vault, await save(vault, here), there);
    assert.notDeepEqual(contents(there), before);
    const { plan } = await undo(vault, there);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(contents(there), before);
    assert.equal(exists(there, "added"), false);
  });

  test("each undo goes one restore further back", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const states = [contents(there)];
    for (const text of ["first", "second", "third"]) {
      write(here, { "a.txt": text, [`${text}.txt`]: "x" });
      await apply(vault, await save(vault, here), there);
      states.push(contents(there));
    }
    for (const before of states.slice(0, -1).reverse()) {
      const { plan } = await undo(vault, there);
      assert.deepEqual(plan.conflicts, []);
      assert.deepEqual(contents(there), before);
    }
    assert.equal(await lastBackup(vault, there), undefined);
  });

  test("undo reports files that were edited after the restore", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "b.txt": "new" });
    await apply(vault, await save(vault, here), there);
    write(there, { "a.txt": "edited later" });
    const plan = await planRestore({
      snapshot: await lastBackup(vault, there),
      root: there,
      vault: vault.backups,
    });
    assert.deepEqual(plan.conflicts, ["a.txt"]);
  });

  test("undo finds the last restore even if the clock was set back", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    const snapshot = await save(vault, here);
    // An earlier restore, made while the clock was a year ahead.
    const { backup } = await apply(vault, snapshot, there);
    const time = new Date(Date.now() + 365 * 86_400_000).toISOString();
    await vault.backups.save({ ...backup, time });
    await vault.backups.remove([backup.key]);

    write(there, { "a.txt": "work of today" });
    await apply(vault, snapshot, there);
    await undo(vault, there);
    assert.equal(read(there, "a.txt"), "work of today");
  });

  test("undo does not take an older backup if one cannot be read", async (t) => {
    if (isRoot) return t.skip("root can read every file");
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "first" });
    await apply(vault, await save(vault, here), there);
    write(here, { "a.txt": "second" });
    const { backup } = await apply(vault, await save(vault, here), there);
    const { location } = vault.backups;
    const release = holdFile(path.join(location, "snapshots", backup.key));
    try {
      await assert.rejects(lastBackup(vault, there), new RegExp(backup.key));
    } finally {
      release();
    }
    assert.equal((await lastBackup(vault, there)).key, backup.key);
  });

  test("undo belongs to one folder and not to other copies", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    const snapshot = await save(vault, here);
    await apply(vault, snapshot, there);
    assert.equal(await lastBackup(vault, here), undefined);
    assert.deepEqual(
      (await lastBackup(vault, there)).files.map((file) => file.path),
      ["a.txt"],
    );
  });

  test("files with other content than the snapshot was based on are conflicts", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "clean.js": "old",
      "edited.js": "old",
      "deleted-here.js": "old",
      "committed.js": "old",
    });
    write(here, {
      "clean.js": "new",
      "edited.js": "new",
      "committed.js": "new",
      ".env": "KEY=mine",
      "both-new.js": "a",
    });
    fs.rmSync(path.join(here, "deleted-here.js"));
    write(there, {
      "edited.js": "local edit",
      "deleted-here.js": "local edit",
      ".env": "KEY=theirs",
      "both-new.js": "b",
      "committed.js": "newer commit",
    });
    await git(there, "commit", "-qm", "newer", "committed.js");
    const plan = await planRestore({
      snapshot: await save(vault, here),
      root: there,
      vault,
    });
    assert.deepEqual(plan.conflicts, [
      ".env",
      "both-new.js",
      "committed.js",
      "deleted-here.js",
      "edited.js",
    ]);
    assert.equal(read(there, "edited.js"), "local edit", "planning is safe");
  });

  test("a Windows checkout with CRLF line endings is not a conflict", async (t) => {
    const { here, there, vault } = await twoCopies(t, { "a.txt": "1\n2\n" });
    write(here, { "a.txt": "1\nchanged\n" });
    write(there, { "a.txt": "1\r\n2\r\n" });
    const snapshot = await save(vault, here);
    const plan = await planRestore({ snapshot, root: there, vault });
    assert.deepEqual(plan.conflicts, []);
  });

  test("line endings that git added on Windows follow the copy they are restored to", async (t) => {
    const { here, there, vault } = await twoCopies(t, {
      "a.txt": "1\n2\n",
      "b.txt": "1\n2\n",
    });
    await git(here, "config", "core.autocrlf", "true");
    const text = "1\r\nnew\r\n";
    write(here, { "a.txt": text, "b.txt": text, "new.txt": text });
    write(there, { "b.txt": "1\r\n2\r\n" });
    const { plan } = await apply(vault, await save(vault, here), there);
    assert.equal(read(there, "a.txt"), "1\nnew\n");
    assert.equal(read(there, "b.txt"), "1\r\nnew\r\n");
    assert.equal(read(there, "new.txt"), isWindows ? text : "1\nnew\n");
    assert.deepEqual(plan.conflicts, []);
    const again = await planRestore({
      snapshot: (await vault.list()).snapshots[0],
      root: there,
      vault,
    });
    assert.deepEqual([again.steps.length, again.same], [0, 3]);
    await undo(vault, there);
    assert.equal(read(there, "a.txt"), "1\n2\n");
  });

  test("a file that git stores in another form is not a conflict", async (t) => {
    // Git LFS and git-crypt use such a filter. This one stores capital letters.
    const { here, there, vault } = await twoCopies(t, { "a.txt": "x" });
    for (const root of [here, there]) {
      await git(root, "config", "filter.capitals.clean", "tr a-z A-Z");
      await git(root, "config", "filter.capitals.smudge", "tr A-Z a-z");
      write(root, { ".gitattributes": "*.dat filter=capitals\n" });
      write(root, { "b.dat": "content\n", "c.dat": "content\n" });
      await git(root, "add", "-A");
      await git(root, "commit", "-qm", "with a filter");
    }
    write(here, { "b.dat": "new\n", "c.dat": "new\n" });
    write(there, { "c.dat": "local edit\n" });
    const snapshot = await save(vault, here);
    const plan = await planRestore({ snapshot, root: there, vault });
    assert.deepEqual(plan.conflicts, ["c.dat"]);
  });

  test("CRLF that the author wrote on purpose is kept", async (t) => {
    const { here, there, vault } = await twoCopies(t, { "a.bat": "1\n" });
    write(here, { "a.bat": "1\r\n2\r\n" });
    await apply(vault, await save(vault, here), there);
    assert.equal(read(there, "a.bat"), "1\r\n2\r\n");
  });

  test("only the named files and folders are restored", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "src/b.js": "new", "src/c.js": "new" });
    await apply(vault, await save(vault, here), there, { only: ["src"] });
    assert.deepEqual(contents(there), {
      "a.txt": "one\n",
      "src/b.js": "new",
      "src/c.js": "new",
    });
  });

  test("a name that is not in the snapshot is an error", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    await assert.rejects(
      apply(vault, await save(vault, here), there, { only: ["b.txt"] }),
      /b\.txt/,
    );
  });

  test("excluded files are not restored, and are reported", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", ".env": "KEY=1" });
    const { plan } = await apply(vault, await save(vault, here), there, {
      exclude: [".env"],
    });
    assert.deepEqual(plan.excluded, [".env"]);
    assert.equal(exists(there, ".env"), false);
    assert.equal(read(there, "a.txt"), "new");
  });

  test("a path that is not allowed does not block the files around it", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    const snapshot = await save(vault, here);
    const [entry] = snapshot.files;
    const mixed = {
      ...snapshot,
      files: [entry, { ...entry, path: ".git/config", base: undefined }],
    };
    await assert.rejects(apply(vault, mixed, there), /belongs to git/);
    assert.equal(read(there, "a.txt"), "one\n");
    await apply(vault, mixed, there, { exclude: [".git"] });
    assert.equal(read(there, "a.txt"), "new");
    await undo(vault, there);
    await apply(vault, mixed, there, { only: ["a.txt"] });
    assert.equal(read(there, "a.txt"), "new");
  });

  test("a file that is edited while the user decides is not overwritten", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "added.txt": "new" });
    const snapshot = await save(vault, here);
    for (const name of ["a.txt", "added.txt"]) {
      const options = { snapshot, root: there, vault };
      const plan = await planRestore(options);
      write(there, { [name]: "typed just now" });
      const before = contents(there);
      await assert.rejects(
        restore({ plan, backups: vault.backups, ...options }),
        new RegExp(`${name}.*changed`),
      );
      assert.deepEqual(contents(there), before);
      assert.equal(await lastBackup(vault, there), undefined);
      await git(there, "checkout", "-q", ".");
      fs.rmSync(path.join(there, "added.txt"), { force: true });
    }
  });

  test("a read-only file is replaced, and undo brings it back", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    fs.chmodSync(path.join(there, "a.txt"), 0o444);
    await apply(vault, await save(vault, here), there);
    assert.equal(read(there, "a.txt"), "new");
    await undo(vault, there);
    assert.equal(read(there, "a.txt"), "one\n");
  });

  test("two restores at the same time do not disturb each other", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    write(here, Object.fromEntries(names.map((name) => [name, "new"])));
    const snapshot = await save(vault, here);
    await Promise.all(
      names.map((name) => apply(vault, snapshot, there, { only: [name] })),
    );
    for (const name of names) assert.equal(read(there, name), "new");
    assert.deepEqual(
      fs
        .readdirSync(path.join(there, ".git"))
        .filter((name) => /trosip|lock|tmp/.test(name)),
      [],
    );
  });

  test("if one file cannot be written, every other file is put back", async (t) => {
    if (!isWindows && process.getuid() === 0)
      return t.skip("root ignores modes");
    const { here, there, vault } = await twoCopies(t, {
      "a.txt": "old",
      "b.txt": "old",
      "m/blocked.txt": "old",
      "z.txt": "old",
    });
    write(here, {
      "a.txt": "new",
      "m/blocked.txt": "new",
      "new.txt": "new",
      "z.txt": "new",
    });
    fs.rmSync(path.join(here, "b.txt"));
    await git(here, "add", "a.txt", "new.txt");
    const before = contents(there);
    const index = await git(there, "ls-files", "--stage");
    const snapshot = await save(vault, here);
    const blocked = path.join(there, "m/blocked.txt");
    fs.chmodSync(blocked, 0o600);
    const { mode } = fs.statSync(blocked);
    const unblock = await block(there, "m/blocked.txt");
    await assert
      .rejects(
        apply(vault, snapshot, there),
        /m\/blocked\.txt.*Nothing was changed/s,
      )
      .finally(unblock);
    assert.deepEqual(contents(there), before);
    assert.equal(await git(there, "ls-files", "--stage"), index);
    assert.equal(fs.statSync(blocked).mode, mode);
    assert.equal(await lastBackup(vault, there), undefined);
  });

  test("nothing is changed when the store is missing content", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "b.txt": "new b" });
    const snapshot = await save(vault, here);
    const { hash } = snapshot.files.find((f) => f.path === "b.txt");
    const broken = {
      ...vault,
      async *readFile(file) {
        if (file.hash === hash) throw new Error("missing");
        yield* vault.readFile(file);
      },
    };
    const before = contents(there);
    await assert.rejects(apply(broken, snapshot, there), /missing/);
    assert.deepEqual(contents(there), before);
  });

  test("no temporary files are left behind", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const gitFiles = fs.readdirSync(path.join(there, ".git")).sort();
    write(here, { "a.txt": "new" });
    const snapshot = await save(vault, here);
    await apply(vault, snapshot, there);
    assert.deepEqual(fs.readdirSync(path.join(there, ".git")).sort(), gitFiles);
    const plain = tempDir(t);
    await apply(vault, snapshot, plain);
    assert.deepEqual(fs.readdirSync(plain), ["a.txt"]);
  });

  test("a folder that is in the way stops the restore before any change", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "x.txt": "file" });
    write(there, { "x.txt/mine.txt": "keep" });
    await assert.rejects(
      apply(vault, await save(vault, here), there),
      /x\.txt/,
    );
    assert.equal(read(there, "a.txt"), "one\n");
  });

  test("a file that is in the way stops the restore before any change", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new", "dir/x.txt": "file" });
    write(there, { dir: "I am a file" });
    await assert.rejects(apply(vault, await save(vault, here), there), /dir/);
    assert.equal(read(there, "a.txt"), "one\n");
  });

  test("a restore that is refused says how to restore the rest", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, {
      "a.txt": "new",
      "a file": "x",
      "a folder/x.txt": "x",
      "linked $1/x.txt": "x",
    });
    write(there, { "a file/mine.txt": "keep", "a folder": "keep" });
    fs.symlinkSync(tempDir(t), path.join(there, "linked $1"), "junction");
    const snapshot = await save(vault, here);
    const exclude = [];
    for (const time of ["first", "second", "third"]) {
      await assert.rejects(
        apply(vault, snapshot, there, { exclude }),
        ({ message }) => {
          exclude.push(...splitList(/-x "(.+)"/.exec(message)[1]));
          return true;
        },
        time,
      );
      assert.equal(read(there, "a.txt"), "one\n");
    }
    await apply(vault, snapshot, there, { exclude });
    assert.equal(read(there, "a.txt"), "new");
    assert.equal(read(there, "a folder"), "keep");
    assert.equal(read(there, "a file/mine.txt"), "keep");
  });

  test("two names that are one file on this system are refused", async (t) => {
    if (process.platform === "linux") return t.skip("they are two files here");
    const { there, vault } = await twoCopies(t);
    const files = ["Read me", "read me"].map((name) => {
      return { path: name, size: 0, hash: "", mode: 0o644 };
    });
    await assert.rejects(
      planRestore({ snapshot: { files }, root: there, vault }),
      /read me and Read me are the same file.*-x "read\?me"/s,
    );
  });

  test("a pipe that is in the way is not read", async (t) => {
    if (isWindows) return t.skip("Windows has none");
    const { here, there, vault } = await twoCopies(t);
    write(here, { pipe: "a normal file" });
    execFileSync("mkfifo", [path.join(there, "pipe")]);
    await assert.rejects(
      apply(vault, await save(vault, here), there),
      /pipe is not a normal file/,
    );
  });

  test("a linked folder that leads out of the project is not followed", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    const outside = tempDir(t);
    write(here, { "linked/x.txt": "escaped" });
    fs.symlinkSync(outside, path.join(there, "linked"), "junction");
    await assert.rejects(
      apply(vault, await save(vault, here), there),
      /linked is a link/,
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("a linked folder can be replaced by a real one", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "lib/a.txt": "new" });
    const snapshot = await save(vault, here);
    const outside = tempDir(t);
    write(outside, { "a.txt": "outside" });
    fs.symlinkSync(outside, path.join(there, "lib"), "junction");
    const files = [{ path: "lib", deleted: true }, ...snapshot.files];
    await apply(vault, { ...snapshot, files }, there);
    assert.equal(read(there, "lib/a.txt"), "new");
    assert.ok(!fs.lstatSync(path.join(there, "lib")).isSymbolicLink());
    assert.equal(read(outside, "a.txt"), "outside");
  });

  test("a snapshot cannot place a file behind a link it creates itself", async (t) => {
    const vault = await makeVault(t);
    const root = tempDir(t);
    const outside = tempDir(t);
    const files = [
      { path: "door", link: outside },
      { path: "door/x.txt", size: 0, hash: "", mode: 0o644 },
    ];
    await assert.rejects(
      planRestore({ snapshot: { files }, root, vault }),
      /door/,
    );
  });

  test("a changed case in a file name does not delete the file", async (t) => {
    const { here, there, vault } = await twoCopies(t, { "Name.txt": "x" });
    await git(here, "mv", "Name.txt", "name.txt");
    const snapshot = await save(vault, here);
    for (const time of ["first", "second"]) {
      await apply(vault, snapshot, there);
      const [[name, content], ...others] = Object.entries(contents(there));
      assert.equal(name.toLowerCase(), "name.txt", time);
      assert.equal(content, "x");
      assert.deepEqual(others, []);
    }
  });

  test("the executable bit is restored", async (t) => {
    if (isWindows) return t.skip("Windows has no executable bit");
    const { here, there, vault } = await twoCopies(t);
    write(here, { "run.sh": "#!/bin/sh\n" });
    fs.chmodSync(path.join(here, "run.sh"), 0o755);
    await apply(vault, await save(vault, here), there);
    assert.equal(fs.statSync(path.join(there, "run.sh")).mode & 0o111, 0o111);
  });

  test("a symbolic link is restored as a link", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    try {
      fs.symlinkSync("a.txt", path.join(here, "link"));
    } catch (error) {
      if (error.code === "EPERM")
        return t.skip("no permission to create links");
      throw error;
    }
    await apply(vault, await save(vault, here), there);
    assert.equal(fs.readlinkSync(path.join(there, "link")), "a.txt");
    await undo(vault, there);
    assert.equal(exists(there, "link"), false);
  });

  test("undo knows a link that could only be written as text", async (t) => {
    const { there, vault } = await twoCopies(t);
    write(there, { "new.txt": "a.txt", "changed.txt": "b.txt" });
    const files = [
      { path: "new.txt", deleted: true, was: "link:a.txt" },
      { path: "changed.txt", link: "a.txt", was: "link:b.txt" },
    ];
    const plan = await planRestore({ snapshot: { files }, root: there, vault });
    assert.deepEqual(plan.conflicts, []);
    write(there, { "new.txt": "c.txt", "changed.txt": "c.txt" });
    const edited = await planRestore({
      snapshot: { files },
      root: there,
      vault,
    });
    assert.deepEqual(edited.conflicts, ["new.txt", "changed.txt"]);
  });

  test("backups do not pile up without limit", async (t) => {
    const { here, there, vault } = await twoCopies(t);
    write(here, { "a.txt": "new" });
    const snapshot = await save(vault, here);
    for (let i = 0; i < 25; i++) {
      write(there, { "a.txt": `edit ${i}` });
      await apply(vault, snapshot, there);
    }
    assert.equal((await vault.backups.list()).snapshots.length, 20);
    assert.equal((await vault.list()).snapshots.length, 1);
    await undo(vault, there);
    assert.equal(read(there, "a.txt"), "edit 24");
  });
});
