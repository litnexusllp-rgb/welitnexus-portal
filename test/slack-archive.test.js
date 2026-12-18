'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { vault, visible, storage } = require('../src/slackArchive');
const Database =
  process.env.ARCHIVE_TEST_NATIVE === '1' ? require('node:sqlite').DatabaseSync : require('better-sqlite3');

const secret = 'ab'.repeat(32);
const account = 'T/U';
const email = 'admin@example.org';
const call = async (method, p) => {
  switch (method) {
    case 'auth.test':
      return { team_id: 'T', user_id: 'U' };
    case 'users.info':
      return { user: { profile: { email } } };
    case 'users.list':
      return { members: [{ id: 'W', name: 'Alex' }] };
    case 'conversations.list':
      return p.cursor
        ? {
            channels: [
              { id: 'G', is_private: true, is_member: true, name: 'restricted' },
              { id: 'X', is_private: true, is_member: false },
              { id: 'M', is_mpim: true, is_private: true, is_member: true },
              { id: 'D', is_im: true, user: 'W' },
            ],
          }
        : { channels: [{ id: 'C', name: 'client' }], response_metadata: { next_cursor: 'more' } };
    case 'conversations.members':
      return { members: ['U', 'W'] };
    case 'conversations.history':
      return { messages: [{ ts: '1700000000.100000', user: 'W', text: 'Confidential ledger', reply_count: 1 }] };
    case 'conversations.replies':
      return { messages: [{ ts: '1700000001.100000', user: 'W', text: 'Reply', thread_ts: p.ts }] };
    default:
      throw Error('Unexpected call');
  }
};

test('authenticated encryption binds record and owner', () => {
  const v = vault(secret, 1);
  const ciphertext = v.seal('a', 'sensitive');
  assert.equal(v.open('a', ciphertext), 'sensitive');
  assert.throws(() => v.open('b', ciphertext));
  assert.throws(() => vault(secret, 2).open('a', ciphertext));
  ciphertext[30] ^= 1;
  assert.throws(() => v.open('a', ciphertext));
});

test('Slack access fails closed on mismatched email, workspace or failed list', async () => {
  await assert.rejects(visible(call, 'someone@example.org', account));
  await assert.rejects(visible(call, email, 'T/V'));
  await assert.rejects(visible(async (m, p) => (m === 'conversations.list' ? {} : call(m, p)), email, account));
});

test('daily snapshots retain history, respect current membership and deduplicate threads', async () => {
  const db = new Database(':memory:');
  const store = storage(db, vault(secret, 1));
  const rooms = await visible(call, email, account);
  assert.deepEqual([...rooms.keys()], ['C', 'G', 'M', 'D']);
  for (let i = 0; i < 2; i++) await store.collect(call, rooms, account, () => true);
  assert.equal(store.state().failures, 0);
  assert.equal((await store.search(rooms, {})).rows.length, 8);
  assert.equal(
    (await store.search(rooms, { q: 'ledger', author: 'alex', from: '2023-11-15', to: '2023-11-15' })).rows.length,
    4,
  );
  assert.equal((await store.search(rooms, { room: 'D', thread: '1700000000.100000' })).rows.length, 2);
  for (const row of db.prepare('SELECT data FROM msgs').all())
    assert.equal(Buffer.from(row.data).includes('ledger'), false);
  rooms.delete('G');
  await store.collect(
    async (m, p) => (m === 'conversations.history' ? { messages: [] } : call(m, p)),
    rooms,
    account,
    () => true,
  );
  assert.equal((await store.search(rooms, { room: 'G' })).rows.length, 0);
  assert.equal((await store.search(rooms, {})).rows.length, 6);
  db.close();
});
