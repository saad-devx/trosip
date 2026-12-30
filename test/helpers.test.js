import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkPath,
  mapLimit,
  matcher,
  showStore,
  splitList,
  toName,
  toPattern,
} from "../src/helpers.js";

test("after an error, nothing goes on in the background", async () => {
  const started = [];
  const ended = [];
  const work = async (item) => {
    started.push(item);
    if (item === 2) throw new Error("first");
    await sleep(20);
    ended.push(item);
    if (item === 5) throw new Error("second");
  };
  const items = Array.from({ length: 20 }, (_, index) => index);
  await assert.rejects(mapLimit(items, work), { message: "first" });
  assert.deepEqual(ended, [0, 1, 3, 4, 5, 6, 7], "what ran came to its end");
  await sleep(60);
  assert.equal(started.length, 8, "nothing else was started");
});

test("a file name written as a pattern can be typed in any shell", () => {
  for (const name of [
    "my file, v2.txt",
    "src/$id.tsx",
    'say "hi".md',
    "a`b!c%d",
  ]) {
    const pattern = toPattern(name);
    assert.doesNotMatch(pattern, /[\s,"$`!%]/);
    assert.deepEqual(splitList(pattern), [pattern]);
    assert.ok(matcher([pattern])(name), `${pattern} for ${name}`);
  }
  assert.equal(toPattern("src/[id]/page.js"), "src/[id]/page.js");
});

const names = {
  "login-page": "login-page",
  "feature/login": "feature/login",
  "fix/#12+docs_v1.2": "fix/#12+docs_v1.2",
  "日本/é": "日本/é",
  "before the refactor": "before-the-refactor",
  "a@2": "a-2",
  "$(x);y|z,'w'": "x-y-z-w",
  "--share": "share",
  "@home/": "home",
  _private: "_private",
  "end...": "end",
};
for (const [text, expected] of Object.entries(names)) {
  test(`"${text}" becomes the name ${expected}`, () => {
    assert.equal(toName(text), expected);
  });
}

test("text without a letter or digit cannot be a name", () => {
  for (const text of ["", "---", "@", "!?"]) {
    assert.throws(() => toName(text), /cannot be a name/);
  }
});

test("the password of a database is never shown", () => {
  const cases = {
    "mongodb://localhost/x": "mongodb://localhost/x",
    "mongodb://me:secret@db.example.org:27017/x?tls=true":
      "mongodb://db.example.org:27017/x",
    "mongodb+srv://me:sec/r@et?1@db.example.org":
      "mongodb+srv://db.example.org",
    "mongodb://a.example.org,b.example.org/x?authMechanismProperties=y":
      "mongodb://a.example.org,b.example.org/x",
    "C:\\my@files\\store?": "C:\\my@files\\store?",
  };
  for (const [store, shown] of Object.entries(cases)) {
    assert.equal(showStore(store), shown);
  }
});

test("a list may be separated by commas or spaces", () => {
  // PowerShell passes a,b to a command as "a b".
  for (const text of [
    ".env,*.pem",
    ".env *.pem",
    " .env , *.pem,",
    ".env\t*.pem",
  ]) {
    assert.deepEqual(splitList(text), [".env", "*.pem"], text);
  }
  assert.deepEqual(splitList(" "), []);
});

const cases = [
  // A plain name matches at any depth.
  [".env", ".env", true],
  [".env", "apps/web/.env", true],
  [".env", ".env.local", false],
  [".env*", "apps/.env.local", true],
  ["*.pem", "certs/dev.pem", true],
  ["*.pem", "dev.pem.txt", false],
  // Matching a folder covers everything inside it.
  ["secrets", "secrets/db/pass.txt", true],
  ["secrets/", "src/secrets/a", true],
  ["secrets", "secrets.txt", false],
  // A slash ties the pattern to the project root.
  ["config/*.json", "config/a.json", true],
  ["config/*.json", "config/sub/a.json", false],
  ["config/*.json", "app/config/a.json", false],
  ["/build", "build/x", true],
  ["/build", "src/build/x", false],
  ["./notes.txt", "notes.txt", true],
  ["./notes.txt", "docs/notes.txt", false],
  ["config\\dev.json", "config/dev.json", true],
  // Two stars cross folders, one star does not.
  ["config/**", "config/sub/a.json", true],
  ["**/cache/*.db", "a/b/cache/x.db", true],
  ["**/cache/*.db", "cache/x.db", true],
  ["a?c", "abc", true],
  ["a?c", "a/c", false],
  // Characters that mean something in a regular expression are literal.
  ["file(1).txt", "file(1).txt", true],
  ["a.b", "axb", false],
  ["[x]", "x", false],
];

for (const [pattern, file, expected] of cases) {
  test(`"${pattern}" ${expected ? "matches" : "does not match"} ${file}`, () => {
    assert.equal(matcher([pattern])(file), expected);
  });
}

test("any pattern in the list is enough", () => {
  const match = matcher([".env", "*.pem"]);
  assert.equal(match("a/key.pem"), true);
  assert.equal(match("a/key.txt"), false);
});

test("an empty list matches nothing", () => {
  assert.equal(matcher([])("anything"), false);
});

const forbidden = [
  "../outside.txt",
  "a/../../outside.txt",
  "/etc/passwd",
  "a//b",
  "./a",
  "",
  "a/",
  ".git/hooks/pre-commit",
  ".GIT/config",
  "sub/.git/config",
  ".git./config",
  ".git /config",
  "git~1/config",
  ".g\u200cit/config",
  "nul\0byte",
  null,
  42,
];
for (const name of forbidden) {
  test(`the path ${JSON.stringify(name)} is refused`, () => {
    assert.throws(() => checkPath(name));
  });
}

const forbiddenOnWindows = [
  "C:/Windows/x",
  "c:x",
  "a\\..\\..\\b",
  "file.txt:stream",
  ".git::$INDEX_ALLOCATION/config",
  "trailing.",
  "trailing ",
  "aux",
  "sub/NUL.txt",
  "com1.log",
  "what?.txt",
];
for (const name of forbiddenOnWindows) {
  test(`the path ${JSON.stringify(name)} is refused on Windows`, () => {
    assert.throws(() => checkPath(name, "win32"));
  });
}

test("a path that Windows does not allow comes with a way around it", () => {
  assert.throws(() => checkPath("src/aux.c", "win32"), /-x "src\/aux\.c"/);
  checkPath("src/aux.c", "linux");
});

test("ordinary paths are allowed", () => {
  for (const name of [
    "a.txt",
    ".env",
    ".gitignore",
    ".github/workflows/ci.yml",
    "src/[id]/page (1).js",
    "..hidden/x",
    "日本/é.txt",
    "console.log",
    "git~10",
  ]) {
    checkPath(name, "win32");
    checkPath(name, "linux");
  }
});
