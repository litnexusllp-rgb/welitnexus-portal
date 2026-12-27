'use strict';
require('dotenv').config();
const path = require('node:path');
async function launch() {
  if (process.env.EMS_SNAPSHOT_KEY) {
    const file = path.resolve(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'portal.db'));
    // Run the SQLite online backup before loading the portal or any scheduled jobs.
    await require('./snapshots').run(file, true);
    console.log('Verified encrypted pre-migration snapshot');
  }
  await require('./server').start();
}
launch().catch((e) => {
  console.error('Startup or snapshot verification failed', e.name, e.code || '');
  process.exit(1);
});
