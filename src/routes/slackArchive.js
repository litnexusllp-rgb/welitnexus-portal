'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { db, DB_PATH } = require('../db');
const { requireOwner, audit } = require('../v2/roles');
const { archiveFor } = require('../keyMigration');
const { slack, identity, visible, storage } = require('../slackArchive');
const router = require('express').Router();
const root = path.join(path.dirname(DB_PATH), 'slack-archive');
const running = new Set();
const key = () =>
  process.env.EMS_ARCHIVE_KEY ||
  process.env.SLACK_ARCHIVE_KEY ||
  process.env.INTEGRATIONS_KEY ||
  process.env.JWT_SECRET;
const owner = (id) => db.prepare("SELECT id,email FROM users WHERE id=? AND active=1 AND role='ADMIN'").get(id);
const config = (id) => path.join(root, id + '.bin');
function accountFor(id) {
  const box = archiveFor(id);
  const { token, account } = box.open('connection', fs.readFileSync(config(id)));
  const dir = path.join(root, String(id));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const handle = new Database(path.join(dir, 'archive.db'));
  return { box, token, account, dir, handle, store: storage(handle, box) };
}

async function sync(id) {
  if (running.has(id)) return;
  running.add(id);
  let a;
  try {
    const user = owner(id);
    if (!user || !fs.existsSync(config(id))) return;
    a = accountFor(id);
    const call = slack(a.token, true);
    const active = () => fs.existsSync(config(id)) && owner(id)?.email === user.email;
    a.store.set('attempt', Math.floor(Date.now() / 1000));
    a.store.set('failures', -1);
    const rooms = await visible(call, user.email, a.account);
    await a.store.collect(call, rooms, a.account, active);
    if (!active()) return;
    const now = new Date();
    const temp = path.join(a.dir, 'snapshot.tmp');
    fs.rmSync(temp, { force: true });
    await a.handle.backup(temp);
    const check = new Database(temp, { readonly: true });
    try {
      if (check.pragma('quick_check', { simple: true }) !== 'ok') throw Error('Invalid snapshot');
    } finally {
      check.close();
    }
    fs.renameSync(temp, path.join(a.dir, 'backup-' + now.getUTCDay() + '.db'));
    a.store.set('backup', Math.floor(Date.now() / 1000));
  } catch {
    if (a) a.store.set('failures', -1);
    console.warn('Slack archive refresh incomplete for admin', id);
  } finally {
    a?.handle.close();
    running.delete(id);
  }
}

function schedule() {
  function tick() {
    if (!fs.existsSync(root)) return;
    for (const { id } of db.prepare("SELECT id FROM users WHERE active=1 AND role='ADMIN'").all()) {
      if (!fs.existsSync(config(id)) || running.has(id)) continue;
      let a;
      try {
        a = accountFor(id);
        const { attempt = 0, failures } = a.store.state();
        if (Date.now() / 1000 - attempt >= (failures ? 3600 : 86400)) void sync(id);
      } catch {
        console.warn('Check Slack archive configuration for admin', id);
      } finally {
        a?.handle.close();
      }
    }
  }
  const timer = setInterval(tick, 60000);
  timer.unref();
  return () => clearInterval(timer);
}

router.use(requireOwner);
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.method === 'POST' && (!req.is('application/json') || req.get('X-EMS-Archive') !== '1'))
    return res.sendStatus(403);
  next();
});
router.get('/view', (req, res) => {
  audit(req, 'slack_archive.open');
  res.sendFile(path.join(__dirname, '..', 'archive.html'), { cacheControl: false });
});
router.post('/connect', async (req, res) => {
  const { id, email } = req.user;
  if (running.has(id)) return res.status(409).json({ error: 'Wait for sync to finish.' });
  const token = req.body.token;
  if (typeof token !== 'string' || !/^xoxp-[\w-]+$/.test(token) || req.body.approved !== true)
    return res.status(400).json({ error: 'Enter the approved Slack user token.' });
  try {
    const box = archiveFor(id);
    const call = slack(token);
    const account = await identity(call, email);
    if (process.env.SLACK_ARCHIVE_TEAM && account.split('/')[0] !== process.env.SLACK_ARCHIVE_TEAM) throw Error();
    await visible(call, email, account);
    if (owner(id)?.email !== email || running.has(id)) throw Error();
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const binding = path.join(root, id + '.binding');
    if (fs.existsSync(binding)) {
      if (box.open('account', fs.readFileSync(binding)) !== account) throw Error();
    } else fs.writeFileSync(binding, box.seal('account', account), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(config(id) + '.tmp', box.seal('connection', { token, account }), { mode: 0o600 });
    fs.renameSync(config(id) + '.tmp', config(id));
    audit(req, 'slack_archive.connect');
    void sync(id);
    res.json({ ok: true });
  } catch {
    res
      .status(400)
      .json({ error: 'Check Slack permissions, workspace, matching EMS email and server encryption key.' });
  }
});
router.post('/disconnect', (req, res) => {
  if (running.has(req.user.id)) return res.status(409).json({ error: 'Wait for sync to finish before disconnecting.' });
  fs.rmSync(config(req.user.id), { force: true });
  audit(req, 'slack_archive.disconnect');
  res.json({ ok: true });
});
router.post('/sync', (req, res) => {
  void sync(req.user.id);
  audit(req, 'slack_archive.sync');
  res.json({ ok: true });
});
router.post('/search', async (req, res) => {
  const { id, email } = req.user;
  if (!fs.existsSync(config(id))) return res.json({ connected: false, ready: key()?.length >= 32 });
  let a;
  try {
    a = accountFor(id);
    const allowed = await visible(slack(a.token), email, a.account);
    const result = await a.store.search(allowed, req.body);
    if (owner(id)?.email !== email || !fs.existsSync(config(id))) throw Error();
    audit(req, 'slack_archive.search');
    res.json({ ...result, connected: true, running: running.has(id) });
  } catch {
    res.status(503).json({ error: 'Cannot verify Slack access or read the archive. Retry or reconnect your account.' });
  } finally {
    a?.handle.close();
  }
});
module.exports = { router, schedule };
