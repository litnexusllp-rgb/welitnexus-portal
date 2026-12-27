'use strict';
require('dotenv').config();
const path = require('node:path');
async function launch() {
  console.log('EMS runtime', process.version);
  const { db, DB_PATH } = require('./db');
  const migrated = db.prepare("SELECT 1 FROM int_settings WHERE key='key_migration_2'").get();
  if (migrated || process.env.EMS_INTEGRATIONS_KEY || process.env.EMS_ARCHIVE_KEY) {
    if (!migrated) {
      await require('./snapshots').run(DB_PATH, true);
    }
    require('./keyMigration').migrate(db, path.join(path.dirname(DB_PATH), 'slack-archive'));
    console.log('EMS key configuration verified');
  }
  await require('./server').start();
}
launch().catch((e) => {
  console.error('Startup or snapshot verification failed', e.name, e.code || '');
  process.exit(1);
});
