'use strict';
const fs = require('node:fs');
const f = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const tar = require('tar');
const Database = require('better-sqlite3');
const prefix = 'ems/v1/';
const format = Buffer.from('EMS1');
const day = 86400000;
const dateKey = (time) => new Date(time + 19800000).toISOString().slice(0, 10);
function encryptionKey() {
  const key = process.env.EMS_SNAPSHOT_KEY;
  if (!/^[a-f0-9]{64}$/.test(key || '')) throw Error('Backup key unavailable');
  return Buffer.from(key, 'hex');
}
function storage() {
  const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    ListObjectsV2Command,
    DeleteObjectCommand,
  } = require('@aws-sdk/client-s3');
  const env = process.env;
  const Bucket = env.EMS_S3_BUCKET;
  const endpoint = env.EMS_S3_ENDPOINT;
  if (!Bucket || !/^https:\/\/[a-z0-9-]+\.storageapi\.dev$/.test(endpoint))
    throw Error('Check Railway bucket settings');
  const client = new S3Client({
    endpoint,
    region: env.EMS_S3_REGION || 'auto',
    maxAttempts: 2,
    credentials: { accessKeyId: env.EMS_S3_ACCESS_KEY_ID, secretAccessKey: env.EMS_S3_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const run = (command) => client.send(command, { abortSignal: AbortSignal.timeout(45000) });
  return {
    async list() {
      const out = [];
      let token;
      do {
        const r = await run(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
        out.push(...(r.Contents || []).map((o) => o.Key));
        token = r.NextContinuationToken;
      } while (token);
      return out;
    },
    async put(Key, file) {
      const body = fs.createReadStream(file);
      try {
        await run(
          new PutObjectCommand({
            Bucket,
            Key,
            Body: body,
            ContentLength: fs.statSync(file).size,
            ContentType: 'application/octet-stream',
          }),
        );
      } finally {
        body.destroy();
      }
    },
    async get(Key, file) {
      const response = await run(new GetObjectCommand({ Bucket, Key }));
      await pipeline(response.Body, fs.createWriteStream(file, { mode: 0o600, flags: 'wx' }));
    },
    remove: (Key) => run(new DeleteObjectCommand({ Bucket, Key })),
    close: () => client.destroy(),
  };
}
async function encrypt(dir, file) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(format);
  await f.writeFile(file, Buffer.concat([format, iv]), { mode: 0o600, flag: 'wx' });
  await pipeline(
    tar.create({ cwd: dir, gzip: true, portable: true }, await f.readdir(dir)),
    cipher,
    fs.createWriteStream(file, { flags: 'a' }),
  );
  await f.appendFile(file, cipher.getAuthTag());
}
function check(file) {
  const handle = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (handle.pragma('quick_check', { simple: true }) !== 'ok') throw Error('SQLite verification failed');
  } finally {
    handle.close();
  }
}
// Authenticate the entire file before extraction. Never overwrite a running service.
async function restore(file, target) {
  const dir = await f.mkdtemp(path.join(os.tmpdir(), 'ems-restore-'));
  try {
    const size = (await f.stat(file)).size;
    const header = Buffer.alloc(16),
      tag = Buffer.alloc(16);
    const fd = await f.open(file, 'r');
    try {
      if (size <= 32) throw Error('Invalid snapshot');
      await fd.read(header, 0, 16, 0);
      await fd.read(tag, 0, 16, size - 16);
    } finally {
      await fd.close();
    }
    if (!header.subarray(0, 4).equals(format)) throw Error('Unknown snapshot version');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), header.subarray(4));
    decipher.setAAD(format);
    decipher.setAuthTag(tag);
    const packed = path.join(dir, 'snapshot.tgz');
    await pipeline(
      fs.createReadStream(file, { start: 16, end: size - 17 }),
      decipher,
      fs.createWriteStream(packed, { mode: 0o600 }),
    );
    await f.mkdir(target, { mode: 0o700 });
    try {
      await tar.extract({
        file: packed,
        cwd: target,
        strict: true,
        filter: (name, entry) => ['File', 'Directory'].includes(entry.type),
      });
      check(path.join(target, 'portal.db'));
      for (const p of await f.readdir(target, { recursive: true }))
        if (p.endsWith('/archive.db')) check(path.join(target, p));
    } catch (e) {
      await f.rm(target, { recursive: true, force: true });
      throw e;
    }
  } finally {
    await f.rm(dir, { recursive: true, force: true });
  }
}
async function copyDb(source, out) {
  const handle = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await handle.backup(out);
  } finally {
    handle.close();
  }
}
async function snapshot(source, dir) {
  await f.mkdir(dir, { mode: 0o700 });
  await copyDb(source, path.join(dir, 'portal.db'));
  const root = path.join(path.dirname(source), 'slack-archive');
  if (!fs.existsSync(root)) return;
  const dest = path.join(dir, 'slack-archive');
  await f.mkdir(dest);
  for (const item of await f.readdir(root, { withFileTypes: true })) {
    const name = item.name,
      file = path.join(root, name);
    if (item.isFile() && /^\d+\.(bin|binding)$/.test(name)) await f.copyFile(file, path.join(dest, name));
    if (item.isDirectory() && /^\d+$/.test(name) && fs.existsSync(path.join(file, 'archive.db'))) {
      await f.mkdir(path.join(dest, name));
      await copyDb(path.join(file, 'archive.db'), path.join(dest, name, 'archive.db'));
    }
  }
}
// One verified object can serve as the daily, weekly and monthly recovery point.
function expired(keys) {
  const groups = [new Set(), new Set(), new Set()];
  return keys
    .filter((k) => /^ems\/v1\/\d{4}-\d\d-\d\d\.ems$/.test(k))
    .sort()
    .reverse()
    .filter((k) => {
      const d = k.slice(prefix.length, -4);
      const periods = [d, Math.floor((Date.parse(d) / day + 3) / 7), d.slice(0, 7)];
      let keep = false;
      for (const [i, period] of periods.entries()) {
        if (groups[i].has(period)) continue;
        groups[i].add(period);
        if (groups[i].size <= [7, 5, 3][i]) keep = true;
      }
      return !keep;
    });
}
const digest = async (file) => {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
async function backup(source, store, now = Date.now(), initial = false) {
  const key = prefix + (initial ? 'before-key-migration' : dateKey(now)) + '.ems';
  const dir = await f.mkdtemp(path.join(os.tmpdir(), 'ems-snapshot-'));
  const file = path.join(dir, 'encrypted'),
    readback = path.join(dir, 'readback');
  try {
    const keys = await store.list();
    if (!keys.includes(key)) {
      const raw = path.join(dir, 'data');
      await snapshot(source, raw);
      await encrypt(raw, file);
      await f.rm(raw, { recursive: true });
      await store.put(key, file);
    }
    await store.get(key, readback);
    if (fs.existsSync(file) && (await digest(file)) !== (await digest(readback)))
      throw Error('Backup readback mismatch');
    await restore(readback, path.join(dir, 'verify'));
    if (!initial) for (const old of expired([...new Set([...keys, key])])) await store.remove(old);
    return key;
  } finally {
    await f.rm(dir, { recursive: true, force: true });
  }
}
async function run(source, initial = false) {
  const store = storage();
  try {
    return await backup(source, store, Date.now(), initial);
  } finally {
    store.close();
  }
}
function status(db) {
  const r = db.prepare("SELECT value,updated_ts FROM int_settings WHERE key='ems_snapshot_verified'").get();
  return {
    latest: r?.updated_ts || null,
    current: Boolean(
      r &&
        Date.now() - r.updated_ts < 26 * 3600000 &&
        [dateKey(Date.now()), dateKey(Date.now() - day)].includes(r.value),
    ),
  };
}
function schedule() {
  if (!process.env.EMS_SNAPSHOT_KEY) return;
  let running, done;
  function tick() {
    const today = dateKey(Date.now());
    if (running || today === done) return;
    running = run(require('./db').DB_PATH)
      .then(() => {
        require('./db')
          .db.prepare("INSERT OR REPLACE INTO int_settings(key,value,updated_ts) VALUES('ems_snapshot_verified',?,?)")
          .run(today, Date.now());
        done = today;
        console.log('Encrypted EMS backup verified', today);
      })
      .catch((e) => console.error('Encrypted EMS backup failed; retry in one hour', e.name))
      .finally(() => {
        running = null;
      });
  }
  tick();
  const timer = setInterval(tick, 3600000);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
module.exports = { run, backup, restore, expired, schedule, status };
