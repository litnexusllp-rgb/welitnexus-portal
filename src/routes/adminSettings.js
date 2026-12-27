'use strict';

// Admin console: which integrations are configured (never returns secret values).

const express = require('express');
const { requireOwner } = require('../v2/roles');
const cal = require('../v2/calendar');

const router = express.Router();
const set = (k) => Boolean(process.env[k]);

router.get('/integrations', requireOwner, (_req, res) => {
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  res.json({
    publicBaseUrl: base || null,
    encryptionKey: set('EMS_INTEGRATIONS_KEY') || set('INTEGRATIONS_KEY'),
    archiveKey: set('EMS_ARCHIVE_KEY') || set('SLACK_ARCHIVE_KEY'),
    snapshots: require('../snapshots').status(require('../db').db),
    adminConsoleRequired: require('../auth').consoleRequired(),
    twoStep: require('../auth').twoStepRequired(),
    slack: { bot: set('SLACK_BOT_TOKEN') },
    asana: {
      token: set('ASANA_TOKEN'),
      project: set('ASANA_PROJECT_GID'),
      webhookUrl: base ? `${base}/api/hooks/asana` : null,
    },
    calendar: {
      ...cal.status(),
      googleRedirect: base ? `${base}/api/calendar/oauth/google/callback` : null,
      microsoftRedirect: base ? `${base}/api/calendar/oauth/microsoft/callback` : null,
    },
    email: { smtp: set('SMTP_HOST') && set('SMTP_USER') && set('SMTP_PASS') },
  });
});

module.exports = router;
