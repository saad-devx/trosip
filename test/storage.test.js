import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { MongoClient } from "mongodb";
import { PACKAGE } from "../src/helpers.js";
import { openStorage } from "../src/storage.js";
import { makeRepo, read, run, startMongo, tempDir, write } from "./helpers.js";

const mongo = await startMongo();
after(() => mongo?.stop());

// Every storage must pass this set. A new one adds itself here.
const storages = {
  folder: (t) => path.join(tempDir(t), "store"),
  mongodb: () => mongo.url(),
};

for (const [name, place] of Object.entries(storages)) {
  const skip = name === "mongodb" && !mongo && "MongoDB is not installed";
  describe(name, { skip }, () => {
    const open = async (t) => {
      const storage = await openStorage(place(t));
      t.after(() => storage.close());
      return storage;
    };

    test("returns null for a key that was never written", async (t) => {
      const storage = await open(t);
      assert.equal(await storage.get("objects/aa/1"), null);
    });

    test("returns the exact bytes that were written", async (t) => {
      const storage = await open(t);
      const bytes = Buffer.from([0, 255, 10, 13, 0, 128]);
      await storage.put("objects/aa/1", bytes);
      assert.deepEqual(await storage.get("objects/aa/1"), bytes);
    });

    test("tells which keys are missing", async (t) => {
      const storage = await open(t);
      await storage.put("objects/aa/1", Buffer.from("1"));
      const keys = ["objects/aa/1", "objects/aa/2", "snapshots/k1"];
      assert.deepEqual(await storage.missing(keys), keys.slice(1));
      assert.deepEqual(await storage.missing([]), []);
    });

    test("writing a key again replaces it", async (t) => {
      const storage = await open(t);
      await storage.put("format", Buffer.from("old"));
      await storage.put("format", Buffer.from("new"));
      assert.equal(String(await storage.get("format")), "new");
    });

    test("lists only the keys under a prefix", async (t) => {
      const storage = await open(t);
      await storage.put("objects/aa/1", Buffer.from("1"));
      await storage.put("objects/bb/2", Buffer.from("2"));
      await storage.put("snapshots/k1", Buffer.from("3"));
      assert.deepEqual((await storage.list("objects")).sort(), [
        "objects/aa/1",
        "objects/bb/2",
      ]);
      assert.deepEqual(await storage.list("nothing"), []);
    });

    test("reads everything under a prefix", async (t) => {
      const storage = await open(t);
      await storage.put("snapshots/k1", Buffer.from("1"));
      await storage.put("snapshots/k2", Buffer.from("2"));
      await storage.put("snapshots-old/k3", Buffer.from("3"));
      assert.deepEqual((await storage.getAll("snapshots")).sort(), [
        ["snapshots/k1", Buffer.from("1")],
        ["snapshots/k2", Buffer.from("2")],
      ]);
    });

    test("removes keys, and removing them twice is fine", async (t) => {
      const storage = await open(t);
      for (const key of ["k1", "k2", "k3"]) {
        await storage.put(`snapshots/${key}`, Buffer.from(key));
      }
      await storage.remove(["snapshots/k1", "snapshots/k3"]);
      await storage.remove(["snapshots/k1", "snapshots/k3"]);
      assert.deepEqual(await storage.list("snapshots"), ["snapshots/k2"]);
    });

    test("many writers of the same key do not fail", async (t) => {
      const storage = await open(t);
      const same = Buffer.alloc(100_000, 7);
      await Promise.all(
        Array.from({ length: 20 }, () => storage.put("objects/aa/1", same)),
      );
      assert.ok((await storage.get("objects/aa/1")).equals(same));
      assert.deepEqual(await storage.list("objects"), ["objects/aa/1"]);
    });

    test("a second lock waits for the first to be released", async (t) => {
      const storage = await open(t);
      const events = [];
      const release = await storage.lock();
      const second = storage.lock().then((free) => {
        events.push("second locked");
        return free();
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      events.push("first released");
      await release();
      await second;
      assert.deepEqual(events, ["first released", "second locked"]);
    });
  });
}

test("folder: a lock left behind by a dead process is taken over", async (t) => {
  const dir = path.join(tempDir(t), "store");
  const module = new URL("../src/storage.js", import.meta.url).href;
  const script = `
    const { openStorage } = await import(${JSON.stringify(module)});
    await (await openStorage(${JSON.stringify(dir)})).lock();
    process.exit(0);`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(fs.existsSync(path.join(dir, "lock")), "the lock was left behind");
  const started = Date.now();
  await (
    await (await openStorage(dir)).lock()
  )();
  assert.ok(Date.now() - started < 3000);
});

test("folder: an interrupted write is not listed as a key", async (t) => {
  const dir = path.join(tempDir(t), "store");
  const storage = await openStorage(dir);
  await storage.put("objects/aa/1", Buffer.from("x"));
  fs.writeFileSync(path.join(dir, "objects/aa/2.abc.tmp"), "partial");
  assert.deepEqual(await storage.list("objects"), ["objects/aa/1"]);
});

test("a storage type that does not exist is named in the error", async () => {
  await assert.rejects(openStorage("redis://localhost/x"), /redis/);
});

describe("a database", { skip: !mongo && "MongoDB is not installed" }, () => {
  /** Runs a command on one of two computers with a copy of the same project. */
  async function computers(t) {
    const cwd = await makeRepo(t);
    const copy = path.join(tempDir(t), "copy");
    fs.cpSync(cwd, copy, { recursive: true });
    return [cwd, copy].map((folder) => {
      const home = path.join(tempDir(t), "home");
      const at = { cwd: folder, home };
      return { ...at, run: (side, ...args) => run(side, args, at) };
    });
  }

  test("a database can serve several computers", async (t) => {
    const [one, two] = await computers(t);
    const setting = ["store", mongo.url()];
    const set = await one.run("config", ...setting);
    assert.equal(set.code, 0, set.stderr);
    write(one.cwd, { "a.txt": "from one" });
    assert.match((await one.run("out")).stdout, /Saved \S+ main@1:/);

    // The other computer has snapshots of its own, and needs the key.
    write(two.cwd, { "b.txt": "local" });
    await two.run("out", "local");
    const refused = await two.run("config", ...setting);
    assert.equal(refused.code, 1);
    const file = refused.stderr.trim().split(": ").at(-1);
    assert.ok(file.startsWith(path.join(two.home, "keys")), refused.stderr);
    const key = path.join(one.home, "keys", path.basename(file));
    fs.copyFileSync(key, file);
    assert.equal((await two.run("config", ...setting)).code, 0);

    fs.rmSync(path.join(two.cwd, "b.txt"));
    const restored = await two.run("in", "main");
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(read(two.cwd, "a.txt"), "from one");
    write(two.cwd, { "a.txt": "from two" });
    assert.match((await two.run("out")).stdout, /Saved \S+ main@2:/);
    assert.match((await one.run("in")).stdout, /main@2.*main@1/s);
    assert.equal((await one.run("in", "main", "-y")).code, 0);
    assert.equal(read(one.cwd, "a.txt"), "from two");
    assert.equal((await one.run("in", "undo")).code, 0);
    assert.equal(read(one.cwd, "a.txt"), "from one");

    // The local snapshots can still be read with their own key.
    await two.run("config", "store", "default");
    assert.match((await two.run("in")).stdout, /local@1/);
  });

  test("nothing in it can be read without the key", async (t) => {
    const [{ cwd, run: command }] = await computers(t);
    const url = mongo.url();
    await command("config", "store", url);
    write(cwd, { ".env": "PASSWORD=correct-horse", "plan-b.txt": "x" });
    assert.equal((await command("out", "my-name")).code, 0);
    const client = new MongoClient(url, { promoteBuffers: true });
    t.after(() => client.close());
    const [collection] = await client.db().collections();
    const documents = await collection.find().toArray();
    assert.ok(documents.length >= 4, "two files, a snapshot and the format");
    for (const { _id, data } of documents) {
      const bytes = _id + data.toString("latin1");
      for (const secret of ["correct-horse", "plan-b", "my-name", "main"]) {
        assert.ok(!bytes.includes(secret), `${secret} in ${_id}`);
      }
    }
  });

  test("a database that cannot be opened is reported without the password", async (t) => {
    const [{ home, run: command }] = await computers(t);
    const { port } = new URL(mongo.url());
    for (const [url, reason] of [
      [`mongodb://me:secret-word@127.0.0.1:${port}/x`, /Authentication failed/],
      [
        "mongodb://me:secret-word@127.0.0.1:9/x?serverSelectionTimeoutMS=200",
        /ECONNREFUSED/,
      ],
      ["mongodb://me:secret-word@", /mongodb:\/\//],
    ]) {
      const { code, stderr } = await command("config", "store", url);
      assert.equal(code, 1);
      assert.match(stderr, reason);
      assert.match(stderr, /^Cannot open the database mongodb:\/\//);
      assert.ok(!stderr.includes("secret-word"), stderr);
    }
    assert.ok(!fs.existsSync(path.join(home, "config.json")));
  });

  test("a lock that was left behind is taken over after its time", async (t) => {
    const url = mongo.url();
    const storage = await openStorage(url);
    t.after(() => storage.close());
    await storage.lock();
    const client = new MongoClient(url);
    t.after(() => client.close());
    const [collection] = await client.db().collections();
    const { modifiedCount } = await collection.updateOne(
      { _id: "lock" },
      { $set: { until: new Date(Date.now() - 1) } },
    );
    assert.equal(modifiedCount, 1);
    const started = Date.now();
    const release = await storage.lock();
    assert.ok(Date.now() - started < 1000);
    await release();
    assert.equal(await collection.countDocuments(), 0);
  });

  test("a URL without a database name uses one with the name of this tool", async (t) => {
    const { host } = new URL(mongo.url());
    const storage = await openStorage(`mongodb://${host}`);
    t.after(() => storage.close());
    await storage.put("format", Buffer.from("x"));
    const client = new MongoClient(`mongodb://${host}`);
    t.after(() => client.close());
    const { databases } = await client.db().admin().listDatabases();
    assert.ok(databases.some(({ name }) => name === PACKAGE));
  });
});
