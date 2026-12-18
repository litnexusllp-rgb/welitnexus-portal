'use strict';

const $ = (s) => document.querySelector(s),
  fields = ['q', 'author', 'from', 'to'];
let room = '',
  thread = '',
  offset = 0,
  rooms = [],
  previous = null,
  seq = 0;
function add(el, tag, t, fn) {
  let n = document.createElement(tag);
  n.textContent = t;
  if (fn) n.onclick = fn;
  el.append(n);
  return n;
}
function menu() {
  const nav = $('nav');
  nav.replaceChildren();
  let group = '';
  for (const [id, kind, title] of [['', '', 'All conversations'], ...rooms]) {
    if (id && !title.toLowerCase().includes($('#filter').value.toLowerCase())) continue;
    if (kind !== group) {
      group = kind;
      add(nav, 'h3', group);
    }
    const button = add(nav, 'button', title, () => {
      room = id;
      thread = '';
      run();
    });
    if (id === room) button.className = 'active';
  }
}
function values(v) {
  return Object.fromEntries(fields.map((f) => [f, v ? ($('#' + f).value = v[f] || '') : $('#' + f).value]));
}
const stamp = (t) => new Date(+t * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
async function run(start = 0) {
  const ticket = ++seq;
  offset = start;
  const section = $('section'),
    footer = $('footer'),
    note = $('#note');
  section.replaceChildren();
  footer.replaceChildren();
  note.textContent = 'Searching…';
  try {
    const data = await post('search', { ...values(), room, thread, offset });
    if (ticket !== seq) return;
    if (!data.connected) {
      $('#setup').open = true;
      $('#tools').hidden = true;
      $('#status').textContent = data.ready
        ? 'Connect Slack to start the first sync.'
        : 'Server setup required. Configure a 32-character or longer SLACK_ARCHIVE_KEY.';
      note.textContent = '';
      rooms = [];
      menu();
      return;
    }
    $('#tools').hidden = false;
    rooms = data.rooms;
    menu();
    const m = data.meta;
    $('#status').textContent =
      (data.running ? 'Sync in progress' : m.failures ? 'Sync incomplete' : 'Connected') +
      '  ·  Last full sync ' +
      (m.success ? stamp(m.success) : 'pending') +
      '  ·  Backup ' +
      (m.backup ? stamp(m.backup) : 'pending');
    $('h1').textContent = (thread ? 'Thread · ' : '') + (rooms.find((r) => r[0] === room)?.[2] || 'All conversations');
    note.textContent = data.rows.length
      ? offset +
        1 +
        '–' +
        (offset + Math.min(50, data.rows.length)) +
        (thread ? ' · Oldest first ' : ' · Newest first ')
      : 'No matching messages. ';
    if (thread)
      add(note, 'button', 'Back to results', () => {
        room = previous.room;
        values(previous.v);
        thread = '';
        run(previous.offset);
      });
    for (const [title, author, ts, body, r, parent] of data.rows.slice(0, 50)) {
      const a = add(section, 'article', '');
      add(a, 'time', stamp(ts));
      add(a, 'strong', author);
      add(a, 'small', '  ·  ' + title + (parent !== ts ? '  /  Reply' : ''));
      add(a, 'p', body || 'No message text');
      if (!thread)
        add(a, 'button', 'View thread', () => {
          previous = { room, offset, v: values() };
          room = r;
          thread = parent;
          values({});
          run();
        });
    }
    if (offset) add(footer, 'button', 'Previous', () => run(offset - 50));
    if (data.rows.length > 50) add(footer, 'button', 'Next', () => run(offset + 50));
    window.scrollTo(0, 0);
  } catch (e) {
    if (ticket !== seq) return;
    rooms = [];
    menu();
    $('h1').textContent = 'Slack Archive';
    $('#status').textContent = '';
    note.textContent = e.message;
  }
}
$('#filter').oninput = menu;
$('form').onsubmit = (e) => {
  e.preventDefault();
  thread = '';
  run();
};
$('#clear').onclick = () => {
  values({});
  room = thread = $('#filter').value = '';
  run();
};

async function post(action, body = {}) {
  const res = await fetch('/api/slack-archive/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-EMS-Archive': '1' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || 'Request failed');
  return data;
}
for (const action of ['connect', 'disconnect', 'sync', 'refresh']) {
  const button = $('#' + action);
  button.onclick = async () => {
    if (
      action === 'disconnect' &&
      !confirm('Stop syncing and lock the saved archive? Stored messages will remain encrypted.')
    )
      return;
    button.disabled = true;
    $('#feedback').textContent = '';
    try {
      if (action !== 'refresh')
        await post(
          action,
          action === 'connect' ? { token: $('#token').value.trim(), approved: $('#approved').checked } : {},
        );
      $('#setup').open = false;
      if (action === 'disconnect') location.reload();
      else await run();
    } catch (e) {
      $('#feedback').textContent = e.message;
      $('#setup').open = true;
    } finally {
      button.disabled = false;
      $('#token').value = '';
    }
  };
}
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
run();
