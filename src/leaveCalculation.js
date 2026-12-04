'use strict';

const { DateTime, ZONE } = require('./time');
const EFFECTIVE = '2026-10-01';
const VERSION = 3;
const ENTITLEMENT = Object.freeze({ regular: 18, flexi: 1, special: 1 });
const MONTHLY_REGULAR = 1.5;
const PAID_EXCEPTION = 'PAID_EXCEPTION';
const bucketFor = (category) =>
  category === 'FLEXI' ? 'flexi' : ['BIRTHDAY', 'ANNIVERSARY'].includes(category) ? 'special' : 'regular';

function leavePayOverrides(leave) {
  return JSON.parse(leave.pay_overrides_json || '{}');
}

function payOverridesInRange(leave, { start_date, end_date, kind }) {
  const end = kind === 'HALF' ? start_date : end_date;
  const entries = Object.entries(leavePayOverrides(leave)).filter(([day]) => day >= start_date && day <= end);
  return entries.length ? JSON.stringify(Object.fromEntries(entries)) : null;
}

function periodFor(iso) {
  const d = DateTime.fromISO(iso, { zone: ZONE }),
    year = d.month >= 10 ? d.year : d.year - 1;
  return { start: `${year}-10-01`, end: `${year + 1}-09-30`, nextReset: `${year + 1}-10-01` };
}

function calendarFrom(db) {
  return {
    holidays: new Map(
      db
        .prepare('SELECT date,duration FROM holidays ORDER BY date')
        .all()
        .map((h) => [h.date, h.duration || 'FULL']),
    ),
    working: new Set(
      db
        .prepare('SELECT date FROM working_days ORDER BY date')
        .all()
        .map((w) => w.date),
    ),
  };
}

function scheduledDays(iso, calendar) {
  const day = DateTime.fromISO(iso, { zone: ZONE });
  if (calendar.holidays.get(iso) === 'FULL') return 0;
  if (day.weekday >= 6 && !calendar.working.has(iso)) return 0;
  return calendar.holidays.get(iso) === 'HALF' ? 0.5 : 1;
}

// The first approved Short Day date each month is free. Multiple approved
// time slots on one date are one Short Day.
function shortDayCharges(records, calendar) {
  const seen = new Set(),
    dates = new Set(),
    charges = [];
  const approved = records
    .filter((row) => row.status === 'APPROVED' && row.date >= EFFECTIVE)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  for (const row of approved) {
    const key = `${row.user_id}:${row.date}`;
    if (dates.has(key) || !scheduledDays(row.date, calendar)) continue;
    dates.add(key);
    const month = key.slice(0, -3);
    if (seen.has(month)) {
      charges.push({
        id: -row.id,
        user_id: row.user_id,
        start_date: row.date,
        end_date: row.date,
        kind: 'QUARTER',
        category: 'REGULAR',
        status: 'APPROVED',
        source: 'SHORT_DAY',
      });
    }
    seen.add(month);
  }
  return charges;
}

// Allocate approved records first, then reserve pending credit. Within each
// status use leave date and id, so split requests cannot bypass a monthly cap.
// Every consumer (balances, request previews and payroll) uses this ledger.
function calculateLeaves(leaves, calendar) {
  const annual = new Map(),
    monthly = new Map(),
    results = new Map();
  const priority = (l) => (l.status === 'APPROVED' ? 0 : l.status === 'PENDING' ? 1 : 2);
  const ordered = [...leaves].sort(
    (a, b) =>
      priority(a) - priority(b) ||
      a.start_date.localeCompare(b.start_date) ||
      (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER),
  );
  for (const leave of ordered) {
    const category = leave.category || 'REGULAR',
      paidException = category === PAID_EXCEPTION,
      bucket = bucketFor(category),
      charges = new Map(),
      date_lines = [];
    const payOverrides = leave.status === 'APPROVED' ? leavePayOverrides(leave) : {};
    let paid = 0,
      unpaid = 0,
      nonWorking = 0;
    let date = DateTime.fromISO(leave.start_date, { zone: ZONE });
    const end = DateTime.fromISO(leave.end_date, { zone: ZONE });
    const valid =
      date.isValid &&
      end.isValid &&
      end >= date &&
      end.diff(date, 'days').days < 366 &&
      (['FULL', 'HALF'].includes(leave.kind) ||
        (leave.kind === 'QUARTER' && leave.source === 'SHORT_DAY' && date.equals(end)));
    if (!valid) {
      results.set(leave, {
        ...leave,
        category,
        paid_days: 0,
        unpaid_days: 0,
        non_working_days: 0,
        pay_status: 'REVIEW',
        charges: [],
        date_lines: [],
      });
      continue;
    }
    const counted = ['APPROVED', 'PENDING'].includes(leave.status);
    while (date <= end) {
      const iso = date.toISODate(),
        requested = leave.kind === 'QUARTER' ? 0.25 : leave.kind === 'HALF' ? 0.5 : 1,
        period = periodFor(iso).start;
      const adjustment = payOverrides[iso];
      const payOverride = adjustment?.mode || adjustment;
      const compensatedWorkDate = adjustment?.work_date;
      const scheduled =
        iso < EFFECTIVE && !paidException && !payOverride
          ? requested
          : Math.min(requested, scheduledDays(iso, calendar));
      const month = iso.slice(0, 7),
        annualKey = `${leave.user_id}:${period}:${bucket}`,
        monthlyKey = `${leave.user_id}:${month}`;
      let paidDays = scheduled,
        reason = null;
      if (!paidException && iso >= EFFECTIVE && date.day <= 12) {
        paidDays = 0;
        reason = 'FIRST_TWELVE';
      } else if (!paidException && iso >= EFFECTIVE) {
        const yearlyAvailable = Math.max(0, ENTITLEMENT[bucket] - (annual.get(annualKey) || 0));
        const monthlyAvailable =
          bucket === 'regular' ? Math.max(0, MONTHLY_REGULAR - (monthly.get(monthlyKey) || 0)) : scheduled;
        paidDays = Math.min(scheduled, yearlyAvailable, monthlyAvailable);
        if (paidDays < scheduled) reason = monthlyAvailable < scheduled ? 'MONTHLY_LIMIT' : 'ANNUAL_LIMIT';
      }
      // A paid override covers any unpaid portion as an exception while charging
      // the same earned allowance the policy would normally allocate.
      const chargedDays = paidException || compensatedWorkDate || payOverride === 'UNPAID' ? 0 : paidDays;
      if (payOverride === 'PAID') paidDays = scheduled;
      if (payOverride === 'UNPAID') {
        paidDays = 0;
        reason = 'ADMIN_UNPAID';
      }
      const unpaidDays = scheduled - paidDays;
      if (chargedDays) {
        const key = `${period}:${bucket}`;
        if (!charges.has(key)) charges.set(key, { period, bucket, days: 0 });
        charges.get(key).days += chargedDays;
        if (counted) {
          annual.set(annualKey, (annual.get(annualKey) || 0) + chargedDays);
          if (bucket === 'regular') monthly.set(monthlyKey, (monthly.get(monthlyKey) || 0) + chargedDays);
        }
      }
      paid += paidDays;
      unpaid += unpaidDays;
      nonWorking += requested - scheduled;
      date_lines.push({
        date: iso,
        scheduled_days: scheduled,
        paid_days: paidDays,
        unpaid_days: unpaidDays,
        charged_days: chargedDays,
        non_working_days: requested - scheduled,
        unpaid_reason: unpaidDays ? reason : null,
        ...(payOverride ? { pay_override: payOverride } : {}),
        ...(compensatedWorkDate ? { compensated_work_date: compensatedWorkDate } : {}),
      });
      if (leave.kind === 'HALF') break;
      date = date.plus({ days: 1 });
    }
    results.set(leave, {
      ...leave,
      category,
      paid_days: paid,
      unpaid_days: unpaid,
      non_working_days: nonWorking,
      pay_status: unpaid ? (paid ? 'MIXED' : 'UNPAID') : paid ? 'PAID' : 'NON_WORKING',
      charges: [...charges.values()],
      date_lines,
    });
  }
  return results;
}

module.exports = {
  EFFECTIVE,
  VERSION,
  ENTITLEMENT,
  MONTHLY_REGULAR,
  PAID_EXCEPTION,
  bucketFor,
  periodFor,
  calendarFrom,
  scheduledDays,
  shortDayCharges,
  leavePayOverrides,
  payOverridesInRange,
  calculateLeaves,
};
