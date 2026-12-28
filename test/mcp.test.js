'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const dir = mkdtempSync(join(tmpdir(), 'lit-mcp-'));
process.env.DB_PATH = join(dir, 'test.db');
process.env.NODE_ENV = 'test';
process.env.BACKGROUND_JOBS = 'off';
process.env.ADMIN_2FA = 'off';
process.env.EMS_MCP_DISABLED = '0';
process.env.EMS_MCP_APPROVALS_ENABLED = '0';
process.env.TRUST_PROXY = 'false';
process.env.TZ_OFFICE = 'Asia/Kolkata';
const { db } = require('../src/db');
const { app } = require('../src/server');
const { issueToken, issueAdminToken, hashPassword } = require('../src/auth');
const { issuer, resource } = require('../src/mcp/access');
const { buildSalaries } = require('../src/salaries');
const password = randomBytes(18).toString('hex');
const chat = 'https://chatgpt.com/connector_platform_oauth_redirect';
const claude = 'https://claude.ai/api/mcp/auth_callback';
let base, server;
const cookies = (id) => 'wln_session=' + issueToken({ id }, true) + '; wln_admin=' + issueAdminToken({ id }, false);
const form = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', redirect: 'manual', headers, body: new URLSearchParams(body) });
const json = (path, body, headers = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const rpc = (token, method, params = {}, headers = {}) =>
  json('/mcp', { jsonrpc: '2.0', id: 5, method, params }, { Authorization: 'Bearer ' + token, ...headers });
const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });

test.before(async () => {
  const hash = hashPassword(password);
  for (let id = 1; id <= 4; id++)
    db.prepare(
      `INSERT INTO users(id,name,email,role,password_hash,join_date,created_ts) VALUES(?,?,?,?,?,'2026-01-01',0)`,
    ).run(id, 'Person ' + id, id + '@example.invalid', id <= 2 ? 'ADMIN' : 'EMPLOYEE', hash);
  db.prepare("INSERT INTO int_user_roles VALUES(4,'BILLING',1,0)").run();
  db.exec(`INSERT INTO employee_salary_rates(user_id,effective_from,monthly_gross_paise,updated_by,updated_ts) VALUES(3,'2026-01-01',3100000,1,0);
    INSERT INTO leaves(user_id,start_date,end_date,status,reason,created_ts) VALUES(3,'2026-12-01','2026-12-03','APPROVED','PRIVATE_REASON',0);
    INSERT INTO salary_month_payments VALUES('2026-12',3,1,'2026-12-15',100,1,0),('2026-12',3,2,'2026-12-16',1250000,1,1);
    INSERT INTO events(user_id,type,ts,day,note) VALUES(3,'IN',10000,'2026-12-01','PRIVATE_NOTE');
    INSERT INTO work_time_sessions(user_id,started_at,last_seen_at,ended_at,client_name)
      VALUES(3,1796061600000,1796065200000,1796065200000,'Sample client');`);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
async function register(callback) {
  const registration = await json('/mcp/register', { redirect_uris: [callback], token_endpoint_auth_method: 'none' });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  return client_id;
}
async function start(callback, id, provided, scopes = 'ems.read') {
  const client_id = provided ?? (await register(callback));
  const code_verifier = randomBytes(40).toString('base64url');
  const q = {
    client_id,
    redirect_uri: callback,
    resource,
    state: 'state_123',
    scope: scopes,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(code_verifier).digest('base64url'),
  };
  const headers = { Cookie: cookies(id), Origin: issuer };
  const url = base + '/mcp/authorize?' + new URLSearchParams(q);
  const ticket = (await (await fetch(url, { headers })).text()).match(/name="ticket" value="([^"]+)"/)?.[1];
  return { ticket, headers, q, url, code_verifier };
}
async function connect(callback, id, provided, scopes = 'ems.read') {
  const { ticket, headers, q, code_verifier } = await start(callback, id, provided, scopes);
  assert.ok(ticket);
  const consent = { ticket, decision: 'allow', confirmPassword: password };
  const approved = await form('/mcp/approve', consent, headers);
  assert.equal(approved.status, 303);
  const url = new URL(approved.headers.get('location'));
  assert.equal(url.origin + url.pathname, callback);
  assert.equal(url.searchParams.get('iss'), issuer);
  assert.equal(url.searchParams.get('state'), q.state);
  assert.equal((await form('/mcp/approve', consent, headers)).status, 403);
  const exchange = {
    client_id: q.client_id,
    grant_type: 'authorization_code',
    redirect_uri: callback,
    code_verifier,
    resource,
    code: url.searchParams.get('code'),
  };
  assert.equal((await form('/mcp/token', { ...exchange, resource: issuer })).status, 400);
  assert.equal((await form('/mcp/token', { ...exchange, code_verifier: 'x'.repeat(48) })).status, 400);
  const response = await form('/mcp/token', exchange);
  assert.equal(response.status, 200);
  assert.equal((await form('/mcp/token', exchange)).status, 400);
  return { ...(await response.json()), client_id: q.client_id };
}
test('discovery and owner-only consent, restricted callback, no cookie-based RPC', async () => {
  const r = await json('/mcp', {}, { Cookie: cookies(1) });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    assert.equal((await (await fetch(base + path)).json()).resource, resource);
  }
  assert.equal((await (await fetch(base + '/.well-known/oauth-authorization-server')).json()).issuer, issuer);
  assert.equal((await json('/mcp/register', { redirect_uris: [issuer] })).status, 400);
  for (const id of [3, 4]) assert.equal((await start(chat, id)).ticket, undefined);
  const { headers, ticket, url } = await start(chat, 1);
  assert.equal((await fetch(url.replace('S256', 'plain'), { headers })).status, 400);
  const body = { ticket, decision: 'allow' };
  assert.equal((await form('/mcp/approve', body, { ...headers, Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await form('/mcp/approve', body, { ...headers, Cookie: cookies(2) })).status, 403);
  assert.equal((await form('/mcp/approve', body, headers)).status, 403);
});
test('two owners read the same EMS snapshot, reports minimize personal data and revocation is independent', async () => {
  const [a, b] = await Promise.all([connect(chat, 1), connect(claude, 2)]);
  const token = a.access_token;
  const version = '2026-07-28';
  const meta = {
    _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
  };
  const modern = { 'Mcp-Method': 'server/discover', 'MCP-Protocol-Version': version };
  assert.equal((await rpc(token, 'tools/list', meta, modern)).status, 400);
  assert.ok(
    (await (await rpc(token, 'server/discover', meta, modern)).json()).result.supportedVersions.includes(version),
  );
  assert.equal((await rpc(token, 'tools/list', {}, { Origin: 'https://example.invalid' })).status, 403);
  const init = await (await rpc(token, 'initialize', { protocolVersion: '2025-11-25' })).json();
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const {
    result: { tools },
  } = await (await rpc(token, 'tools/list')).json();
  assert.equal(tools.length, 8);
  const before = buildSalaries(db, '2026-12');
  for (const tool of tools) {
    assert.ok(tool.annotations.readOnlyHint);
    const args = tool.inputSchema.properties.month ? { month: '2026-12' } : {};
    const r = await (await call(token, tool.name, args)).json();
    assert.ok(r.result?.structuredContent, tool.name);
    assert.doesNotMatch(
      JSON.stringify(r),
      /PRIVATE_REASON|PRIVATE_NOTE|example.invalid|password_hash|source_fingerprint|pay_overrides_json/,
    );
    if (tool.name === 'ems_attendance') assert.equal(r.result.structuredContent.employees[0].review, true);
    if (tool.name === 'ems_client_activity') assert.equal(r.result.structuredContent.tracked[0].minutes, 30);
  }
  for (const t of [a, b]) {
    const result = (await (await call(t.access_token, 'ems_payroll', { month: '2026-12' })).json()).result
      .structuredContent;
    assert.equal(result.total_payable_paise, before.totals.salary_to_pay_paise);
    assert.equal(result.requires_review, 1);
    assert.equal(result.employees[0].recorded_payment_paise, 1250000);
    assert.equal(result.employees[1].payable_paise, null);
  }
  for (const [name, args] of [
    ['ems_payroll', { month: '2026-15' }],
    ['ems_payroll', { employee_id: 0 }],
    ['ems_payroll', { pay: true }],
    ['update_salary', {}],
  ]) {
    assert.equal((await (await call(token, name, args)).json()).error.code, -32602);
  }
  assert.deepEqual(buildSalaries(db, '2026-12').rows, before.rows);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM salary_month_payments').get().n, 2);
  const audits = db.prepare("SELECT actor_id,target,detail FROM int_audit_log WHERE action='mcp.read'").all();
  assert.ok(audits.some((r) => r.actor_id === 2 && r.target === 'Claude'));
  assert.doesNotMatch(JSON.stringify(audits), /3100000|1250000|Person/);
  const html = await (await fetch(base + '/mcp/connections', { headers: { Cookie: cookies(1) } })).text();
  const id = html.match(/name="id" value="([^"]+)"/)[1];
  assert.doesNotMatch(html, /Claude ·/);
  for (const [owner, status] of [
    [2, 404],
    [1, 303],
  ])
    assert.equal((await form('/mcp/disconnect', { id }, { Cookie: cookies(owner), Origin: issuer })).status, status);
  assert.equal((await rpc(token, 'tools/list')).status, 401);
  assert.equal((await rpc(b.access_token, 'tools/list')).status, 200);
  db.prepare('UPDATE users SET active=0 WHERE id=2').run();
  assert.equal((await rpc(b.access_token, 'tools/list')).status, 401);
  db.prepare('UPDATE users SET active=1 WHERE id=2').run();
  assert.equal((await rpc(b.access_token, 'tools/list')).status, 401);
});
test('refresh rotation, replay protection and grant revocation', async () => {
  const a = await connect(chat, 1);
  const refresh = { grant_type: 'refresh_token', client_id: a.client_id, refresh_token: a.refresh_token };
  const result = await (await form('/mcp/token', refresh)).json();
  assert.equal((await rpc(a.access_token, 'ping')).status, 401);
  assert.equal((await rpc(result.access_token, 'ping')).status, 200);
  assert.equal((await form('/mcp/token', refresh)).status, 400);
  assert.equal((await rpc(result.access_token, 'ping')).status, 401);
  const b = await connect(claude, 2);
  await form('/mcp/revoke', { token: b.refresh_token, client_id: b.client_id });
  assert.equal((await rpc(b.access_token, 'ping')).status, 401);
});

test('hosts can discover schemas before consent, but reads return only an OAuth challenge', async () => {
  const request = (method, params = {}, headers = {}) =>
    json('/mcp', { jsonrpc: '2.0', id: 7, method, params }, headers);
  for (const method of ['initialize', 'server/discover', 'ping', 'tools/list']) {
    const response = await request(method);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.ok(result);
    if (method === 'tools/list') {
      assert.ok(result.tools.some((tool) => tool.name === 'ems_daily_brief'));
      for (const tool of result.tools) {
        assert.deepEqual(tool.securitySchemes, [{ type: 'oauth2', scopes: ['ems.read'] }]);
        assert.deepEqual(tool._meta.securitySchemes, tool.securitySchemes);
      }
    }
  }
  for (const headers of [{}, { Cookie: cookies(1) }, { Authorization: 'Bearer expired' }]) {
    const response = await request('tools/call', { name: 'ems_daily_brief' }, headers);
    const { result, id } = await response.json();
    assert.equal(id, 7);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content[0].text, 'Connect your EMS owner account to read this report.');
    const [challenge] = result._meta['mcp/www_authenticate'];
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), challenge);
    assert.ok(challenge.includes(issuer + '/.well-known/oauth-protected-resource/mcp'));
    assert.match(challenge, /error="invalid_token", error_description="/);
  }
  assert.equal((await request('tools/list', {}, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request('unknown')).status, 401);
});

test('pre-registered ChatGPT public client requires owner consent and returns five reports before and after refresh', async () => {
  const client_id = 'lit-nexus-ems-chatgpt-public-client-owner01';
  assert.equal((await start(claude, 1, client_id)).ticket, undefined);
  assert.equal((await start(chat, 3, client_id)).ticket, undefined);
  assert.equal((await call(client_id, 'ems_daily_brief')).status, 401);
  const grant = await connect(chat, 1, client_id);
  const reports = {
    ems_daily_brief: 'leave_today',
    ems_attendance: 'employees',
    ems_leave_calendar: 'leaves',
    ems_punch_requests: 'pending',
    ems_tasks: 'tasks',
  };
  async function check(token) {
    for (const [name, field] of Object.entries(reports)) {
      const response = await call(token, name);
      assert.equal(response.status, 200, name);
      const { result } = await response.json();
      assert.ok(!result.isError && result.structuredContent.as_of, name);
      assert.ok(Array.isArray(result.structuredContent[field]), name);
    }
  }
  await check(grant.access_token);
  const refresh = await form('/mcp/token', {
    grant_type: 'refresh_token',
    client_id,
    refresh_token: grant.refresh_token,
  });
  assert.equal(refresh.status, 200);
  assert.equal((await call(grant.access_token, 'ems_daily_brief')).status, 401);
  await check((await refresh.json()).access_token);
});

test('scoped approval requires fresh owner consent, checks exact request details, and preserves short-day expiry policy', async () => {
  const { now, ZONE } = require('../src/time');
  const { calendarFrom, scheduledDays } = require('../src/leaveCalculation');
  const scope = 'ems.read ems.leave.approve';
  const client = 'lit-nexus-ems-chatgpt-public-client-owner01';
  const old = await connect(chat, 1, client);
  assert.equal((await start(chat, 1, client, scope)).ticket, undefined);
  process.env.EMS_MCP_APPROVALS_ENABLED = '1';
  try {
    const {
      result: { tools },
    } = await (await rpc(old.access_token, 'tools/list')).json();
    const writes = tools.filter((t) => !t.annotations.readOnlyHint);
    assert.deepEqual(writes.map((t) => t.name).sort(), ['ems_approve_leave', 'ems_approve_short_day']);
    for (const tool of writes) {
      assert.equal(tool.annotations.destructiveHint, true);
      assert.deepEqual(tool.securitySchemes, [{ type: 'oauth2', scopes: ['ems.leave.approve'] }]);
    }
    assert.equal((await start(chat, 3, client, scope)).ticket, undefined);
    assert.equal((await start(chat, 4, client, scope)).ticket, undefined);
    const { url, headers } = await start(chat, 1, client, scope);
    assert.match(await (await fetch(url, { headers })).text(), /Allow read and request approval access/);
    const permission = await connect(chat, 1, client, scope);
    assert.equal(permission.scope, scope);
    assert.equal(
      (
        await form('/mcp/token', {
          grant_type: 'refresh_token',
          client_id: old.client_id,
          refresh_token: old.refresh_token,
          scope,
        })
      ).status,
      400,
    );
    const calendar = calendarFrom(db);
    let future = now().plus({ days: 5 }).set({ hour: 10, minute: 0, second: 0, millisecond: 0 });
    while (!scheduledDays(future.toISODate(), calendar)) future = future.plus({ days: 1 });
    let later = future.plus({ days: 1 });
    while (!scheduledDays(later.toISODate(), calendar)) later = later.plus({ days: 1 });
    const insertShort =
      db.prepare(`INSERT INTO short_day_requests(user_id,date,start_time,timezone,start_ts,minutes,reason,created_ts)
      VALUES(3,?,'10:00',?,?,120,'PRIVATE_REASON',0)`);
    const futureId = Number(insertShort.run(future.toISODate(), ZONE, future.toMillis()).lastInsertRowid);
    const expiredId = Number(insertShort.run('2026-12-11', ZONE, 0).lastInsertRowid);
    const leave = Number(
      db
        .prepare(
          "INSERT INTO leaves(user_id,start_date,end_date,kind,status,reason,created_ts) VALUES(3,?,?,'HALF','PENDING','PRIVATE_REASON',0)",
        )
        .run(later.toISODate(), later.toISODate()).lastInsertRowid,
    );
    const args = {
      request_id: futureId,
      employee_id: 3,
      date: future.toISODate(),
      start_time: '10:00',
      timezone: ZONE,
      minutes: 120,
    };
    const status = (id) => db.prepare('SELECT status FROM short_day_requests WHERE id=?').get(id).status;
    const beforePayments = db.prepare('SELECT count(*) n FROM salary_month_payments').get().n;
    const denied = await call(old.access_token, 'ems_approve_short_day', args);
    assert.equal(denied.status, 403);
    assert.equal(status(futureId), 'PENDING');
    const wrong = await (await call(permission.access_token, 'ems_approve_short_day', { ...args, minutes: 60 })).json();
    assert.equal(wrong.result.isError, true);
    assert.equal(status(futureId), 'PENDING');
    const stale = await (
      await call(permission.access_token, 'ems_approve_short_day', {
        ...args,
        request_id: expiredId,
        date: '2026-12-11',
      })
    ).json();
    assert.equal(stale.result.isError, true);
    assert.match(stale.result.content[0].text, /before it starts/);
    assert.equal(status(expiredId), 'PENDING');
    const approved = await (await call(permission.access_token, 'ems_approve_short_day', args)).json();
    assert.equal(approved.result.structuredContent.status, 'APPROVED');
    assert.equal(status(futureId), 'APPROVED');
    assert.equal(
      (await (await call(permission.access_token, 'ems_approve_short_day', args)).json()).result.isError,
      true,
    );
    const leaveArgs = {
      request_id: leave,
      employee_id: 3,
      start_date: later.toISODate(),
      end_date: later.toISODate(),
      kind: 'HALF',
    };
    const leaveApproved = await (await call(permission.access_token, 'ems_approve_leave', leaveArgs)).json();
    assert.equal(leaveApproved.result.structuredContent.status, 'APPROVED');
    assert.equal(db.prepare('SELECT status FROM leaves WHERE id=?').get(leave).status, 'APPROVED');
    const receipts = db.prepare("SELECT actor_id,detail FROM int_audit_log WHERE action='mcp.approve'").all();
    assert.equal(receipts.length, 2);
    assert.ok(receipts.every((r) => r.actor_id === 1));
    assert.doesNotMatch(JSON.stringify(approved), /PRIVATE_REASON/);
    assert.equal(db.prepare('SELECT count(*) n FROM salary_month_payments').get().n, beforePayments);
    const refresh = await form('/mcp/token', {
      grant_type: 'refresh_token',
      client_id: permission.client_id,
      refresh_token: permission.refresh_token,
    });
    assert.equal((await refresh.json()).scope, scope);
    process.env.EMS_MCP_APPROVALS_ENABLED = '0';
    assert.equal((await (await rpc(old.access_token, 'tools/list')).json()).result.tools.length, 8);
  } finally {
    process.env.EMS_MCP_APPROVALS_ENABLED = '0';
  }
});
