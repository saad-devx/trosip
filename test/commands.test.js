import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { CONFIG, HOME_VAR, IN, OUT, PACKAGE } from "../src/helpers.js";
import {
  answer,
  enter,
  exists,
  git,
  holdFile,
  isRoot,
  makeRepo,
  parallel,
  read,
  run,
  tempDir,
  write,
} from "./helpers.js";

/** Runs the real commands in one project with their own home folder. */
async function project(t, files, options) {
  const cwd = await makeRepo(t, files, options);
  const home = path.join(tempDir(t), "home");
  const out = (...args) => run("out", args, { cwd, home });
  const into = (dir, ...args) => run("in", args, { cwd: dir, home });
  const back = (...args) => into(cwd, ...args);
  const set = (...args) => run("config", args, { cwd, home });
  const save = async (...args) => {
    const result = await out(...args);
    assert.equal(result.code, 0, result.stderr);
    return /Saved \S+ (\S+) \(/.exec(result.stdout)[1];
  };
  const copy = () => {
    const dir = path.join(tempDir(t), "copy");
    fs.cpSync(cwd, dir, { recursive: true });
    return dir;
  };
  return { cwd, home, out, into, back, set, save, copy };
}

const snapshotFiles = (store) =>
  fs
    .readdirSync(path.join(store, "snapshots"))
    .map((name) => path.join(store, "snapshots", name));

const ONE_CHANGED = /^Saved .*\n {2}1 changed\nRestore with/;

describe("commands", parallel, () => {
  test("work saved in one copy is restored in another, .env included", async (t) => {
    const p = await project(t, {
      ".gitignore": ".env\nnode_modules/\n",
      "a.js": "old",
      "b.js": "old",
    });
    const copy = p.copy();
    write(p.cwd, {
      "a.js": "new",
      "c.js": "new",
      ".env": "KEY=1",
      "node_modules/x/i.js": "x",
    });
    fs.rmSync(path.join(p.cwd, "b.js"));
    const saved = await p.out();
    assert.equal(saved.code, 0, saved.stderr);
    assert.match(saved.stdout, /\n {2}1 changed, 1 new, 1 deleted\n/);
    assert.match(saved.stdout, /\n {2}1 ignored by git: \.env\n/);
    assert.match(saved.stdout, /\n {2}Skipped folders: node_modules\n/);
    const id = /Saved (\S+) /.exec(saved.stdout)[1];
    assert.ok(saved.stdout.includes(`${IN} ${id}`));

    const restored = await p.into(copy, id);
    assert.equal(restored.code, 0, restored.stderr);
    assert.match(restored.stdout, /1 updated.*2 added.*1 deleted/s);
    assert.equal(read(copy, "a.js"), "new");
    assert.equal(read(copy, "c.js"), "new");
    assert.equal(read(copy, ".env"), "KEY=1");
    assert.equal(exists(copy, "b.js"), false);
    assert.equal(exists(copy, "node_modules"), false);
  });

  test("the store holds no readable secret", async (t) => {
    const p = await project(t);
    write(p.cwd, { ".env": "PASSWORD=correct-horse-battery" });
    await p.save();
    const store = path.join(p.home, "store");
    for (const name of fs.readdirSync(store, { recursive: true })) {
      const file = path.join(store, name);
      if (fs.statSync(file).isFile()) {
        assert.ok(!fs.readFileSync(file).includes("correct-horse"), name);
        assert.ok(!fs.readFileSync(file).includes(".env"), name);
      }
    }
  });

  test("the store and the key are never part of a snapshot", async (t) => {
    const { cwd } = await project(t);
    const at = { cwd, home: path.join(cwd, ".trosip") };
    await run("config", ["store", "my-store"], at);
    write(cwd, { "a.txt": "new" });
    const first = await run("out", [], at);
    assert.ok(exists(cwd, ".trosip/keys") && exists(cwd, "my-store/snapshots"));
    assert.match(first.stdout, ONE_CHANGED);
    assert.match((await run("out", [], at)).stdout, /No changes since/);
    const named = await run("out", ["-i", ".trosip/keys", ".trosip"], at);
    assert.match(named.stdout, /Nothing to save/);
  });

  test("the key is recognized when its folder is reached through a link", async (t) => {
    const { cwd } = await project(t);
    const link = path.join(tempDir(t), "link");
    fs.symlinkSync(cwd, link, "junction");
    const at = { cwd, home: path.join(link, ".trosip") };
    write(cwd, { "a.txt": "new" });
    await run("out", [], at);
    write(cwd, { "a.txt": "newer" });
    const { stdout } = await run("out", [], at);
    assert.ok(exists(cwd, ".trosip/keys"));
    assert.match(stdout, ONE_CHANGED);
  });

  test("a snapshot cannot change the settings of this tool", async (t) => {
    const { cwd: here, copy } = await project(t);
    const there = copy();
    const link = path.join(tempDir(t), "link");
    fs.symlinkSync(there, link, "junction");
    const home = path.join(there, "tool");
    write(here, { "tool/config.json": '{ "relay": "off" }' });
    const { stdout } = await run("out", [], { cwd: here, home });
    const [, id] = /Saved (\S+) /.exec(stdout);
    for (const folder of [home, path.join(link, "tool")]) {
      const at = { cwd: there, home: folder };
      const refused = await run("in", [id, "-y"], at);
      assert.equal(refused.code, 1, `${folder}: ${refused.stdout}`);
      assert.match(refused.stderr, /tool\/config\.json/);
      assert.equal(exists(home, "config.json"), false);
    }
  });

  test("files can be named while working through a linked folder", async (t) => {
    const p = await project(t, { "a.txt": "1", "sub/b.txt": "1" });
    const link = path.join(tempDir(t), "link");
    fs.symlinkSync(p.cwd, link, "junction");
    write(p.cwd, { "a.txt": "2", "sub/b.txt": "2" });
    const save = async (cwd, name) => {
      const { stdout, stderr } = await run("out", ["-i", name], {
        cwd,
        home: p.home,
      });
      assert.match(stdout, ONE_CHANGED, stderr);
      return /Saved \S+ (\S+) /.exec(stdout)[1];
    };
    const first = await save(link, "a.txt");
    const again = await p.out("-i", path.join(link, "a.txt"));
    assert.match(again.stdout, new RegExp(`No changes since \\S+ ${first}`));
    const id = await save(path.join(link, "sub"), "b.txt");
    write(p.cwd, { "sub/b.txt": "1" });
    const back = await p.into(path.join(link, "sub"), id, "b.txt");
    assert.equal(back.code, 0, back.stderr);
    assert.equal(read(p.cwd, "sub/b.txt"), "2");
  });

  test("with no changes there is nothing to save", async (t) => {
    const p = await project(t);
    const { code, stdout } = await p.out();
    assert.equal(code, 0);
    assert.match(stdout, /Nothing to save/);
  });

  test("a snapshot is named after the branch, and its versions count up", async (t) => {
    const p = await project(t);
    await git(p.cwd, "checkout", "-q", "-b", "feature/login");
    write(p.cwd, { "a.txt": "new" });
    assert.equal(await p.save(), "feature/login@1");
    const again = await p.out();
    assert.equal(again.code, 0);
    assert.match(again.stdout, /No changes since \S+ feature\/login@1,/);
    write(p.cwd, { "a.txt": "newer" });
    assert.equal(await p.save(), "feature/login@2");
    write(p.cwd, { "a.txt": "new" });
    assert.equal(await p.save(), "feature/login@3", "only the newest counts");
    await git(p.cwd, "checkout", "-q", "-b", "other");
    assert.equal(await p.save(), "other@1");
    assert.equal((await p.back()).stdout.trim().split("\n").length, 4);
  });

  test("a snapshot can get a name of its own", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    assert.equal(await p.save("before refactor"), "before-refactor@1");
    const again = await p.out("before-refactor");
    assert.match(again.stdout, /No changes since \S+ before-refactor@1,/);
    assert.equal(await p.save(), "main@1");
    const { code, stderr } = await p.out("!?");
    assert.equal(code, 1);
    assert.match(stderr, /cannot be a name/);
  });

  test("only the files and folders after -i are saved", async (t) => {
    const p = await project(t);
    const files = ["a.txt", "b.txt", "docs/c.txt", "docs/d.log"];
    write(p.cwd, Object.fromEntries(files.map((name) => [name, "new"])));
    const saved = async (...args) => {
      await p.save(...args);
      const [newest] = (await p.back()).stdout.split("\n");
      return newest
        .replace(/ {2,}/g, "|")
        .split("|")
        .filter((_, i) => i !== 0 && i !== 2);
    };
    const size = (count) => `${count * 3} B`;
    assert.deepEqual(await saved("-i", "a.txt", "docs"), [
      "main@1",
      "3 files",
      size(3),
      "a.txt, docs/c.txt, docs/d.log",
    ]);
    const some = ["-i", "docs", "b.txt", "-x", "*.log"];
    assert.deepEqual(await saved("some", ...some), [
      "some@1",
      "2 files",
      size(2),
      "b.txt, docs/c.txt",
    ]);
    const last = await p.out("-i", "a.txt", "before-refactor");
    assert.equal(last.code, 1);
    assert.match(last.stderr, /before-refactor does not exist.*before -i/);
  });

  test("everything after -x is left out, up to the next option", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.log": "x", "b.log": "x", "c.txt": "x" });
    // A shell without quotes turns *.log into the names of the files.
    const { stdout } = await p.out("-x", "a.log", "b.log");
    assert.match(stdout, /^Saved \S+ main@1 .*\n {2}1 new\n/);
    assert.match(stdout, /\n {2}Left out: a\.log, b\.log\n/);
    const named = await p.out("-x", "a.log", "--", "logs");
    assert.match(named.stdout, /^Saved \S+ logs@1 .*\n {2}2 new\n/);
  });

  test("words that cannot be the name of a snapshot are explained", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new", "docs/b.txt": "new" });
    const cases = [
      [["a.txt", "docs"], `${OUT} -i a.txt docs`],
      [["before", "refactor"], "before-refactor"],
      [["undo"], `${IN} undo`],
      [["main@1"], `${OUT} -s main@1`],
    ];
    for (const [args, advice] of cases) {
      const { code, stderr } = await p.out(...args);
      assert.equal(code, 1, args.join(" "));
      assert.ok(stderr.includes(advice), stderr);
    }
    assert.match((await p.back()).stdout, /No snapshots yet/);

    const folder = await p.out("docs");
    assert.match(folder.stdout, /^Saved \S+ docs@1 .*\n {2}1 changed, 1 new\n/);
    assert.ok(folder.stderr.includes(`${OUT} -i docs`), folder.stderr);
    assert.equal((await p.out("other")).stderr, "");
  });

  test("without a branch, the commit gives the name", async (t) => {
    const p = await project(t);
    await git(p.cwd, "checkout", "-q", "--detach");
    write(p.cwd, { "a.txt": "new" });
    const head = await git(p.cwd, "rev-parse", "HEAD");
    assert.equal(await p.save(), `commit-${head.slice(0, 7)}@1`);
  });

  test("outside git, the folder gives the name", async (t) => {
    const cwd = path.join(tempDir(t), "my notes");
    const home = path.join(tempDir(t), "home");
    write(cwd, { "a.txt": "1" });
    const refused = await run("out", [], { cwd, home });
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(`${OUT} -i .`), refused.stderr);
    const first = await run("out", ["-i", "."], { cwd, home });
    assert.match(first.stdout, /Saved \S+ my-notes@1 .*\n {2}1 new\n/);
    write(cwd, { "a.txt": "2" });
    const second = await run("out", ["-i", "."], { cwd, home });
    assert.match(second.stdout, /Saved \S+ my-notes@2 .*\n {2}1 new\n/);
    const back = await run("in", ["my-notes@1", "-y"], { cwd, home });
    assert.equal(back.code, 0, back.stderr);
    assert.equal(read(cwd, "a.txt"), "1");
  });

  test("a name alone means its newest version", async (t) => {
    const p = await project(t);
    for (const text of ["1", "2", "3"]) {
      write(p.cwd, { "a.txt": text });
      await p.save();
    }
    write(p.cwd, { "a.txt": "x" });
    assert.match((await p.back("main", "-y")).stdout, /Restored \S+ main@3/);
    assert.equal(read(p.cwd, "a.txt"), "3");
    assert.match((await p.back("main@1", "-y")).stdout, /Restored \S+ main@1/);
    assert.equal(read(p.cwd, "a.txt"), "1");
    assert.match(
      (await p.back("-d", "main", "-y")).stdout,
      /Deleted \S+ main@3/,
    );
    assert.match((await p.back("main", "-y")).stdout, /Restored \S+ main@2/);
    for (const wrong of ["main@3", "mai", "main@", "main@x", "main@1@1"]) {
      const { code, stderr } = await p.back(wrong, "-y");
      assert.equal(code, 1, wrong);
      assert.ok(stderr.includes(`"${wrong}"`), stderr);
    }
  });

  test("the same name in another project is not mixed up", async (t) => {
    const p = await project(t);
    const other = await makeRepo(t, { "z.txt": "z" });
    const third = await makeRepo(t, { "y.txt": "y" });
    const elsewhere = tempDir(t);
    write(p.cwd, { "a.txt": "mine" });
    assert.equal(await p.save(), "main@1");
    const only = await p.into(elsewhere, "main", "-y");
    assert.match(only.stdout, /Restored \S+ main@1/, only.stderr);

    write(other, { "z.txt": "other" });
    const saved = await run("out", [], { cwd: other, home: p.home });
    assert.match(saved.stdout, /Saved \S+ main@1 /);
    write(p.cwd, { "a.txt": "x" });
    assert.equal((await p.back("main@1", "-y")).code, 0);
    assert.equal(read(p.cwd, "a.txt"), "mine");

    for (const place of [elsewhere, third]) {
      const { code, stderr } = await p.into(place, "main", "-y");
      assert.equal(code, 1);
      for (const root of [p.cwd, other]) {
        assert.ok(stderr.includes(path.basename(root)), stderr);
      }
      assert.ok(stderr.includes(`${IN} -a`), stderr);
    }
  });

  test("an id finds a snapshot of any project", async (t) => {
    const p = await project(t);
    const other = await makeRepo(t, { "z.txt": "z" });
    write(p.cwd, { "a.txt": "mine" });
    write(other, { "z.txt": "other" });
    await p.save();
    await run("out", [], { cwd: other, home: p.home });

    const { stdout } = await p.back("-a");
    const lines = stdout.trim().split("\n");
    const line = lines.find((text) => text.includes("z.txt"));
    const [, id] = /^(x[0-9a-f]{6}) +main@1 /.exec(line) ?? [];
    assert.ok(id, stdout);
    const restored = await p.back(id, "-y");
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(read(p.cwd, "z.txt"), "other");
    assert.equal((await p.back("-d", id, "-y")).code, 0);
    assert.equal((await p.back("-a")).stdout.trim().split("\n").length, 1);
    assert.match((await p.back(id)).stderr, /There is no snapshot/);
  });

  test("every list and message has the id first", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    const saved = await p.out();
    const [, id] = /^Saved (x[0-9a-f]{6}) main@1 /.exec(saved.stdout) ?? [];
    assert.ok(
      saved.stdout.endsWith(`Restore with: ${IN} ${id}\n`),
      saved.stdout,
    );
    const start = `${id}  main@1 `;
    assert.ok((await p.back()).stdout.startsWith(start));
    assert.ok((await p.back("-a")).stdout.startsWith(start));
    const at = { cwd: p.cwd, home: p.home };
    const picked = await answer("in", [], at);
    assert.ok(picked.asked[0].lines[0].startsWith(start));
    const deleting = await answer("in", ["-d", id], at);
    assert.ok(deleting.text.includes(start), deleting.text);
    const label = `${id} main@1`;
    assert.ok((await p.out()).stdout.startsWith(`No changes since ${label},`));
    write(p.cwd, { "a.txt": "newer" });
    const restored = await p.back(id, "-y");
    assert.ok(restored.stdout.startsWith(`Restored ${label}\n`));
    const deleted = await p.back("-d", id, "-y");
    assert.equal(deleted.stdout, `Deleted ${label}\n`);
  });

  test("an id means its snapshot, even if a branch has the same name", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "first" });
    const [, id] = /^Saved (\S+)/.exec((await p.out()).stdout);
    await git(p.cwd, "checkout", "-q", "-b", id);
    write(p.cwd, { "a.txt": "second" });
    assert.equal(await p.save(), `${id}@1`);
    assert.equal((await p.back(id, "-y")).code, 0);
    assert.equal(read(p.cwd, "a.txt"), "first");
  });

  test("the list shows the files of each snapshot, newest first", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "1" });
    const first = await p.save();
    write(p.cwd, { "b.txt": "1", "c.txt": "1", "d.txt": "1" });
    const second = await p.save();
    const lines = (await p.back()).stdout.trim().split("\n");
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes(second), lines[0]);
    assert.match(lines[0], /4 files.* {2}a\.txt, b\.txt, c\.txt and 1 more$/);
    assert.ok(lines[1].includes(first), lines[1]);
    assert.match(lines[1], /1 file .* {2}a\.txt$/);
  });

  test("the list shows other projects only with --all", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "1" });
    const mine = await p.save();
    const other = await makeRepo(t, { "z.txt": "z" });
    const { stdout } = await p.into(other);
    assert.ok(!stdout.includes(mine));
    assert.match(stdout, /--all|-a/);
    const all = await p.into(other, "-a");
    assert.ok(all.stdout.includes(mine));
    assert.ok(all.stdout.includes(path.basename(p.cwd)));
  });

  test("an empty store says how to start", async (t) => {
    const p = await project(t);
    const { code, stdout } = await p.back();
    assert.equal(code, 0);
    assert.ok(stdout.includes(OUT), stdout);
  });

  test("a script may not replace local edits without -y", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "new" });
    write(copy, { "a.txt": "local edit" });
    const id = await p.save();
    const refused = await p.into(copy, id);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /a\.txt/);
    assert.match(refused.stderr, /-y/);
    assert.equal(read(copy, "a.txt"), "local edit");
    assert.equal((await p.into(copy, id, "-y")).code, 0);
    assert.equal(read(copy, "a.txt"), "new");
    const undone = await p.into(copy, "undo");
    assert.equal(undone.code, 0, undone.stderr);
    assert.equal(read(copy, "a.txt"), "local edit");
  });

  test("undo does not replace later edits without -y, and says that they are lost", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "new" });
    await p.into(copy, await p.save());
    write(copy, { "a.txt": "edited after the restore" });
    const refused = await p.into(copy, "undo");
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /a\.txt/);
    assert.match(refused.stderr, /lost.*-y/s);
    assert.equal(read(copy, "a.txt"), "edited after the restore");
    assert.equal((await p.into(copy, "undo", "-y")).code, 0);
    assert.equal(read(copy, "a.txt"), "one\n");
    assert.match((await p.into(copy, "undo")).stderr, /nothing to undo/);
  });

  test("undo takes back only the restore, and keeps the work from before it", async (t) => {
    const names = ["both.txt", "mine.txt", "staged.txt", "theirs.txt"];
    const files = Object.fromEntries(names.map((name) => [name, "old\n"]));
    const p = await project(t, files);
    const copy = p.copy();
    write(p.cwd, { "both.txt": "x", "theirs.txt": "x", "new.txt": "x" });
    const id = await p.save();

    write(copy, { "both.txt": "old\nmy edit\n", "mine.txt": "my edit\n" });
    write(copy, { "staged.txt": "1\n", "notes.txt": "my new file\n" });
    await git(copy, "add", "staged.txt");
    write(copy, { "staged.txt": "2\n" });
    const state = async () => ({
      status: await git(copy, "status", "--porcelain=v2"),
      changes: await git(copy, "diff"),
      staged: await git(copy, "diff", "--cached"),
      stashes: await git(copy, "stash", "list"),
      notes: read(copy, "notes.txt"),
    });
    const before = await state();
    assert.equal((await p.into(copy, id, "-y")).code, 0);
    assert.equal(read(copy, "both.txt"), "x");
    write(copy, { "later.txt": "after the restore" });
    const undone = await p.into(copy, "undo");
    assert.equal(undone.code, 0, undone.stderr);
    assert.equal(read(copy, "later.txt"), "after the restore");
    fs.rmSync(path.join(copy, "later.txt"));
    assert.deepEqual(await state(), before);
  });

  test("each undo takes back one restore, the last one first", async (t) => {
    const p = await project(t, { "a.txt": "old" });
    const copy = p.copy();
    for (const content of ["1", "2"]) {
      write(p.cwd, { "a.txt": content });
      await p.save();
      assert.equal((await p.into(copy, "main", "-y")).code, 0);
      assert.equal(read(copy, "a.txt"), content);
    }
    for (const content of ["1", "old"]) {
      assert.equal((await p.into(copy, "undo")).code, 0);
      assert.equal(read(copy, "a.txt"), content);
    }
    assert.match((await p.into(copy, "undo")).stderr, /nothing to undo/);
  });

  test("a restore and an undo say what happened to each file", async (t) => {
    const p = await project(t, { "a.js": "1", "b.js": "1", "c.js": "1" });
    const copy = p.copy();
    write(p.cwd, { "a.js": "2", "b.js": "2", ".env": "K=1" });
    fs.rmSync(path.join(p.cwd, "c.js"));
    write(copy, { "b.js": "2" });
    const { stdout } = await p.into(copy, await p.save());
    assert.match(stdout, /1 updated: a\.js\n/);
    assert.match(stdout, /1 added: \.env\n/);
    assert.match(stdout, /1 deleted: c\.js\n/);
    assert.match(stdout, /1 already the same\n/);
    assert.ok(stdout.includes(`${IN} undo`), stdout);
    const undone = await p.into(copy, "undo");
    assert.match(undone.stdout, /1 updated: a\.js\n/);
    assert.match(undone.stdout, /1 added: c\.js\n/);
    assert.match(undone.stdout, /1 deleted: \.env\n/);
  });

  test("undo is complete even if files are excluded now", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "new", ".env": "K=1" });
    const id = await p.save();
    assert.equal((await p.into(copy, id)).code, 0);
    await p.set("exclude", ".env,a.txt");
    assert.equal((await p.into(copy, "undo")).code, 0);
    assert.equal(read(copy, "a.txt"), "one\n");
    assert.equal(exists(copy, ".env"), false);
    const partly = await p.into(copy, "undo", "a.txt");
    assert.equal(partly.code, 1);
    assert.match(partly.stderr, /whole/);
  });

  test("with nothing restored there is nothing to undo", async (t) => {
    const p = await project(t);
    const { code, stderr } = await p.back("undo");
    assert.equal(code, 1);
    assert.match(stderr, /undo/);
  });

  test("restoring what is already there changes nothing", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    const { code, stdout } = await p.back(await p.save());
    assert.equal(code, 0);
    assert.match(stdout, /already/);
  });

  test("a fork is recognized although it has another remote", async (t) => {
    const remote = "https://github.com/org/shop.git";
    const p = await project(t, undefined, { remote });
    const fork = p.copy();
    await git(fork, "remote", "set-url", "origin", "git@work:me/my-shop.git");
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    assert.match((await p.into(fork)).stdout, new RegExp(id));
    const { code, stderr } = await p.into(fork, id);
    assert.equal(code, 0, stderr);
    assert.equal(read(fork, "a.txt"), "new");
  });

  test("another project from the same template is not confused with this one", async (t) => {
    const p = await project(t, undefined, { remote: "https://x.org/a.git" });
    const other = p.copy();
    await git(other, "remote", "set-url", "origin", "https://x.org/b.git");
    write(p.cwd, { "a.txt": "a commit that only one of them has" });
    await git(p.cwd, "commit", "-qam", "second");
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    assert.doesNotMatch((await p.into(other)).stdout, new RegExp(id));
    const { code, stderr } = await p.into(other, id);
    assert.equal(code, 1);
    assert.match(stderr, /from another project: /);
  });

  test("a script restores into another project only with -y, and always into the present folder", async (t) => {
    const p = await project(t);
    const other = await makeRepo(t, { "z.txt": "z" });
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    write(p.cwd, { "a.txt": "one\n" });
    for (const place of [other, tempDir(t)]) {
      const before = fs.readdirSync(place);
      const refused = await p.into(place, id);
      assert.equal(refused.code, 1);
      const [, advice] = refused.stderr.split("1 file: a.txt\n");
      assert.ok(advice.includes(place) && advice.includes("-y"), advice);
      assert.deepEqual(fs.readdirSync(place), before);
      const restored = await p.into(place, id, "-y");
      assert.equal(read(place, "a.txt"), "new", restored.stderr);
      assert.ok(restored.stdout.endsWith(`Undo with: ${IN} undo\n`));
      assert.equal(restored.stderr, "", "its commit is not expected here");
      assert.equal((await p.into(place, "undo")).code, 0);
      assert.deepEqual(fs.readdirSync(place), before);
    }
    assert.equal(read(p.cwd, "a.txt"), "one\n");
  });

  test("only the named files are restored", async (t) => {
    const p = await project(t, { "src/a.js": "1", "src/b.js": "1" });
    const copy = p.copy();
    write(p.cwd, { "src/a.js": "2", "src/b.js": "2" });
    const id = await p.save();
    const inside = path.join(copy, "src");
    assert.equal((await p.into(inside, id, "b.js")).code, 0);
    assert.deepEqual(
      [read(copy, "src/a.js"), read(copy, "src/b.js")],
      ["1", "2"],
    );
  });

  test("a snapshot built on a commit this copy does not have gives a warning", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "committed only here" });
    await git(p.cwd, "commit", "-qam", "not pushed");
    write(p.cwd, { "b.txt": "x" });
    const id = await p.save();
    const head = (await git(p.cwd, "rev-parse", "HEAD")).slice(0, 7);
    const { stderr } = await p.into(copy, id);
    assert.match(stderr, new RegExp(`^Warning: .*commit ${head}`));
    fs.rmSync(path.join(p.cwd, "b.txt"));
    assert.equal((await p.back(id)).stderr, "");
  });

  test("files can be excluded once, for a project, or always", async (t) => {
    const files = { ".gitignore": ".env\n", "a.txt": "1" };
    const listed = async (p, ...args) => (await p.out(...args)).stdout;
    const once = await project(t, files);
    write(once.cwd, { ".env": "K=1", "a.txt": "2" });
    assert.doesNotMatch(await listed(once, "-x", ".env"), /1 ignored/);
    assert.match(await listed(once), /1 ignored/);

    const shared = await project(t, {
      ...files,
      ".trosip.json": '{ "exclude": [".env"] }',
    });
    write(shared.cwd, { ".env": "K=1", "a.txt": "2" });
    assert.doesNotMatch(await listed(shared), /1 ignored/);

    for (const list of [".env,a.txt", ".env a.txt"]) {
      write(once.cwd, { "b.txt": list });
      const output = await listed(once, "-x", list);
      assert.match(output, /\n {2}1 new\n/, output);
      assert.doesNotMatch(output, /ignored/);
    }

    const always = await project(t, files);
    write(always.cwd, { ".env": "K=1", "a.txt": "2" });
    assert.equal((await always.set("exclude", ".env")).code, 0);
    assert.doesNotMatch(await listed(always), /1 ignored/);
  });

  test("a pattern that leaves nothing out is mentioned", async (t) => {
    const p = await project(t, { ".gitignore": ".env\n", "a.txt": "1" });
    write(p.cwd, { ".env": "K=1", "a.txt": "2" });
    const typo = await p.out("-x", ".evn", "-x", "a.txt");
    assert.match(typo.stderr, /^Warning: No file matches: -x \.evn\n$/);
    assert.equal((await p.out("-x", ".env")).stderr, "");
  });

  test("excluded files are not restored either", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { ".env": "K=1", "a.txt": "2" });
    const id = await p.save();
    const { code, stdout } = await p.into(copy, id, "-x", ".env");
    assert.equal(code, 0);
    assert.match(stdout, /\.env/);
    assert.equal(exists(copy, ".env"), false);
    assert.equal(read(copy, "a.txt"), "2");
  });

  test("delete needs a name and a confirmation", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "1" });
    const first = await p.save();
    write(p.cwd, { "a.txt": "2" });
    const second = await p.save();
    assert.equal((await p.back("-d")).code, 1);
    assert.equal((await p.back("-d", first)).code, 1);
    assert.equal((await p.back("-d", "nothing", "-y")).code, 1);
    assert.equal((await p.back("-d", first, "nothing", "-y")).code, 1);
    assert.match((await p.back()).stdout, new RegExp(first));
    assert.equal((await p.back("-d", first, "-y")).code, 0);
    const { stdout } = await p.back();
    assert.doesNotMatch(stdout, new RegExp(first));
    assert.match(stdout, new RegExp(second));
  });

  test("nobody is told to delete a snapshot that another program holds", async (t) => {
    if (isRoot) return t.skip("root can read every file");
    const p = await project(t);
    write(p.cwd, { "a.txt": "1" });
    const id = await p.save();
    const file = snapshotFiles(path.join(p.home, "store"))[0];
    const release = holdFile(file);
    try {
      const { code, stderr } = await p.back();
      assert.equal(code, 1);
      assert.ok(stderr.includes(file), stderr);
      assert.doesNotMatch(stderr, /damaged|-d/);
    } finally {
      release();
    }
    assert.equal((await p.back(id)).code, 0);
  });

  test("a damaged snapshot can be deleted", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "1" });
    const good = await p.save();
    const store = path.join(p.home, "store");
    const [intact] = snapshotFiles(store);
    write(p.cwd, { "a.txt": "2" });
    await p.save();
    const file = snapshotFiles(store).find((name) => name !== intact);
    const bad = path.basename(file);
    fs.writeFileSync(file, "damaged");
    const list = await p.back();
    assert.match(list.stdout, new RegExp(good));
    assert.match(list.stderr, new RegExp(`damaged.*-d ${bad}`, "s"));
    assert.equal((await p.back("-d", bad)).code, 1);
    assert.equal((await p.back("-d", bad, "-y")).code, 0);
    const after = await p.back();
    assert.equal(after.stderr, "");
    assert.match(after.stdout, new RegExp(good));
  });

  test("an unknown name is reported", async (t) => {
    const p = await project(t);
    const { code, stderr } = await p.back("nothing");
    assert.equal(code, 1);
    assert.match(stderr, /"nothing"/);
    assert.equal((await p.back("../../config")).code, 1);
  });

  test("snapshots can go to another folder, and earlier ones stay where they are", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    const place = path.join(tempDir(t), "my snapshots");
    const moved = await p.set("store", place);
    assert.equal(moved.code, 0, moved.stderr);
    const before = path.join(p.home, "store");
    assert.ok(moved.stdout.includes(`stay in ${before}`), moved.stdout);
    write(p.cwd, { "a.txt": "newest" });
    assert.equal(await p.save("next"), "next@1");
    assert.equal(snapshotFiles(place).length, 1);
    assert.equal((await p.back(id)).code, 1);

    // It also works when the present store is on a drive that is gone.
    fs.rmSync(place, { recursive: true });
    assert.equal((await p.set("store", "default")).code, 0);
    assert.equal((await p.back(id, "-y")).code, 0);
    assert.equal(read(p.cwd, "a.txt"), "new");
  });

  test("a new store does not mention earlier snapshots if there are none", async (t) => {
    const p = await project(t);
    const { code, stdout } = await p.set("store", tempDir(t));
    assert.equal(code, 0);
    assert.doesNotMatch(stdout, /Earlier/);
  });

  test("a home folder with a relative path works and is not saved", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "x" });
    const at = { cwd: p.cwd, home: "data" };
    const { stdout, stderr } = await run("out", [], at);
    assert.match(stdout, ONE_CHANGED, stderr);
    assert.match(
      (await run("out", [], at)).stdout,
      /No changes since \S+ main@1/,
    );
  });

  test("a folder that was named is not reported as skipped", async (t) => {
    const p = await project(t, { ".gitignore": "certs/\nlogs/\n" });
    write(p.cwd, { "certs/dev.pem": "x", "logs/a.log": "x", "b.txt": "x" });
    const { stdout } = await p.out("-i", ".", "certs");
    assert.match(stdout, / {2}1 new\n {2}1 ignored by git: certs\/dev\.pem\n/);
    assert.match(stdout, / {2}Skipped folders: logs\n.* include "logs"\n/);
  });

  test("the command that is suggested for a skipped folder works", async (t) => {
    const p = await project(t, { ".gitignore": "my certs/\n", "a.txt": "1" });
    write(p.cwd, { "a.txt": "2", "my certs/x.pem": "x" });
    const { stdout } = await p.out();
    const [, folder] = new RegExp(`${CONFIG} include "(.+)"`).exec(stdout);
    assert.equal((await p.set("include", folder)).code, 0);
    assert.match((await p.out()).stdout, / {2}1 changed\n {2}1 ignored/);
  });

  test("a store on a drive that is not connected is reported, not created", async (t) => {
    const p = await project(t);
    const place = path.join(tempDir(t), "drive");
    await p.set("store", place);
    fs.rmSync(place, { recursive: true });
    write(p.cwd, { "a.txt": "new" });
    const { code, stderr } = await p.out();
    assert.equal(code, 1);
    assert.ok(stderr.includes(place), stderr);
    assert.ok(stderr.includes(`${CONFIG} store`), stderr);
    assert.equal(fs.existsSync(place), false);
  });

  test("settings are shown, changed and reset", async (t) => {
    const p = await project(t);
    const saved = () => JSON.parse(read(p.home, "config.json"));
    const shown = await p.set();
    assert.equal(shown.code, 0);
    assert.ok(shown.stdout.includes(path.join(p.home, "config.json")));
    assert.ok(shown.stdout.includes(path.join(p.home, "store")));
    assert.match(shown.stdout, /remote +none\n.*exclude +nothing\n/s);
    assert.match(shown.stdout, /relay +on\n/);
    assert.equal(exists(p.home, "config.json"), false);
    // PowerShell passes a,b as "a b" to a script and as two arguments to a
    // program, so all forms must work.
    for (const list of [[".env,*.pem"], [".env *.pem"], [".env", "*.pem"]]) {
      await p.set("exclude", ...list);
      assert.deepEqual(saved(), { exclude: [".env", "*.pem"] });
      const reset = await p.set("exclude", "default");
      assert.equal(reset.stdout, "exclude  nothing\n");
      assert.deepEqual(saved(), {});
    }
    assert.equal((await p.set("relay", "off")).stdout, "relay  off\n");
    assert.equal((await p.set("relay")).stdout, "relay  off\n");
    assert.deepEqual(saved(), { relay: "off" });
  });

  test("exclude and include add to their lists", async (t) => {
    const p = await project(t);
    await p.set("exclude", ".env");
    const added = await p.set("exclude", "*.pem", ".env");
    assert.equal(added.stdout, "exclude  .env, *.pem\n");
    await p.set("include", "certs");
    const { stdout } = await p.set();
    assert.match(stdout, /exclude +\.env, \*\.pem\n +include +certs\n/);
  });

  test("the store gets a folder of its own", async (t) => {
    const p = await project(t);
    for (const place of [".", p.cwd]) {
      const { code, stderr } = await p.set("store", place);
      assert.equal(code, 1);
      assert.match(stderr, /has other files in it: .*a\.txt/);
      assert.ok(stderr.includes(path.join(p.cwd, PACKAGE)), stderr);
    }
    assert.equal(exists(p.cwd, "format"), false);
    const empty = tempDir(t);
    for (const time of ["first", "second"]) {
      const { code, stderr } = await p.set("store", empty);
      assert.equal(code, 0, `${time}: ${stderr}`);
      await p.set("store", "default");
    }
  });

  test("a setting that does not exist or has a bad value is refused", async (t) => {
    const p = await project(t);
    const refused = [
      [["stroe", "x"], /"stroe" is not a setting.*store, remote, exclude/s],
      [["undo"], /"undo" is not a setting/],
      [["relay", "nonsense"], /"relay" must be .*on.*off/],
      [["relay", "on", "off"], /one value/],
      [["store", "my", "snapshots"], /one value.*quotes/],
      [["store", "mongodb://127.0.0.1:9/x"], /a folder.*trosip remote "mongo/],
      [["store", ""], /"store" must be/],
      [["remote", "backup"], /"remote" must be a mongodb:/],
      [["remote", "redis://localhost/x"], /redis/],
      [["remote", "on", "off"], /one value/],
      [["sync", "off"], /trosip remote off/],
    ];
    for (const [args, reason] of refused) {
      const { code, stderr } = await p.set(...args);
      assert.equal(code, 1, args.join(" "));
      assert.match(stderr, reason);
    }
    assert.equal(exists(p.home, "config.json"), false);
  });

  test("without a database there is nothing to sync", async (t) => {
    const p = await project(t);
    for (const args of [["sync"], ["remote", "on"], ["store", "off"]]) {
      const { code, stderr } = await p.set(...args);
      assert.equal(code, 1, args.join(" "));
      assert.match(stderr, /trosip remote "mongodb:/);
    }
    assert.equal(exists(p.home, "config.json"), false);
    const { stdout } = await p.set("remote", "off");
    assert.match(stdout, /^store +.*store\nremote +none\n$/);
  });

  test("help names all commands, and unknown options point to it", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    for (const command of [p.out, p.back, p.set]) {
      const { code, stdout } = await command("--help");
      assert.equal(code, 0);
      for (const name of [OUT, IN, CONFIG]) {
        assert.match(stdout, new RegExp(`\\b${name}\\b`));
      }
      assert.equal((await command("-h")).stdout, stdout);
      assert.equal((await command("help")).stdout, stdout);
      for (const option of ["--nope", "--config", "-m", "-n", "-o"]) {
        const wrong = await command(option, "x");
        assert.equal(wrong.code, 1);
        assert.match(
          wrong.stderr,
          new RegExp(`^Error: Unknown option '${option}'`),
        );
        assert.match(wrong.stderr, /See \w+ -h\n$/);
      }
      assert.match((await command("-v")).stdout, /^\d+\.\d+\.\d+\n$/);
    }
    assert.match((await p.back()).stdout, /No snapshots yet/);
  });

  test("an old Node.js gets a clear message", async (t) => {
    const p = await project(t);
    // The same as in a version that does not have this function yet.
    const old =
      'data:text/javascript,import zlib from "node:zlib"; delete zlib.zstdCompressSync;';
    const args = ["--import", old, path.join("bin", "out.js")];
    const result = spawnSync(process.execPath, args, {
      cwd: path.dirname(import.meta.dirname),
      env: { ...process.env, [HOME_VAR]: p.home },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Node\.js 22\.15.*is needed/);
    assert.equal(exists(p.home, "."), false);
  });

  test("on a terminal, colors show what matters", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    const at = { cwd: p.cwd, home: p.home };
    const colors = { FORCE_COLOR: "1" };
    const { stdout } = await run("out", [], { ...at, env: colors });
    const id = String.raw`\x1b\[36mx[0-9a-f]{6}\x1b\[39m`;
    const first = String.raw`^\x1b\[32mSaved\x1b\[39m \x1b\[1m${id} main@1\x1b\[22m`;
    assert.match(stdout, new RegExp(first));
    const last = String.raw`Restore with: \x1b\[1m${IN} ${id}\x1b\[22m\n$`;
    assert.match(stdout, new RegExp(last));
    const wrong = await run("in", ["nothing"], { ...at, env: colors });
    assert.match(
      wrong.stderr,
      /^\x1b\[1m\x1b\[31mError:\S+ There is no snapshot/,
    );
    const pipe = await run("in", [], at);
    assert.match(pipe.stdout, /^x[0-9a-f]{6} {2}main@1 /);
  });

  test("a git.exe in the project is not run", async (t) => {
    if (process.platform !== "win32") return t.skip("only Windows runs it");
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    fs.copyFileSync(process.execPath, path.join(p.cwd, "git.exe"));
    const { stdout, stderr } = await run("out", ["-x", "git.exe"], {
      cwd: p.cwd,
      home: p.home,
      env: { NoDefaultCurrentDirectoryInExePath: undefined },
    });
    assert.match(stdout, /^Saved /, stderr);
  });

  test("the commands can be renamed in package.json alone", async (t) => {
    const p = await project(t);
    const root = path.dirname(import.meta.dirname);
    const renamed = path.join(tempDir(t), "renamed");
    for (const part of ["bin", "src"]) {
      fs.cpSync(path.join(root, part), path.join(renamed, part), {
        recursive: true,
      });
    }
    const pkg = JSON.parse(read(root, "package.json"));
    pkg.name = "another-name";
    pkg.bin = {
      sendup: "bin/out.js",
      pulldown: "bin/in.js",
      setup: "bin/config.js",
    };
    write(renamed, { "package.json": JSON.stringify(pkg) });
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    const env = { cwd: p.cwd, home: p.home, root: renamed };

    // This copy has no node_modules, as on a system without iroh.
    const shared = await run("out", ["-s"], env);
    assert.equal(shared.code, 1);
    assert.match(shared.stderr, /^Error: Sharing does not work on this system/);

    write(p.cwd, { "a.txt": "newer" });
    const saved = await run("out", [], env);
    assert.match(saved.stdout, /: pulldown x/);
    const old = await run("in", [id, "-y"], env);
    assert.equal(old.code, 0, old.stderr);
    assert.equal(read(p.cwd, "a.txt"), "new");
    for (const side of ["out", "in", "config"]) {
      const { stdout } = await run(side, ["-h"], env);
      for (const name of Object.keys(pkg.bin)) {
        assert.ok(stdout.includes(name), stdout);
      }
      const present = new RegExp(`(^|[\\s(])(${OUT}|${IN}|${CONFIG})\\b`);
      assert.doesNotMatch(stdout, present);
    }
  });
});

describe("questions", parallel, () => {
  test("replacing local edits is asked, and the default is no", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "new" });
    write(copy, { "a.txt": "local edit" });
    const id = await p.save();
    const at = { cwd: copy, home: p.home };
    const declined = await answer("in", [id], at);
    assert.equal(declined.code, 1);
    assert.equal(declined.asked.length, 1);
    assert.equal(declined.asked[0].byDefault, false);
    assert.equal(read(copy, "a.txt"), "local edit");
    const accepted = await answer("in", [id], { ...at, ask: [true] });
    assert.equal(accepted.code, 0);
    assert.equal(read(copy, "a.txt"), "new");
  });

  test("inside the project nothing is asked", async (t) => {
    const p = await project(t);
    const copy = p.copy();
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    const { code, asked } = await answer("in", [id], {
      cwd: copy,
      home: p.home,
    });
    assert.deepEqual([code, asked.length], [0, 0]);
    assert.equal(read(copy, "a.txt"), "new");
  });

  /** Saves a change of one project, which is then undone. */
  async function saved(t) {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    await p.save();
    const [id] = /x[0-9a-f]{6}/.exec((await p.back()).stdout);
    write(p.cwd, { "a.txt": "one\n" });
    return { p, id };
  }

  test("in another project, a snapshot can go here or where it was saved", async (t) => {
    const { p, id } = await saved(t);
    const other = await makeRepo(t, { "z.txt": "z" });
    const at = { cwd: other, home: p.home };
    const here = await answer("in", [id], { ...at, pick: [enter(0)] });
    assert.equal(here.code, 0, here.text);
    assert.ok(here.text.startsWith(`${id} main@1 is from another project: `));
    assert.match(here.text, /1 file: a\.txt/);
    // The names come first, because a long path is cut at its end.
    const nameOf = (place) => path.basename(place);
    assert.deepEqual(here.asked[0].lines, [
      `${nameOf(other)} (here)                ${other}`,
      `${nameOf(p.cwd)} (where it was saved)  ${p.cwd}`,
    ]);
    assert.equal(here.asked.length, 1);
    assert.equal(read(other, "a.txt"), "new");
    assert.equal(read(p.cwd, "a.txt"), "one\n");

    const there = await answer("in", [id], { ...at, pick: [enter(1)] });
    assert.equal(read(p.cwd, "a.txt"), "new");
    assert.ok(there.text.includes(`main@1 in ${p.cwd}\n`), there.text);
    assert.ok(there.text.endsWith(`${IN} undo (in ${p.cwd})`), there.text);
    const neither = await answer("in", [id], at);
    assert.equal(neither.code, 1);
    assert.match(neither.text, /Nothing was changed/);
  });

  test("files of another project replace others only after a yes", async (t) => {
    const { p, id } = await saved(t);
    const other = await makeRepo(t, { "a.txt": "another file" });
    const at = { cwd: other, home: p.home, pick: [enter(0)] };
    const declined = await answer("in", [id], at);
    assert.equal(declined.code, 1);
    assert.match(declined.text, /would be replaced:\n {2}a\.txt/);
    assert.equal(read(other, "a.txt"), "another file");
    const pick = [enter(0)];
    assert.equal(
      (await answer("in", [id], { ...at, pick, ask: [true] })).code,
      0,
    );
    assert.equal(read(other, "a.txt"), "new");
    assert.equal((await p.into(other, "undo")).code, 0);
    assert.equal(read(other, "a.txt"), "another file");
  });

  test("outside every project, the folder where it was saved comes first", async (t) => {
    const { p, id } = await saved(t);
    const elsewhere = tempDir(t);
    const at = { cwd: elsewhere, home: p.home };
    const { asked } = await answer("in", [id], { ...at, pick: [enter(0)] });
    assert.match(asked[0].lines[0], /^\S+ \(where it was saved\)/);
    assert.equal(read(p.cwd, "a.txt"), "new");
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    await answer("in", [id], { ...at, pick: [enter(1)] });
    assert.equal(read(elsewhere, "a.txt"), "new");
  });

  test("on another computer, only the present folder is offered", async (t) => {
    const { p, id } = await saved(t);
    const other = await makeRepo(t, { "z.txt": "z" });
    const elsewhere = tempDir(t);
    fs.renameSync(p.cwd, path.join(tempDir(t), "moved"));
    for (const isTaken of [false, true]) {
      // The same path can lead to something else there.
      if (isTaken) fs.cpSync(other, p.cwd, { recursive: true });
      const at = { cwd: elsewhere, home: p.home };
      const plain = await answer("in", [id], at);
      assert.equal(plain.asked[0].byDefault, true);
      assert.ok(plain.asked[0].question.includes(elsewhere));
      assert.equal(read(elsewhere, "a.txt"), "new");
      fs.rmSync(path.join(elsewhere, "a.txt"));
      const wrong = await answer("in", [id], { cwd: other, home: p.home });
      assert.equal(wrong.asked[0].byDefault, false, "another git project");
      assert.equal(wrong.code, 1);
      assert.equal(exists(other, "a.txt"), false);
    }
  });

  test("restoring into the home folder of the user is not the default", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "new" });
    const id = await p.save();
    fs.renameSync(p.cwd, path.join(tempDir(t), "moved"));
    const user = tempDir(t);
    const name = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const before = process.env[name];
    process.env[name] = path.join(tempDir(t), "link");
    fs.symlinkSync(user, process.env[name], "junction");
    t.after(() => {
      process.env[name] = before;
    });
    const { code, asked } = await answer("in", [id], {
      cwd: user,
      home: p.home,
    });
    assert.equal(asked[0].byDefault, false);
    assert.equal(code, 1);
    assert.deepEqual(fs.readdirSync(user), []);
  });

  test("the bare command lets you pick a snapshot to restore", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "first" });
    const first = await p.save();
    write(p.cwd, { "a.txt": "second" });
    await p.save();
    const at = { cwd: p.cwd, home: p.home };
    const canceled = await answer("in", [], at);
    assert.equal(canceled.code, 0);
    assert.equal(read(p.cwd, "a.txt"), "second");
    const restoring = { ...at, pick: [enter(1)] };
    const { code, asked } = await answer("in", ["-y"], restoring);
    assert.equal(code, 0);
    assert.ok(asked[0].lines[1].includes(first));
    assert.equal(read(p.cwd, "a.txt"), "first");
  });

  test("delete asks with default no, and lets you pick without a name", async (t) => {
    const p = await project(t);
    write(p.cwd, { "a.txt": "x" });
    const id = await p.save();
    const at = { cwd: p.cwd, home: p.home };
    const declined = await answer("in", ["-d", id], at);
    assert.equal(declined.asked[0].byDefault, false);
    assert.match((await p.back()).stdout, new RegExp(id));
    const picked = await answer("in", ["-d"], {
      ...at,
      pick: [enter(0)],
      ask: [true],
    });
    assert.equal(picked.code, 0);
    assert.doesNotMatch((await p.back()).stdout, new RegExp(id));
  });

  test("tro copies the id, also if nothing changed since", async (t) => {
    const p = await project(t);
    const at = { cwd: p.cwd, home: p.home };
    assert.deepEqual((await answer("out", [], at)).copied, []);
    write(p.cwd, { "a.txt": "new" });
    const first = await answer("out", [], at);
    const [, id] = /Saved (\S+) /.exec(first.text);
    assert.deepEqual(first.copied, [id]);
    assert.ok(first.text.endsWith(`ID copied. Restore with: ${IN} ${id}`));
    assert.deepEqual((await answer("out", [], at)).copied, [id]);
  });

  test("Space in the list copies the id and does nothing else", async (t) => {
    const { p, id } = await saved(t);
    const at = { cwd: p.cwd, home: p.home };
    for (const args of [[], ["-d"]]) {
      const pick = [{ index: 0, key: "space" }];
      const { code, asked, copied, text } = await answer("in", args, {
        ...at,
        pick,
      });
      assert.equal(code, 0);
      assert.equal(asked.length, 1);
      assert.ok(asked[0].keys.space);
      assert.deepEqual(copied, [id]);
      assert.equal(text, `Copied ${id}`);
    }
    assert.equal(read(p.cwd, "a.txt"), "one\n");
    assert.match((await p.back()).stdout, new RegExp(id));
  });
});
