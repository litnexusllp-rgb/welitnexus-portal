'use strict';

const { DateTime, ZONE, now, todayStr } = require('./time');
const { VERSION, periodFor, calendarFrom, shortDayCharges, calculateLeaves } = require('./leaveCalculation');
const { employmentError, overlapsEmployment } = require('./employment');
const { createHash } = require('node:crypto');

const validDay = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && DateTime.fromISO(value, { zone: ZONE }).isValid;
function monthRange(month) {
  const first =
    typeof month === 'string' && /^\d{4}-\d{2}$/.test(month) ? DateTime.fromISO(month + '-01', { zone: ZONE }) : null;
  if (!first?.isValid) throw Object.assign(new Error('Choose a valid salary month.'), { status: 400 });
  return { month, start: first.toISODate(), end: first.endOf('month').toISODate(), divisor: first.daysInMonth };
}

// Report reads never change data. Recalculate approved leave at the salary rate
// effective on each leave date, never by adding stale request-time quotes.
function buildSalaries(db, month = todayStr().slice(0, 7), userId = null) {
  const period = monthRange(month);
  if (userId !== null && (!Number.isSafeInteger(userId) || userId < 1)) throw new Error('Invalid salary report scope');
  const scope = userId === null ? [] : [userId];
  return db
    .transaction(() => {
      const users = db
        .prepare(
          `SELECT id,name,emp_code,department,title,active,join_date,exit_date
      FROM users WHERE role='EMPLOYEE' ${userId === null ? '' : 'AND id=?'} ORDER BY name COLLATE NOCASE`,
        )
        .all(...scope)
        .filter((user) => overlapsEmployment(user, period.start, period.end));
      const salaries = db
        .prepare(
          `SELECT user_id,effective_from,monthly_gross_paise FROM employee_salary_rates WHERE effective_from<=? ${userId === null ? '' : 'AND user_id=?'} ORDER BY effective_from DESC`,
        )
        .all(period.end, ...scope);
      const leaves = db
        .prepare(
          `SELECT id,user_id,start_date,end_date,kind,category,status,pay_overrides_json FROM leaves
      WHERE status IN ('APPROVED','PENDING') AND start_date<=? AND end_date>=? ${userId === null ? '' : 'AND user_id=?'} ORDER BY start_date,id`,
        )
        .all(period.end, periodFor(period.start).start, ...scope)
        .map(({ pay_overrides_json, ...leave }) => (pay_overrides_json ? { ...leave, pay_overrides_json } : leave));
      const reviews = db
        .prepare(
          `SELECT r.*,u.name AS reviewer_name FROM salary_month_reviews r
      JOIN users u ON u.id=r.reviewed_by WHERE r.month=? ${userId === null ? '' : 'AND r.user_id=?'}`,
        )
        .all(month, ...scope);
      const leaveYearStart = periodFor(period.start).start;
      const shortDays = db
        .prepare(
          `SELECT id,user_id,date,start_time,timezone,start_ts,minutes,status,decided_ts FROM short_day_requests WHERE date BETWEEN ? AND ? ${userId === null ? '' : 'AND user_id=?'} ORDER BY date,id`,
        )
        .all(leaveYearStart, period.end, ...scope);
      const calendar = calendarFrom(db);
      const shortCharges = shortDayCharges(shortDays, calendar);
      const ledger = calculateLeaves([...leaves, ...shortCharges], calendar);
      const calendarInputs = {
        holidays: [...calendar.holidays].filter(
          ([date]) => date >= periodFor(period.start).start && date <= period.end,
        ),
        working: [...calendar.working].filter((date) => date >= periodFor(period.start).start && date <= period.end),
      };
      const rows = users.map((user) => {
        const rates = salaries.filter((s) => s.user_id === user.id),
          userLeaves = leaves.filter((l) => l.user_id === user.id);
        const userCharges = shortCharges.filter((l) => l.user_id === user.id);
        const row = employeeSalary(
          user,
          period,
          rates,
          [...userLeaves, ...userCharges].filter((l) => l.start_date <= period.end && l.end_date >= period.start),
          ledger,
        );
        const userShortDays = shortDays.filter((s) => s.user_id === user.id && s.date >= period.start);
        row.approved_short_day_count = new Set(
          userShortDays.filter((s) => s.status === 'APPROVED').map((s) => s.date),
        ).size;
        row.approved_short_day_minutes = userShortDays
          .filter((s) => s.status === 'APPROVED')
          .reduce((n, s) => n + s.minutes, 0);
        row.pending_short_day_minutes = userShortDays
          .filter((s) => s.status === 'PENDING')
          .reduce((n, s) => n + s.minutes, 0);
        const inputs = {
          version: VERSION,
          short_days: userShortDays,
          calendar: calendarInputs,
          day_basis: 'CALENDAR_MONTH',
          divisor: period.divisor,
          month,
          user: { id: user.id, active: user.active, join_date: user.join_date, exit_date: user.exit_date },
          rates,
          leaves: userLeaves,
        };
        // Preserve existing confirmations for calculations with no new policy charge.
        if (userCharges.length) inputs.short_day_charges = userCharges.map(({ id, start_date }) => [id, start_date]);
        if (
          userLeaves.some(
            (leave) =>
              leave.category !== 'PAID_EXCEPTION' &&
              ledger
                .get(leave)
                .date_lines.some(
                  (line) =>
                    line.date <= period.end &&
                    line.pay_override === 'PAID' &&
                    !line.compensated_work_date &&
                    line.scheduled_days > 0,
                ),
          )
        )
          inputs.paid_overrides_charge_full_duration = true;
        row.source_fingerprint = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
        row.calculation_status = row.status;
        row.calculated_salary_to_pay_paise = row.salary_to_pay_paise;
        row.review = null;
        const saved = reviews.find((review) => review.user_id === user.id);
        if (saved) {
          const state =
            saved.reopened_ts !== null
              ? 'REOPENED'
              : saved.source_fingerprint === row.source_fingerprint
                ? 'CONFIRMED'
                : 'STALE';
          row.review = {
            amount_paise: saved.amount_paise,
            note: saved.note,
            revision: saved.revision,
            reviewed_by: saved.reviewed_by,
            reviewer_name: saved.reviewer_name,
            reviewed_ts: saved.reviewed_ts,
            state,
          };
          if (state === 'CONFIRMED') {
            row.status = 'REVIEWED';
            row.salary_to_pay_paise = saved.amount_paise;
          } else {
            row.status = 'REVIEW';
            row.salary_to_pay_paise = null;
            row.full_month_reference_after_leave_paise ??= row.calculated_salary_to_pay_paise;
            row.review_reasons.unshift(
              state === 'STALE'
                ? 'Calculation rules or source records changed. Check and confirm the salary again.'
                : 'Review was reopened. Confirm a new amount.',
            );
          }
        }
        return row;
      });
      const calculated = rows.filter((row) => row.status === 'CALCULATED');
      const reviewed = rows.filter((row) => row.status === 'REVIEWED');
      const included = [...calculated, ...reviewed];
      return {
        ...period,
        currency: 'INR',
        day_basis: 'CALENDAR_MONTH',
        basis: 'MONTHLY_GROSS',
        calculated_ts: now().toMillis(),
        period_state:
          month < todayStr().slice(0, 7) ? 'ENDED' : month === todayStr().slice(0, 7) ? 'IN_PROGRESS' : 'UPCOMING',
        scope: 'Monthly salary less unpaid leave and any unpaid Short Day charges.',
        totals: {
          employees: rows.length,
          calculated: calculated.length,
          reviewed: reviewed.length,
          included: included.length,
          review: rows.length - included.length,
          pending_requests: rows.reduce((sum, row) => sum + row.pending_requests, 0),
          gross_paise: calculated.reduce((sum, row) => sum + row.monthly_gross_paise, 0),
          deduction_paise: calculated.reduce((sum, row) => sum + row.deduction_paise, 0),
          salary_to_pay_paise: included.reduce((sum, row) => sum + row.salary_to_pay_paise, 0),
        },
        rows,
      };
    })
    .deferred();
}

function employeeSalary(user, period, rates, leaves, ledger) {
  const reasons = new Set(),
    days = new Map(),
    rateLines = new Map(),
    deductionLines = new Map();
  const invalidEmployment = employmentError(user.join_date, user.exit_date);
  if (invalidEmployment || !user.join_date || (!user.active && !user.exit_date))
    reasons.add('Confirm the joining and last working dates.');
  const from = validDay(user.join_date) && user.join_date > period.start ? user.join_date : period.start;
  const to = validDay(user.exit_date) && user.exit_date < period.end ? user.exit_date : period.end;
  if (from !== period.start || to !== period.end) reasons.add('Part-month employment: review the salary adjustment.');
  let date = DateTime.fromISO(from, { zone: ZONE }),
    missingSalaryDays = 0,
    employedDays = 0;
  while (date.toISODate() <= to) {
    const iso = date.toISODate(),
      rate = rates.find((rate) => rate.effective_from <= iso);
    employedDays++;
    days.set(iso, { rate, units: 0, paid: 0, unpaid: 0, reasons: new Set() });
    if (!rate) missingSalaryDays++;
    else {
      const key = rate.effective_from;
      if (!rateLines.has(key))
        rateLines.set(key, {
          effective_from: key,
          monthly_gross_paise: rate.monthly_gross_paise,
          from: iso,
          to: iso,
          calendar_days: 0,
        });
      const line = rateLines.get(key);
      line.to = iso;
      line.calendar_days++;
    }
    date = date.plus({ days: 1 });
  }
  if (missingSalaryDays) reasons.add(`Salary is missing for ${missingSalaryDays} employed calendar day(s).`);
  const amounts = new Set([...rateLines.values()].map((line) => line.monthly_gross_paise));
  if (amounts.size > 1) reasons.add('Salary changed during this month: review the monthly gross calculation.');
  let invalidLeave = false;
  const approved = leaves.filter((leave) => leave.status === 'APPROVED');
  const leaveLines = [];
  for (const leave of approved) {
    if (
      !validDay(leave.start_date) ||
      !validDay(leave.end_date) ||
      leave.end_date < leave.start_date ||
      (!['FULL', 'HALF'].includes(leave.kind) && leave.source !== 'SHORT_DAY')
    ) {
      invalidLeave = true;
      reasons.add(`Review invalid approved leave #${leave.id}.`);
      continue;
    }
    if (leave.kind === 'HALF' && leave.start_date < period.start) continue;
    const line = { ...leave, paid_days: 0, unpaid_days: 0, non_working_days: 0, date_lines: [] };
    const treatment = ledger.get(leave);
    if (!treatment || treatment.pay_status === 'REVIEW') {
      invalidLeave = true;
      reasons.add(`Review invalid approved leave #${leave.id}.`);
      continue;
    }
    const start = leave.start_date > period.start ? leave.start_date : period.start;
    const end = leave.kind === 'HALF' ? leave.start_date : leave.end_date < period.end ? leave.end_date : period.end;
    let day = DateTime.fromISO(start, { zone: ZONE });
    while (day.toISODate() <= end && day.toISODate() <= period.end) {
      const iso = day.toISODate(),
        record = days.get(iso),
        units = leave.kind === 'QUARTER' ? 1 : leave.kind === 'HALF' ? 2 : 4;
      const treatmentDay = treatment.date_lines.find((d) => d.date === iso);
      if (!record) reasons.add(`Approved leave #${leave.id} falls outside employment dates.`);
      else {
        if (record.units) reasons.add('Approved leave overlaps: confirm the records before payment.');
        record.units = Math.min(4, record.units + units);
        line.paid_days += treatmentDay.paid_days;
        line.unpaid_days += treatmentDay.unpaid_days;
        line.non_working_days += treatmentDay.non_working_days;
        line.date_lines.push(treatmentDay);
        record.capacity = Math.max(record.capacity || 0, treatmentDay.scheduled_days);
        record.paid = Math.min(record.capacity, record.paid + treatmentDay.paid_days);
        record.unpaid = Math.min(record.capacity - record.paid, record.unpaid + treatmentDay.unpaid_days);
        if (treatmentDay.unpaid_reason) {
          record.reasons.add(treatmentDay.unpaid_reason);
          if (leave.source === 'SHORT_DAY') record.reasons.add('SHORT_DAY');
        }
      }
      day = day.plus({ days: 1 });
    }
    leaveLines.push(line);
  }
  let numerator = 0,
    unpaid = 0,
    paid = 0,
    missingDeductionSalary = false;
  for (const [iso, day] of days) {
    paid += day.paid;
    unpaid += day.unpaid;
    if (!day.unpaid) continue;
    if (!day.rate) {
      missingDeductionSalary = true;
      continue;
    }
    numerator += day.rate.monthly_gross_paise * day.unpaid * 4;
    const key = day.rate.effective_from;
    if (!deductionLines.has(key))
      deductionLines.set(key, {
        effective_from: key,
        monthly_gross_paise: day.rate.monthly_gross_paise,
        unpaid_days: 0,
        dates: [],
        reasons: [],
        date_details: [],
      });
    const line = deductionLines.get(key);
    line.unpaid_days += day.unpaid;
    line.dates.push(iso);
    line.reasons = [...new Set([...line.reasons, ...day.reasons])];
    line.date_details.push({ date: iso, unpaid_days: day.unpaid, reasons: [...day.reasons] });
  }
  const deduction = missingDeductionSalary || invalidLeave ? null : Math.round(numerator / (4 * period.divisor));
  const gross = !missingSalaryDays && amounts.size === 1 ? [...amounts][0] : null;
  const reference = gross !== null && deduction !== null ? gross - deduction : null;
  const status = reasons.size || reference === null ? 'REVIEW' : 'CALCULATED';
  return {
    id: user.id,
    name: user.name,
    emp_code: user.emp_code,
    department: user.department,
    title: user.title,
    active: user.active,
    join_date: user.join_date,
    exit_date: user.exit_date,
    employed_from: from,
    employed_to: to,
    employed_calendar_days: employedDays,
    divisor: period.divisor,
    monthly_gross_paise: gross,
    non_working_leave_days: leaveLines.reduce((sum, l) => sum + l.non_working_days, 0),
    paid_leave_days: paid,
    unpaid_leave_days: unpaid,
    deduction_paise: deduction,
    salary_to_pay_paise: status === 'CALCULATED' ? reference : null,
    full_month_reference_after_leave_paise: status === 'REVIEW' ? reference : null,
    status,
    review_reasons: [...reasons],
    pending_requests: leaves.filter((leave) => leave.status === 'PENDING').length,
    short_day_paid_days: leaveLines.filter((l) => l.source === 'SHORT_DAY').reduce((sum, l) => sum + l.paid_days, 0),
    short_day_unpaid_days: leaveLines
      .filter((l) => l.source === 'SHORT_DAY')
      .reduce((sum, l) => sum + l.unpaid_days, 0),
    rate_lines: [...rateLines.values()],
    deduction_lines: [...deductionLines.values()],
    approved_leaves: leaveLines,
  };
}

module.exports = { buildSalaries, monthRange };
