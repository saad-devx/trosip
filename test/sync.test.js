import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { findSnapshot } from "../src/git.js";
import { fail, IN, OUT } from "../src/helpers.js";
import { openStorage } from "../src/storage.js";
import { syncWith } from "../src/sync.js";
import { openVault } from "../src/vault.js";
import { makeVault, tempDir } from "./helpers.js";

let seconds = 0;
const offline = () => fail("no network");

/** A folder in the place of a database. A test can change its functions. */
async function makeDatabase(t) {
  const home = tempDir(t);
  const storage = await openStorage(path.join(home, "database"));
  const open = () => openVault({ home, storage });
  const snapshots = async () => (await (await open()).list()).snapshots;
  return { storage, open, snapshots, objects: () => storage.list("objects") };
}

/** One of the computers that sync with it. */
async function makeComputer(t, database) {
  const vault = await makeVault(t);
  const said = [];
  const shown = [];
  const log = (text) => said.push(text);
  const ui = {
    say: log,
    warn: log,
    gap: () => {},
    progress: (text) => shown.push(text),
  };
  const command = (options) =>
    syncWith({ open: database.open, local: vault, ui, ...options });
  return {
    vault,
    said,
    shown,
    command,

    async sync(options) {
      const { pull, push } = command(options);
      await pull();
      await push();
    },

    /** Saves a snapshot with one file for each of the contents. */
    async save(contents, extra) {
      const files = [];
      for (const [index, content] of [contents].flat().entries()) {
        const stored = await vault.putFile([Buffer.from(content)]);
        files.push({ path: `${index}.txt`, ...stored });
      }
      const time = new Date(Date.UTC(2026, 0, 1, 0, 0, ++seconds));
      const project = { name: "demo", ids: ["example.org/demo"] };
      const snapshot = { name: "main", project, files, ...extra };
      return vault.save({ time: time.toISOString(), ...snapshot });
    },

    async delete(snapshot) {
      await command().bury([snapshot]);
      await vault.remove([]);
    },

    ids: async () => (await vault.list()).snapshots.map(({ key }) => key),

    async read({ files }) {
      const parts = [];
      for (const file of files) {
        for await (const part of vault.readFile(file)) parts.push(part);
      }
      return Buffer.concat(parts).toString();
    },
  };
}

async function setup(t) {
  const database = await makeDatabase(t);
  const one = await makeComputer(t, database);
  const two = await makeComputer(t, database);
  return { database, one, two };
}

test("a snapshot has the same id and version on every computer", async (t) => {
  const { database, one, two } = await setup(t);
  const saved = await one.save("hello");
  await one.sync();
  assert.deepEqual(await database.snapshots(), [saved]);
  assert.deepEqual(one.said, ["Uploaded to DB"]);
  assert.equal(await one.read(saved), "hello", "it is still here too");
  await two.sync();
  const [{ key, version }] = (await two.vault.list()).snapshots;
  assert.deepEqual([key, version], [saved.key, 1]);
  assert.equal((await two.save("more")).version, 2);

  await one.sync();
  assert.equal(one.said.length, 1, "with nothing to upload it says nothing");
});

test("everything that is already here is uploaded", async (t) => {
  const { database, one } = await setup(t);
  const saved = [];
  for (const content of ["a", "b", "c"]) saved.push(await one.save(content));
  await one.sync();
  const line = `Uploading ${saved[1].key} (2 of 3): 100% of 1 B. Press Ctrl+C`;
  assert.ok(
    one.shown.some((text) => text?.startsWith(line)),
    one.shown,
  );
  assert.equal((await database.snapshots()).length, 3);
  assert.deepEqual(one.said, ["Uploaded 3 snapshots to DB"]);
});

test("content from another computer comes when it is needed, and stays", async (t) => {
  const { one, two } = await setup(t);
  await one.save(["hello ", "world"]);
  await one.sync();
  await two.sync();
  const [snapshot] = (await two.vault.list()).snapshots;
  assert.equal(await two.command().isHere(snapshot), false);
  await assert.rejects(two.read(snapshot), /missing/);
  await assert.rejects(
    two.command({ open: offline }).fetch(snapshot),
    /only in the DB.*no network/,
  );
  await two.command().fetch(snapshot);
  await two.command({ open: offline }).fetch(snapshot);
  assert.equal(await two.read(snapshot), "hello world");
});

test("without the database nothing is lost, and the next sync does it", async (t) => {
  const { database, one } = await setup(t);
  const saved = await one.save("hello");
  let attempts = 0;
  const open = () => {
    attempts++;
    offline();
  };
  const { pull, push } = one.command({ open });
  await pull();
  await pull();
  await push();
  assert.equal(attempts, 1, "a command waits only once");
  assert.deepEqual(one.said, [
    `Not synced. no network\nThe next ${OUT} or ${IN} tries again.`,
  ]);
  await assert.rejects(
    one.sync({ open, isStrict: true }),
    /^Error: no network/,
  );
  assert.deepEqual(await one.ids(), [saved.key]);
  await one.sync();
  assert.deepEqual(await database.snapshots(), [saved]);
});

test("an error in the program is not taken for a missing network", async (t) => {
  const { one } = await setup(t);
  const open = () => null.nothing;
  await assert.rejects(one.sync({ open }), TypeError);
});

test("an interrupted upload goes on where it stopped, the newest first", async (t) => {
  const { database, one, two } = await setup(t);
  await one.save(["1", "2", "3", "4"]);
  const newest = await one.save("5");
  const { put } = database.storage;
  let written = 0;
  const count = (limit) => (name, bytes) => {
    if (!name.startsWith("objects/")) return put(name, bytes);
    if (++written > limit) offline();
    return put(name, bytes);
  };
  await (await database.open()).list(); // this creates the database
  database.storage.put = count(3);
  await one.sync();
  assert.match(one.said.join(), /^Not synced\. no network/);
  assert.deepEqual(await database.snapshots(), [newest]);
  assert.equal((await database.objects()).length, 3);
  await two.sync();
  assert.deepEqual(await two.ids(), [newest.key], "no incomplete snapshot");

  written = 0;
  database.storage.put = count(Infinity);
  await one.sync();
  assert.equal(written, 2);
  assert.equal((await database.snapshots()).length, 2);
});

test("what is deleted on one computer is deleted everywhere", async (t) => {
  const { database, one, two } = await setup(t);
  const kept = await one.save("kept");
  const gone = await one.save("gone");
  await one.sync();
  await two.sync();
  await two.command().fetch(gone);
  await one.delete(gone);
  await one.sync();
  assert.deepEqual(await database.snapshots(), [kept]);
  assert.equal((await database.objects()).length, 1);
  await two.sync();
  await two.sync();
  await one.sync();
  assert.deepEqual(await database.snapshots(), [kept], "nobody brings it back");
  for (const computer of [one, two]) {
    assert.deepEqual(await computer.ids(), [kept.key]);
    assert.deepEqual((await computer.vault.list()).deleted, []);
  }
  await assert.rejects(two.read(gone), /missing/);
});

test("a deletion without the database is carried out later", async (t) => {
  const { database, one, two } = await setup(t);
  const gone = await one.save("gone");
  await one.sync();
  await two.sync();
  await one.delete(gone);
  await one.sync({ open: offline });
  await two.sync();
  assert.deepEqual([await one.ids(), await two.ids()], [[], [gone.key]]);
  await one.sync();
  await two.sync();
  assert.deepEqual([await one.ids(), await two.ids()], [[], []]);
  assert.deepEqual(await database.snapshots(), []);
});

test("a snapshot that was never uploaded is deleted without a trace", async (t) => {
  const { database, one } = await setup(t);
  await one.delete(await one.save("gone"));
  await one.sync();
  assert.deepEqual(await database.storage.list("snapshots"), []);
  assert.deepEqual((await one.vault.list()).deleted, []);
});

test("if two computers chose the same id, the second snapshot gets another", async (t) => {
  const { database, one, two } = await setup(t);
  const first = await one.save("from one");
  const { key } = first;
  await two.save("from two", { key, version: 1 });
  await one.sync();
  await two.sync();
  const [second] = await database.snapshots();
  assert.notEqual(second.key, key);
  assert.ok(two.said[0].startsWith(`${key} is now ${second.key}`), two.said[0]);
  await one.sync();
  for (const computer of [one, two]) {
    assert.deepEqual(await computer.ids(), [second.key, key]);
    await computer.command().fetch(first);
    await computer.command().fetch(second);
    assert.equal(await computer.read(first), "from one");
    assert.equal(await computer.read(second), "from two");
  }
});

test("the id of a deleted snapshot does not delete another one", async (t) => {
  const { database, one, two } = await setup(t);
  const gone = await one.save("gone");
  await one.sync();
  await one.delete(gone);
  await one.sync();
  await two.save("new", { key: gone.key, version: 1 });
  await two.sync();
  const [saved, ...others] = await database.snapshots();
  assert.deepEqual([others, await two.ids()], [[], [saved.key]]);
  assert.notEqual(saved.key, gone.key);
  assert.equal(await two.read(saved), "new");
});

test("a database that lost its content gets back what is still somewhere", async (t) => {
  const { database, one, two } = await setup(t);
  const { storage } = database;
  const saved = await one.save("hello");
  await one.sync();
  await two.sync();
  for (const folder of ["objects", "snapshots"]) {
    await storage.remove(await storage.list(folder));
  }
  await two.sync(); // it has only the description
  assert.deepEqual(await two.ids(), []);
  await one.sync();
  await two.sync();
  assert.deepEqual(await two.ids(), [saved.key]);
  assert.deepEqual(await database.snapshots(), [saved]);
});

test("another database gets what is here, and not what only the first one has", async (t) => {
  const { one, two } = await setup(t);
  const [mine, needed] = [await one.save("mine"), await two.save("needed")];
  await two.save("only a description here");
  await two.sync();
  await one.sync();
  await one.command().fetch(needed);
  const { open, snapshots } = await makeDatabase(t);
  await one.sync({ open });
  const ids = (await snapshots()).map(({ key }) => key);
  assert.deepEqual(ids.sort(), [mine.key, needed.key].sort());
  assert.deepEqual((await one.ids()).sort(), ids);
});

test("content that another computer deletes meanwhile is uploaded again", async (t) => {
  const { database, one } = await setup(t);
  const { storage } = database;
  const saved = await one.save("hello");
  const { pull, push } = one.command();
  await pull();
  const { lock } = storage;
  storage.lock = async () => {
    storage.lock = lock;
    await storage.remove(await storage.list("objects"));
    return lock();
  };
  await push();
  assert.deepEqual(await database.snapshots(), [saved]);
  assert.equal((await database.objects()).length, 1);
});

test("a name means what was saved last, whatever versions the others have", async (t) => {
  const { one, two } = await setup(t);
  await one.save("first");
  await one.save("second");
  const last = await two.save("last");
  await two.sync();
  await one.sync();
  const { snapshots } = await one.vault.list();
  const versions = snapshots.map(({ version }) => version);
  assert.deepEqual(versions, [1, 2, 1]);
  for (const text of ["main", "main@1"]) {
    const found = await findSnapshot(text, snapshots, tempDir(t));
    assert.equal(found.key, last.key, text);
  }
});

test("with the store off, content is here only until it is uploaded", async (t) => {
  const { database, one } = await setup(t);
  const saved = await one.save("hello");
  const isRemoteOnly = true;
  await one.sync({ isRemoteOnly });
  assert.deepEqual(await database.snapshots(), [saved]);
  assert.deepEqual(await one.ids(), [saved.key], "it is still in the list");
  await assert.rejects(one.read(saved), /missing/);

  const { pull, fetch, push } = one.command({ isRemoteOnly });
  await pull();
  await fetch(saved);
  assert.equal(await one.read(saved), "hello");
  await push();
  await assert.rejects(one.read(saved), /missing/);

  const { storage } = database;
  await storage.remove(await storage.list("snapshots"));
  await one.sync();
  assert.deepEqual(await one.ids(), [], "nobody has its content");
  assert.equal(one.said.length, 1, "it was uploaded once");
});

test("with the store off, what is not uploaded yet stays here", async (t) => {
  const { database, one } = await setup(t);
  const isRemoteOnly = true;
  const first = await one.save(["shared ", "first"]);
  const { pull, push } = one.command({ isRemoteOnly });
  await pull();
  const second = await one.save(["shared ", "second"]); // by another command
  await push();
  assert.deepEqual(await database.snapshots(), [first]);
  await assert.rejects(one.read(first), /missing/);
  assert.equal(await one.read(second), "shared second");
  await one.sync({ open: offline, isRemoteOnly });
  assert.equal(await one.read(second), "shared second");
  await one.sync({ isRemoteOnly });
  assert.deepEqual(await database.snapshots(), [second, first]);
  await assert.rejects(one.read(second), /missing/);
});

test("nothing is deleted here without a look in the database", async (t) => {
  const { database, one, two } = await setup(t);
  const { storage } = database;
  const saved = await one.save("hello");
  await one.sync();
  await two.sync();
  await two.command().fetch(saved);
  for (const folder of ["objects", "snapshots"]) {
    await storage.remove(await storage.list(folder));
  }
  await two.command({ isRemoteOnly: true }).push();
  assert.equal(await two.read(saved), "hello");
  await two.sync({ isRemoteOnly: true });
  assert.equal((await database.snapshots()).length, 1, "it is uploaded again");
});

test("with the remote off, the database is opened only for content", async (t) => {
  const { database, one, two } = await setup(t);
  const theirs = await one.save("hello");
  await one.sync();
  await two.sync();
  await two.save("mine");
  const isPaused = true;
  await two.sync({ open: offline, isPaused });
  await two.command({ open: offline, isPaused }).upload();
  assert.deepEqual(two.said, [], "not even a problem is reported");
  assert.deepEqual(await database.snapshots(), [theirs]);
  await two.command({ isPaused }).fetch(theirs);
  assert.equal(await two.read(theirs), "hello");
});
