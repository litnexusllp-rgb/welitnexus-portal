'use strict';
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const { vault } = require('./slackArchive');
const crypto = require('./v2/crypto');
const marker = Buffer.from('EMS-ARCHIVE-2:');
function archiveFor(owner) {
  const legacy = process.env.SLACK_ARCHIVE_KEY || process.env.INTEGRATIONS_KEY || process.env.JWT_SECRET;
  if (!process.env.EMS_ARCHIVE_KEY) return vault(legacy, owner);
  const fresh = vault(process.env.EMS_ARCHIVE_KEY, owner);
  return {
    seal(label, value) {
      return Buffer.concat([marker, fresh.seal(label, value)]);
    },
    open(label, bytes) {
      if (bytes.subarray(0, marker.length).equals(marker)) return fresh.open(label, bytes.subarray(marker.length));
      return vault(legacy, owner).open(label, bytes);
    },
  };
}
function rotateArchive(box, label, bytes) {
  const plain = box.open(label, bytes);
  if (bytes.subarray(0, marker.length).equals(marker)) return bytes;
  const next = box.seal(label, plain);
  if (JSON.stringify(box.open(label, next)) !== JSON.stringify(plain)) throw Error('Archive check failed');
  return next;
}
function migrateArchive(root) {
  if (!fs.existsSync(root)) return;
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const match = /^(\d+)(?:\.(binding|bin))?$/.exec(item.name);
    if (!match) continue;
    const box = archiveFor(match[1]);
    const file = path.join(root, item.name);
    if (item.isFile() && match[2]) {
      const old = fs.readFileSync(file);
      const next = rotateArchive(box, match[2] === 'bin' ? 'connection' : 'account', old);
      if (next === old) continue;
      const tmp = file + '.rekey-' + require('node:crypto').randomUUID();
      fs.writeFileSync(tmp, next, { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(tmp, file);
    } else if (item.isDirectory() && !match[2] && fs.existsSync(path.join(file, 'archive.db'))) {
      const db = new Database(path.join(file, 'archive.db'), { fileMustExist: true });
      try {
        db.transaction(() => {
          for (const [table, label] of [
            ['rooms', 'id'],
            ['msgs', "room || ':' || ts"],
          ]) {
            const update = db.prepare('UPDATE ' + table + ' SET data=? WHERE rowid=?');
            const read = db.prepare(
              'SELECT rowid AS n,' + label + ' AS label,data FROM ' + table + ' WHERE rowid>? ORDER BY rowid LIMIT 200',
            );
            let n = 0;
            for (;;) {
              const rows = read.all(n);
              if (!rows.length) break;
              for (const row of rows) {
                const next = rotateArchive(box, row.label, row.data);
                if (next !== row.data) update.run(next, row.n);
                n = row.n;
              }
            }
          }
        }).immediate();
      } finally {
        db.close();
      }
    }
  }
}
function migrate(db, root) {
  const keys = [process.env.EMS_INTEGRATIONS_KEY, process.env.EMS_ARCHIVE_KEY, process.env.EMS_SNAPSHOT_KEY];
  if (keys.some((k) => !/^[0-9a-f]{64}$/.test(k || '')) || new Set([...keys, process.env.JWT_SECRET]).size !== 4)
    throw Error('Expected separate protection keys');
  const fingerprint = crypto.sha256(keys.join('.'));
  const stored = db.prepare("SELECT value FROM int_settings WHERE key='key_migration_2'").get();
  if (stored) {
    if (stored.value !== fingerprint) throw Error('Key configuration changed');
    return;
  }
  // Validate every integration and re-read its new ciphertext before committing.
  db.transaction(() => {
    for (const [table, column, extra] of [
      ['int_oauth_tokens', 'data_enc', ''],
      ['int_calendar_sources', 'ics_url_enc', ''],
      ['int_admin_totp', 'secret_enc', ''],
      ['int_settings', 'value', " AND key='asana_webhook_secret'"],
    ]) {
      const rows = db
        .prepare('SELECT rowid AS n,' + column + ' AS data FROM ' + table + ' WHERE ' + column + ' IS NOT NULL' + extra)
        .all();
      const update = db.prepare('UPDATE ' + table + ' SET ' + column + '=? WHERE rowid=?');
      for (const row of rows) {
        const value = crypto.decrypt(row.data);
        if (row.data.startsWith('v2.')) continue;
        const next = crypto.encrypt(value);
        if (crypto.decrypt(next) !== value) throw Error('Migration check failed');
        update.run(next, row.n);
      }
    }
    migrateArchive(root);
    db.prepare("INSERT INTO int_settings(key,value,updated_ts) VALUES('key_migration_2',?,?)").run(
      fingerprint,
      Date.now(),
    );
  }).immediate();
}
module.exports = { migrate, archiveFor };
