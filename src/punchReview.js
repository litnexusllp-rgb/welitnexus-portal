'use strict';

const { createHash } = require('node:crypto');
const { db } = require('./db');
const { DateTime } = require('./time');
const { daySettings, snapshot, wallTime, withTimes } = require('./attendanceSession');

const timeline = db.prepare(`SELECT e.*, b.break_type, b.break_reason FROM events e
  LEFT JOIN event_break_details b ON b.event_id=e.id WHERE e.user_id=? AND e.day=? ORDER BY e.ts,e.id`);
const archive = db.prepare(`INSERT INTO punch_review_history(request_id,timezone,before_json,after_json)
  VALUES(?,?,?,?)`);
const history =
  db.prepare(`SELECT p.id,p.day,p.type,p.time,p.reason,p.admin_note,p.decided_ts,u.name,a.name AS reviewer,
  h.timezone,h.before_json,h.after_json FROM punch_review_history h
  JOIN punch_requests p ON p.id=h.request_id JOIN users u ON u.id=p.user_id JOIN users a ON a.id=p.decided_by
  WHERE h.request_id < ? ORDER BY h.request_id DESC LIMIT 21`);

function fail(message, status = 409) {
  throw Object.assign(new Error(message), { status, attendanceValidation: true });
}

function readReview(r, user) {
  const config = daySettings(user, r.day);
  const events = timeline.all(r.user_id, r.day);
  const version = createHash('sha256')
    .update(JSON.stringify([r, config, events]))
    .digest('hex');
  return { config, events, version };
}

function saveHistory(r, before) {
  archive.run(
    r.id,
    before.config.timezone,
    JSON.stringify(before.events),
    JSON.stringify(timeline.all(r.user_id, r.day)),
  );
}

function listHistory(before) {
  const rows = history.all(before);
  return {
    more: rows.length > 20,
    rows: rows.slice(0, 20).map(({ before_json, after_json, ...row }) => ({
      ...row,
      before: withTimes(JSON.parse(before_json), row),
      after: withTimes(JSON.parse(after_json), row),
    })),
  };
}

// Apply only explicit edits inside the decision transaction. The browser cannot
// replace event metadata or remove a punch by omitting it from its submission.
function applyReview(r, user, before, body, requestedTs, admin) {
  if (body.version !== before.version)
    fail('Attendance changed during review. Reopen the request to see the latest punches.');
  if (!Array.isArray(body.punches) || body.punches.length > 500) fail('Invalid punch changes.', 400);
  const original = new Map(before.events.map((e) => [e.id, e]));
  const seen = new Set();
  const { config } = before;
  const tomorrow = DateTime.fromISO(r.day, { zone: config.timezone }).plus({ days: 1 }).toISODate();
  snapshot(user, r.day);
  for (const change of body.punches) {
    if (!change || !['MOVE', 'REMOVE', 'ADD'].includes(change.action)) fail('Invalid punch action.', 400);
    const add = change.action === 'ADD';
    const event = original.get(change.id);
    if (add ? change.id !== undefined : !event || seen.has(change.id))
      fail('Select a unique punch from this workday.', 400);
    const type = add ? change.type : event.type;
    if (!['IN', 'OUT', 'BREAK_START', 'BREAK_END'].includes(type) || (!add && change.type !== undefined))
      fail('Invalid punch type.', 400);
    if (r.type.startsWith('BREAK_') && !type.startsWith('BREAK_'))
      fail('A break correction cannot change clock-in or clock-out punches.', 400);
    if (!add) seen.add(change.id);
    if (change.action === 'REMOVE') {
      db.prepare('DELETE FROM events WHERE id=?').run(event.id);
      continue;
    }
    const date = change.event_date;
    if (date !== r.day && date !== tomorrow) fail('Choose the workday or its overnight date.', 400);
    if (typeof change.time !== 'string') fail('Enter a valid time.', 400);
    const ts = wallTime(r.day, change.time, config, date);
    if (ts === null) fail('Choose a valid, unambiguous local time.', 400);
    if (add)
      db.prepare("INSERT INTO events(user_id,type,ts,day,note,device) VALUES(?,?,?,?,?,'')").run(
        r.user_id,
        type,
        ts,
        r.day,
        `correction approved by ${admin.name}`,
      );
    else db.prepare('UPDATE events SET ts=? WHERE id=?').run(ts, event.id);
  }
  const after = timeline.all(r.user_id, r.day);
  // Do not silently swap two recorded breaks or sessions.
  const remaining = new Set(after.map((e) => e.id));
  const order = before.events.map((e) => e.id).filter((id) => remaining.has(id));
  if (after.filter((e) => original.has(e.id)).some((e, i) => e.id !== order[i]))
    fail('Keep the recorded punches in order. Adjust or remove the conflicting punches.');
  const matching = after.find(
    (e) =>
      e.type === r.type &&
      Math.floor(e.ts / 60000) === Math.floor(requestedTs / 60000) &&
      (r.operation !== 'EDIT' || e.id === r.target_event_id),
  );
  if (!matching) fail('Apply the requested time to the requested punch before approving.');
  return matching.id;
}

module.exports = { readReview, applyReview, saveHistory, listHistory, fail };
