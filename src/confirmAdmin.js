'use strict';
const { db } = require('./db');
const { verifyPasswordAsync } = require('./passwords');
const { audit } = require('./v2/roles');
const limit = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 8,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => String(req.user.id),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many failed confirmations. Try again in 15 minutes.' },
});
const actor = db.prepare("SELECT password_hash,session_version FROM users WHERE id=? AND role='ADMIN' AND active=1");
const verify = require('./asyncRoute')(async (req, res, next) => {
  const current = actor.get(req.user.id);
  const ok = current && (await verifyPasswordAsync(req.body.confirmPassword, current.password_hash));
  delete req.body.confirmPassword;
  if (!ok || actor.get(req.user.id)?.session_version !== req.user.session_version) {
    audit(req, 'admin.confirmation_failed', req.method + ' ' + req.path);
    return res.status(403).json({ error: 'Password confirmation failed. Check your password and try again.' });
  }
  audit(req, 'admin.confirmed', req.method + ' ' + req.baseUrl + req.path);
  next();
});
module.exports = function confirmAdmin(req, res, next) {
  if (typeof req.body?.confirmPassword !== 'string' || !req.body.confirmPassword)
    return res.status(403).json({ code: 'CONFIRM_PASSWORD', error: 'Confirm your password to continue.' });
  return limit(req, res, () => verify(req, res, next));
};
