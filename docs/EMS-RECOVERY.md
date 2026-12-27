# EMS recovery

The owner console shows the last successful encrypted snapshot verification under Integrations. The background service checks hourly, using India calendar dates. The latest 7 daily, 5 weekly and 3 monthly restore points share objects. The pre-migration copy stays separate. Snapshot rotation runs only after a successful readback, authenticated decryption and SQLite quick check. Historical backup files, logs, environment variables and platform settings are outside the live database snapshot.

Keep the Railway snapshot, integration and archive keys in protected escrow outside the hosting account. Preserve original JWT material securely for legacy snapshots. Never paste secret values in issues, tickets or chat. Keep the keys with their corresponding backup generations. Do not replace a variable directly to rotate a data key. Existing ciphertext needs a migration.

## Restore drill

1. Use the private storage dashboard to download a dated encrypted file from the ems/v1/ folder to an isolated trusted machine with restricted storage. Keep it out of Git.
2. Check out the matching release in an isolated directory on Node 24. Run `npm ci --ignore-scripts`. Supply EMS_SNAPSHOT_KEY via a secure environment. Do not provide production credentials to untrusted branches.
3. Run `node scripts/restore-snapshot.js /path/to/dated.ems /path/to/new-directory`. The destination must not exist. This extracts plaintext only after authentication and validates the SQLite copies. Protect and delete the temporary restore when finished.
4. Confirm the portal database, record counts, dates and any Slack archive files against expected control totals. The live database is saved as portal.db. Rehearse in an isolated environment with outbound connections blocked. Keep background jobs and production webhooks disabled.
5. For an actual recovery, stop writes, preserve the current volume, restore into a separate volume with the configured database filename and matching key generation, and verify before switching traffic. Keep a rollback copy. Use a release that understands both generations after migrating. Never run an older reader against migrated data.

The backup bucket is independent of the mounted volume but belongs to the same Railway workspace. Workspace deletion or loss of the encryption keys may also prevent recovery.
