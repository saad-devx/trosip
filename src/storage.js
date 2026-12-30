import { randomBytes, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  fail,
  ifMissing,
  lock,
  mapLimit,
  PACKAGE,
  replace,
  showStore,
  takeLock,
} from "./helpers.js";

const LOCK_TIME = 120_000;

// A storage keeps bytes under keys such as "objects/ab/12". The bytes are
// already encrypted when they get here. `put` stores all of them or none. Only
// a database has a `password`, which is empty if its address has none.

/** Keeps each key as one file. */
function openFolder(dir) {
  const fileOf = (key) => path.join(dir, key);
  const get = (key) => readFile(fileOf(key)).catch(ifMissing(null));

  async function list(folder) {
    const entries = await readdir(fileOf(folder), {
      recursive: true,
      withFileTypes: true,
    }).catch(ifMissing([]));
    return entries
      .filter((entry) => entry.isFile() && !entry.name.endsWith(".tmp"))
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => path.relative(dir, file).replaceAll(path.sep, "/"));
  }

  return {
    location: dir,
    get,
    list,

    async getAll(folder) {
      const found = await mapLimit(await list(folder), async (key) => [
        key,
        await get(key),
      ]);
      return found.filter(([, bytes]) => bytes); // one may be gone by now
    },

    async missing(keys) {
      const found = await mapLimit(keys, (key) =>
        access(fileOf(key)).then(
          () => true,
          () => false,
        ),
      );
      return keys.filter((_, index) => !found[index]);
    },

    async put(key, bytes) {
      const file = fileOf(key);
      const partial = `${file}.${randomBytes(6).toString("hex")}.tmp`;
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      try {
        await writeFile(partial, bytes, { mode: 0o600, flush: true });
        await replace(partial, file);
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    },

    remove: (keys) => mapLimit(keys, (key) => rm(fileOf(key), { force: true })),

    async lock() {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return lock(fileOf("lock"), "The snapshot store");
    },

    async close() {},
  };
}

/** Keeps each key as one document of a MongoDB collection. */
async function openDatabase(url) {
  const { MongoClient } = await import("mongodb");
  // The driver itself would try for 30 seconds to reach a server.
  const hasLimit = /serverSelectionTimeoutMS=/i.test(url);
  const options = hasLimit ? {} : { serverSelectionTimeoutMS: 10_000 };
  const client = await MongoClient.connect(url, options).catch((error) =>
    fail(`Cannot open the DB: ${error.message}`),
  );
  const [, , , name] = showStore(url).split("/");
  const items = client
    .db(name ? undefined : PACKAGE) // undefined means the one in the URL
    .collection(PACKAGE, { promoteBuffers: true });
  const inFolder = (folder) => ({ _id: { $regex: `^${folder}/` } });
  const keysOf = async (filter) => {
    const found = await items.find(filter).project({ _id: 1 }).toArray();
    return found.map(({ _id }) => _id);
  };

  return {
    location: "The DB", // its address is long, and the settings show it
    password: client.options.credentials?.password ?? "",
    get: async (key) => (await items.findOne({ _id: key }))?.data ?? null,
    list: (folder) => keysOf(inFolder(folder)),

    async getAll(folder) {
      const found = await items.find(inFolder(folder)).toArray();
      return found.map(({ _id, data }) => [_id, data]);
    },

    async missing(keys) {
      const found = new Set(await keysOf({ _id: { $in: keys } }));
      return keys.filter((key) => !found.has(key));
    },

    put: (key, data) =>
      items.replaceOne({ _id: key }, { data }, { upsert: true }),
    remove: (keys) => items.deleteMany({ _id: { $in: keys } }),

    async lock() {
      const owner = randomUUID();
      const take = async () => {
        const now = Date.now();
        try {
          // This changes a lock whose time is over, or else adds a new one.
          await items.updateOne(
            { _id: "lock", until: { $lt: new Date(now) } },
            { $set: { owner, until: new Date(now + LOCK_TIME) } },
            { upsert: true },
          );
          return true;
        } catch (error) {
          if (error.code !== 11000) throw error; // 11000: it exists
          return false;
        }
      };
      await takeLock(
        take,
        "The DB is in use by another process. Try again in two minutes.",
      );
      return () => items.deleteOne({ _id: "lock", owner });
    },

    close: () => client.close(),
  };
}

/** Opens the storage at a folder path or a URL. */
export async function openStorage(location) {
  const [, scheme] = /^([a-z][a-z0-9+.-]+):\/\//i.exec(location) ?? [];
  if (!scheme) return openFolder(path.resolve(location));
  if (/^mongodb(\+srv)?$/i.test(scheme)) return openDatabase(location);
  return fail(`"${scheme}" is not supported. Use mongodb://...`);
}
