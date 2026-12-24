import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { formatAge, formatSize, listNames, terminal } from "../src/logger.js";

/** A terminal that "types" each entry of `keys` when the program waits. */
function fake(keys, { tty = true } = {}) {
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
  const ui = terminal({ input, output, env: {} });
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
const picks = [
  ["Enter takes the first line", ["\r"], 0],
  ["the arrow keys move the choice", [DOWN, DOWN, UP, "\r"], 1],
  ["the choice stops at the last line", [DOWN, DOWN, DOWN, DOWN, "\r"], 2],
  ["the choice stops at the first line", [UP, "\r"], 0],
  ["Escape cancels", [DOWN, "\x1b"], null],
  ["q cancels", ["q"], null],
  ["Ctrl+C cancels", ["\x03"], null],
];
for (const [name, keys, expected] of picks) {
  test(`picker: ${name}`, async () => {
    const { ui, type } = fake(keys);
    const [choice] = await Promise.all([
      ui.pick("Pick one", ["one", "two", "three"]),
      type(),
    ]);
    assert.equal(choice, expected);
  });
}

test("picker: a long list scrolls to keep the choice visible", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line-${i}.`);
  const { ui, type, screen } = fake([...Array(30).fill(DOWN), "\r"]);
  const [choice] = await Promise.all([ui.pick("Pick one", lines), type()]);
  assert.equal(choice, 30);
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
  ui.say("\x1b[1mbold\x1b[22m\nnext line");
  assert.ok(screen().endsWith("\n\x1b[1mbold\x1b[22m\nnext line\n"));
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
