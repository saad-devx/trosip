import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { IN, OUT, UserError } from "../src/helpers.js";
import { planRestore, restore } from "../src/restore.js";
import {
  connect,
  derive,
  isCode,
  listen,
  makeCode,
  readCode,
  receiveSnapshot,
  sendSnapshot,
} from "../src/share.js";
import { pack } from "../src/vault.js";
import {
  answer,
  apply,
  exists,
  git,
  makeRepo,
  makeVault,
  parallel,
  read,
  run,
  save,
  start,
  tempDir,
  twoCopies,
  write,
} from "./helpers.js";

const SECRET = Buffer.from("000102030405060708090a0b0c0d0eff", "hex");
const CODE = "t01000102030405060708090a0b0c0d0eff657563312d319e50";

test("the format of version 1 does not change", () => {
  assert.equal(makeCode(SECRET, "euc1-1"), CODE);
});

for (const place of ["euc1-1", "192.168.1.7:50000,10.0.0.255:65535"]) {
  test(`a code gives back the secret and the place ${place}`, () => {
    assert.deepEqual(readCode(makeCode(SECRET, place)), {
      secret: SECRET,
      place,
    });
  });
}

test("a code is one word that every shell accepts", () => {
  assert.match(CODE, /^[a-z][0-9a-z]+$/);
  assert.ok(isCode(CODE));
  for (const other of [
    "main@2",
    "src/app.js",
    "undo",
    "testbranchwithaverylongnameanddigits1234567",
    "a".repeat(41),
  ]) {
    assert.ok(!isCode(other), other);
  }
});

test("every wrong character is noticed", () => {
  for (let index = 1; index < CODE.length; index++) {
    const wrong = CODE[index] === "a" ? "b" : "a";
    const typed = CODE.slice(0, index) + wrong + CODE.slice(index + 1);
    assert.throws(() => readCode(typed), /code/, `character ${index}`);
  }
});

test("a code that was cut off is noticed", () => {
  for (const length of [CODE.length - 1, CODE.length - 2, 41]) {
    const typed = CODE.slice(0, length);
    assert.ok(isCode(typed));
    assert.throws(() => readCode(typed), /copy it again/i);
  }
});

test("a code can be typed in capital letters", () => {
  assert.ok(isCode(CODE.toUpperCase()));
  assert.deepEqual(readCode(CODE.toUpperCase()), readCode(CODE));
});

test("a code from a newer version asks for an update", () => {
  const newer = "t02000102030405060708090a0b0c0d0eff657563312d31456b";
  assert.throws(() => readCode(newer), /newer version/);
});

const TOKEN = randomBytes(32);

/** One direction of a connection, kept in memory. */
class Pipe {
  #bytes = Buffer.alloc(0);
  #wake = () => {};
  #closed = false;
  passed = 0;

  constructor(limit = Infinity) {
    this.limit = limit;
  }

  write(bytes) {
    if (this.#closed) throw new UserError("lost", "CONNECTION");
    this.passed += bytes.length;
    this.#bytes = Buffer.concat([this.#bytes, bytes]);
    if (this.passed > this.limit) this.close();
    this.#wake();
  }

  close() {
    this.#closed = true;
    this.#wake();
  }

  async read(size) {
    while (this.#bytes.length < size) {
      if (this.#closed) throw new UserError("lost", "CONNECTION");
      await new Promise((resolve) => {
        this.#wake = resolve;
      });
    }
    const part = this.#bytes.subarray(0, size);
    this.#bytes = this.#bytes.subarray(size);
    return part;
  }
}

/** A connection between two channels. It breaks after `limit` bytes. */
function connection(limit) {
  const up = new Pipe();
  const down = new Pipe(limit);
  const channel = (from, to) => ({
    read: (size) => from.read(size),
    write: async (bytes) => to.write(bytes),
  });
  return {
    sender: channel(up, down),
    receiver: channel(down, up),
    down,
    close() {
      up.close();
      down.close();
    },
  };
}

async function transfer(snapshot, from, to, { limit, token = TOKEN } = {}) {
  const link = connection(limit);
  const [sent, received] = await Promise.allSettled([
    sendSnapshot(link.sender, { snapshot, vault: from, token: TOKEN }).finally(
      link.close,
    ),
    receiveSnapshot(link.receiver, { vault: to, token }).finally(link.close),
  ]);
  return { sent, received, bytes: link.down.passed };
}

/** A successful transfer. Returns the received snapshot. */
async function deliver(...args) {
  const { sent, received, bytes } = await transfer(...args);
  if (received.reason) throw received.reason;
  if (sent.reason) throw sent.reason;
  return { snapshot: received.value, bytes };
}

const frame = (body) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
};

const HASH = "ab".repeat(32);
const manifest = {
  name: "main",
  version: 7,
  time: "2026-01-02T03:04:05.000Z",
  project: { name: "demo", ids: ["github.com/a/b"] },
  git: { branch: "main", head: "cd".repeat(20) },
  files: [{ path: "a.txt", mode: 0o644, size: 3, hash: HASH }],
};

/** Lets a receiver talk to a sender that sends the given bytes. */
async function receiveFrom(bytes, vault) {
  const link = connection();
  const received = receiveSnapshot(link.receiver, { vault, token: TOKEN });
  await link.sender.read(TOKEN.length);
  await link.sender.write(bytes);
  const requested = link.sender.read(4).then(
    () => true,
    () => false,
  );
  const result = await received.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  link.close();
  return { ...result, requested: await requested };
}

const sendManifest = (value, vault) =>
  receiveFrom(frame(pack(Buffer.from(JSON.stringify(value)))), vault);

describe("transfer", parallel, () => {
  test("a snapshot arrives complete in another store", async (t) => {
    const repo = await makeRepo(t, {
      ".gitignore": ".env\n",
      "a.txt": "old",
      "gone.txt": "x",
    });
    const copy = path.join(tempDir(t), "copy");
    fs.cpSync(repo, copy, { recursive: true });
    const large = randomBytes(3_000_000);
    write(repo, {
      "a.txt": "new",
      ".env": "K=1",
      "large.bin": large,
      empty: "",
    });
    fs.rmSync(path.join(repo, "gone.txt"));
    const [from, to] = [await makeVault(t), await makeVault(t)];
    await save(from, repo);
    const [sent] = (await from.list()).snapshots;

    const { snapshot } = await deliver(sent, from, to);
    assert.equal(snapshot.name, "main");
    assert.equal(snapshot.version, 1);
    assert.deepEqual(snapshot.files, sent.files);
    const plan = await planRestore({ snapshot, root: copy, vault: to });
    assert.deepEqual(plan.conflicts, []);
    const backups = await makeVault(t);
    await restore({ plan, snapshot, root: copy, vault: to, backups });
    assert.equal(read(copy, "a.txt"), "new");
    assert.equal(read(copy, ".env"), "K=1");
    assert.equal(read(copy, "empty"), "");
    assert.equal(exists(copy, "gone.txt"), false);
    assert.ok(fs.readFileSync(path.join(copy, "large.bin")).equals(large));
  });

  test("what is staged arrives too", async (t) => {
    const { here, there, vault: from } = await twoCopies(t);
    const large = randomBytes(5_000_000);
    write(here, { "a.txt": large, "gone.txt": "staged" });
    await git(here, "add", ".");
    write(here, { "a.txt": "on disk" });
    fs.rmSync(path.join(here, "gone.txt"));
    const to = await makeVault(t);
    const { snapshot } = await deliver(await save(from, here), from, to);
    await apply({ ...to, backups: from.backups }, snapshot, there);
    assert.equal(
      await git(there, "status", "--short"),
      "MM a.txt\nAD gone.txt\n",
    );
    assert.equal(
      await git(there, "rev-parse", ":a.txt", ":gone.txt"),
      await git(here, "rev-parse", ":a.txt", ":gone.txt"),
    );
  });

  test("content that the receiver has is not sent again", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "large.bin": randomBytes(2_000_000) });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const first = await deliver(await save(from, repo), from, to);
    write(repo, { "a.txt": "one more change" });
    const second = await deliver(await save(from, repo), from, to);
    assert.ok(first.bytes > 2_000_000, `${first.bytes}`);
    assert.ok(second.bytes < 5_000, `${second.bytes}`);
  });

  test("without the right token nothing is sent", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { ".env": "K=1" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const { sent, received, bytes } = await transfer(
      await save(from, repo),
      from,
      to,
      { token: randomBytes(32) },
    );
    assert.equal(sent.reason.code, "REFUSED");
    assert.equal(received.status, "rejected");
    assert.equal(bytes, 0);
  });

  test("only content of the shared snapshot can be requested", async (t) => {
    const repo = await makeRepo(t);
    const vault = await makeVault(t);
    write(repo, { "secret.txt": "not shared" });
    const other = await save(vault, repo);
    fs.rmSync(path.join(repo, "secret.txt"));
    write(repo, { "a.txt": "shared" });
    const snapshot = await save(vault, repo);

    const link = connection();
    const sending = sendSnapshot(link.sender, {
      snapshot,
      vault,
      token: TOKEN,
    });
    await link.receiver.write(TOKEN);
    const size = (await link.receiver.read(4)).readUInt32BE();
    await link.receiver.read(size);
    const before = link.down.passed;
    await link.receiver.write(frame(Buffer.from(other.files[0].hash, "hex")));
    await assert.rejects(sending);
    assert.equal(link.down.passed, before);
  });

  test("content that was changed on the way is refused", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "original" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const sent = await save(from, repo);
    for (const content of ["tampered", "longer than it should be", ""]) {
      const packed = async () => pack(Buffer.from(content));
      const { received } = await transfer(sent, { ...from, packed }, to);
      assert.ok(received.reason instanceof UserError, String(received.reason));
      assert.notEqual(received.reason.code, "CONNECTION");
    }
    assert.deepEqual((await to.list()).snapshots, []);
  });

  test("after a lost connection only the rest is sent", async (t) => {
    const repo = await makeRepo(t);
    const files = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`${i}.bin`, randomBytes(200_000)]),
    );
    write(repo, files);
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const snapshot = await save(from, repo);
    // The connection breaks after the fourth of the five files.
    const { sent, received } = await transfer(snapshot, from, to, {
      limit: 650_000,
    });
    assert.equal(sent.reason.code, "CONNECTION");
    assert.equal(received.reason.code, "CONNECTION");
    assert.deepEqual((await to.list()).snapshots, []);
    const { bytes } = await deliver(snapshot, from, to);
    assert.ok(bytes > 200_000 && bytes < 250_000, `${bytes}`);
  });

  test("content that is deleted during the transfer is requested again", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "1", "b.txt": "2" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    let arrived = 0;
    const busy = {
      ...to,
      async putPacked(...args) {
        const size = await to.putPacked(...args);
        // Another process deletes a snapshot, and with it all unused content.
        if (++arrived === 2) await to.remove([]);
        return size;
      },
    };
    const { snapshot } = await deliver(await save(from, repo), from, busy);
    assert.equal(arrived, 4);
    const { snapshots } = await to.list();
    assert.deepEqual(
      snapshots.map(({ key }) => key),
      [snapshot.key],
    );
    assert.equal(snapshots[0].files.length, 2);
  });

  test("local details of the sender are not sent", async (t) => {
    const elsewhere = path.join(tempDir(t), "private", "remote.git");
    const repo = await makeRepo(t, { "a.txt": "1" }, { remote: elsewhere });
    write(repo, { "a.txt": "2" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const snapshot = await save(from, repo);
    assert.match(snapshot.project.ids[0], /^path:/);
    await deliver({ ...snapshot, code: "x" }, from, to);
    const [saved] = (await to.list()).snapshots;
    assert.deepEqual(saved.project, { name: path.basename(repo), ids: [] });
    assert.equal(saved.code, undefined);
  });

  test("the version is kept if it is free, and replaced if not", async (t) => {
    const [one, two] = [await makeRepo(t), await makeRepo(t)];
    write(one, { "a.txt": "from one" });
    write(two, { "a.txt": "from two" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const sent = await save(from, one);
    const mine = await save(to, two);
    const second = await deliver(sent, from, to);
    assert.equal(second.snapshot.version, 2, "there is a main@1 already");
    write(one, { "a.txt": "once more" });
    const free = await deliver(
      { ...(await save(from, one)), version: 9 },
      from,
      to,
    );
    assert.equal(free.snapshot.version, 9);
    const { snapshots } = await to.list();
    assert.deepEqual(
      snapshots.find(({ version }) => version === 1).files,
      JSON.parse(JSON.stringify(mine.files)),
    );
  });

  test("a snapshot that is already there is not saved twice", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "new" });
    const [from, to] = [await makeVault(t), await makeVault(t)];
    const sent = await save(from, repo);
    await deliver({ ...sent, time: "2026-01-01T00:00:00Z" }, from, to);
    for (const target of [to, to, from]) {
      const { snapshot } = await deliver(sent, from, target);
      assert.equal(snapshot.time, sent.time);
      assert.equal(snapshot.version, target === to ? 2 : 1);
    }
    assert.equal((await to.list()).snapshots.length, 2);
    assert.equal((await from.list()).snapshots.length, 1);
  });

  test("a snapshot known from a database gets its content too", async (t) => {
    const repo = await makeRepo(t);
    const [from, to] = [await makeVault(t), await makeVault(t)];
    write(repo, { "a.txt": "new" });
    const sent = await save(from, repo);
    await to.write([{ ...sent, key: "x000001", remote: true }]);
    const { snapshots } = await to.list();
    const { snapshot } = await deliver(sent, from, to);
    assert.deepEqual([snapshot], snapshots);
    assert.deepEqual((await to.list()).snapshots, snapshots);
    assert.deepEqual(await to.missing([sent.files[0].hash]), []);
  });

  test("a valid description leads to a request for content", async (t) => {
    const link = connection();
    const vault = await makeVault(t);
    const receiving = receiveSnapshot(link.receiver, { vault, token: TOKEN });
    await link.sender.read(TOKEN.length);
    await link.sender.write(frame(pack(Buffer.from(JSON.stringify(manifest)))));
    assert.equal((await link.sender.read(4)).readUInt32BE(), 32);
    assert.equal((await link.sender.read(32)).toString("hex"), HASH);
    link.close();
    await assert.rejects(receiving);
  });

  const [file] = manifest.files;
  const part = [HASH, 10];
  const staged = { mode: "100644", size: 3, hash: HASH };
  const hostile = {
    "a path outside the project": { ...file, path: "../a.txt" },
    "a path in .git": { ...file, path: ".git/hooks/pre-commit" },
    "a path that is not text": { ...file, path: 7 },
    "a hash that is a path": { ...file, hash: "../../../key" },
    "a missing hash": { path: "a.txt", size: 3 },
    "a negative size": { ...file, size: -1 },
    "a size that is not a number": { ...file, size: "3" },
    "a single part that is too large": { ...file, size: 2 ** 40 },
    "a part that is too large": {
      ...file,
      size: 2 ** 40,
      chunks: [[HASH, 2 ** 40]],
    },
    "parts that do not add up": { ...file, size: 21, chunks: [part, part] },
    "a part with a wrong hash": { ...file, size: 10, chunks: [["x", 10]] },
    "a part of size 0": { ...file, size: 0, chunks: [[HASH, 0]] },
    "a mode that is not a number": { ...file, mode: "0777" },
    "a mode with special bits": { ...file, mode: 0o4755 },
    "a base that is not a hash": { ...file, base: "--option" },
    "a link that is not text": { path: "a", link: { to: "b" } },
    "an entry that is not an object": null,
    "a staged version that is not an object": { ...file, staged: "x" },
    "a staged version that is empty": { ...file, staged: null },
    "a staged version without content": { ...file, staged: { mode: "100644" } },
    "a staged repository": { ...file, staged: { ...staged, mode: "160000" } },
    "a staged mode with a line": {
      ...file,
      staged: { ...staged, mode: "100644\n" },
    },
    "a staged version with a wrong hash": {
      ...file,
      staged: { ...staged, hash: "x" },
    },
    "staged parts that do not add up": {
      ...file,
      staged: { ...staged, chunks: [part] },
    },
  };
  for (const [name, entry] of Object.entries(hostile)) {
    test(`refused: ${name}`, async (t) => {
      const vault = await makeVault(t);
      const value = { ...manifest, files: [entry] };
      const { error, requested } = await sendManifest(value, vault);
      assert.ok(error instanceof UserError, String(error));
      assert.equal(requested, false);
      assert.deepEqual((await vault.list()).snapshots, []);
    });
  }

  const broken = {
    "files that are not a list": { files: "all" },
    "a time that is not a time": { time: "yesterday" },
    "a project without a name": { project: { ids: [] } },
    "ids that are not text": { project: { name: "x", ids: [1] } },
    "git details that are not text": { git: { branch: {}, head: null } },
    "a name with other characters": { name: "main@1; rm" },
    "a missing name": { name: undefined },
    "a version that is not a number": { version: "7" },
    "a version that is not positive": { version: 0 },
    "a staging area that is not true": { staging: "yes" },
  };
  for (const [name, change] of Object.entries(broken)) {
    test(`refused: ${name}`, async (t) => {
      const vault = await makeVault(t);
      const { error } = await sendManifest({ ...manifest, ...change }, vault);
      assert.ok(error instanceof UserError, String(error));
      assert.deepEqual((await vault.list()).snapshots, []);
    });
  }

  test("refused: something that is not a description", async (t) => {
    const vault = await makeVault(t);
    for (const body of ["not json", "null", "[]", ""]) {
      const { error } = await receiveFrom(
        frame(pack(Buffer.from(body))),
        vault,
      );
      assert.ok(error instanceof UserError, `${body}: ${error}`);
    }
    const { error } = await receiveFrom(frame(Buffer.from([1, 2, 3])), vault);
    assert.ok(error instanceof UserError, String(error));
  });

  test("refused: a message that claims to be huge", async (t) => {
    const { error } = await receiveFrom(
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
      await makeVault(t),
    );
    assert.ok(error instanceof UserError, String(error));
    assert.notEqual(error.code, "CONNECTION");
  });

  test("details that this version does not know are not saved", async (t) => {
    const vault = await makeVault(t);
    const kept = { path: "a", link: "b", staged: { deleted: true } };
    const entry = { ...kept, staged: { deleted: true, extra: 1 }, extra: 1 };
    const local = { key: "../x", deleted: true, remote: true, code: "x" };
    await sendManifest(
      { ...manifest, files: [entry], root: "C:/x", ...local, extra: 1 },
      vault,
    );
    const [{ key, ...saved }] = (await vault.list()).snapshots;
    assert.match(key, /^x[0-9a-f]{6}$/);
    assert.deepEqual(saved, { ...manifest, files: [kept] });
  });
});

// These tests use real connections, but only inside this computer.
const hasNetwork = Object.values(os.networkInterfaces())
  .flat()
  .some(({ family, internal }) => family === "IPv4" && !internal);

/** A machine with its own home folder that uses no relay. */
function machine(t, cwd) {
  const home = path.join(tempDir(t), "home");
  write(home, { "config.json": '{ "relay": "off" }' });
  return { cwd, home };
}

/** Starts sharing and waits for the code. */
async function offer(t, args, at) {
  const child = start("out", args, at);
  t.after(() => child.kill());
  let output = "";
  let waiting = () => {};
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (data) => {
      output += data;
      waiting();
    });
  }
  const ended = new Promise((resolve) => {
    child.on("exit", (code) => {
      resolve({ code, output });
      waiting();
    });
  });
  const until = async (pattern) => {
    while (!pattern.test(output)) {
      if (child.exitCode !== null) throw new Error(`It ended: ${output}`);
      await new Promise((resolve) => {
        waiting = resolve;
      });
    }
    return pattern.exec(output);
  };
  const [, code] = await until(new RegExp(`${IN} (t[0-9a-f]{40,})\\s`));
  return { code, ended, until };
}

async function project(t) {
  const cwd = await makeRepo(t, { ".gitignore": ".env\n", "a.txt": "old" });
  const copy = path.join(tempDir(t), "copy");
  fs.cpSync(cwd, copy, { recursive: true });
  write(cwd, { "a.txt": "new", ".env": "K=1" });
  return { here: machine(t, cwd), there: machine(t, copy) };
}

/** Connects like a receiver, but only as far as the test wants. */
function connectWith(code) {
  const { secret, place } = readCode(code);
  return connect({ key: derive(secret, "endpoint"), place });
}

const needsNetwork = { skip: !hasNetwork && "no network" };

test("with relay off, no relay is used", needsNetwork, async (t) => {
  const { EndpointBuilder } = await import("@number0/iroh");
  const { relayMode } = EndpointBuilder.prototype;
  const used = [];
  t.mock.method(EndpointBuilder.prototype, "relayMode", function (mode) {
    used.push(mode.relayMap().urls());
    return relayMode.call(this, mode);
  });
  const key = derive(SECRET, "endpoint");
  const listener = await listen({ key, relay: "off" });
  await listener.close();
  assert.deepEqual(used, [[]]);
});

describe("sharing", { ...parallel, ...needsNetwork }, () => {
  test("a snapshot goes from one machine to another", async (t) => {
    const { here, there } = await project(t);
    const { code, ended } = await offer(t, ["-s"], here);
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    assert.match(received.stdout, /1 updated.*1 added/s);
    assert.equal(read(there.cwd, "a.txt"), "new");
    assert.equal(read(there.cwd, ".env"), "K=1");
    const sent = await ended;
    assert.equal(sent.code, 0, sent.output);
    assert.match(sent.output, /\.env/, "the ignored file is mentioned");
    assert.match(sent.output, /Sent/);
    const unchanged = await run("out", [], there);
    assert.match(unchanged.stdout, /No changes since \S+ main@1/);

    // The other machine is gone now, but the snapshot is in the local store.
    write(there.cwd, { "a.txt": "old" });
    const again = await run("in", [code], there);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(read(there.cwd, "a.txt"), "new");
    assert.equal(
      (await run("in", [], there)).stdout.trim().split("\n").length,
      1,
    );
  });

  test("a received snapshot is synced with the database", async (t) => {
    const { here, there } = await project(t);
    const store = "mongodb://127.0.0.1:9/x?serverSelectionTimeoutMS=200";
    const config = JSON.stringify({ relay: "off", store });
    write(there.home, { "config.json": config });
    const { code } = await offer(t, ["-s"], here);
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    assert.equal(read(there.cwd, "a.txt"), "new");
    assert.match(received.stderr, /^Warning: Not synced\. Cannot open the DB/);
  });

  test("an earlier snapshot can be shared without some of its files", async (t) => {
    const { here, there } = await project(t);
    const saved = await run("out", [], here);
    const [, id] = /Saved (\S+) /.exec(saved.stdout);
    write(here.cwd, { "a.txt": "changed later" });
    const { code, ended } = await offer(t, ["-s", id, "-x", ".env"], here);
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    assert.equal(read(there.cwd, "a.txt"), "new");
    assert.equal(exists(there.cwd, ".env"), false);
    assert.match((await run("in", [], there)).stdout, /1 file .* a\.txt$/m);
    assert.equal((await ended).code, 0);
  });

  test("the code is copied, and not the id", async (t) => {
    const { here, there } = await project(t);
    const copied = [];
    const sharing = answer("out", ["-s"], { ...here, copied });
    while (copied.length === 0) await sleep(20);
    const [code] = copied;
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    const { text } = await sharing;
    assert.ok(text.includes(`${IN} ${code}\n`), text);
    assert.match(text, /\nCode copied\. .*once/);
    assert.equal(copied.length, 1);
  });

  test("a name without a version is saved first, and then sent", async (t) => {
    const { here, there } = await project(t);
    await run("out", ["login-page"], here);
    write(here.cwd, { "a.txt": "newer" });
    const { code, ended } = await offer(t, ["-s", "login-page"], here);
    const received = await run("in", [code], there);
    assert.match(received.stdout, /Received \S+ login-page@2/, received.stderr);
    assert.equal(read(there.cwd, "a.txt"), "newer");
    assert.equal((await ended).code, 0);
  });

  test("a snapshot of another project can be sent by its id", async (t) => {
    const { here, there } = await project(t);
    await run("out", [], here);
    const at = { cwd: tempDir(t), home: here.home };
    const [, id] = /(\S+) +main@1/.exec((await run("in", ["-a"], at)).stdout);
    const { code, ended } = await offer(t, ["-s", id], at);
    const received = await run("in", [code], there);
    assert.match(received.stdout, /Received \S+ main@1/, received.stderr);
    assert.equal((await ended).code, 0);
  });

  test("what cannot be sent is refused, and nothing is saved", async (t) => {
    const { here } = await project(t);
    await run("out", ["-x", ".env"], here);
    write(here.cwd, { "a.txt": "changed later" });
    for (const [args, reason] of [
      [["-s", "main@9"], /no snapshot "main@9"/],
      [["-s", "xabcdef"], /no snapshot "xabcdef"/],
      [["-s", "main@1", "-x", "a.txt"], /nothing left to share/],
      [["-s", "main@1", "-i", "a.txt"], /-i .*-x/],
    ]) {
      const { code, stderr } = await run("out", args, here);
      assert.equal(code, 1, args.join(" "));
      assert.match(stderr, reason);
    }
    const { stdout } = await run("in", [], here);
    assert.equal(stdout.trim().split("\n").length, 1);
  });

  test("a receiver that disappears does not end the sharing", async (t) => {
    const { here, there } = await project(t);
    const { code, ended, until } = await offer(t, ["-s"], here);
    const { secret } = readCode(code);
    const channel = await connectWith(code);
    await channel.write(derive(secret, "token"));
    await channel.read(4); // the description of the snapshot begins
    await channel.close();
    await until(/lost/);
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    assert.equal((await ended).code, 0);
  });

  test("a machine that does not know the code gets nothing", async (t) => {
    const { here, there } = await project(t);
    const { code, ended, until } = await offer(t, ["-s"], here);
    const channel = await connectWith(code);
    await channel.write(randomBytes(32));
    await assert.rejects(channel.read(1));
    await channel.close();
    await until(/refused/i);
    const received = await run("in", [code], there);
    assert.equal(received.code, 0, received.stderr);
    assert.equal((await ended).code, 0);
  });

  test("received files that would replace local edits need a yes", async (t) => {
    const { here, there } = await project(t);
    write(there.cwd, { "a.txt": "local edit" });
    const { code, ended } = await offer(t, ["-s"], here);
    const refused = await run("in", [code], there);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /a\.txt/);
    assert.equal(read(there.cwd, "a.txt"), "local edit");
    // It arrived, so the sender is done. The next step works without it.
    assert.equal((await ended).code, 0);
    assert.equal((await run("in", [code, "-y"], there)).code, 0);
    assert.equal(read(there.cwd, "a.txt"), "new");
  });

  test("if nobody answers, the error says what to check", async () => {
    await assert.rejects(
      connect({ key: randomBytes(32), place: "127.0.0.1:9", timeout: 300 }),
      /Cannot reach the other machine/,
    );
  });

  test("a mistyped code is reported without connecting", async (t) => {
    const { there } = await project(t);
    const { code, stderr } = await run("in", ["t" + "a".repeat(50)], there);
    assert.equal(code, 1);
    assert.match(stderr, /copy it again/i);
  });

  test("without changes there is nothing to share", async (t) => {
    const cwd = await makeRepo(t);
    const { code, stderr } = await run("out", ["-s"], machine(t, cwd));
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`${OUT} -s <id>`));
  });
});
