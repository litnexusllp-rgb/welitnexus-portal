'use strict';
const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

function vault(secret, owner) {
  if (!secret || secret.length < 32) throw Error('Missing archive key');
  const key = crypto.hkdfSync('sha256', secret, 'ems-archive-v1', String(owner), 32);
  return {
    seal(label, value) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      c.setAAD(Buffer.from(label));
      const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    open(label, bytes) {
      const c = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      c.setAAD(Buffer.from(label));
      c.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([c.update(bytes.subarray(28)), c.final()]).toString());
    },
  };
}

function slack(token, background = false) {
  return async (method, args = {}) => {
    for (let i = 0; i < 5; i++) {
      const res = await fetch('https://slack.com/api/' + method + '?' + new URLSearchParams(args), {
        headers: { Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
      });
      if (background && res.status === 429) {
        await wait(1000 * Math.max(1, Number(res.headers.get('retry-after') || 60)));
        continue;
      }
      if (!res.ok) throw Error('Slack unavailable');
      const data = await res.json();
      if (!data.ok) throw Error('Slack rejected request');
      return data;
    }
    throw Error('Slack busy');
  };
}

async function* pages(call, method, field, params = {}) {
  let cursor = '';
  do {
    const data = await call(method, { ...params, limit: 200, cursor });
    yield* data[field];
    cursor = data.response_metadata?.next_cursor || '';
    if (!cursor && data.has_more) throw Error('Incomplete Slack response');
  } while (cursor);
}

async function identity(call, email) {
  const me = await call('auth.test');
  if (!me.team_id || !me.user_id || me.bot_id) throw Error('User token required');
  const { user } = await call('users.info', { user: me.user_id });
  if (user.deleted || !email || user.profile?.email?.toLowerCase() !== email.toLowerCase())
    throw Error('Email mismatch');
  return me.team_id + '/' + me.user_id;
}

async function visible(call, email, account) {
  if ((await identity(call, email)) !== account) throw Error('Account mismatch');
  const rooms = new Map();
  const types = 'public_channel,private_channel,mpim,im';
  for await (const c of pages(call, 'conversations.list', 'channels', { types })) {
    if (c.is_private && !c.is_mpim && !c.is_im && !c.is_member) continue;
    if (c.is_mpim && c.is_member === false) continue;
    rooms.set(c.id, c);
  }
  return rooms;
}

function storage(db, box) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, data BLOB NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS msgs(room TEXT,ts TEXT,parent TEXT,data BLOB NOT NULL,PRIMARY KEY(room,ts));' +
      'CREATE INDEX IF NOT EXISTS recent ON msgs(ts);CREATE INDEX IF NOT EXISTS replies ON msgs(room,parent);' +
      'CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY,v INTEGER)',
  );
  const state = () =>
    Object.fromEntries(
      db
        .prepare('SELECT k,v FROM state')
        .all()
        .map((x) => [x.k, x.v]),
    );
  const set = (key, value) => db.prepare('INSERT OR REPLACE INTO state VALUES(?,?)').run(key, value);
  const put = db.prepare('INSERT OR REPLACE INTO msgs VALUES(?,?,?,?)');
  const prior = db.prepare('SELECT data FROM msgs WHERE room=? AND ts=?');
  async function collect(call, rooms, account, active) {
    const names = new Map();
    for await (const u of pages(call, 'users.list', 'members'))
      names.set(u.id, u.profile?.display_name || u.real_name || u.name);
    const name = (id) => names.get(id) || id || 'Slack';
    let failed = 0;
    for (const [id, c] of rooms) {
      if (!active()) throw Error('Disconnected');
      try {
        let label = [c.is_private ? 'Private channels' : 'Public channels', '#' + c.name];
        if (c.is_im) label = ['Direct messages', name(c.user)];
        if (c.is_mpim) {
          const members = [];
          for await (const u of pages(call, 'conversations.members', 'members', { channel: id }))
            if (u !== account.split('/')[1]) members.push(name(u));
          label = ['Group DMs', members.join(', ') || id];
        }
        const save = (m) => {
          const text = (m.text || '')
            .replace(/<@([A-Z0-9]+)>/g, (_, u) => '@' + name(u))
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');
          const body = [
            text,
            ...(m.files || []).map((f) => f.name),
            ...(m.attachments || []).map((a) => a.text || a.fallback),
          ]
            .filter(Boolean)
            .join('\n');
          const key = id + ':' + m.ts;
          const value = [name(m.user || m.username || m.bot_id), body];
          const old = prior.get(id, m.ts);
          if (old && JSON.stringify(box.open(key, old.data)) === JSON.stringify(value)) return;
          put.run(id, m.ts, m.thread_ts || m.ts, box.seal(key, value));
        };
        for await (const m of pages(call, 'conversations.history', 'messages', { channel: id })) {
          save(m);
          if (m.reply_count && (!m.thread_ts || m.thread_ts === m.ts)) {
            for await (const reply of pages(call, 'conversations.replies', 'messages', { channel: id, ts: m.ts }))
              save(reply);
          }
        }
        db.prepare('INSERT OR REPLACE INTO rooms VALUES(?,?)').run(id, box.seal(id, label));
      } catch {
        failed++;
      }
    }
    set('failures', failed);
    if (!failed) set('success', Math.floor(Date.now() / 1000));
  }

  async function search(allowed, p) {
    const labels = new Map();
    for (const row of db.prepare('SELECT * FROM rooms').all())
      if (allowed.has(row.id)) labels.set(row.id, box.open(row.id, row.data));
    const rooms = Array.from(labels, ([id, label]) => [id, ...label]).sort(
      (a, b) => a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]),
    );
    const terms = String(p.q || '')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .slice(0, 30);
    const sender = String(p.author || '').toLowerCase();
    const day = (s) => Date.parse(s + 'T00:00:00+05:30') / 1000;
    const args = [String(p.from ? day(p.from) : 0), String(p.to ? day(p.to) + 86400 : 9999999999)];
    let sql = 'SELECT rowid AS n,* FROM msgs WHERE ts>=? AND ts<?';
    if (p.room) {
      sql += ' AND room=?';
      args.push(p.room);
    }
    if (p.thread) {
      sql += ' AND parent=?';
      args.push(p.thread);
    }
    const order = p.thread ? ' ASC' : ' DESC';
    const rows = [];
    let skip = Math.max(0, Number(p.offset) || 0);
    let after = null;
    while (rows.length < 51) {
      const seek = after ? ' AND (ts,rowid) ' + (p.thread ? '>' : '<') + ' (?,?)' : '';
      const batch = db
        .prepare(sql + seek + ' ORDER BY ts' + order + ',rowid' + order + ' LIMIT 300')
        .all(...args, ...(after ? [after.ts, after.n] : []));
      for (const m of batch) {
        if (!labels.has(m.room)) continue;
        const [author, body] = box.open(m.room + ':' + m.ts, m.data);
        const lower = body.toLowerCase();
        if (!author.toLowerCase().includes(sender) || !terms.every((t) => lower.includes(t))) continue;
        if (skip > 0) {
          skip--;
          continue;
        }
        rows.push([labels.get(m.room)[1], author, m.ts, body, m.room, m.parent]);
        if (rows.length === 51) break;
      }
      if (batch.length < 300) break;
      after = batch.at(-1);
      await wait(0);
    }
    return { rooms, rows, meta: state() };
  }
  return { search, collect, state, set };
}
module.exports = { vault, slack, identity, visible, storage };
