import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { after, describe, test } from "node:test";
import { MongoClient } from "mongodb";
import { PACKAGE } from "../src/helpers.js";
import { openStorage } from "../src/storage.js";
import {
  exists,
  makeRepo,
  parallel,
  read,
  run,
  start,
  startMongo,
  tempDir,
  write,
} from "./helpers.js";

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

/** An address where nothing answers. */
const NOWHERE = "mongodb://127.0.0.1:9/x?serverSelectionTimeoutMS=200";

const isSkipped = !mongo && "MongoDB is not installed";
describe("a database", { ...parallel, skip: isSkipped }, () => {
  /** Several computers with a copy of the same project. */
  async function computers(t, number = 2) {
    const cwd = await makeRepo(t);
    return Array.from({ length: number }, () => {
      const copy = path.join(tempDir(t), "copy");
      fs.cpSync(cwd, copy, { recursive: true });
      const home = path.join(tempDir(t), "home");
      const at = { cwd: copy, home };
      const save = async (...args) => {
        const { stdout, stderr } = await run("out", args, at);
        return /Saved (\S+) /.exec(stdout)?.[1] ?? assert.fail(stderr);
      };
      /** Changes the address without a look at the database. */
      const pointTo = (remote, off) =>
        write(home, { "config.json": JSON.stringify({ remote, off }) });
      const command = (side, ...args) => run(side, args, at);
      const store = path.join(home, "store");
      /** The files with content that are on this computer. */
      const content = async () => (await openStorage(store)).list("objects");
      return { ...at, run: command, save, pointTo, store, content };
    });
  }

  /** The address of a new database for a user with this password. */
  async function withPassword(url, password) {
    const client = new MongoClient(url);
    const user = { pwd: password, roles: ["readWrite"] };
    const { users } = await client.db().command({ usersInfo: "me" });
    const action = users.length > 0 ? "updateUser" : "createUser";
    await client.db().command({ [action]: "me", ...user });
    await client.close();
    return url.replace("//", `//me:${encodeURIComponent(password)}@`);
  }

  test("with a password, another computer needs only the address", async (t) => {
    const [one, two, three] = await computers(t, 3);
    const place = mongo.url();
    const address = await withPassword(place, "p@ss/w:rd");
    const set = await one.run("config", "remote", address);
    assert.equal(set.code, 0, set.stderr);
    const shown = `remote  ${place}\nIn sync with DB\n`;
    assert.equal(set.stdout, `store   ${one.store}\n${shown}`);
    write(one.cwd, { "a.txt": "from one" });
    const id = await one.save();

    const joined = await two.run("config", "remote", address);
    assert.equal(joined.code, 0, joined.stderr);
    const restored = await two.run("in", id);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(read(two.cwd, "a.txt"), "from one");

    const changed = await withPassword(place, "another");
    const refused = await three.run("config", "remote", changed);
    assert.match(refused.stderr, /trosip remote with the same address/);
    assert.equal(exists(three.home, "config.json"), false);
    const renewed = await two.run("config", "remote", changed);
    assert.ok(renewed.stdout.endsWith(shown), "it is the same database");
    assert.equal((await three.run("config", "remote", changed)).code, 0);
    assert.match((await three.run("in")).stdout, new RegExp(id));
  });

  test("tro shows the snapshot first, and uploads it while it waits", async (t) => {
    const [one] = await computers(t, 1);
    // This server takes the connection and never answers.
    const sockets = [];
    const server = net.createServer((socket) => sockets.push(socket));
    await once(server.listen(0, "127.0.0.1"), "listening");
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    const options = "serverSelectionTimeoutMS=2000&connectTimeoutMS=2000";
    one.pointTo(`mongodb://127.0.0.1:${server.address().port}/x?${options}`);
    write(one.cwd, { "a.txt": "new" });
    const child = start("out", [], one);
    let shown = "";
    let problem = "";
    child.stderr.on("data", (data) => (problem += data));
    for await (const data of child.stdout) {
      shown += data;
      if (shown.includes("Restore with")) break;
    }
    assert.match(shown, /Saved \S+ main@1 /);
    assert.equal(child.exitCode, null, "it still waits for the database");
    assert.equal(problem, "");
    assert.deepEqual(await once(child, "exit"), [0, null]);
    const retry = "The next tro or sip tries again\\.";
    assert.match(
      problem,
      new RegExp(`^Warning: Not synced\\. .*\n${retry}\n$`),
    );

    one.pointTo(mongo.url());
    const listed = await one.run("in");
    assert.match(listed.stdout, / main@1 .*\nUploaded to DB\n$/);
    one.pointTo(mongo.url());
    for (const result of ["Uploaded to", "In sync with"]) {
      const { stdout } = await one.run("config", "sync");
      assert.equal(stdout, `${result} DB\n`);
    }
  });

  test("without the database, sip works with what is here", async (t) => {
    const [one, two] = await computers(t);
    const place = mongo.url();
    await one.run("config", "remote", place);
    write(one.cwd, { "a.txt": "from one" });
    const theirs = await one.save();
    const refused = await two.run("config", "remote", place);
    const file = refused.stderr.trim().split(": ").at(-1);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(one.home, "keys", path.basename(file)), file);
    write(two.cwd, { "b.txt": "from two" });
    const mine = await two.save("mine");
    await two.run("config", "remote", place);

    two.pointTo(NOWHERE);
    const list = await two.run("in");
    assert.equal(list.code, 0);
    assert.match(list.stdout, new RegExp(`${mine}.*${theirs}`, "s"));
    assert.match(list.stderr, /^Warning: Not synced\. Cannot open the DB/);
    const known = await two.run("in", mine);
    assert.deepEqual([known.code, known.stderr], [0, ""]);
    const failed = await two.run("in", theirs);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /The content of \S+ is only in the DB\./);
    const reasons = failed.stderr.match(/Cannot open the DB/g);
    assert.equal(reasons.length, 1, "it waits and explains only once");
    const unsent = await two.run("out", "-s", theirs);
    assert.match(unsent.stderr, /is only in the DB/);
    assert.equal((await two.run("config", "sync")).code, 1);
    assert.equal(read(two.cwd, "a.txt"), "one\n");

    // Without a database, only what can be restored stays in the list.
    const left = await two.run("config", "remote", "default");
    assert.match(left.stdout, /remote +none\nEarlier .* stay in mongodb:/);
    const { stdout } = await two.run("in");
    assert.match(stdout, new RegExp(mine));
    assert.doesNotMatch(stdout, new RegExp(theirs));
  });

  test("sip -d deletes a snapshot for every computer", async (t) => {
    const [one, two] = await computers(t);
    const address = await withPassword(mongo.url(), "word");
    await one.run("config", "remote", address);
    write(one.cwd, { "a.txt": "1" });
    const [gone, kept] = [await one.save("gone"), await one.save("kept")];
    write(one.cwd, { "a.txt": "2" });
    const unseen = await one.save("unseen");
    await two.run("config", "remote", address);
    assert.equal((await two.run("in", gone)).code, 0);
    const deleted = await one.run("in", "-d", gone, "gone@1", unseen, "-y");
    const labels = `${gone} gone@1, ${unseen} unseen@1`;
    assert.equal(deleted.stdout, `Deleted ${labels}\n`);
    const again = await two.run("in", gone, "-y");
    assert.equal(again.code, 0, "it is here until the next sync");
    const refused = await two.run("in", unseen, "-y");
    assert.match(refused.stderr, /There is no snapshot/);
    const { stdout } = await two.run("in");
    assert.match(stdout, new RegExp(`^${kept} .*\n$`));
    assert.match((await one.run("in")).stdout, new RegExp(`^${kept} .*\n$`));
  });

  test("with the remote off, nothing is synced until trosip sync", async (t) => {
    const [one, two] = await computers(t);
    const place = mongo.url();
    const address = await withPassword(place, "word");
    await one.run("config", "remote", address);
    write(one.cwd, { "a.txt": "1" });
    const gone = await one.save("gone");
    write(one.cwd, { "a.txt": "2" });
    const theirs = await one.save("theirs");
    await two.run("config", "remote", address);

    const off = await two.run("config", "remote", "off");
    const shown = `store   ${two.store}\nremote  off (${place})\n`;
    assert.equal(off.stdout, shown);
    write(two.cwd, { "b.txt": "from two" });
    const saved = await two.run("out", "mine");
    assert.match(
      saved.stdout,
      /^Saved \S+ mine@1 .*\n {2}1 new\nRestore .*\n$/,
    );
    assert.equal((await two.run("in", "-d", gone, "-y")).code, 0);
    const mine = await two.run("in");
    assert.match(mine.stdout, /^\S+ +mine@1 .*\n\S+ +theirs@1 .*\n$/);
    const unchanged = await one.run("in");
    assert.match(unchanged.stdout, /^\S+ +theirs@1 .*\n\S+ +gone@1 .*\n$/);

    // This snapshot was listed before, but its content is not here yet.
    const restored = await two.run("in", theirs);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(read(two.cwd, "a.txt"), "2");
    const synced = await two.run("config", "sync");
    assert.equal(synced.stdout, "Uploaded to DB\n");
    const changed = await one.run("in");
    assert.match(changed.stdout, /^\S+ +mine@1 .*\n\S+ +theirs@1 .*\n$/);
    const still = await two.run("config", "remote");
    assert.equal(still.stdout, `remote  off (${place})\n`);
    const on = await two.run("config", "remote", "on");
    const result = `remote  ${place}\nIn sync with DB\n`;
    assert.equal(on.stdout, `store   ${two.store}\n${result}`);
  });

  test("with the store off, content is only in the database", async (t) => {
    const [one, two] = await computers(t);
    const place = mongo.url();
    const address = await withPassword(place, "word");
    write(one.cwd, { "a.txt": "earlier" });
    const earlier = await one.save("earlier");
    await one.run("config", "remote", address);
    assert.equal((await one.content()).length, 1);
    const off = await one.run("config", "store", "off");
    const shown = `store   off (${one.store})\nremote  ${place}\n`;
    assert.equal(off.stdout, `${shown}In sync with DB\n`);
    assert.deepEqual(await one.content(), []);

    write(one.cwd, { "a.txt": "new" });
    const saved = await one.run("out");
    assert.match(saved.stdout, /Restore with: sip \S+\nUploaded to DB\n$/);
    assert.deepEqual(await one.content(), []);
    assert.match((await one.run("out")).stdout, /^No changes since \S+ main@1/);
    assert.deepEqual(await one.content(), []);
    const restored = await one.run("in", earlier, "-y");
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(read(one.cwd, "a.txt"), "earlier");
    assert.deepEqual(await one.content(), []);
    assert.equal((await one.run("in", "undo")).code, 0);
    assert.equal(read(one.cwd, "a.txt"), "new");

    one.pointTo(NOWHERE, "store");
    write(one.cwd, { "a.txt": "offline" });
    const waiting = await one.save("waiting");
    assert.equal((await one.content()).length, 1, "it is not uploaded yet");
    assert.equal((await one.run("in", waiting)).code, 0);
    const list = await one.run("in");
    assert.match(list.stdout, /waiting@1.*main@1.*earlier@1/s);
    const refused = await one.run("in", earlier, "-y");
    assert.match(refused.stderr, /is only in the DB/);
    one.pointTo(address, "store");
    assert.match((await one.run("in")).stdout, /Uploaded to DB\n$/);
    assert.deepEqual(await one.content(), []);

    await two.run("config", "remote", address);
    assert.equal((await two.run("in", waiting)).code, 0);
    assert.equal(read(two.cwd, "a.txt"), "offline");
    const on = await one.run("config", "store", "on");
    assert.equal(on.stdout, `store   ${one.store}\nremote  ${place}\n`);
    write(one.cwd, { "a.txt": "both" });
    await one.save();
    assert.equal((await one.content()).length, 1);
  });

  test("only the store or the remote can be off", async (t) => {
    const [one] = await computers(t, 1);
    const place = mongo.url();
    await one.run("config", "remote", place);
    const saved = () => JSON.parse(read(one.home, "config.json"));
    for (const [args, off] of [
      [["remote", "off"], "remote"],
      [["store", "on"], "remote"],
      [["store", "default"], "remote"],
      [["store", "off"], "store"],
      [["remote", "on"], "store"],
      [["remote", place], "store"],
      [["remote", "off"], "remote"],
      [["remote", place], undefined],
      [["store", "off"], "store"],
      [["store", "default"], undefined],
      [["store", "off"], "store"],
    ]) {
      const { code, stderr } = await one.run("config", ...args);
      assert.equal(code, 0, stderr);
      const expected = off ? { remote: place, off } : { remote: place };
      assert.deepEqual(saved(), expected, args.join(" "));
    }
    await one.run("config", "remote", "default");
    assert.deepEqual(saved(), {}, "without a database the store is needed");
    write(one.cwd, { "a.txt": "new" });
    await one.save();
    assert.equal((await one.content()).length, 1);
  });

  test("a failed sync changes no setting", async (t) => {
    const [one] = await computers(t, 1);
    one.pointTo(NOWHERE, "remote");
    const before = read(one.home, "config.json");
    for (const args of [
      ["remote", "on"],
      ["store", "off"],
      ["remote", NOWHERE],
    ]) {
      const { code, stderr } = await one.run("config", ...args);
      assert.equal(code, 1, args.join(" "));
      assert.match(stderr, /^Error: Cannot open the DB/);
      assert.equal(read(one.home, "config.json"), before);
    }
  });

  test("any folder can be synced, and another one starts with what is in the database", async (t) => {
    const [one] = await computers(t, 1);
    const [first, second] = [tempDir(t), tempDir(t)];
    await one.run("config", "store", first);
    write(one.cwd, { "a.txt": "1" });
    const id = await one.save();
    assert.ok(exists(first, `snapshots/${id}`));
    await one.run("config", "remote", mongo.url());
    const moved = await one.run("config", "store", second);
    assert.match(moved.stdout, /Earlier snapshots stay in /);
    assert.match((await one.run("in")).stdout, new RegExp(id));
    assert.equal((await one.run("in", id)).code, 0);

    // The second folder has only the description of the next one.
    write(one.cwd, { "a.txt": "2" });
    await one.run("config", "store", "off");
    const other = await one.save();
    const back = await one.run("config", "store", first);
    assert.doesNotMatch(back.stdout, /Earlier/);
    await one.run("config", "remote", "default");
    assert.match((await one.run("in")).stdout, new RegExp(`^${id} .*\n$`));
    await one.run("config", "store", second);
    assert.doesNotMatch((await one.run("in")).stdout, new RegExp(other));
  });

  test("a sync does not create a store that is on another drive", async (t) => {
    const [one] = await computers(t, 1);
    const store = path.join(tempDir(t), "drive");
    const settings = { store, remote: mongo.url() };
    write(one.home, { "config.json": JSON.stringify(settings) });
    const { code, stderr } = await one.run("config", "sync");
    assert.equal(code, 1);
    assert.match(stderr, /drive does not exist/);
    assert.equal(fs.existsSync(store), false);
    assert.equal((await one.run("config", "remote", "default")).code, 0);
    assert.equal(fs.existsSync(store), false);
  });

  test("two computers can save the same branch without asking each other", async (t) => {
    const [one, two] = await computers(t);
    const address = await withPassword(mongo.url(), "word");
    for (const { run: command } of [one, two]) {
      await command("config", "remote", address);
    }
    write(one.cwd, { "a.txt": "older" });
    await one.save();
    write(one.cwd, { "a.txt": "old" });
    await one.save();
    write(two.cwd, { "a.txt": "newest" });
    assert.match((await two.run("out")).stdout, /Saved \S+ main@1 /);
    assert.match((await two.run("out")).stdout, /^No changes since \S+ main@1/);
    const { stdout } = await one.run("in", "main", "-y");
    assert.match(stdout, /^Restored \S+ main@1\n/);
    assert.equal(read(one.cwd, "a.txt"), "newest");
    write(one.cwd, { "a.txt": "more" });
    assert.match((await one.run("out")).stdout, /Saved \S+ main@3 /);
  });

  test("a database can serve several computers", async (t) => {
    const [one, two] = await computers(t);
    const setting = ["remote", mongo.url()];
    const set = await one.run("config", ...setting);
    assert.equal(set.code, 0, set.stderr);
    write(one.cwd, { "a.txt": "from one" });
    assert.match((await one.run("out")).stdout, /Saved \S+ main@1 /);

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
    assert.match((await two.run("out")).stdout, /Saved \S+ main@2 /);
    assert.match((await one.run("in")).stdout, /main@2.*main@1/s);
    assert.equal((await one.run("in", "main", "-y")).code, 0);
    assert.equal(read(one.cwd, "a.txt"), "from two");
    assert.equal((await one.run("in", "undo")).code, 0);
    assert.equal(read(one.cwd, "a.txt"), "from one");

    // The local snapshots can still be read with their own key.
    await two.run("config", "remote", "default");
    assert.match((await two.run("in")).stdout, /local@1/);
  });

  test("nothing in it can be read without the key", async (t) => {
    const [{ cwd, run: command }] = await computers(t);
    const url = mongo.url();
    await command("config", "remote", url);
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
      ["mongodb://me:secret-word@", /Cannot open the DB: \S/],
    ]) {
      const { code, stderr } = await command("config", "remote", url);
      assert.equal(code, 1);
      assert.match(stderr, reason);
      assert.match(stderr, /^Error: Cannot open the DB: /);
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
