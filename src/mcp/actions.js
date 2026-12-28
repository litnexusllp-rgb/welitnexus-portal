'use strict';

// Narrow, explicit approval tools. Never access payroll, attendance edits,
// arbitrary database writes, new requests, or reject decisions.
const { db } = require('../db');
const { now, ZONE } = require('../time');
const { day } = require('../requestValidation');
const { audit } = require('../v2/roles');
const { approvalScope, approvalsEnabled } = require('./access');
const { decideLeave } = require('../routes/leaves');
const { decideShortDay } = require('../routes/shortDays');

const idField = (description) => ({ type: 'integer', minimum: 1, description });
const dateField = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'Exact date from the leave calendar.',
};
const ids = {
  request_id: idField('Exact request_id from ems_leave_calendar; not the employee ID.'),
  employee_id: idField('Exact employee ID from the calendar.'),
};
const definitions = {
  ems_approve_leave: {
    description:
      'Approve one existing pending leave only following explicit owner direction for the exact request. Never create or edit leave, and never override policy.',
    properties: {
      ...ids,
      start_date: dateField,
      end_date: dateField,
      kind: { type: 'string', enum: ['FULL', 'HALF'] },
    },
    valid: (a) => day(a.start_date) && day(a.end_date) && ['FULL', 'HALF'].includes(a.kind),
    apply: (args, actor) => {
      const l = decideLeave({
        id: args.request_id,
        actor,
        decision: 'APPROVED',
        expected: args,
        note: 'Approved via authorized assistant.',
      }).leave;
      return {
        request_id: l.id,
        employee_id: l.user_id,
        start_date: l.start_date,
        end_date: l.end_date,
        kind: l.kind,
        status: l.status,
      };
    },
  },
  ems_approve_short_day: {
    description:
      'Approve one existing pending short-day request only following explicit owner direction for the exact request. Cannot approve expired requests or override employment, scheduling or leave policy.',
    properties: {
      ...ids,
      date: dateField,
      start_time: {
        type: 'string',
        pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
        description: 'Exact start_time from the calendar.',
      },
      timezone: { type: 'string', maxLength: 100, description: 'Exact time zone returned by the calendar.' },
      minutes: { type: 'integer', minimum: 1, maximum: 120, description: 'Exact requested duration.' },
    },
    valid: (a) =>
      day(a.date) &&
      typeof a.start_time === 'string' &&
      /^([01]\d|2[0-3]):[0-5]\d$/.test(a.start_time) &&
      typeof a.timezone === 'string' &&
      a.timezone.length > 0 &&
      a.timezone.length <= 100 &&
      Number.isInteger(a.minutes) &&
      a.minutes >= 1 &&
      a.minutes <= 120,
    apply: (args, actor) => {
      const r = decideShortDay({
        id: args.request_id,
        actor,
        decision: 'APPROVED',
        expected: args,
        note: 'Approved via authorized assistant.',
      });
      return { request_id: r.id, employee_id: r.user_id, date: r.date, minutes: r.minutes, status: r.status };
    },
  },
};
const securitySchemes = [{ type: 'oauth2', scopes: [approvalScope] }];
const tools = () =>
  approvalsEnabled()
    ? Object.entries(definitions).map(([name, d]) => ({
        name,
        description: d.description,
        inputSchema: {
          type: 'object',
          properties: d.properties,
          required: Object.keys(d.properties),
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
        securitySchemes,
        _meta: { securitySchemes },
      }))
    : [];
const known = (name) => Object.hasOwn(definitions, name);
function approve(name, args, req) {
  if (!approvalsEnabled() || !known(name)) return null;
  const def = definitions[name];
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).length !== Object.keys(def.properties).length ||
    Object.keys(args).some((k) => !Object.hasOwn(def.properties, k)) ||
    !Number.isSafeInteger(args.request_id) ||
    args.request_id < 1 ||
    !Number.isSafeInteger(args.employee_id) ||
    args.employee_id < 1 ||
    !def.valid(args)
  )
    return null;
  if (!req.mcp?.scope.split(' ').includes(approvalScope))
    throw Object.assign(new Error('Owner approval access is required. Reconnect with request approval permission.'), {
      status: 403,
    });
  // The same transaction covers validation, decision, notification, and audit.
  return db
    .transaction(() => {
      const data = def.apply(args, req.mcp.owner);
      audit({ user: { id: req.mcp.owner }, ip: req.ip }, 'mcp.approve', req.mcp.provider, {
        report: name,
        request_id: args.request_id,
        employee_id: args.employee_id,
      });
      return { as_of: now().toISO(), office_timezone: ZONE, ...data };
    })
    .immediate();
}
module.exports = { known, tools, approve };
