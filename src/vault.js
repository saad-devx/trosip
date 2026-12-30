import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  CONFIG,
  fail,
  ifMissing,
  isSameProject,
  mapLimit,
  PACKAGE,
  sha256,
  UserError,
} from "./helpers.js";

const FORMAT = 2; // 1 has no marks for deleted snapshots
const SALT_SIZE = 16;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;

// Files up to MIN_CHUNK are kept whole. Larger ones are cut where the content
// itself says so, about every 1 MB, so an edit changes only the chunks around
// it. Two machines must cut a file in the same places.
const MIN_CHUNK = 256 * 1024;
export const MAX_CHUNK = 4 * 1024 * 1024;
const WINDOW = 32;
const GEAR = Uint32Array.from({ length: 256 }, (_, byte) =>
  createHash("sha256")
    .update(Buffer.from([byte]))
    .digest()
    .readUInt32BE(),
);

function chunkSize(bytes) {
  const end = Math.min(bytes.length, MAX_CHUNK);
  let hash = 0;
  for (let i = MIN_CHUNK - WINDOW; i < end; i++) {
    hash = ((hash << 1) + GEAR[bytes[i]]) | 0;
    // The top 20 bits are all zero about once in a million bytes.
    if (i >= MIN_CHUNK && hash >>> 12 === 0) return i + 1;
  }
  return end;
}

/** Cuts a stream of bytes into chunks. */
export async function* chunksOf(source) {
  let rest = [];
  let size = 0;
  const cut = () => {
    const bytes = rest.length === 1 ? rest[0] : Buffer.concat(rest);
    const chunk = bytes.subarray(0, chunkSize(bytes));
    rest = [bytes.subarray(chunk.length)];
    size -= chunk.length;
    return chunk;
  };
  for await (const part of source) {
    rest.push(part);
    size += part.length;
    while (size >= MAX_CHUNK) yield cut();
  }
  while (size > 0) yield cut();
}

/** The chunks of some content as [hash, size] pairs. */
export const partsOf = ({ chunks, hash, size }) =>
  chunks ?? (size > 0 ? [[hash, size]] : []);

/** All chunks that a file entry needs, also for its staged version. */
export const chunksIn = (entry) => [entry, entry.staged ?? {}].flatMap(partsOf);

/** Compresses bytes, or keeps them as they are if that is not smaller. */
export function pack(bytes) {
  const compressed = zlib.zstdCompressSync(bytes);
  return compressed.length < bytes.length
    ? Buffer.concat([Buffer.from([1]), compressed])
    : Buffer.concat([Buffer.from([0]), bytes]);
}

/** Reverses `pack`. Throws if the result would have more than `limit` bytes. */
export function unpack(packed, limit) {
  const body = packed.subarray(1);
  return packed[0] === 1
    ? zlib.zstdDecompressSync(body, { maxOutputLength: limit })
    : body;
}

/**
 * Encrypts bytes. Their name in the store is authenticated with them, so an
 * object cannot be passed off as another one.
 */
function seal(key, bytes, name) {
  const nonce = randomBytes(NONCE_SIZE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(name));
  const sealed = [nonce, cipher.update(bytes), cipher.final()];
  return Buffer.concat([...sealed, cipher.getAuthTag()]);
}

/** Reverses `seal`. Throws if the key, the bytes or the name are others. */
function unseal(key, sealed, name) {
  const nonce = sealed.subarray(0, NONCE_SIZE);
  const cipher = createDecipheriv("aes-256-gcm", key, nonce, {
    authTagLength: TAG_SIZE,
  });
  cipher.setAAD(Buffer.from(name));
  cipher.setAuthTag(sealed.subarray(-TAG_SIZE));
  const bytes = cipher.update(sealed.subarray(NONCE_SIZE, -TAG_SIZE));
  return Buffer.concat([bytes, cipher.final()]);
}

const derive = (key, purpose) =>
  Buffer.from(hkdfSync("sha256", key, "", `snapshot-store/1/${purpose}`, 32));

/** Tells keys apart without giving them away. It also names the key file. */
const checkOf = (key) => derive(key, "check").toString("hex").slice(0, 16);

const keyFile = (home, check) => path.join(home, "keys", check);

async function writeKey(home, key) {
  const file = keyFile(home, checkOf(key));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${key.toString("hex")}\n`, { mode: 0o600 });
}

// A database also holds its key, encrypted with the password in its address, so
// another computer needs only the address. scrypt makes guessing slow.
const fromPassword = (password, salt) =>
  scryptSync(password, salt, 32, { N: 2 ** 17, maxmem: 2 ** 28 });

function lockKey(key, password) {
  const salt = randomBytes(SALT_SIZE);
  const sealed = seal(fromPassword(password, salt), key, "key");
  return Buffer.concat([salt, sealed]).toString("hex");
}

/** Reverses `lockKey`. Returns an empty key if the password is another one. */
function unlockKey(locked, password) {
  const bytes = Buffer.from(locked, "hex");
  const salt = bytes.subarray(0, SALT_SIZE);
  try {
    const secret = fromPassword(password, salt);
    return unseal(secret, bytes.subarray(SALT_SIZE), "key");
  } catch {
    return Buffer.alloc(0);
  }
}

/** An id that is not taken yet. It is short, because the user types it. */
export function newId(taken) {
  for (;;) {
    const id = `x${randomBytes(3).toString("hex")}`;
    if (!taken.includes(id)) return id;
  }
}

/** What a store says about itself: its version, and which key it needs. */
const formatOf = (key, password) =>
  Buffer.from(
    JSON.stringify({
      version: FORMAT,
      check: checkOf(key),
      locked: password ? lockKey(key, password) : undefined,
    }),
  );

/** Creates the key of a new store, and returns its format. */
async function create(home, storage) {
  const release = await storage.lock();
  try {
    const existing = await storage.get("format");
    if (existing) return existing; // another process was faster
    const key = randomBytes(32);
    await writeKey(home, key);
    const format = formatOf(key, storage.password);
    await storage.put("format", format);
    return format;
  } finally {
    await release();
  }
}

/** Reads the key of a store. A new store gets one. */
async function readKey(home, storage, relock) {
  const { location, password } = storage;
  const { version, check, locked } = JSON.parse(
    (await storage.get("format")) ?? (await create(home, storage)),
  );
  if (version > FORMAT) {
    fail(`${location} was written by a newer version. Update first.`);
  }
  const file = keyFile(home, check);
  const text = await readFile(file, "utf8").catch(ifMissing(""));
  const key = Buffer.from(text, "hex");
  if (checkOf(key) === check) {
    const isOld = version < FORMAT && password !== undefined;
    if (isOld || relock) await storage.put("format", formatOf(key, password));
    return key;
  }
  if (!password) {
    fail(
      `${location} can only be opened with its own key.\nCopy this file from the computer that created it: ${file}`,
    );
  }
  const unlocked = unlockKey(locked ?? "", password);
  if (checkOf(unlocked) !== check) {
    fail(
      `${location} can only be opened with its own key, and this password does not unlock it.\nOn a computer that already uses it, update ${PACKAGE} and run ${CONFIG} remote with the same address. Then try again here.`,
    );
  }
  await writeKey(home, unlocked);
  return unlocked;
}

/**
 * Opens a store of snapshots. Every chunk of a file is compressed, encrypted
 * and stored once, however many files and snapshots contain it. `relock` makes
 * the present password of a database the one that unlocks its key.
 */
export async function openVault({ home, storage, relock = false }) {
  const { location } = storage;
  const secret = await readKey(home, storage, relock);
  const contentKey = derive(secret, "content");
  const nameKey = derive(secret, "name");

  // A plain content hash would let anyone who can see the store check whether
  // a known file is in it. A keyed hash does not.
  function objectKey(hash) {
    const name = createHmac("sha256", nameKey).update(hash).digest("hex");
    return `objects/${name.slice(0, 2)}/${name.slice(2)}`;
  }

  const encrypt = (bytes, storageKey) => seal(contentKey, bytes, storageKey);

  function decrypt(sealed, storageKey) {
    try {
      return unseal(contentKey, sealed, storageKey);
    } catch {
      return fail(`${location} has a damaged file: ${storageKey}`);
    }
  }

  async function missing(hashes) {
    const keys = new Map(hashes.map((hash) => [objectKey(hash), hash]));
    const found = await storage.missing([...keys.keys()]);
    return found.map((storageKey) => keys.get(storageKey));
  }

  async function putChunk(hash, makePacked) {
    if ((await missing([hash])).length === 0) return;
    const storageKey = objectKey(hash);
    await storage.put(storageKey, encrypt(makePacked(), storageKey));
  }

  async function packed(hash) {
    const storageKey = objectKey(hash);
    const sealed = await storage.get(storageKey);
    if (!sealed) fail(`${location} has a missing file: ${storageKey}`);
    return decrypt(sealed, storageKey);
  }

  const write = ({ key, ...rest }) => {
    const storageKey = `snapshots/${key}`;
    const bytes = pack(Buffer.from(JSON.stringify(rest)));
    return storage.put(storageKey, encrypt(bytes, storageKey));
  };

  /**
   * All snapshots, newest first, the marks of those that were deleted, and the
   * keys of those that are damaged.
   */
  async function list() {
    const snapshots = [];
    const deleted = [];
    const damaged = [];
    for (const [storageKey, sealed] of await storage.getAll("snapshots")) {
      const key = path.posix.basename(storageKey);
      try {
        const text = unpack(decrypt(sealed, storageKey)).toString();
        const found = { ...JSON.parse(text), key };
        (found.deleted ? deleted : snapshots).push(found);
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        damaged.push(key);
      }
    }
    snapshots.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
    return { snapshots, deleted, damaged };
  }

  /** Gives a new snapshot its version and its key, which is also its id. */
  async function number(snapshot) {
    const { name, project } = snapshot;
    const { snapshots, deleted, damaged } = await list();
    const versions = snapshots
      .filter((other) => other.name === name)
      .filter((other) => isSameProject(other.project, project))
      .map((other) => other.version);
    // One from another machine keeps its version if that is free here.
    const isFree = snapshot.version && !versions.includes(snapshot.version);
    const version = isFree ? snapshot.version : Math.max(0, ...versions) + 1;
    const taken = [...snapshots, ...deleted].map((other) => other.key);
    return { ...snapshot, version, key: newId([...taken, ...damaged]) };
  }

  /** Saves a snapshot. One that has a key already is saved as it is. */
  async function save(snapshot) {
    const release = await storage.lock();
    try {
      const hashes = snapshot.files.flatMap(chunksIn).map(([hash]) => hash);
      // Another process may have deleted content that this one reused.
      if ((await missing(hashes)).length > 0) {
        fail(
          "The content was deleted while it was being saved.",
          "CONTENT_GONE",
        );
      }
      const saved = snapshot.key ? snapshot : await number(snapshot);
      await write(saved);
      return saved;
    } finally {
      await release();
    }
  }

  return {
    location,
    close: storage.close,

    /** Stores a stream of bytes. `watch` is called with each part of it. */
    async putFile(source, watch) {
      const whole = createHash("sha256");
      const chunks = [];
      let size = 0;
      for await (const chunk of chunksOf(source)) {
        watch?.(chunk);
        const hash = sha256(chunk);
        await putChunk(hash, () => pack(chunk));
        chunks.push([hash, chunk.length]);
        whole.update(chunk);
        size += chunk.length;
      }
      const file = { size, hash: whole.digest("hex") };
      return chunks.length > 1 ? { ...file, chunks } : file;
    },

    /** Yields what putFile stored, each part checked by its hash. */
    async *readFile(file) {
      const whole = createHash("sha256");
      for (const [hash, size] of partsOf(file)) {
        const bytes = unpack(await packed(hash), size);
        if (sha256(bytes) !== hash) {
          fail(`${location} has a damaged file: ${objectKey(hash)}`);
        }
        whole.update(bytes);
        yield bytes;
      }
      if (file.chunks && whole.digest("hex") !== file.hash) {
        fail(`The content of ${file.path ?? "a staged file"} is damaged.`);
      }
    },

    /** Those of the chunks that are not stored. */
    missing,

    /** One chunk, compressed but not encrypted, for sending elsewhere. */
    packed,

    /** Stores a chunk that came from another machine. */
    async putPacked(hash, size, bytes) {
      let content = null;
      try {
        content = unpack(bytes, size);
      } catch {
        // Handled below: broken data cannot match the hash either.
      }
      if (content?.length !== size || sha256(content) !== hash) {
        fail("Received content does not match its hash.");
      }
      await putChunk(hash, () => bytes);
    },

    save,
    list,

    /** Writes only descriptions: of content that is elsewhere, or of none. */
    write: (snapshots) => mapLimit(snapshots, write),

    /**
     * Saves the `snapshot` that `describe` returns, unless it is saved already
     * or empty. Runs `describe` again if its content was deleted meanwhile.
     */
    async saveFrom(describe) {
      for (let attempt = 1; ; attempt++) {
        const result = await describe();
        const { snapshot, isSaved } = result;
        if (isSaved || snapshot.files.length === 0) return result;
        try {
          return { ...result, snapshot: await save(snapshot) };
        } catch (error) {
          if (error.code !== "CONTENT_GONE" || attempt === 3) throw error;
        }
      }
    },

    /**
     * Deletes snapshots and all content that nothing else uses. Of those that
     * `isElsewhere` returns true for, only the description is kept.
     */
    async remove(keys, isElsewhere = () => false) {
      const release = await storage.lock();
      try {
        await storage.remove(keys.map((key) => `snapshots/${key}`));
        const { snapshots, damaged } = await list();
        if (damaged.length > 0) return; // they may still need any content
        const used = new Set(
          snapshots
            .filter((snapshot) => !isElsewhere(snapshot))
            .flatMap(({ files }) => files.flatMap(chunksIn))
            .map(([hash]) => objectKey(hash)),
        );
        const all = await storage.list("objects");
        await storage.remove(all.filter((storageKey) => !used.has(storageKey)));
      } finally {
        await release();
      }
    },
  };
}
