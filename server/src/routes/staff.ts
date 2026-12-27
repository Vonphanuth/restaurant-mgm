import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { access, audit } from '../auth.js';
import { bad, conflict, fxRate, need, one, pool, rows, settings, tx } from '../db.js';
import { publish } from '../events.js';
import { allocate, computePay } from '../money.js';
import { payslipPdf } from '../pdf.js';
import { body, date, intParam, money, phone, query, strParam, text } from './util.js';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
const POSITIONS = ['Admin', 'Manager', 'Cashier', 'Waiter', 'Chef', 'Kitchen Helper', 'Bartender', 'Cleaner', 'Delivery'] as const;

export default async function (app: FastifyInstance) {
  app.get('/api/staff', access('staff.view'), async (req) => {
    const showPay = req.user!.perms.includes('payroll.view');
    const list = await rows(pool, `SELECT s.*, ARRAY(SELECT position_name FROM staff_position p WHERE p.staff_id = s.staff_id ORDER BY 1) AS positions,
      (SELECT username FROM user_account u WHERE u.staff_id = s.staff_id) AS username FROM staff s ORDER BY s.is_active DESC, s.staff_id`);
    if (!showPay) for (const s of list) delete s.base_salary;
    return list;
  });
  const staffSchema = z.object({
    name: text(80), gender: z.enum(['Female', 'Male', 'Other']), phone, address: z.string().max(200).default(''), hireDate: date, baseSalary: money.optional(),
    nssfEnrolled: z.boolean().default(false), nssfNumber: z.string().max(30).nullish(), active: z.boolean().default(true), positions: z.array(z.enum(POSITIONS)).min(1, 'Choose at least one position'),
  });
  const save = async (req: Parameters<typeof intParam>[0], id: number | null) => {
    const b = body(req, staffSchema);
    if (b.baseSalary !== undefined && !req.user!.perms.includes('payroll.edit')) throw bad('You cannot change salaries');
    await tx(async (db) => {
      let sid = id;
      if (id) {
        const r = await db.query(`UPDATE staff SET staff_name=$2, gender=$3, phone=$4, address=$5, hire_date=$6, base_salary=coalesce($7, base_salary), nssf_enrolled=$8, nssf_number=$9, is_active=$10 WHERE staff_id=$1`,
          [id, b.name, b.gender, b.phone, b.address, b.hireDate, b.baseSalary ?? null, b.nssfEnrolled, b.nssfNumber || null, b.active]);
        if (!r.rowCount) throw bad('Staff member not found');
        if (!b.active) await db.query('DELETE FROM user_session WHERE user_id = (SELECT user_id FROM user_account WHERE staff_id = $1)', [id]);
        if (!b.active) await db.query('UPDATE user_account SET is_active = false WHERE staff_id = $1', [id]);
      } else {
        await db.query('LOCK TABLE staff IN SHARE ROW EXCLUSIVE MODE');
        const r = await one(db, `INSERT INTO staff (staff_code, staff_name, gender, phone, address, hire_date, base_salary, nssf_enrolled, nssf_number, branch_id)
          SELECT 'ST' || lpad((SELECT coalesce(max(substring(staff_code FROM 3)::int), 0) + 1 FROM staff)::text, 2, '0'), $1,$2,$3,$4,$5,$6,$7,$8, (SELECT min(branch_id) FROM branch) RETURNING staff_id`,
          [b.name, b.gender, b.phone, b.address, b.hireDate, b.baseSalary ?? 0, b.nssfEnrolled, b.nssfNumber || null]);
        sid = r!.staff_id;
      }
      await db.query('DELETE FROM staff_position WHERE staff_id = $1', [sid]);
      for (const p of new Set(b.positions)) await db.query('INSERT INTO staff_position VALUES ($1,$2)', [sid, p]);
      await audit(db, req, id ? 'Edit staff' : 'Add staff', 'Staff', sid, { name: b.name, positions: b.positions, salary: b.baseSalary });
    });
    return { ok: true };
  };
  app.post('/api/staff', access('staff.edit'), (req) => save(req, null));
  app.put('/api/staff/:id', access('staff.edit'), (req) => save(req, intParam(req)));

  // ---------- Schedule ----------
  app.get('/api/schedule', access('staff'), (req) => {
    const q = query(req, z.object({ from: date }));
    return rows(pool, `SELECT staff_id, work_date, shift_name FROM staff_schedule WHERE work_date BETWEEN $1::date AND $1::date + 6`, [q.from]);
  });
  app.put('/api/schedule', access('staff.edit'), async (req) => {
    const b = body(req, z.object({ staffId: z.number().int(), date, shift: z.enum(['Morning', 'Afternoon', 'Evening']).nullable() }));
    if (b.shift) await pool.query('INSERT INTO staff_schedule VALUES ($1,$2,$3) ON CONFLICT (staff_id, work_date) DO UPDATE SET shift_name = $3', [b.staffId, b.date, b.shift]);
    else await pool.query('DELETE FROM staff_schedule WHERE staff_id = $1 AND work_date = $2', [b.staffId, b.date]);
    publish('staff');
    return { ok: true };
  });

  // ---------- Attendance ----------
  app.get('/api/attendance', access('staff.view'), (req) => {
    const q = query(req, z.object({ from: date, to: date }));
    return rows(pool, `SELECT a.*, s.staff_name, s.staff_code FROM attendance_detail a JOIN staff s USING (staff_id) WHERE work_date BETWEEN $1 AND $2 ORDER BY work_date DESC, staff_name LIMIT 1000`, [q.from, q.to]);
  });
  app.get('/api/attendance/me', access('staff'), async (req) => ({
    record: (await one(pool, `SELECT * FROM attendance_detail WHERE staff_id = $1 AND (work_date = current_date OR (check_out IS NULL AND check_in > now() - interval '16 hours')) ORDER BY work_date DESC LIMIT 1`, [req.user!.staffId])) ?? null,
  }));
  app.post('/api/attendance/clock', access('staff'), async (req) => {
    const id = req.user!.staffId;
    const action = await tx(async (db) => {
      await db.query('SELECT 1 FROM staff WHERE staff_id = $1 FOR UPDATE', [id]);
      // Closing time can pass midnight, so an open record from the last 16 hours is still the current one.
      const open = await db.query(`UPDATE attendance SET check_out = clock_timestamp() WHERE staff_id = $1 AND check_out IS NULL AND check_in > now() - interval '16 hours'`, [id]);
      const what = open.rowCount ? 'Check out' : 'Check in';
      if (!open.rowCount) {
        const r = await db.query('INSERT INTO attendance (staff_id, work_date, check_in) VALUES ($1, current_date, now()) ON CONFLICT DO NOTHING', [id]);
        if (!r.rowCount) throw conflict('You already checked in and out today');
      }
      await audit(db, req, what, 'Attendance', id);
      return what;
    });
    publish('staff');
    return { action };
  });

  // ---------- Leave ----------
  app.get('/api/leave', access('staff'), (req) =>
    rows(pool, `SELECT l.*, s.staff_name FROM leave_request l JOIN staff s USING (staff_id) WHERE $1 OR l.staff_id = $2 ORDER BY (l.status = 'Pending') DESC, l.from_date DESC LIMIT 200`, [req.user!.perms.includes('staff.view'), req.user!.staffId]),
  );
  app.post('/api/leave', access('staff'), async (req) => {
    const b = body(req, z.object({ type: z.enum(['Annual', 'Sick', 'Special', 'Unpaid']), from: date, to: date, reason: z.string().max(200).default('') }));
    if (b.to < b.from) throw bad('The end date must not be before the start date');
    await pool.query('INSERT INTO leave_request (staff_id, leave_type, from_date, to_date, reason) VALUES ($1,$2,$3,$4,$5)', [req.user!.staffId, b.type, b.from, b.to, b.reason]);
    publish('staff');
    return { ok: true };
  });
  app.post('/api/leave/:id/decide', access('staff.edit'), async (req) => {
    const id = intParam(req);
    const { approve } = body(req, z.object({ approve: z.boolean() }));
    const r = await pool.query(`UPDATE leave_request SET status = $2, decided_by = $3 WHERE leave_id = $1 AND status = 'Pending'`, [id, approve ? 'Approved' : 'Rejected', req.user!.userId]);
    if (!r.rowCount) throw conflict('This request was already decided');
    await audit(pool, req, approve ? 'Approve leave' : 'Reject leave', 'Leave', id);
    publish('staff');
    return { ok: true };
  });

  // ---------- Payroll ----------
  const SLIPS = `SELECT p.*, r.status, r.khr_per_usd, s.staff_name, s.staff_code, s.nssf_number,
      coalesce((SELECT string_agg(position_name, ', ' ORDER BY 1) FROM staff_position x WHERE x.staff_id = p.staff_id), '') AS positions,
      (SELECT value FROM app_setting WHERE key = 'restaurant_name') AS restaurant_name
    FROM payslip p JOIN payroll r USING (payroll_month) JOIN staff s USING (staff_id)`;
  app.get('/api/payroll', access('payroll.view'), async (req) => {
    const q = query(req, z.object({ month }));
    return { run: (await one(pool, 'SELECT * FROM payroll WHERE payroll_month = $1', [`${q.month}-01`])) ?? null, slips: await rows(pool, `${SLIPS} WHERE p.payroll_month = $1 ORDER BY s.staff_id`, [`${q.month}-01`]) };
  });
  /** Builds or refreshes the draft from attendance, schedules, leave and tips. Bonus and other deductions are kept. */
  app.post('/api/payroll/generate', access('payroll.edit'), async (req) => {
    const m = body(req, z.object({ month })).month + '-01';
    await tx(async (db) => {
      if (m > (await one(db, 'SELECT current_date AS d'))!.d) throw bad('This month has not started');
      await db.query('INSERT INTO payroll (payroll_month, khr_per_usd) VALUES ($1,$2) ON CONFLICT DO NOTHING', [m, await fxRate(db)]);
      const run = await one(db, 'SELECT * FROM payroll WHERE payroll_month = $1 FOR UPDATE', [m]);
      if (run!.status === 'Finalized') throw conflict('This payroll is finalized');
      const s = await settings(db);
      const people = await rows(
        db,
        `SELECT s.*, coalesce(a.late, 0) AS late, coalesce(a.ot, 0) AS ot, coalesce(a.days, 0) AS days,
           (SELECT count(*)::int FROM staff_schedule k WHERE k.staff_id = s.staff_id AND k.work_date >= $1::date AND k.work_date < $1::date + interval '1 month' AND k.work_date < current_date
             AND NOT EXISTS (SELECT 1 FROM attendance t WHERE t.staff_id = k.staff_id AND t.work_date = k.work_date)
             AND NOT EXISTS (SELECT 1 FROM leave_request l WHERE l.staff_id = k.staff_id AND l.status = 'Approved' AND l.leave_type <> 'Unpaid' AND k.work_date BETWEEN l.from_date AND l.to_date)) AS absent
         FROM staff s LEFT JOIN LATERAL (SELECT sum(CASE WHEN late_minutes > $2 THEN late_minutes ELSE 0 END)::int AS late, sum(overtime_minutes)::int AS ot, count(*)::int AS days
           FROM attendance_detail d WHERE d.staff_id = s.staff_id AND d.work_date >= $1::date AND d.work_date < $1::date + interval '1 month') a ON true
         WHERE s.is_active AND s.hire_date < $1::date + interval '1 month' ORDER BY s.staff_id`,
        [m, Number(s.late_grace_minutes)],
      );
      const tips = await one(db, `SELECT coalesce(sum(tip_usd), 0) AS t FROM payment WHERE status = 'Successful' AND created_at >= $1::date AND created_at < $1::date + interval '1 month'`, [m]);
      const worked = people.some((p) => p.days > 0);
      const shares = worked ? allocate(tips!.t, people.map((p) => p.days)) : people.map(() => 0);
      for (const [i, p] of people.entries()) {
        const c = computePay({
          base: p.base_salary, overtimeMinutes: p.ot, lateMinutes: p.late, absentDays: p.absent, nssf: p.nssf_enrolled, rate: run!.khr_per_usd, overtimeMultiplier: Number(s.overtime_multiplier),
          nssfEmployeePct: Number(s.nssf_employee_pct), nssfEmployerPct: Number(s.nssf_employer_pct), nssfMinKhr: Number(s.nssf_min_wage_khr), nssfMaxKhr: Number(s.nssf_max_wage_khr),
        });
        await db.query(
          `INSERT INTO payslip (payroll_month, staff_id, base_salary, overtime_hours, overtime_pay, tip, late_deduction, absence_deduction, nssf_employee, nssf_employer) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (payroll_month, staff_id) DO UPDATE SET base_salary=$3, overtime_hours=$4, overtime_pay=$5, tip=$6, late_deduction=$7, absence_deduction=$8, nssf_employee=$9, nssf_employer=$10`,
          [m, p.staff_id, p.base_salary, c.overtimeHours, c.overtimePay, shares[i], c.late, c.absence, c.nssfEmployee, c.nssfEmployer],
        );
      }
      await audit(db, req, 'Generate payroll', 'Payroll', m, { staff: people.length });
    });
    return { ok: true };
  });
  app.patch('/api/payroll/:month/:id', access('payroll.edit'), async (req) => {
    const m = month.parse(strParam(req, 'month')) + '-01';
    const id = intParam(req);
    const b = body(req, z.object({ bonus: money, otherDeduction: money }));
    const r = await pool.query(`UPDATE payslip p SET bonus = $3, other_deduction = $4 FROM payroll r WHERE r.payroll_month = p.payroll_month AND r.status = 'Draft' AND p.payroll_month = $1 AND p.staff_id = $2`, [m, id, b.bonus, b.otherDeduction]);
    if (!r.rowCount) throw conflict('Only draft payslips can be edited');
    await audit(pool, req, 'Edit payslip', 'Payroll', m, { staffId: id, ...b });
    return { ok: true };
  });
  app.post('/api/payroll/finalize', access('payroll.edit'), async (req) => {
    const m = body(req, z.object({ month })).month + '-01';
    const r = await pool.query(`UPDATE payroll SET status = 'Finalized' WHERE payroll_month = $1 AND status = 'Draft'`, [m]);
    if (!r.rowCount) throw conflict('There is no draft payroll for this month');
    await audit(pool, req, 'Finalize payroll', 'Payroll', m);
    return { ok: true };
  });
  app.get('/api/payroll/:month/:id/pdf', access('payroll.view'), async (req, reply) => {
    const m = month.parse(strParam(req, 'month'));
    const p = await need(pool, 'Payslip', `${SLIPS} WHERE p.payroll_month = $1 AND p.staff_id = $2`, [`${m}-01`, intParam(req)]);
    return reply.type('application/pdf').header('content-disposition', `inline; filename="payslip-${p.staff_code}-${m}.pdf"`).send(await payslipPdf(p));
  });
}
