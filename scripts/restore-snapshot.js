'use strict';
const [file, target] = process.argv.slice(2);
if (!file || !target) throw Error('Expected encrypted file and a new output directory');
require('../src/snapshots')
  .restore(file, target)
  .then(() => console.log('Verified and extracted to new directory'))
  .catch((e) => {
    console.error('Restore failed:', e.message);
    process.exitCode = 1;
  });
