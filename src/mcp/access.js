'use strict';
const { randomBytes, createHash } = require('node:crypto');
const { db } = require('../db');
const { audit } = require('../v2/roles');
const { twoStepRequired } = require('../auth');
const random = () => randomBytes(32).toString('base64url');
const hash = (value) => createHash('sha256').update(value).digest('base64url');
const scope = 'ems.read';
const approvalScope = 'ems.leave.approve';
const approvalsEnabled = () => process.env.EMS_MCP_APPROVALS_ENABLED === '1';
const supportedScopes = () => (approvalsEnabled() ? [scope, approvalScope] : [scope]);
function requestedScope(raw) {
  if (raw === undefined) return scope;
  if (typeof raw !== 'string') return null;
  const requested = new Set(raw.split(/\s+/).filter(Boolean));
  if ([...requested].some((s) => ![...supportedScopes(), 'offline_access'].includes(s))) return null;
  if (requested.has(approvalScope)) return scope + ' ' + approvalScope;
  return scope;
}
const issuer = 'https://portal.welitnexus.com';
const resource = issuer + '/mcp';
const clients = new Map([
  ['https://chatgpt.com/connector_platform_oauth_redirect', 'ChatGPT'],
  ['https://claude.ai/api/mcp/auth_callback', 'Claude'],
]);
const opaque = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(v);
const validResource = (v) => v === undefined || v === resource;
db.exec(`
 CREATE TABLE IF NOT EXISTS int_mcp_clients(
  id TEXT PRIMARY KEY, callback TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS int_mcp_grants(
  id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, mfa INTEGER NOT NULL, client TEXT NOT NULL REFERENCES int_mcp_clients(id),
  audience TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
  code TEXT UNIQUE, challenge TEXT, access TEXT UNIQUE, access_until INTEGER, refresh TEXT UNIQUE, scope TEXT NOT NULL DEFAULT 'ems.read');
 CREATE INDEX IF NOT EXISTS int_mcp_owner ON int_mcp_grants(owner);
 CREATE TABLE IF NOT EXISTS int_mcp_consumed(
  digest TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES int_mcp_grants(id) ON DELETE CASCADE);
`);
// Existing grants remain read-only even after the server is upgraded.
if (!db.pragma('table_info(int_mcp_grants)').some((c) => c.name === 'scope'))
  db.exec("ALTER TABLE int_mcp_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'ems.read'");
// Public client ID, never a credential. Pin its callback and retain it across DCR cleanup.
const chatPlugin = 'lit-nexus-ems-chatgpt-public-client-owner01';
db.prepare('INSERT INTO int_mcp_clients(id,callback,created,used) VALUES(?,?,?,1) ON CONFLICT(id) DO NOTHING').run(
  chatPlugin,
  'https://chatgpt.com/connector_platform_oauth_redirect',
  Date.now(),
);
function cleanup() {
  db.prepare('DELETE FROM int_mcp_grants WHERE expires<=?').run(Date.now());
  db.prepare(
    'DELETE FROM int_mcp_clients WHERE used=0 AND created<? AND id NOT IN (SELECT client FROM int_mcp_grants)',
  ).run(Date.now() - 7 * 86400000);
}

function register(req, res) {
  const uris = req.body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length !== 1 || !clients.has(uris[0]))
    return res.status(400).json({ error: 'invalid_redirect_uri' });
  if (req.body.token_endpoint_auth_method !== undefined && req.body.token_endpoint_auth_method !== 'none')
    return res.status(400).json({ error: 'invalid_client_metadata' });
  cleanup();
  if (db.prepare('SELECT count(*) n FROM int_mcp_clients WHERE used=0').get().n >= 5000)
    return res.status(429).json({ error: 'temporarily_unavailable' });
  const id = random();
  db.prepare('INSERT INTO int_mcp_clients(id,callback,created) VALUES(?,?,?)').run(id, uris[0], Date.now());
  return res.status(201).json({
    client_id: id,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clients.get(uris[0]),
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    response_types: ['code'],
    grant_types: ['authorization_code', 'refresh_token'],
    scope: supportedScopes().join(' '),
  });
}
function validateRequest(q) {
  const grantedScope = requestedScope(q.scope);
  const c = opaque(q.client_id) && db.prepare('SELECT * FROM int_mcp_clients WHERE id=?').get(q.client_id);
  if (
    !c ||
    !clients.has(c.callback) ||
    c.callback !== q.redirect_uri ||
    q.response_type !== 'code' ||
    !validResource(q.resource) ||
    q.code_challenge_method !== 'S256' ||
    !opaque(q.code_challenge) ||
    typeof q.state !== 'string' ||
    !q.state ||
    q.state.length > 4096 ||
    !grantedScope
  )
    return null;
  return {
    id: c.id,
    provider: clients.get(c.callback),
    callback: c.callback,
    challenge: q.code_challenge,
    state: q.state,
    scope: grantedScope,
  };
}
function consent(req, request) {
  return db
    .transaction(() => {
      cleanup();
      const code = random(),
        t = Date.now();
      db.prepare(
        `INSERT INTO int_mcp_grants(id,owner,version,mfa,client,audience,created,expires,code,challenge,scope)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        random(),
        req.user.id,
        req.user.session_version,
        +req.adminConsole.mfa,
        request.id,
        resource,
        t,
        t + 120000,
        hash(code),
        request.challenge,
        request.scope,
      );
      audit(req, 'mcp.consent', request.provider, { scope: request.scope });
      return code;
    })
    .immediate();
}
function lookup(column, digest) {
  // Column is an internal constant. Check live account state even for unexpired tokens.
  return db
    .prepare(
      `SELECT g.*,c.callback FROM int_mcp_grants g JOIN users u ON u.id=g.owner
    JOIN int_mcp_clients c ON c.id=g.client WHERE g.${column}=? AND g.expires>? AND g.audience=?
    AND u.role='ADMIN' AND u.active=1 AND u.session_version=g.version AND g.mfa>=?`,
    )
    .get(digest, Date.now(), resource, +twoStepRequired());
}

function token(req, res) {
  const b = req.body;
  const initial = b.grant_type === 'authorization_code';
  if (!initial && b.grant_type !== 'refresh_token') return res.status(400).json({ error: 'unsupported_grant_type' });
  const raw = initial ? b.code : b.refresh_token;
  if (!opaque(raw) || !validResource(b.resource) || !opaque(b.client_id))
    return res.status(400).json({ error: 'invalid_grant' });
  const response = db
    .transaction(() => {
      const digest = hash(raw);
      const g = lookup(initial ? 'code' : 'refresh', digest);
      if (!g) {
        if (!initial)
          db.prepare(
            'DELETE FROM int_mcp_grants WHERE client=? AND id IN (SELECT grant_id FROM int_mcp_consumed WHERE digest=?)',
          ).run(b.client_id, digest);
        return null;
      }
      if (g.client !== b.client_id || !clients.has(g.callback)) return null;
      // Never elevate scopes via refresh. Do not silently accept an escalated token request.
      if (b.scope !== undefined && requestedScope(b.scope) !== g.scope) return null;
      if (initial) {
        if (
          g.callback !== b.redirect_uri ||
          typeof b.code_verifier !== 'string' ||
          !/^[a-zA-Z0-9._~-]{43,128}$/.test(b.code_verifier) ||
          hash(b.code_verifier) !== g.challenge
        )
          return null;
        db.prepare('UPDATE int_mcp_clients SET used=1 WHERE id=?').run(g.client);
      } else {
        db.prepare('INSERT INTO int_mcp_consumed(digest,grant_id) VALUES(?,?)').run(digest, g.id);
      }
      const access = random(),
        refresh = random(),
        t = Date.now();
      const expires = initial ? t + 30 * 86400000 : g.expires;
      db.prepare(
        `UPDATE int_mcp_grants SET code=NULL,challenge=NULL,access=?,refresh=?,access_until=?,expires=? WHERE id=?`,
      ).run(hash(access), hash(refresh), Math.min(expires, t + 3600000), expires, g.id);
      audit(
        { user: { id: g.owner }, ip: req.ip },
        initial ? 'mcp.connected' : 'mcp.refreshed',
        clients.get(g.callback),
      );
      return {
        access_token: access,
        refresh_token: refresh,
        expires_in: Math.min(3600, Math.floor((expires - t) / 1000)),
        token_type: 'Bearer',
        scope: g.scope,
      };
    })
    .immediate();
  return response ? res.json(response) : res.status(400).json({ error: 'invalid_grant' });
}
function authenticate(req, res, next) {
  const raw = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.get('Authorization') || '')?.[1];
  const grant = raw && lookup('access', hash(raw));
  if (!grant || !clients.has(grant.callback) || grant.access_until <= Date.now()) {
    // Record only classifications, never credentials, header values, request bodies or user IDs.
    const auth = req.get('Authorization');
    const reason = !auth
      ? 'missing_authorization'
      : !raw
        ? 'invalid_bearer_format'
        : !grant
          ? 'unknown_or_inactive_grant'
          : !clients.has(grant.callback)
            ? 'invalid_callback'
            : 'expired_access';
    console.warn(
      '[ems-mcp] denied',
      JSON.stringify({
        reason,
        bearer: /^Bearer /i.test(auth || ''),
        apiKey: !!req.get('X-API-Key'),
        cookie: !!req.get('Cookie'),
        origin: !!req.get('Origin'),
        dailyBrief: req.body?.params?.name === 'ems_daily_brief',
        signed: !!req.get('Signature'),
      }),
    );
    // ChatGPT uses the tool error to start OAuth linking, including after grant expiry.
    const { method, jsonrpc, id } = req.body || {};
    if (
      req.method === 'POST' &&
      req.is('application/json') &&
      jsonrpc === '2.0' &&
      method === 'tools/call' &&
      (typeof id === 'string' || Number.isSafeInteger(id))
    ) {
      const forApproval =
        approvalsEnabled() && ['ems_approve_leave', 'ems_approve_short_day'].includes(req.body?.params?.name);
      const accessScope = forApproval ? scope + ' ' + approvalScope : scope;
      const challenge =
        `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${accessScope}", ` +
        `error="invalid_token", error_description="Authorize EMS owner ${forApproval ? 'request approval' : 'read-only'} access"`;
      // Some MCP transports consume only the HTTP challenge and drop result metadata.
      res.status(401).set('WWW-Authenticate', challenge);
      return res.json({
        jsonrpc,
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: forApproval
                ? 'Connect your EMS owner account and explicitly authorize request approval access.'
                : 'Connect your EMS owner account to read this report.',
            },
          ],
          _meta: { 'mcp/www_authenticate': [challenge] },
        },
      });
    }
    res.set(
      'WWW-Authenticate',
      `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="${scope}"`,
    );
    return res.status(401).json({ error: 'invalid_token' });
  }
  req.mcp = { owner: grant.owner, provider: clients.get(grant.callback), scope: grant.scope };
  next();
}
function revoke(req, res) {
  const b = req.body;
  if (opaque(b.token) && opaque(b.client_id)) {
    const digest = hash(b.token);
    const g = db
      .prepare('DELETE FROM int_mcp_grants WHERE client=? AND (access=? OR refresh=?) RETURNING owner')
      .get(b.client_id, digest, digest);
    if (g) audit({ user: { id: g.owner }, ip: req.ip }, 'mcp.revoked', 'OAuth');
  }
  res.status(200).end();
}
function connections(req) {
  return db
    .prepare(
      `SELECT g.id,c.callback,g.created,g.expires,g.scope FROM int_mcp_grants g
    JOIN int_mcp_clients c ON c.id=g.client WHERE g.owner=? AND g.version=? AND g.expires>? AND g.mfa>=?
    ORDER BY g.created DESC`,
    )
    .all(req.user.id, req.user.session_version, Date.now(), +twoStepRequired())
    .map((r) => ({ ...r, provider: clients.get(r.callback) }));
}
function disconnect(req, id) {
  if (!opaque(id)) return false;
  return db
    .transaction(() => {
      const removed = db.prepare('DELETE FROM int_mcp_grants WHERE owner=? AND id=?').run(req.user.id, id).changes;
      if (removed) audit(req, 'mcp.disconnected', 'owner console');
      return Boolean(removed);
    })
    .immediate();
}
module.exports = {
  register,
  token,
  revoke,
  authenticate,
  validateRequest,
  consent,
  connections,
  disconnect,
  random,
  issuer,
  resource,
  scope,
  approvalScope,
  approvalsEnabled,
  supportedScopes,
};
