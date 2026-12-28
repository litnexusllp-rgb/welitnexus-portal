'use strict';
const access = require('./access');
const { requireOwner, adminLevel } = require('../v2/roles');
const confirm = require('../confirmAdmin');
const { db } = require('../db');

const escape = (s) =>
  String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const date = (ts) =>
  new Date(ts).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';
function page(res, title, body) {
  res.set(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://chatgpt.com https://claude.ai",
  );
  res.send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title} | LIT Nexus EMS</title>
  <style>body{margin:0;background:#eef4f6;color:#152f45;font:16px/1.55 system-ui}main{max-width:610px;margin:6vh auto;background:white;padding:clamp(20px,5vw,44px);border-radius:16px;border-top:5px solid #087c73}
  h1{font-size:1.65rem;line-height:1.2}h2{font-size:1.15rem;margin-top:32px}b,a{color:#086760}small{color:#415667;display:block}
  code{overflow-wrap:anywhere}form,article{border-top:1px solid #dce6e9;padding:14px 0}button,input{font:inherit;padding:10px 14px;border-radius:7px;border:1px solid #a0b4c1}
  input{display:block;margin:6px 0 16px;width:100%;box-sizing:border-box}button{cursor:pointer;color:#fff;background:#086760;border:none;margin-right:10px}button.secondary{background:#e8edef;color:#16314c}</style>
  <main><b>LIT NEXUS &nbsp; / &nbsp; EMS</b><h1>${title}</h1>${body}</main></html>`);
}
function ownerPage(req, res, next) {
  if (req.adminConsole && adminLevel(req.user) === 'OWNER') return next();
  return page(
    res,
    'Verify your owner account',
    `<p>If you already signed in, choose Continue. Otherwise <a href="/admin" target="_blank" rel="noopener">sign in to EMS</a> in a new tab, then return here.</p>
    <a href="${escape(req.originalUrl)}">Continue</a>`,
  );
}
function sameOrigin(req, res, next) {
  if (req.get('Origin') !== access.issuer || !req.is('application/x-www-form-urlencoded')) return res.sendStatus(403);
  next();
}
// Consent challenges live for five minutes in this portal process only. Restarting cancels pending prompts.
const prompts = new Map();
function authorize(req, res) {
  const q = access.validateRequest(req.query);
  if (!q) return res.status(400).send('Invalid connection request. Restart from your assistant.');
  for (const [k, v] of prompts) if (v.expires <= Date.now()) prompts.delete(k);
  if (prompts.size >= 200) return res.sendStatus(429);
  const ticket = access.random();
  prompts.set(ticket, { q, owner: req.user.id, version: req.user.session_version, expires: Date.now() + 300000 });
  page(
    res,
    'Connect ' + q.provider + '?',
    `<p>Signed in as <strong>${escape(req.user.name)}</strong>. Continue only if you started this connection yourself in your own ${q.provider} account.</p>
    <p>For 30 days, ${q.provider} can read employee names, salary amounts, deductions, payment records, attendance, leave, tasks, client hours and invoiced amounts, including during background work.</p>
    ${q.scope.split(' ').includes(access.approvalScope) ? '<p><strong>Additional access:</strong> approve existing pending leave and short-day requests when specifically directed by you. Normal EMS validation applies. It cannot change salaries, payroll, permissions or initiate payments.</p>' : '<p>It cannot change EMS records, approve requests or send payments.</p>'}
    <p>Disconnect at <a href="/mcp/connections" target="_blank" rel="noopener">AI connections</a>. Previously returned data may remain in your assistant.</p>
    <form method="post" action="/mcp/approve">
    <input type="hidden" name="ticket" value="${ticket}">
    <label>Confirm your EMS password<input type="password" name="confirmPassword" autocomplete="current-password" required></label>
    <button name="decision" value="allow">${q.scope.split(' ').includes(access.approvalScope) ? 'Allow read and request approval access' : 'Allow read access'}</button>
    <button class="secondary" name="decision" value="deny" formnovalidate>Cancel</button></form>`,
  );
}
function decision(req, res, next) {
  const p = prompts.get(req.body.ticket);
  if (!p || p.owner !== req.user.id || p.version !== req.user.session_version || p.expires <= Date.now())
    return res.sendStatus(403);
  prompts.delete(req.body.ticket);
  req.authorization = p.q;
  if (req.body.decision === 'allow') return confirm(req, res, next);
  next();
}
function redirect(req, res) {
  const q = req.authorization;
  const url = new URL(q.callback);
  url.searchParams.set('iss', access.issuer);
  url.searchParams.set('state', q.state);
  if (req.body.decision === 'allow') url.searchParams.set('code', access.consent(req, q));
  else url.searchParams.set('error', 'access_denied');
  res.redirect(303, url.href);
}
function manage(req, res) {
  const grants = access.connections(req);
  const recent = db
    .prepare(
      `SELECT ts,target,action,detail FROM int_audit_log WHERE actor_id=? AND action LIKE 'mcp.%' ORDER BY ts DESC LIMIT 15`,
    )
    .all(req.user.id);
  page(
    res,
    'AI connections',
    `<p>${escape(req.user.name)} · Owner</p>
    <p>Connect ChatGPT or Claude using OAuth with automatic registration and this server address.</p><code>${access.resource}</code>
    <h2>Your connections</h2>
    ${
      grants
        .map(
          (
            g,
          ) => `<form method="post" action="/mcp/disconnect"><strong>${escape(g.provider)} · ${g.scope.split(' ').includes(access.approvalScope) ? 'Read and request approvals' : 'Read only'}</strong>
      <small>Connected ${date(g.created)} · Expires ${date(g.expires)}</small>
      <input type="hidden" name="id" value="${g.id}"><button class="secondary">Disconnect</button></form>`,
        )
        .join('') || '<p>No active connections.</p>'
    }
    <h2>Recent activity</h2>
    ${recent.map((r) => `<article>${escape(r.target)} · ${escape(r.action.slice(4))} ${escape(JSON.parse(r.detail).report || '')}<small>${date(r.ts)}</small></article>`).join('') || '<p>No activity yet.</p>'}
    <a href="/#/integrations">Back to integrations</a>`,
  );
}
module.exports = (router) => {
  router.get('/mcp/authorize', ownerPage, authorize);
  router.post('/mcp/approve', sameOrigin, requireOwner, decision, redirect);
  router.get('/mcp/connections', ownerPage, manage);
  router.post('/mcp/disconnect', sameOrigin, requireOwner, (req, res) => {
    if (!access.disconnect(req, req.body.id)) return res.sendStatus(404);
    res.redirect(303, '/mcp/connections');
  });
};
