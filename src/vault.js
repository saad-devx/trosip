import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import {
  fail,
  ifMissing,
  isSameProject,
  sha256,
  UserError,
} from "./helpers.js";

const FORMAT = 1;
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

const derive = (key, purpose) =>
  Buffer.from(hkdfSync("sha256", key, "", `snapshot-store/1/${purpose}`, 32));

/** Tells keys apart without giving them away. It also names the key file. */
const checkOf = (key) => derive(key, "check").toString("hex").slice(0, 16);

const keyFile = (home, check) => path.join(home, "keys", check);

/** Creates the key of a new store, and returns how the store is described. */
async function create(home, storage) {
  const release = await storage.lock();
  try {
    const existing = await storage.get("format");
    if (existing) return existing; // another process was faster
    const key = randomBytes(32);
    const check = checkOf(key);
    const file = keyFile(home, check);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, `${key.toString("hex")}\n`, { mode: 0o600 });
    const format = Buffer.from(JSON.stringify({ version: FORMAT, check }));
    await storage.put("format", format);
    return format;
  } finally {
    await release();
  }
}

/** Reads the key of a store. A new store gets one. */
async function readKey(home, storage) {
  const { location } = storage;
  const { version, check } = JSON.parse(
    (await storage.get("format")) ?? (await create(home, storage)),
  );
  if (version > FORMAT) {
    fail(`${location} was written by a newer version. Update first.`);
  }
  const file = keyFile(home, check);
  const text = await readFile(file, "utf8").catch(ifMissing(""));
  const key = Buffer.from(text, "hex");
  if (checkOf(key) !== check) {
    fail(
      `${location} can only be opened with its own key. Copy this file from the computer that created it: ${file}`,
    );
  }
  return key;
}

/**
 * Opens a store of snapshots. Every chunk of a file is compressed, encrypted
 * and stored once, however many files and snapshots contain it.
 */
export async function openVault({ home, storage }) {
  const { location } = storage;
  const secret = await readKey(home, storage);
  const contentKey = derive(secret, "content");
  const nameKey = derive(secret, "name");

  // A plain content hash would let anyone who can see the store check whether
  // a known file is in it. A keyed hash does not.
  function objectKey(hash) {
    const name = createHmac("sha256", nameKey).update(hash).digest("hex");
    return `objects/${name.slice(0, 2)}/${name.slice(2)}`;
  }

  // The storage key is authenticated together with the bytes, so an object
  // cannot be passed off as another one.
  function encrypt(bytes, storageKey) {
    const nonce = randomBytes(NONCE_SIZE);
    const cipher = createCipheriv("aes-256-gcm", contentKey, nonce);
    cipher.setAAD(Buffer.from(storageKey));
    const sealed = [nonce, cipher.update(bytes), cipher.final()];
    return Buffer.concat([...sealed, cipher.getAuthTag()]);
  }

  function decrypt(sealed, storageKey) {
    try {
      const nonce = sealed.subarray(0, NONCE_SIZE);
      const cipher = createDecipheriv("aes-256-gcm", contentKey, nonce, {
        authTagLength: TAG_SIZE,
      });
      cipher.setAAD(Buffer.from(storageKey));
      cipher.setAuthTag(sealed.subarray(-TAG_SIZE));
      const bytes = cipher.update(sealed.subarray(NONCE_SIZE, -TAG_SIZE));
      return Buffer.concat([bytes, cipher.final()]);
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

  /** All snapshots, newest first, and the keys of those that are damaged. */
  async function list() {
    const snapshots = [];
    const damaged = [];
    for (const [storageKey, sealed] of await storage.getAll("snapshots")) {
      const key = path.posix.basename(storageKey);
      try {
        const text = unpack(decrypt(sealed, storageKey)).toString();
        snapshots.push({ ...JSON.parse(text), key });
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
        damaged.push(key);
      }
    }
    snapshots.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
    return { snapshots, damaged };
  }

  /** Saves a snapshot, and returns it with its version and its key. */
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
      const { name, project } = snapshot;
      const { snapshots, damaged } = await list();
      const versions = snapshots
        .filter((other) => other.name === name)
        .filter((other) => isSameProject(other.project, project))
        .map((other) => other.version);
      // One from another machine keeps its version if that is free here.
      const isFree = snapshot.version && !versions.includes(snapshot.version);
      const version = isFree ? snapshot.version : Math.max(0, ...versions) + 1;
      const saved = { ...snapshot, version };
      const bytes = pack(Buffer.from(JSON.stringify(saved)));
      const keys = [...snapshots.map((other) => other.key), ...damaged];
      let key; // also the id that the user can type, so it is short
      do key = `x${randomBytes(3).toString("hex")}`;
      while (keys.includes(key));
      await storage.put(`snapshots/${key}`, encrypt(bytes, `snapshots/${key}`));
      return { ...saved, key };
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

    /** Deletes snapshots and all content that nothing else uses. */
    async remove(keys) {
      const release = await storage.lock();
      try {
        await storage.remove(keys.map((key) => `snapshots/${key}`));
        const { snapshots, damaged } = await list();
        if (damaged.length > 0) return; // they may still need any content
        const used = new Set(
          snapshots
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
