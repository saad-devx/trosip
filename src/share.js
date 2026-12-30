import {
  createHash,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { checkPath, fail, isName, PACKAGE } from "./helpers.js";
import { logCode, logReceived, logSent, showTransfer } from "./logger.js";
import { chunksIn, MAX_CHUNK, pack, partsOf, unpack } from "./vault.js";

// The code: "t", and then in hex the version (1 byte), a secret (16 bytes),
// the name of a public relay or the addresses of the sender, and a checksum
// (2 bytes).

const CODE_VERSION = 1;
const SECRET_END = 17;

const checksum = (bytes) =>
  createHash("sha256").update(bytes).digest().subarray(0, 2);

/** Tells a code apart from the name of a snapshot. */
export const isCode = (text) => /^t[0-9a-f]{40,}$/i.test(text);

export function makeCode(secret, place) {
  const version = Buffer.from([CODE_VERSION]);
  const body = Buffer.concat([version, secret, Buffer.from(place)]);
  return `t${Buffer.concat([body, checksum(body)]).toString("hex")}`;
}

export function readCode(code) {
  const bytes = Buffer.from(code.slice(1), "hex");
  const body = bytes.subarray(0, -2);
  if (!checksum(body).equals(bytes.subarray(-2))) {
    fail("This code has a mistake or is not complete. Copy it again.");
  }
  if (body[0] > CODE_VERSION) {
    fail(
      `This code was made by a newer version. Update first: npm install -g ${PACKAGE}`,
    );
  }
  const secret = body.subarray(1, SECRET_END);
  return { secret, place: body.subarray(SECRET_END).toString() };
}

/** Makes a key for one purpose. The secret cannot be found from it. */
export const derive = (secret, purpose) =>
  Buffer.from(
    hkdfSync("sha256", secret, "", `snapshot-transfer/1/${purpose}`, 32),
  );

// The connection: iroh finds a direct way between two machines, also through
// most home routers. If there is none, a relay passes the data on. It is
// encrypted from end to end, so the relay cannot read it.

const PROTOCOL = Buffer.from("snapshot-transfer/1");
const RELAY_WAIT = 15_000;
const CONNECT_WAIT = 40_000;
const CLOSE_WAIT = 5_000;

async function loadIroh() {
  try {
    return (await import("@number0/iroh")).default;
  } catch (error) {
    return fail(
      `Sharing does not work on this system (${process.platform} ${process.arch}). Everything else does.\n${error.message}`,
    );
  }
}

/** Waits for a promise, but gives up after some time. */
async function within(milliseconds, promise) {
  const { promise: timeout, reject } = Promise.withResolvers();
  const timer = setTimeout(reject, milliseconds, new Error("timeout"));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// https://euc1-1.relay.n0.iroh.link./ is written as "euc1-1" in a code.
const relayName = (url) => new URL(url).hostname.split(".")[0];

async function bind({ Endpoint }, relayMode, key) {
  const builder = Endpoint.builder();
  builder.applyMinimal();
  builder.alpns([PROTOCOL]);
  builder.relayMode(relayMode);
  if (key) builder.secretKey(key);
  return builder.bind();
}

/** Wraps a connection in what sendSnapshot and receiveSnapshot expect. */
function channelOf(connection, { send, recv }) {
  const lost = () => fail("The connection was lost.", "CONNECTION");
  return {
    async read(size) {
      const bytes = await recv.readExact(size).catch(lost);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    write: (bytes) => send.writeAll(bytes).catch(lost),

    /** The way that the data takes now. It can change. */
    way() {
      const used = connection.paths().find(({ isSelected }) => isSelected);
      return used && !used.isRelay ? "directly" : "through a relay";
    },

    /** Waits until the other side has read everything and ends it. */
    async finish() {
      await send.finish().catch(lost);
      await within(CLOSE_WAIT, connection.closed()).catch(() => {});
    },
    close: async () => connection.close(0n, Buffer.alloc(0)),
  };
}

/** Makes this machine reachable for one that has the same key. */
export async function listen({ key, relay }) {
  const iroh = await loadIroh();
  const mode =
    relay === "off" ? iroh.RelayMode.disabled() : iroh.RelayMode.defaultMode();
  const endpoint = await bind(iroh, mode, key);
  if (relay !== "off") {
    await within(RELAY_WAIT, endpoint.online()).catch(() => {});
  }
  const url = endpoint.addr().relayUrl();
  // iroh would move to another relay if that one became faster, and then the
  // code would lead nowhere.
  for (const other of url ? mode.relayMap().urls() : []) {
    if (other !== url) await endpoint.removeRelay(other);
  }
  const addresses = endpoint
    .addr()
    .directAddresses()
    .filter((address) => /^[\d.]+:\d+$/.test(address));
  if (!url && addresses.length === 0) {
    await endpoint.close();
    fail("This computer is not connected to a network.");
  }

  const accept = async (incoming) => {
    const connection = await (await incoming.accept()).connect();
    return channelOf(connection, await connection.acceptBi());
  };
  return {
    place: url ? relayName(url) : addresses.join(","),
    hasRelay: Boolean(url),

    /** Calls `onChannel` for every machine that connects, until close(). */
    async serve(onChannel) {
      for (;;) {
        const incoming = await endpoint.acceptNext();
        if (!incoming) return;
        // A machine that fails to connect must not stop the others.
        accept(incoming)
          .then(onChannel)
          .catch(() => {});
      }
    },
    close: () => endpoint.close(),
  };
}

/** Connects to the machine that listens with this key. */
export async function connect({ key, place, timeout = CONNECT_WAIT }) {
  const iroh = await loadIroh();
  const { EndpointAddr, RelayMode, SecretKey } = iroh;
  const isLocal = place.includes(":");
  const relays = RelayMode.defaultMode().relayMap().urls();
  const url = relays.find((item) => relayName(item) === place);
  if (!isLocal && !url) {
    fail(
      `This version does not know the relay "${place}". Update both machines: npm install -g ${PACKAGE}`,
    );
  }
  const endpoint = await bind(
    iroh,
    isLocal ? RelayMode.disabled() : RelayMode.customFromUrls([url]),
  );
  try {
    const address = new EndpointAddr(
      SecretKey.fromBytes(key).public(),
      url,
      isLocal ? place.split(",") : [],
    );
    const connection = await within(
      timeout,
      endpoint.connect(address, PROTOCOL),
    );
    const channel = channelOf(connection, await connection.openBi());
    return {
      ...channel,
      async close() {
        await channel.close();
        await endpoint.close();
      },
    };
  } catch {
    await endpoint.close();
    const hint = isLocal
      ? "It must still wait and be in the same network, and no firewall may block it."
      : "Check that it still waits and that both machines are online.";
    return fail(`Cannot reach the other machine. ${hint}`);
  }
}

// The transfer: the receiver connects and sends the token. The sender answers
// with the description of the snapshot. Then the receiver requests the content
// that it does not have as a list of hashes, and gets one message for each. It
// can repeat this. An empty list means that everything is saved.
//
// Every message starts with its length in 4 bytes. A channel throws an error
// with the code CONNECTION when the connection is lost.

const DESCRIPTION_LIMIT = 64 * 1024 * 1024;
const LIST_LIMIT = 32 * 1024 * 1024;

const notUnderstood = () =>
  fail(
    "The other machine sent something unexpected. Use the same version on both machines.",
  );

async function sendMessage(channel, body) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  await channel.write(Buffer.concat([size, body]));
}

async function readMessage(channel, limit) {
  const size = (await channel.read(4)).readUInt32BE();
  if (size > limit) notUnderstood();
  return size === 0 ? Buffer.alloc(0) : channel.read(size);
}

const isText = (value) => typeof value === "string";
const isTrue = (value) => value === true;
const isHash = (value) => isText(value) && /^[0-9a-f]{64}$/.test(value);
const isGitId = (value) =>
  isText(value) && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const isTime = (value) => isText(value) && !Number.isNaN(Date.parse(value));
const isMode = (value) =>
  Number.isInteger(value) && value >= 0 && value <= 0o777;
const isChunk = (value) =>
  Array.isArray(value) &&
  value.length === 2 &&
  isHash(value[0]) &&
  Number.isInteger(value[1]) &&
  value[1] > 0 &&
  value[1] <= MAX_CHUNK;
const listOf = (check) => (value) => Array.isArray(value) && value.every(check);
const optional = (check) => (value) => value === undefined || check(value);
const orNull = (check) => (value) => value === null || check(value);

const COMMON = {
  path: isText,
  base: optional(isGitId),
  ignored: optional(isTrue),
};
const DELETED = { ...COMMON, deleted: isTrue };
const LINK = { ...COMMON, link: isText };
const CONTENT = {
  size: Number.isSafeInteger,
  hash: isHash,
  chunks: optional(listOf(isChunk)),
};
const FILE = { ...COMMON, mode: isMode, ...CONTENT, crlf: optional(isTrue) };
const isStagedMode = (value) => ["100644", "100755", "120000"].includes(value);
const STAGED = { mode: isStagedMode, ...CONTENT };
const PROJECT = { name: isText, ids: listOf(isText) };
const GIT = { branch: orNull(isText), head: orNull(isGitId) };
const SNAPSHOT = {
  name: (value) => isText(value) && isName(value),
  version: (value) => Number.isSafeInteger(value) && value > 0,
  time: isTime,
  project: (value) => typeof value === "object",
  git: (value) => typeof value === "object",
  staging: optional(isTrue),
  files: Array.isArray,
};

/** Checks an object and copies the fields that are listed here. */
function read(value, fields) {
  const result = {};
  for (const [name, isValid] of Object.entries(fields)) {
    const field = value?.[name];
    if (!isValid(field)) notUnderstood();
    if (field !== undefined) result[name] = field;
  }
  return result;
}

/** Checks an object with content, whose parts must add up to its size. */
function readContent(value, fields) {
  const content = read(value, fields);
  const parts = partsOf(content);
  const size = parts.reduce((sum, [, part]) => sum + part, 0);
  if (!parts.every(isChunk) || size !== content.size) notUnderstood();
  return content;
}

function readEntry(value) {
  const isFile = !value?.deleted && value?.link === undefined;
  const entry = isFile
    ? readContent(value, FILE)
    : read(value, value.deleted ? DELETED : LINK);
  checkPath(entry.path, null);
  const { staged } = value;
  if (staged === undefined) return entry;
  return {
    ...entry,
    staged: staged?.deleted
      ? read(staged, { deleted: isTrue })
      : readContent(staged, STAGED),
  };
}

/**
 * Checks the description of a snapshot and copies the known fields. This also
 * drops what must not leave the sender, such as the location of the project.
 */
function readDescription(value) {
  const { files, project, git, ...rest } = read(value, SNAPSHOT);
  const { name, ids } = read(project, PROJECT);
  return {
    ...rest,
    project: { name, ids: ids.filter((id) => !id.startsWith("path:")) },
    git: git && read(git, GIT),
    files: files.map(readEntry),
  };
}

function parseDescription(bytes) {
  let value;
  try {
    value = JSON.parse(unpack(bytes, 4 * DESCRIPTION_LIMIT).toString());
  } catch {
    notUnderstood();
  }
  return readDescription(value);
}

const ignore = () => {};

/** Sends a snapshot to a receiver that knows the token. */
export async function sendSnapshot(
  channel,
  { snapshot, vault, token, onProgress = ignore },
) {
  if (!timingSafeEqual(await channel.read(token.length), token)) {
    fail("Refused a machine that does not know the code.", "REFUSED");
  }
  const description = readDescription(snapshot);
  await sendMessage(channel, pack(Buffer.from(JSON.stringify(description))));

  const sizes = new Map(description.files.flatMap(chunksIn));
  for (;;) {
    const list = (await readMessage(channel, LIST_LIMIT)).toString("hex");
    if (list === "") return;
    const hashes = list.match(/.{1,64}/g);
    // Other content of the store is not for this receiver.
    if (!hashes.every((hash) => sizes.has(hash))) notUnderstood();
    const total = hashes.reduce((sum, hash) => sum + sizes.get(hash), 0);
    let done = 0;
    for (const hash of hashes) {
      await sendMessage(channel, await vault.packed(hash));
      done += sizes.get(hash);
      onProgress(done, total);
    }
  }
}

/**
 * Receives a snapshot and saves it. If the connection is lost, the next attempt
 * continues where it stopped. `code` helps to find the snapshot again.
 */
export async function receiveSnapshot(
  channel,
  { vault, token, code, onProgress = ignore },
) {
  await channel.write(token);
  const snapshot = parseDescription(
    await readMessage(channel, DESCRIPTION_LIMIT),
  );
  const sizes = new Map(snapshot.files.flatMap(chunksIn));

  const { snapshot: saved } = await vault.saveFrom(async () => {
    const { snapshots } = await vault.list();
    const own = snapshots.find(
      ({ name, time, files }) =>
        name === snapshot.name &&
        time === snapshot.time &&
        isDeepStrictEqual(files, snapshot.files),
    );
    const missing = await vault.missing([...sizes.keys()]);
    if (own && missing.length === 0) return { snapshot: own, isSaved: true };
    if (missing.length > 0) {
      await sendMessage(channel, Buffer.from(missing.join(""), "hex"));
    }
    const total = missing.reduce((sum, hash) => sum + sizes.get(hash), 0);
    let done = 0;
    for (const hash of missing) {
      const size = sizes.get(hash);
      await vault.putPacked(hash, size, await readMessage(channel, size + 1));
      done += size;
      onProgress(done, total);
    }
    return { snapshot: own ?? { ...snapshot, code } };
  });
  await sendMessage(channel, Buffer.alloc(0));
  return saved;
}

// The commands

/** Shows a code and waits until one machine has received the snapshot. */
export async function share(snapshot, { config, vault, ui }) {
  const secret = randomBytes(SECRET_END - 1);
  const token = derive(secret, "token");
  ui.progress("Getting a code...");
  const key = derive(secret, "endpoint");
  const listener = await listen({ key, relay: config.relay });
  try {
    const code = makeCode(secret, listener.place);
    await logCode(ui, code, listener.hasRelay, config);
    const { promise, resolve, reject } = Promise.withResolvers();
    const onChannel = async (channel) => {
      try {
        const onProgress = showTransfer(ui, () => `Sending ${channel.way()}`);
        await sendSnapshot(channel, { snapshot, vault, token, onProgress });
        resolve(channel.way());
      } catch (error) {
        if (error.code === "REFUSED") ui.warn(error.message);
        else if (error.code !== "CONNECTION") reject(error);
        else ui.warn(`${error.message} The code still works.`);
      } finally {
        await channel.close();
      }
    };
    listener.serve(onChannel).catch(reject);
    logSent(ui, await promise);
  } finally {
    await listener.close();
  }
}

/** Gets the snapshot for a code, and saves it in the store. */
export async function receive(code, { vault, ui }) {
  const { secret, place } = readCode(code);
  const record = derive(secret, "record").toString("hex");
  const { snapshots } = await vault.list();
  const earlier = snapshots.find((snapshot) => snapshot.code === record);
  if (earlier) {
    logReceived(ui, earlier, false);
    return earlier;
  }

  ui.progress("Connecting...");
  const channel = await connect({ key: derive(secret, "endpoint"), place });
  try {
    const snapshot = await receiveSnapshot(channel, {
      vault,
      token: derive(secret, "token"),
      code: record,
      onProgress: showTransfer(ui, () => `Receiving ${channel.way()}`),
    });
    await channel.finish();
    logReceived(ui, snapshot, true);
    return snapshot;
  } catch (error) {
    if (error.code !== "CONNECTION") throw error;
    return fail(
      `${error.message} Run the same command again. It continues where it stopped.`,
    );
  } finally {
    await channel.close();
  }
}
