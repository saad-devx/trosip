import assert from "node:assert/strict";
import crypto, { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { openStorage } from "../src/storage.js";
import { chunksOf, MAX_CHUNK, openVault } from "../src/vault.js";
import { tempDir } from "./helpers.js";

async function setup(t) {
  const home = tempDir(t);
  const dir = path.join(home, "store");
  const storage = await openStorage(dir);
  const vault = await openVault({ home, storage });
  const put = (content) => vault.putFile([Buffer.from(content)]);
  const get = async (entry) => {
    const parts = [];
    for await (const part of vault.readFile(entry)) parts.push(part);
    return Buffer.concat(parts);
  };
  const objects = () => storage.list("objects");
  return { home, dir, storage, vault, put, get, objects };
}

const manifest = (files, extra = {}) => ({
  name: "main",
  time: "2026-01-02T03:04:05.000Z",
  project: { name: "demo", ids: ["example.org/demo"] },
  files,
  ...extra,
});

// All bytes of every file in the store, names included.
function everything(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const file = path.join(e.parentPath, e.name);
      return file + fs.readFileSync(file).toString("latin1");
    })
    .join("\n");
}

// Repeatable bytes that do not compress and do not repeat.
function noise(size) {
  const parts = [];
  for (let i = 0; i * 64 < size; i++) {
    parts.push(createHash("sha512").update(`seed${i}`).digest());
  }
  return Buffer.concat(parts).subarray(0, size);
}

/** Cuts content that arrives in small parts, as it does from a disk. */
function split(content) {
  const parts = [];
  for (let start = 0; start < content.length; start += 65_536) {
    parts.push(content.subarray(start, start + 65_536));
  }
  return Array.fromAsync(chunksOf(Readable.from(parts)));
}

const hashOf = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("a small file is one chunk", async () => {
  const chunks = await split(Buffer.from("hello"));
  assert.deepEqual(chunks.map(String), ["hello"]);
});

test("an empty file has no chunks", async () => {
  assert.equal((await split(Buffer.alloc(0))).length, 0);
});

test("chunks of a large file join back to the same bytes", async () => {
  const content = noise(9_000_000);
  const chunks = await split(content);
  assert.ok(chunks.length > 2, `expected several chunks, got ${chunks.length}`);
  assert.ok(Buffer.concat(chunks).equals(content));
  assert.ok(chunks.every((chunk) => chunk.length <= MAX_CHUNK));
});

test("a run of identical bytes is still split at the size limit", async () => {
  const chunks = await split(Buffer.alloc(MAX_CHUNK * 2 + 10));
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= MAX_CHUNK));
});

test("a file is cut in the same places however it arrives", async () => {
  const content = noise(9_000_000);
  const whole = await Array.fromAsync(chunksOf([content]));
  assert.deepEqual((await split(content)).map(hashOf), whole.map(hashOf));
});

test("inserting bytes near the start keeps most chunks the same", async () => {
  const before = noise(16_000_000);
  const after = Buffer.concat([
    before.subarray(0, 1000),
    Buffer.from("inserted"),
    before.subarray(1000),
  ]);
  const known = new Set((await split(before)).map(hashOf));
  const next = (await split(after)).map(hashOf);
  const fresh = next.filter((hash) => !known.has(hash)).length;
  assert.ok(fresh <= 2, `${fresh} of ${next.length} chunks changed`);
});

test("a stored file is read back byte for byte", async (t) => {
  const { put, get } = await setup(t);
  const content = Buffer.from([0, 1, 2, 255, 254, 13, 10, 0]);
  assert.deepEqual(await get(await put(content)), content);
});

test("a file larger than one chunk is read back byte for byte", async (t) => {
  const { put, get, objects } = await setup(t);
  const content = randomBytes(9_000_000);
  const entry = await put(content);
  assert.ok((await objects()).length > 1);
  assert.ok((await get(entry)).equals(content));
});

test("parts that do not add up to the recorded hash are refused", async (t) => {
  const { put, get } = await setup(t);
  const file = await put(randomBytes(5_000_000));
  const mixedUp = { ...file, chunks: file.chunks.toReversed() };
  await assert.rejects(get(mixedUp), /damaged/);
});

test("an empty file needs no object", async (t) => {
  const { put, get, objects } = await setup(t);
  const entry = await put("");
  assert.equal(entry.size, 0);
  assert.equal((await get(entry)).length, 0);
  assert.deepEqual(await objects(), []);
});

test("the recorded hash is the SHA-256 of the file", async (t) => {
  const { put } = await setup(t);
  const entry = await put("hello");
  assert.equal(
    entry.hash,
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  );
  assert.equal(entry.size, 5);
});

test("identical files are stored once", async (t) => {
  const { put, objects } = await setup(t);
  const first = await put("same content");
  const second = await put("same content");
  assert.equal((await objects()).length, 1);
  assert.deepEqual(first, second);
});

test("neither content, file names nor content hashes are visible in the store", async (t) => {
  const { dir, vault, put } = await setup(t);
  const secret = "DATABASE_PASSWORD=correct-horse";
  const { size, hash } = await put(secret);
  await vault.save(manifest([{ path: "config/secret-name.txt", size, hash }]));
  const bytes = everything(dir);
  const plainHash = hashOf(secret);
  for (const text of ["correct-horse", "secret-name", plainHash]) {
    assert.ok(!bytes.includes(text), `"${text}" is readable in the store`);
  }
  assert.ok(!bytes.includes(plainHash.slice(2)));
});

test("text is compressed", async (t) => {
  const { storage, put, objects } = await setup(t);
  await put("const value = compute(value);\n".repeat(1000));
  const { length } = await storage.get((await objects())[0]);
  assert.ok(length < 3000, `30,000 bytes became ${length}`);
});

test("content that cannot be compressed grows by less than 64 bytes", async (t) => {
  const { storage, put, objects } = await setup(t);
  await put(randomBytes(50_000));
  const { length } = await storage.get((await objects())[0]);
  assert.ok(length < 50_064, `50,000 bytes became ${length}`);
});

test("a changed object is refused, not returned", async (t) => {
  const { dir, put, get, objects } = await setup(t);
  const entry = await put("important");
  const file = path.join(dir, (await objects())[0]);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length - 20] ^= 1;
  fs.writeFileSync(file, bytes);
  await assert.rejects(get(entry), /damaged/);
});

test("two objects that were swapped are refused", async (t) => {
  const { dir, put, get, objects } = await setup(t);
  const entry = await put("first");
  const [a] = await objects();
  await put("second");
  const b = (await objects()).find((key) => key !== a);
  fs.copyFileSync(path.join(dir, b), path.join(dir, a));
  await assert.rejects(get(entry), /damaged/);
});

test("a missing object is reported", async (t) => {
  const { dir, put, get, objects } = await setup(t);
  const entry = await put("gone");
  fs.rmSync(path.join(dir, (await objects())[0]));
  await assert.rejects(get(entry), /missing/);
});

test("a store can be opened on another computer only with its own key", async (t) => {
  const { home, storage } = await setup(t);
  const other = await setup(t);
  const [name] = fs.readdirSync(path.join(home, "keys"));
  const [wrong] = fs.readdirSync(path.join(other.home, "keys"));
  const file = path.join(other.home, "keys", name);
  const open = () => openVault({ home: other.home, storage });
  const namesTheFile = ({ message }) => message.includes(file);
  await assert.rejects(open(), namesTheFile);
  fs.copyFileSync(path.join(other.home, "keys", wrong), file);
  await assert.rejects(open(), namesTheFile);
  fs.copyFileSync(path.join(home, "keys", name), file);
  await open();
  await openVault({ home: other.home, storage: other.storage });
});

/** Opens one store as different computers do. A database has a password. */
async function withPassword(t) {
  const dir = path.join(tempDir(t), "store");
  const storage = await openStorage(dir);
  const open = (home, password, relock) =>
    openVault({ home, storage: { ...storage, password }, relock });
  return { dir, storage, open, home: () => tempDir(t) };
}

test("the password of a database opens its store on another computer", async (t) => {
  const { dir, open, home } = await withPassword(t);
  const [here, there] = [home(), home()];
  const first = await open(here, "pass-word");
  const saved = await first.save(manifest([]));
  await assert.rejects(open(there, "pass-ward"), /trosip remote.*same address/);
  assert.ok(!fs.existsSync(path.join(there, "keys")));
  const second = await open(there, "pass-word");
  assert.deepEqual((await second.list()).snapshots, [saved]);

  // Whoever sees the store must find neither the password nor the key.
  const [name] = fs.readdirSync(path.join(here, "keys"));
  const key = fs.readFileSync(path.join(here, "keys", name), "utf8").trim();
  const bytes = everything(dir);
  const raw = Buffer.from(key, "hex").toString("latin1");
  for (const text of ["pass-word", hashOf("pass-word"), key, raw]) {
    assert.ok(!bytes.includes(text));
  }
});

test("a new password opens the store after a computer with the key has set it", async (t) => {
  const { open, home } = await withPassword(t);
  const joined = home();
  await open(home(), "old");
  await open(joined, "old");
  await open(joined, "new"); // it has the key now, so any password works
  await assert.rejects(open(home(), "new"), /same address/);
  await open(joined, "new", true);
  await open(home(), "new");
  await assert.rejects(open(home(), "old"), /same address/);
});

test("a database from an older version can be opened with its password too", async (t) => {
  const { storage, open, home } = await withPassword(t);
  const here = home();
  await openVault({ home: here, storage });
  const { check } = JSON.parse(await storage.get("format"));
  const old = Buffer.from(JSON.stringify({ version: 1, check }));
  await storage.put("format", old);
  await assert.rejects(open(home(), "word"), /same address/);
  await openVault({ home: here, storage });
  assert.deepEqual(await storage.get("format"), old, "a folder stays as it is");
  await open(here, "word");
  await open(home(), "word");
});

test("a database without a password needs the key file", async (t) => {
  const { open, home } = await withPassword(t);
  await open(home(), "");
  const there = home();
  await assert.rejects(
    open(there, ""),
    ({ message }) =>
      message.includes(`Copy this file`) &&
      message.includes(path.join(there, "keys")),
  );
});

test("a store cannot make the tool use another file as its key", async (t) => {
  const { home, storage } = await setup(t);
  fs.writeFileSync(path.join(home, "known.txt"), "00".repeat(32));
  const format = { version: 1, check: "../known.txt" };
  await storage.put("format", Buffer.from(JSON.stringify(format)));
  await assert.rejects(openVault({ home, storage }), /known\.txt/);
});

test("a store that several processes create at once gets one key", async (t) => {
  const home = tempDir(t);
  const vaults = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const storage = await openStorage(path.join(home, "store"));
      return openVault({ home, storage });
    }),
  );
  assert.equal(fs.readdirSync(path.join(home, "keys")).length, 1);
  await Promise.all(vaults.map((vault) => vault.save(manifest([]))));
  for (const vault of vaults) {
    const { snapshots, damaged } = await vault.list();
    assert.deepEqual([snapshots.length, damaged.length], [6, 0]);
  }
});

test("a snapshot that was renamed in the store is refused", async (t) => {
  const { dir, vault, put } = await setup(t);
  const files = [{ path: "a", ...(await put("a")) }];
  const saved = await vault.save(manifest(files));
  fs.copyFileSync(
    path.join(dir, "snapshots", saved.key),
    path.join(dir, "snapshots", "x1"),
  );
  const { snapshots, damaged } = await vault.list();
  assert.deepEqual(snapshots, [saved]);
  assert.deepEqual(damaged, ["x1"]);
});

test("a lost key file is reported and not replaced by a new key", async (t) => {
  const { home, storage } = await setup(t);
  fs.rmSync(path.join(home, "keys"), { recursive: true });
  await assert.rejects(openVault({ home, storage }), /key/);
  assert.ok(!fs.existsSync(path.join(home, "keys")));
});

test("the same store and key can be opened again", async (t) => {
  const { home, storage, put, get } = await setup(t);
  const entry = await put("still here");
  await openVault({ home, storage });
  assert.equal(String(await get(entry)), "still here");
});

test("a saved snapshot is listed with what was saved", async (t) => {
  const { vault, put } = await setup(t);
  const { size, hash } = await put("x");
  const files = [{ path: "x.txt", size, hash }];
  const saved = await vault.save(manifest(files));
  assert.equal(saved.name, "main");
  assert.deepEqual(saved.files, files);
  assert.deepEqual((await vault.list()).snapshots, [saved]);
});

test("snapshots are listed newest first", async (t) => {
  const { vault } = await setup(t);
  const at = (time) => vault.save(manifest([], { time }));
  const middle = await at("2026-01-02T00:00:00.000Z");
  const newest = await at("2026-01-03T00:00:00.000Z");
  const oldest = await at("2026-01-01T00:00:00.000Z");
  const { snapshots } = await vault.list();
  assert.deepEqual(snapshots, [newest, middle, oldest]);
});

test("versions count up for each name in each project", async (t) => {
  const { vault } = await setup(t);
  const save = async (name, ids, root) =>
    (
      await vault.save(
        manifest([], { name, project: { name: "x", ids, root } }),
      )
    ).version;
  assert.equal(await save("main", ["a"]), 1);
  assert.equal(await save("main", ["a", "b"]), 2);
  assert.equal(await save("main", ["b"]), 3, "b belongs to the same project");
  assert.equal(await save("other", ["a"]), 1);
  assert.equal(await save("main", ["c"]), 1);
  const folder = tempDir(t);
  assert.equal(await save("main", [], folder), 1);
  assert.equal(await save("main", [], folder), 2);
});

test("snapshots that are saved at the same time get different versions", async (t) => {
  const { vault } = await setup(t);
  const saved = await Promise.all(
    Array.from({ length: 5 }, () => vault.save(manifest([]))),
  );
  const versions = saved.map(({ version }) => version).sort();
  assert.deepEqual(versions, [1, 2, 3, 4, 5]);
});

test("a snapshot keeps the version it had on another machine, if that is free", async (t) => {
  const { vault } = await setup(t);
  const save = async (version) =>
    (await vault.save(manifest([], { version }))).version;
  assert.equal(await save(3), 3);
  assert.equal(await save(3), 4);
  assert.equal(await save(2), 2);
  assert.equal(await save(undefined), 5);
});

test("every snapshot gets a short id that is not in use", async (t) => {
  const { vault, storage } = await setup(t);
  const save = async () => (await vault.save(manifest([]))).key;
  assert.match(await save(), /^x[0-9a-f]{6}$/);

  await storage.put("snapshots/xbbbbbb", Buffer.from("damaged"));
  await vault.write([{ key: "xdddddd", time: "2026", deleted: true }]);
  const real = crypto.randomBytes;
  const drawn = ["aaaaaa", "aaaaaa", "bbbbbb", "dddddd", "cccccc"];
  crypto.randomBytes = (size) =>
    size === 3 ? Buffer.from(drawn.shift(), "hex") : real(size);
  syncBuiltinESMExports();
  t.after(() => {
    crypto.randomBytes = real;
    syncBuiltinESMExports();
  });
  assert.deepEqual([await save(), await save()], ["xaaaaaa", "xcccccc"]);
});

test("a snapshot with an id is saved as it is, and only with its content", async (t) => {
  const { vault, put, storage, objects } = await setup(t);
  await vault.save(manifest([]));
  const files = [{ path: "a", ...(await put("a")) }];
  const synced = { ...manifest(files), key: "x000001", version: 1 };
  await vault.save(synced);
  const { snapshots } = await vault.list();
  const versions = snapshots.map(({ version }) => version);
  assert.deepEqual([versions, snapshots.length], [[1, 1], 2]);
  assert.deepEqual(
    snapshots.find(({ key }) => key === "x000001"),
    synced,
  );
  await storage.remove(await objects());
  await assert.rejects(vault.save({ ...synced, key: "x000002" }), /deleted/);
});

test("a deleted snapshot leaves a mark, which keeps its id but no content", async (t) => {
  const { vault, put, objects } = await setup(t);
  const { size, hash } = await put("x");
  const { key, time } = await vault.save(manifest([{ path: "a", size, hash }]));
  const mark = { key, time, deleted: true };
  await vault.write([mark]);
  const { snapshots, deleted } = await vault.list();
  assert.deepEqual([snapshots, deleted], [[], [mark]]);
  await vault.remove([]);
  assert.deepEqual(await objects(), []);
  await vault.remove([key]);
  assert.deepEqual((await vault.list()).deleted, []);
});

test("a new version is always higher than those that are left", async (t) => {
  const { vault } = await setup(t);
  const save = () => vault.save(manifest([]));
  const first = await save();
  await save();
  await save();
  await vault.remove([first.key]);
  assert.equal((await save()).version, 4);
});

test("deleting a snapshot keeps what others have staged", async (t) => {
  const { vault, put, get, objects } = await setup(t);
  const content = randomBytes(5_000_000); // more than one chunk
  const staged = { mode: "100644", ...(await put(content)) };
  const entry = (extra) => ({ path: "a.txt", deleted: true, staged, ...extra });
  const first = await vault.save(manifest([entry()]));
  const second = await vault.save(manifest([entry({ base: "x" })]));
  await vault.remove([first.key]);
  assert.ok((await get(staged)).equals(content));
  await vault.remove([second.key]);
  assert.deepEqual(await objects(), []);
  await assert.rejects(vault.save(manifest([entry()])), /was deleted/);
});

test("deleting a snapshot frees only content that nothing else uses", async (t) => {
  const { vault, put, get, objects } = await setup(t);
  const shared = await put("shared");
  const only = await put("only in the first");
  const entry = ({ size, hash }, name) => ({ path: name, size, hash });
  const files = [entry(shared, "a"), entry(only, "b")];
  const { key } = await vault.save(manifest(files));
  await vault.save(manifest([entry(shared, "a")]));
  assert.equal((await objects()).length, 2);
  await vault.remove([key]);
  assert.equal((await objects()).length, 1);
  assert.equal(String(await get(shared)), "shared");
  assert.equal((await vault.list()).snapshots.length, 1);
});

test("no content is deleted while another snapshot cannot be read", async (t) => {
  const { dir, vault, put, objects } = await setup(t);
  const { size, hash } = await put("needed by the damaged one");
  const files = [{ path: "a", size, hash }];
  const damaged = await vault.save(manifest(files));
  const other = await vault.save(manifest([]));
  fs.appendFileSync(path.join(dir, "snapshots", damaged.key), "x");
  await vault.remove([other.key]);
  assert.equal((await objects()).length, 1);
});

test("a read error of the store stops, and deletes no content", async (t) => {
  const { home, storage, vault, put, get } = await setup(t);
  const content = await put("needed");
  await vault.save(manifest([{ path: "a", ...content }]));
  const other = await vault.save(manifest([]));
  const getAll = async () => {
    throw new Error("EIO: i/o error, read");
  };
  const offline = await openVault({ home, storage: { ...storage, getAll } });
  await assert.rejects(offline.list(), /EIO/);
  await assert.rejects(offline.remove([other.key]), /EIO/);
  assert.equal(String(await get(content)), "needed");
});

test("a damaged snapshot does not hide the others", async (t) => {
  const { dir, vault } = await setup(t);
  const bad = await vault.save(manifest([]));
  const good = await vault.save(manifest([]));
  fs.writeFileSync(path.join(dir, "snapshots", bad.key), "garbage");
  const { snapshots, damaged } = await vault.list();
  assert.deepEqual(snapshots, [good]);
  assert.deepEqual(damaged, [bad.key]);
});

test("saving fails if content was deleted after it was stored", async (t) => {
  const { vault, put, storage, objects } = await setup(t);
  const { size, hash } = await put("removed by another process");
  await storage.remove(await objects());
  await assert.rejects(
    vault.save(manifest([{ path: "a", size, hash }])),
    (error) => error.code === "CONTENT_GONE",
  );
  assert.equal((await vault.list()).snapshots.length, 0);
});

test("content packed on one machine can be stored on another", async (t) => {
  const a = await setup(t);
  const b = await setup(t);
  const entry = await a.put("sent to a friend");
  const packed = await a.vault.packed(entry.hash);
  assert.deepEqual(await b.vault.missing([entry.hash]), [entry.hash]);
  await b.vault.putPacked(entry.hash, entry.size, packed);
  assert.deepEqual(await b.vault.missing([entry.hash]), []);
  assert.equal(String(await b.get(entry)), "sent to a friend");
});

test("packed content that does not match its hash is refused", async (t) => {
  const { vault, put, objects } = await setup(t);
  const good = await put("good");
  const other = hashOf("evil");
  const packed = await vault.packed(good.hash);
  await assert.rejects(vault.putPacked(other, 4, packed), /match/);
  assert.equal((await objects()).length, 1);
});

test("packed content that expands past its stated size is refused", async (t) => {
  const { vault, put } = await setup(t);
  const bomb = await put("0".repeat(200_000));
  const packed = await vault.packed(bomb.hash);
  await assert.rejects(vault.putPacked(bomb.hash, 10, packed), /match/);
});
