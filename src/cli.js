import util from "node:util";
import zlib from "node:zlib";
import { configure, homeFolder, openStore } from "./config.js";
import {
  CONFIG,
  fail,
  IN,
  isExpected,
  OUT,
  realPath,
  splitList,
  VERSION,
} from "./helpers.js";
import { runIn } from "./in.js";
import { HELP, terminal } from "./logger.js";
import { runOut } from "./out.js";

const SHARED = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};
const exclude = { type: "string", short: "x", multiple: true };
const COMMANDS = {
  out: {
    name: OUT,
    run: runOut,
    options: {
      ...SHARED,
      include: { type: "string", short: "i", multiple: true },
      exclude,
      share: { type: "boolean", short: "s" },
    },
  },
  in: {
    name: IN,
    run: runIn,
    options: {
      ...SHARED,
      exclude,
      all: { type: "boolean", short: "a" },
      delete: { type: "boolean", short: "d" },
      yes: { type: "boolean", short: "y" },
    },
  },
  config: { name: CONFIG, options: SHARED },
};

/** Sorts the arguments. Everything after -i or -x belongs to that option. */
function parse(args, { name, options }) {
  const names = [];
  const lists = { include: [], exclude: [] };
  try {
    const { values, tokens } = util.parseArgs({
      args,
      options,
      allowPositionals: true,
      tokens: true,
    });
    let list = names;
    for (const token of tokens) {
      if (token.kind !== "positional") list = lists[token.name] ?? names;
      if (token.value !== undefined) list.push(token.value);
    }
    lists.exclude = lists.exclude.flatMap(splitList);
    return { options: { ...values, ...lists }, names };
  } catch (error) {
    const [reason] = error.message.split(/\.\s/);
    return fail(`${reason}. See ${name} -h`);
  }
}

/** Runs a command: "out", "in" or "config". Returns its exit code. */
export async function main(side, args, { cwd, home, ui }) {
  ui.gap();
  try {
    const command = COMMANDS[side];
    const { options, names } = parse(args, command);
    if (options.help || names[0] === "help") ui.say(HELP[side]());
    else if (options.version) ui.say(VERSION);
    else if (side === "config") await configure(names, { cwd, home, ui });
    else {
      const place = await realPath(cwd);
      const store = await openStore(home, ui);
      const context = { ...store, options, cwd: place, ui };
      try {
        const code = await command.run(names, context);
        await store.sync?.push(); // what the database turned out not to have
        return code;
      } finally {
        await store.sync?.close();
      }
    }
    return 0;
  } catch (error) {
    ui.error(isExpected(error) ? error.message : error.stack);
    return 1;
  } finally {
    ui.gap();
  }
}

/** Starts a command from bin/. */
export async function start(side) {
  if (!zlib.zstdCompressSync) {
    console.error(
      `Node.js 22.15, 24 or newer is needed. This is ${process.version}.`,
    );
    process.exitCode = 1;
    return;
  }
  // Without this, Windows runs a git.exe that is in the project.
  process.env.NoDefaultCurrentDirectoryInExePath = "1";
  // Output can be cut short, as in "tro | head -1". That is not an error.
  process.stdout.on("error", (error) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  process.exitCode = await main(side, process.argv.slice(2), {
    cwd: process.cwd(),
    home: homeFolder(),
    ui: terminal(),
  });
}
