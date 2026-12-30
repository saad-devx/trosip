import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  copyText,
  formatAge,
  formatSize,
  listNames,
  terminal,
} from "../src/logger.js";
import { read, tempDir } from "./helpers.js";

/** Tests must never change the clipboard of the person who runs them. */
const noClipboard = () => assert.fail("this is the real clipboard");

/** A terminal that "types" each entry of `keys` when the program waits. */
function fake(keys, { tty = true, copy = noClipboard } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(input, { isTTY: tty, setRawMode: () => input });
  Object.assign(output, { isTTY: tty, columns: 80 });
  let screen = "";
  output.on("data", (data) => {
    screen += data;
  });
  const type = async () => {
    for (const key of keys) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      input.write(key);
    }
  };
  const ui = terminal({ input, output, errors: output, env: {}, copy });
  return { ui, type, screen: () => screen };
}

const answers = [
  ["y\n", false, true],
  ["Y\n", false, true],
  ["yes\n", false, true],
  ["n\n", true, false],
  ["\n", true, true],
  ["\n", false, false],
  ["what\n", false, false],
  ["what\n", true, false],
];
for (const [typed, byDefault, expected] of answers) {
  test(`typing ${JSON.stringify(typed)} with default ${byDefault ? "yes" : "no"} means ${expected ? "yes" : "no"}`, async () => {
    const { ui, type } = fake([typed]);
    const [answer] = await Promise.all([ui.ask("Go on?", byDefault), type()]);
    assert.equal(answer, expected);
  });
}

test("closing the input at a question means no", async () => {
  const input = new PassThrough();
  Object.assign(input, { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const ui = terminal({ input, output, env: {} });
  const answer = ui.ask("Go on?", true);
  input.end();
  assert.equal(await answer, false);
});

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const uses = { return: "take it", space: "copy it" };
const picks = [
  ["Enter takes the first line", ["\r"], [0, "return"]],
  ["the arrow keys move the choice", [DOWN, DOWN, UP, "\r"], [1, "return"]],
  ["it stops at the last line", [DOWN, DOWN, DOWN, DOWN, "\r"], [2, "return"]],
  ["it stops at the first line", [UP, "\r"], [0, "return"]],
  ["Space can have another use", [DOWN, " "], [1, "space"]],
  ["Escape cancels", [DOWN, "\x1b"], []],
  ["q cancels", ["q"], []],
  ["Ctrl+C cancels", ["\x03"], []],
];
for (const [name, keys, expected] of picks) {
  test(`picker: ${name}`, async () => {
    const { ui, type } = fake(keys);
    const [{ index, key }] = await Promise.all([
      ui.pick("Pick one", ["one", "two", "three"], uses),
      type(),
    ]);
    assert.deepEqual(
      [index, key],
      [...expected, undefined, undefined].slice(0, 2),
    );
  });
}

test("picker: it names the keys, and others do nothing", async () => {
  const { ui, type, screen } = fake([" ", "x", "\r"]);
  const only = { return: "take it" };
  const [choice] = await Promise.all([ui.pick("Pick", ["one"], only), type()]);
  assert.deepEqual(choice, { index: 0, key: "return" });
  assert.match(screen(), /Enter: take it {3}Esc: cancel\n/);
  const both = fake(["\r"]);
  await Promise.all([both.ui.pick("Pick", ["one"], uses), both.type()]);
  assert.match(
    both.screen(),
    /Enter: take it {3}Space: copy it {3}Esc: cancel/,
  );
});

test("picker: a long list scrolls to keep the choice visible", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line-${i}.`);
  const { ui, type, screen } = fake([...Array(30).fill(DOWN), "\r"]);
  const [{ index }] = await Promise.all([
    ui.pick("Pick one", lines, uses),
    type(),
  ]);
  assert.equal(index, 30);
  assert.ok(screen().includes("line-30."));
  assert.ok(!screen().includes("line-49."));
});

test("without a terminal, or in CI, nothing is asked", () => {
  assert.equal(fake([], { tty: false }).ui.interactive, false);
  const tty = Object.assign(new PassThrough(), { isTTY: true });
  const ui = (env) => terminal({ input: tty, output: tty, env });
  assert.equal(ui({ CI: "true" }).interactive, false);
  assert.equal(ui({}).interactive, true);
});

test("a name cannot send commands to the terminal", () => {
  const { ui, screen } = fake([]);
  ui.say("a\x1b[2Jb\x07c\x9bd\re\tf");
  assert.equal(screen(), "a?[2Jb?c?d?e?f\n");
  ui.say("\x1b[8mhidden");
  assert.ok(screen().endsWith("\n?[8mhidden\n"));
  ui.say("\x1b[1mbold\x1b[22m\nnext line");
  assert.ok(screen().endsWith("\n\x1b[1mbold\x1b[22m\nnext line\n"));
});

test("ids and codes stand out in every text", () => {
  const code = `t${"0f".repeat(25)}`;
  const { ui, screen } = fake([]);
  ui.say(`Saved \x1b[1mx7def10 main@1\x1b[22m, sip ${code}\nx7def10`);
  const cyan = (text) => `\x1b[36m${text}\x1b[39m`;
  const [first, second] = screen().split("\n");
  assert.ok(first.includes(`\x1b[1m${cyan("x7def10")} main@1\x1b[22m`), first);
  assert.ok(first.endsWith(`sip ${cyan(code)}`), first);
  assert.equal(second, cyan("x7def10"));
  const plain = fake([]);
  plain.ui.say("x7def101 ax7def10 x7DEF10 x7def1g");
  assert.equal(plain.screen(), "x7def101 ax7def10 x7DEF10 x7def1g\n");
});

test("warnings and errors have a label of another color", () => {
  const pipe = fake([], { tty: false });
  pipe.ui.warn("careful");
  pipe.ui.error("failed");
  assert.equal(pipe.screen(), "Warning: careful\nError: failed\n");
  const { ui, screen } = fake([]);
  ui.warn("careful");
  ui.error("failed");
  // Only the bold yellow differs from the text in the window of PowerShell.
  assert.match(
    screen(),
    /\x1b\[1m\x1b\[33mWarning:\x1b\[39m\x1b\[22m careful\n/,
  );
  assert.match(screen(), /\x1b\[1m\x1b\[31mError:\x1b\[39m\x1b\[22m failed\n/);
});

test("one empty line follows a choice and an answer", async () => {
  const { ui, type, screen } = fake(["\r", "y\n"]);
  const use = async () => {
    await ui.pick("Pick", ["one"], uses);
    ui.gap();
    ui.say("next");
    await ui.ask("Sure?", false);
    ui.gap();
    ui.say("last");
  };
  await Promise.all([use(), type()]);
  const plain = screen().replaceAll(/\x1b\[\d*[A-Za-z]/g, "");
  assert.match(plain, /> one\n\nnext\n\nSure\? \[y\/N\] y\r?\n\nlast\n$/);
});

test("on a terminal, one empty line separates the parts", () => {
  const write = (ui) => {
    ui.gap();
    ui.gap();
    ui.say("one");
    ui.say("more");
    ui.gap();
    ui.gap();
    ui.say("two");
    ui.gap();
  };
  const { ui, screen } = fake([]);
  write(ui);
  assert.equal(screen(), "\none\nmore\n\ntwo\n\n");
  const pipe = fake([], { tty: false });
  write(pipe.ui);
  assert.equal(pipe.screen(), "one\nmore\ntwo\n");
});

test("a program that works puts the text on the clipboard", async (t) => {
  const dir = tempDir(t);
  const file = JSON.stringify(path.join(dir, "clipboard"));
  const run = (script) => [process.execPath, "-e", script];
  const failing = [["no-such-program"], run("process.exit(1)")];
  const saving = run(
    `process.stdin.pipe(require("fs").createWriteStream(${file}))`,
  );
  assert.equal(await copyText("x7def10", failing), false);
  assert.equal(await copyText("x7def10", [...failing, saving]), true);
  assert.equal(read(dir, "clipboard"), "x7def10");
});

test("nothing is copied without a person at a terminal", async () => {
  const copied = [];
  const copy = async (text) => copied.push(text) > 0;
  assert.equal(await fake([], { tty: false, copy }).ui.copy("a"), false);
  assert.equal(await fake([], { copy }).ui.copy("b"), true);
  assert.deepEqual(copied, ["b"]);
});

test("progress disappears when something else is written", () => {
  const { ui, screen } = fake([]);
  ui.progress("10%");
  ui.progress("20%");
  ui.say("done");
  assert.equal(screen(), "\r\x1b[2K10%\r\x1b[2K20%\r\x1b[2Kdone\n");
});

test("progress is not written to a file or a pipe", () => {
  const { ui, screen } = fake([], { tty: false });
  ui.progress("10%");
  ui.say("done");
  assert.equal(screen(), "done\n");
});

test("sizes are short", () => {
  assert.deepEqual(
    [0, 1, 1023, 1024, 1536, 10_240, 5_242_880, 3_221_225_472].map(formatSize),
    ["0 B", "1 B", "1023 B", "1 KB", "1.5 KB", "10 KB", "5 MB", "3 GB"],
  );
});

test("ages are short", () => {
  const now = Date.parse("2026-06-15T12:00:00.000Z");
  const age = (iso) => formatAge(iso, now);
  assert.equal(age("2026-06-15T11:59:50.000Z"), "just now");
  assert.equal(age("2026-06-15T11:59:00.000Z"), "1 minute ago");
  assert.equal(age("2026-06-15T11:15:00.000Z"), "45 minutes ago");
  assert.equal(age("2026-06-15T10:00:00.000Z"), "2 hours ago");
  assert.equal(age("2026-06-14T09:00:00.000Z"), "1 day ago");
  assert.equal(age("2026-05-20T12:00:00.000Z"), "26 days ago");
  assert.equal(age("2026-01-02T12:00:00.000Z"), "2026-01-02");
  assert.equal(age("2026-06-15T12:00:09.000Z"), "just now", "clock skew");
});

test("long lists of names are cut", () => {
  assert.equal(listNames(["a", "b"]), "a, b");
  assert.equal(
    listNames(["a", "b", "c", "d", "e", "f", "g"]),
    "a, b, c, d, e and 2 more",
  );
});
