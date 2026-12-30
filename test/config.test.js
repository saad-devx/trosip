import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadConfig, projectConfig, saveConfig } from "../src/config.js";
import { read, run, tempDir, write } from "./helpers.js";

test("with no config file, snapshots go to the store folder and nothing is excluded", async (t) => {
  const home = tempDir(t);
  assert.deepEqual(await loadConfig(home), {
    store: path.join(home, "store"),
    remote: null,
    off: null,
    exclude: [],
    include: [],
    relay: "on",
  });
});

test("saved settings are read back and other settings are kept", async (t) => {
  const home = tempDir(t);
  await saveConfig(home, { exclude: [".env"] });
  await saveConfig(home, { relay: "off" });
  const config = await loadConfig(home);
  assert.deepEqual(config.exclude, [".env"]);
  assert.equal(config.relay, "off");
});

test("setting a value to null returns it to the default", async (t) => {
  const home = tempDir(t);
  await saveConfig(home, { exclude: [".env"], include: ["certs"] });
  await saveConfig(home, { exclude: null });
  assert.deepEqual((await loadConfig(home)).exclude, []);
  assert.deepEqual(JSON.parse(read(home, "config.json")), {
    include: ["certs"],
  });
});

test("the settings can hold a password, so only their owner can read them", async (t) => {
  if (process.platform === "win32") return t.skip("Windows has no file modes");
  const home = tempDir(t);
  const file = path.join(home, "config.json");
  write(home, { "config.json": "{}" });
  fs.chmodSync(file, 0o644);
  await saveConfig(home, { relay: "off" });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("the settings are shown without the password", async (t) => {
  const home = tempDir(t);
  const remote = "mongodb://me:secret-word@db.example.org/x?tls=true";
  for (const [off, shown] of [
    [undefined, /remote +mongodb:\/\/db\.example\.org\/x\n/],
    ["remote", /remote +off \(mongodb:\/\/db\.example\.org\/x\)\n/],
  ]) {
    write(home, { "config.json": JSON.stringify({ remote, off }) });
    for (const args of [[], ["remote"]]) {
      const { code, stdout } = await run("config", args, { cwd: home, home });
      assert.equal(code, 0);
      assert.match(stdout, shown);
      assert.ok(!stdout.includes("secret-word"), stdout);
    }
  }
});

test("a database that version 0.3 had as its store is the remote", async (t) => {
  const home = tempDir(t);
  const remote = "mongodb://db.example.org/x";
  const old = { store: remote, relay: "off" };
  write(home, { "config.json": JSON.stringify(old) });
  const config = await loadConfig(home);
  assert.equal(config.store, path.join(home, "store"));
  assert.equal(config.remote, remote);
  await saveConfig(home, { relay: null });
  assert.deepEqual(JSON.parse(read(home, "config.json")), { remote });
});

test("a config file that is not valid JSON is reported by path", async (t) => {
  const home = tempDir(t);
  write(home, { "config.json": "{ store: }" });
  await assert.rejects(loadConfig(home), (error) =>
    error.message.includes(path.join(home, "config.json")),
  );
});

test("a misspelled setting is an error, not ignored", async (t) => {
  const home = tempDir(t);
  write(home, { "config.json": '{ "excludes": [".env"] }' });
  await assert.rejects(loadConfig(home), /excludes/);
});

test("a setting of the wrong type is an error", async (t) => {
  const home = tempDir(t);
  for (const [text, reason] of [
    ['{ "exclude": ".env" }', /"exclude" must be a list/],
    ['{ "off": "both" }', /"off" must be store or remote/],
  ]) {
    write(home, { "config.json": text });
    await assert.rejects(loadConfig(home), reason);
  }
});

test("a project file can add exclude and include patterns", async (t) => {
  const root = tempDir(t);
  write(root, {
    ".trosip.json": '{ "exclude": [".env"], "include": ["certs"] }',
  });
  assert.deepEqual(await projectConfig(root), {
    exclude: [".env"],
    include: ["certs"],
  });
});

test("a project file cannot redirect the store or the relay", async (t) => {
  const root = tempDir(t);
  write(root, { ".trosip.json": '{ "store": "/tmp/elsewhere" }' });
  await assert.rejects(projectConfig(root), /store/);
});

test("a project without a project file has no patterns", async (t) => {
  assert.deepEqual(await projectConfig(tempDir(t)), {
    exclude: [],
    include: [],
  });
});
