'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Database = require('better-sqlite3');
const { backup, restore, expired } = require('../src/snapshots');
test('Encrypted SQLite and archive round trip with WAL, readback, retention, and safe restore', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.EMS_SNAPSHOT_KEY = require('node:crypto').randomBytes(32).toString('hex');
  const source = path.join(root, 'example.db');
  const handle = new Database(source);
  t.after(() => handle.close());
  handle.pragma('journal_mode = WAL');
  handle.exec("CREATE TABLE items(id);INSERT INTO items VALUES('private-value')");
  const slack = path.join(root, 'slack-archive');
  fs.mkdirSync(path.join(slack, '2'), { recursive: true });
  fs.writeFileSync(path.join(slack, '2.bin'), 'fixture');
  const archive = new Database(path.join(slack, '2', 'archive.db'));
  archive.exec('create table test(id)');
  archive.close();
  const objects = new Map();
  const store = {
    list: async () => [...objects.keys()],
    put: (k, p) => objects.set(k, fs.readFileSync(p)),
    get: (k, p) => fs.writeFileSync(p, objects.get(k)),
    remove: (k) => objects.delete(k),
  };
  const k = await backup(source, store);
  assert(!objects.get(k).includes('private-value'));
  const file = path.join(root, 'saved'),
    out = path.join(root, 'restored');
  fs.writeFileSync(file, objects.get(k));
  await restore(file, out);
  assert.equal(fs.readFileSync(path.join(out, 'slack-archive/2.bin'), 'utf8'), 'fixture');
  const db = new Database(path.join(out, 'portal.db'), { readonly: true });
  assert.equal(db.prepare('select id from items').get().id, 'private-value');
  db.close();
  await assert.rejects(restore(file, out), { code: 'EEXIST' });
  objects.get(k)[20] ^= 1;
  fs.writeFileSync(file, objects.get(k));
  await assert.rejects(restore(file, path.join(root, 'invalid')));
  assert(!fs.existsSync(path.join(root, 'invalid')));
  await assert.rejects(backup(source, store));
  const names = Array.from(
    { length: 155 },
    (_, n) => 'ems/v1/' + new Date(Date.UTC(2026, 2, 15 - n)).toISOString().slice(0, 10) + '.ems',
  );
  const old = new Set(expired([...names, 'ems/v1/before-key-migration.ems', 'other']));
  assert(names.slice(0, 7).every((n) => !old.has(n)));
  assert(old.size >= 140);
  assert(!old.has('ems/v1/before-key-migration.ems'));
  assert(!old.has('other'));
  const retained = names.filter((n) => !old.has(n));
  assert(new Set(retained.map((n) => n.slice(7, 14))).size >= 3);
});
