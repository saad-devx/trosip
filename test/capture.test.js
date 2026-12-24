import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { capture } from "../src/capture.js";
import { remoteId } from "../src/git.js";
import { splitList } from "../src/helpers.js";
import {
  git,
  holdFile,
  isRoot,
  makeRepo,
  makeVault,
  parallel,
  tempDir,
  write,
} from "./helpers.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

async function snap(t, cwd, options = {}) {
  const result = await capture({
    cwd,
    vault: await makeVault(t),
    paths: [],
    exclude: [],
    include: [],
    ...options,
  });
  const files = Object.fromEntries(
    result.snapshot.files.map((file) => [file.path, file]),
  );
  return { ...result, files, names: Object.keys(files) };
}

describe("capture", parallel, () => {
  test("captures modified, staged, untracked and deleted files, and nothing else", async (t) => {
    const repo = await makeRepo(t, {
      "same.js": "same",
      "modified.js": "old",
      "staged.js": "old",
      "deleted.js": "old",
    });
    write(repo, { "modified.js": "new", "staged.js": "new", "new.js": "new" });
    await git(repo, "add", "staged.js");
    fs.rmSync(path.join(repo, "deleted.js"));
    const { names, files } = await snap(t, repo);
    assert.deepEqual(names, [
      "deleted.js",
      "modified.js",
      "new.js",
      "staged.js",
    ]);
    assert.equal(files["modified.js"].hash, sha256("new"));
    assert.equal(files["staged.js"].hash, sha256("new"));
    assert.equal(files["new.js"].hash, sha256("new"));
    assert.equal(files["deleted.js"].deleted, true);
    assert.equal(files["modified.js"].deleted, undefined);
  });

  test("records the git blob a file is based on, so a restore can detect other edits", async (t) => {
    const repo = await makeRepo(t, { "a.txt": "one\n", "b.txt": "two\n" });
    write(repo, { "a.txt": "changed", "new.txt": "new" });
    fs.rmSync(path.join(repo, "b.txt"));
    const { files } = await snap(t, repo);
    // git hash-object of "one\n" and "two\n"
    assert.equal(
      files["a.txt"].base,
      "5626abf0f72e58d7a153368ba57db4c673c0e171",
    );
    assert.equal(
      files["b.txt"].base,
      "f719efd430d52bcfc8566a43b2eb655688d38871",
    );
    assert.equal(files["new.txt"].base, undefined);
  });

  test("a file that was staged and then edited is saved in both versions", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "staged" });
    await git(repo, "add", "a.txt");
    write(repo, { "a.txt": "on disk" });
    const { files } = await snap(t, repo);
    assert.equal(files["a.txt"].hash, sha256("on disk"));
    assert.deepEqual(files["a.txt"].staged, {
      mode: "100644",
      size: 6,
      hash: sha256("staged"),
    });
  });

  test("a file removed from git but still on disk is saved, not marked deleted", async (t) => {
    const repo = await makeRepo(t);
    await git(repo, "rm", "-q", "--cached", "a.txt");
    const { names, files } = await snap(t, repo);
    assert.deepEqual(names, ["a.txt"]);
    assert.equal(files["a.txt"].deleted, undefined);
    assert.equal(files["a.txt"].hash, sha256("one\n"));
  });

  test("a file that was staged and then deleted keeps its staged version", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { "temp.txt": "x" });
    await git(repo, "add", "temp.txt");
    fs.rmSync(path.join(repo, "temp.txt"));
    const { files } = await snap(t, repo);
    assert.equal(files["temp.txt"].deleted, true);
    assert.equal(files["temp.txt"].staged.hash, sha256("x"));
  });

  test("a renamed file is a deletion and a new file", async (t) => {
    const repo = await makeRepo(t);
    await git(repo, "mv", "a.txt", "b.txt");
    const { files } = await snap(t, repo);
    assert.equal(files["a.txt"].deleted, true);
    assert.equal(files["b.txt"].hash, sha256("one\n"));
  });

  test("a name that only changed its case is a deletion and a new file", async (t) => {
    const repo = await makeRepo(t, { "Name.txt": "x" });
    await git(repo, "mv", "Name.txt", "name.txt");
    const { files } = await snap(t, repo);
    assert.equal(files["Name.txt"].deleted, true);
    assert.equal(files["name.txt"].hash, sha256("x"));
  });

  test(".env files are included by default although git ignores them", async (t) => {
    const repo = await makeRepo(t, {
      ".gitignore": ".env\n",
      "apps/web/index.js": "",
    });
    write(repo, { ".env": "KEY=1", "apps/web/.env": "KEY=2" });
    const { names, files } = await snap(t, repo);
    assert.deepEqual(names, [".env", "apps/web/.env"]);
    assert.equal(files[".env"].hash, sha256("KEY=1"));
    assert.equal(files[".env"].ignored, true);
  });

  test("ignored folders are left out and reported", async (t) => {
    const repo = await makeRepo(t, {
      ".gitignore": "node_modules/\ncerts/\ndist/*\n",
    });
    write(repo, {
      "node_modules/pkg/index.js": "x",
      "certs/dev.pem": "x",
      "dist/bundle.js": "x",
      "dist/assets/a.js": "x",
    });
    const { names, skipped } = await snap(t, repo);
    assert.deepEqual(names, []);
    assert.deepEqual(skipped.folders, ["certs", "dist", "node_modules"]);
  });

  test("an ignored folder can be included by name or by a path inside it", async (t) => {
    const repo = await makeRepo(t, {
      ".gitignore": "certs/\nlocal/\nnode_modules/\n",
    });
    write(repo, {
      "certs/dev.pem": "x",
      "certs/deep/ca.pem": "x",
      "local/a.json": "x",
      "local/b.log": "x",
      "node_modules/pkg/index.js": "x",
    });
    const { names, skipped } = await snap(t, repo, {
      include: ["certs", "local/*.json"],
    });
    assert.deepEqual(names, [
      "certs/deep/ca.pem",
      "certs/dev.pem",
      "local/a.json",
    ]);
    assert.deepEqual(skipped.folders, ["node_modules"]);
  });

  test("exclude patterns leave out changed, deleted and ignored files", async (t) => {
    const repo = await makeRepo(t, {
      ".gitignore": ".env\n",
      "keep.js": "old",
      "drop/a.js": "old",
      "drop/b.js": "old",
    });
    write(repo, { ".env": "KEY=1", "keep.js": "new", "drop/a.js": "new" });
    fs.rmSync(path.join(repo, "drop/b.js"));
    const { names, skipped } = await snap(t, repo, {
      exclude: [".env", "drop"],
    });
    assert.deepEqual(names, ["keep.js"]);
    assert.deepEqual(skipped.excluded, [".env", "drop/a.js", "drop/b.js"]);
  });

  test("files that the operating system creates are never saved", async (t) => {
    const repo = await makeRepo(t);
    write(repo, { ".DS_Store": "x", "img/Thumbs.db": "x", "real.txt": "x" });
    // macOS keeps the picture of a folder in a file with this name.
    if (process.platform !== "win32") write(repo, { "Icon\r": "x" });
    assert.deepEqual((await snap(t, repo)).names, ["real.txt"]);
  });

  test("file names with spaces, quotes and other alphabets are kept", async (t) => {
    const repo = await makeRepo(t);
    const names = ["it's here.txt", "with space.txt", "فائل.txt", "日本/é.txt"];
    write(repo, Object.fromEntries(names.map((name) => [name, "x"])));
    assert.deepEqual((await snap(t, repo)).names.sort(), [...names].sort());
  });

  test("run from a subfolder, it still saves the whole project", async (t) => {
    const repo = await makeRepo(t, { "a.txt": "1", "deep/er/b.txt": "1" });
    write(repo, { "a.txt": "2", "deep/er/b.txt": "2" });
    const { names, snapshot } = await snap(t, path.join(repo, "deep/er"));
    assert.deepEqual(names, ["a.txt", "deep/er/b.txt"]);
    assert.equal(snapshot.project.root, repo);
  });

  test("works before the first commit", async (t) => {
    const repo = tempDir(t);
    await git(repo, "init", "-q", "-b", "main");
    write(repo, { "a.txt": "x" });
    const { names, snapshot } = await snap(t, repo);
    assert.deepEqual(names, ["a.txt"]);
    assert.deepEqual(snapshot.git, { branch: "main", head: null });
  });

  test("records the branch and commit, and no branch on a detached HEAD", async (t) => {
    const repo = await makeRepo(t);
    const head = (await git(repo, "rev-parse", "HEAD")).trim();
    assert.deepEqual((await snap(t, repo)).snapshot.git, {
      branch: "main",
      head,
    });
    await git(repo, "checkout", "-q", "--detach");
    assert.deepEqual((await snap(t, repo)).snapshot.git, {
      branch: null,
      head,
    });
  });

  test("a file with merge conflicts is saved as it is on disk", async (t) => {
    const repo = await makeRepo(t);
    await git(repo, "checkout", "-q", "-b", "other");
    write(repo, { "a.txt": "other\n" });
    await git(repo, "commit", "-qam", "other");
    await git(repo, "checkout", "-q", "main");
    write(repo, { "a.txt": "main\n" });
    await git(repo, "commit", "-qam", "main");
    await assert.rejects(git(repo, "merge", "other"));
    const { files } = await snap(t, repo);
    const onDisk = fs.readFileSync(path.join(repo, "a.txt"), "utf8");
    assert.match(onDisk, /<<<<<<</);
    assert.equal(files["a.txt"].hash, sha256(onDisk));
  });

  test("another repository inside the project is left out and reported", async (t) => {
    const repo = await makeRepo(t);
    const nested = path.join(repo, "nested");
    fs.mkdirSync(nested);
    await git(nested, "init", "-q");
    write(nested, { "x.txt": "x" });
    const { names, skipped } = await snap(t, repo);
    assert.deepEqual(names, []);
    assert.deepEqual(skipped.repositories, ["nested"]);
  });

  test("a file that cannot be read stops the snapshot, with a way around it", async (t) => {
    if (isRoot) return t.skip("root can read every file");
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "2", "my locked.txt": "x" });
    const release = holdFile(path.join(repo, "my locked.txt"));
    try {
      const exclude = [];
      await assert.rejects(snap(t, repo), ({ message }) => {
        assert.match(message, /my locked\.txt/);
        exclude.push(...splitList(/-x "(.+)"/.exec(message)[1]));
        return true;
      });
      const { names } = await snap(t, repo, { exclude });
      assert.deepEqual(names, ["a.txt"]);
    } finally {
      release();
    }
  });

  test("the executable bit is recorded, also on Windows", async (t) => {
    const repo = await makeRepo(t, { "run.sh": "#!/bin/sh\n", "a.txt": "1" });
    await git(repo, "update-index", "--chmod=+x", "run.sh");
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(repo, "run.sh"), 0o755);
    }
    await git(repo, "commit", "-qm", "executable");
    write(repo, { "run.sh": "#!/bin/sh\necho hi\n", "a.txt": "2" });
    const { files } = await snap(t, repo);
    assert.equal(files["run.sh"].mode & 0o111, 0o111);
    assert.equal(files["a.txt"].mode & 0o111, 0);
  });

  test("a symbolic link is saved as a link, not as the file it points to", async (t) => {
    const repo = await makeRepo(t);
    try {
      fs.symlinkSync("a.txt", path.join(repo, "link.txt"));
    } catch (error) {
      if (error.code === "EPERM")
        return t.skip("no permission to create links");
      throw error;
    }
    const { files } = await snap(t, repo);
    assert.equal(files["link.txt"].link, "a.txt");
    assert.equal(files["link.txt"].hash, undefined);
  });

  test("a file named through a linked folder is saved under its own path", async (t) => {
    const repo = await makeRepo(t, { "real/a.txt": "1" });
    write(repo, { "real/a.txt": "2" });
    fs.symlinkSync(
      path.join(repo, "real"),
      path.join(repo, "linked"),
      "junction",
    );
    const { names } = await snap(t, repo, { paths: ["linked/a.txt"] });
    assert.deepEqual(names, ["real/a.txt"]);
    const outside = tempDir(t);
    write(outside, { "b.txt": "x" });
    fs.symlinkSync(outside, path.join(repo, "away"), "junction");
    await assert.rejects(
      snap(t, repo, { paths: ["away/b.txt"] }),
      /outside the project/,
    );
  });

  test("a pipe is left out", async (t) => {
    if (process.platform === "win32") return t.skip("Windows has none");
    const repo = await makeRepo(t);
    write(repo, { "a.txt": "2" });
    execFileSync("mkfifo", [path.join(repo, "pipe")]);
    const { names } = await snap(t, repo, { paths: ["pipe", "a.txt"] });
    assert.deepEqual(names, ["a.txt"]);
  });

  test("marks files whose CRLF line endings exist only in the working copy", async (t) => {
    const repo = await makeRepo(t, { "a.txt": "1\n2\n", "bin.dat": "x" });
    await git(repo, "config", "core.autocrlf", "true");
    write(repo, {
      "a.txt": "1\r\nchanged\r\n",
      "lf.txt": "1\n2\n",
      "bin.dat": Buffer.from("a\r\n\0b\r\n"),
    });
    const converted = await snap(t, repo);
    assert.equal(converted.files["a.txt"].crlf, true);
    assert.equal(converted.files["lf.txt"].crlf, undefined);
    assert.equal(converted.files["bin.dat"].crlf, undefined);
    await git(repo, "config", "core.autocrlf", "false");
    const kept = await snap(t, repo);
    assert.equal(kept.files["a.txt"].crlf, undefined);
  });

  test("named files are saved even if they did not change, and nothing else is", async (t) => {
    const repo = await makeRepo(t, { "same.txt": "1", "changed.txt": "1" });
    write(repo, { "changed.txt": "2" });
    assert.deepEqual((await snap(t, repo, { paths: ["same.txt"] })).names, [
      "same.txt",
    ]);
  });

  test("a named folder limits the snapshot to changes inside it", async (t) => {
    const repo = await makeRepo(t, {
      "src/a.js": "1",
      "src/b.js": "1",
      "c.js": "1",
    });
    write(repo, { "src/a.js": "2", "c.js": "2" });
    const inside = path.join(repo, "src");
    assert.deepEqual((await snap(t, repo, { paths: ["src"] })).names, [
      "src/a.js",
    ]);
    assert.deepEqual((await snap(t, inside, { paths: ["."] })).names, [
      "src/a.js",
    ]);
  });

  test("a named ignored folder is saved in full", async (t) => {
    const repo = await makeRepo(t, { ".gitignore": "certs/\n" });
    write(repo, { "certs/dev.pem": "x", "other.txt": "x" });
    const { names } = await snap(t, repo, { paths: ["certs"] });
    assert.deepEqual(names, ["certs/dev.pem"]);
  });

  test("a deleted file can be named", async (t) => {
    const repo = await makeRepo(t);
    fs.rmSync(path.join(repo, "a.txt"));
    const { files } = await snap(t, repo, { paths: ["a.txt"] });
    assert.equal(files["a.txt"].deleted, true);
  });

  test("a name that does not exist, or is outside the project, is an error", async (t) => {
    const repo = await makeRepo(t);
    await assert.rejects(snap(t, repo, { paths: ["nope.txt"] }), /nope\.txt/);
    await assert.rejects(snap(t, repo, { paths: [".."] }), /outside/);
  });

  test("outside a git repository, named folders are saved without node_modules", async (t) => {
    const dir = tempDir(t);
    write(dir, {
      "notes/a.txt": "x",
      "notes/node_modules/p/i.js": "x",
      "other.txt": "x",
    });
    const { names, snapshot } = await snap(t, dir, { paths: ["notes"] });
    assert.deepEqual(names, ["notes/a.txt"]);
    assert.equal(snapshot.git, null);
    assert.equal(snapshot.project.root, dir);
  });

  test("outside a git repository, files must be named", async (t) => {
    await assert.rejects(snap(t, tempDir(t)), /git repository/);
  });

  const remotes = {
    "https://github.com/Org/App.git": "github.com/org/app",
    "https://user:secret-token@github.com/Org/App.git": "github.com/org/app",
    "git@github.com:Org/App.git": "github.com/org/app",
    "ssh://git@gitlab.example.com:2222/team/app": "gitlab.example.com/team/app",
    "https://dev.azure.com/org/project/_git/app/":
      "dev.azure.com/org/project/_git/app",
    // Places on this computer are marked, so that they are not sent to others.
    "C:\\work\\app": "path:c:\\work\\app",
    "/srv/app.git": "path:/srv/app",
    "file:///C:/work/app.git": "path:file:///c:/work/app",
    "file://server/share/app": "path:file://server/share/app",
  };
  for (const [url, expected] of Object.entries(remotes)) {
    test(`the remote ${url.replace(/secret-token/, "***")} becomes ${expected}`, () => {
      assert.equal(remoteId(url), expected);
    });
  }

  test("a clone is recognised as the same project by its remote", async (t) => {
    const repo = await makeRepo(t, undefined, {
      remote: "git@github.com:org/app.git",
    });
    const { snapshot } = await snap(t, repo);
    assert.deepEqual(snapshot.project.ids, ["github.com/org/app"]);
  });

  test("without a remote, a copy is recognised by its first commit", async (t) => {
    const repo = await makeRepo(t);
    const copy = path.join(tempDir(t), "copy");
    fs.cpSync(repo, copy, { recursive: true });
    const first = (await git(repo, "rev-parse", "HEAD")).trim();
    write(repo, { "b.txt": "x" });
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "second");
    const ids = [`commit:${first}`];
    assert.deepEqual((await snap(t, repo)).snapshot.project.ids, ids);
    assert.deepEqual((await snap(t, copy)).snapshot.project.ids, ids);
  });
});
