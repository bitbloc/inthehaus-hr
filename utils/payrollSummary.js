// Totals of one month's payroll (no names, no per-person pay), from the same
// loader + calculatePayroll the payroll page and report use. Served to Haustable by
// app/api/payroll/summary/route.js.

import { calculatePayroll } from './payroll.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** payroll_config values used when the table has no row for a key */
export const PAYROLL_CONFIG_DEFAULTS = Object.freeze({ hourly_rate: 50, ot_rate: 50 });

/** 'YYYY-MM-DD' + n days, timezone-independent */
const addDaysStr = (dateStr, n) => {
    const d = new Date(`${dateStr}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
};

const PAGE_SIZE = 1000; // PostgREST returns at most 1000 rows per request

/**
 * Every row of a query, page by page with .range() until a short page, so a busy
 * month never silently loses rows. `build()` returns a fresh query with a stable order.
 * Returns { data, error } like a single query.
 */
async function fetchAllPages(build) {
    const all = [];
    for (let from = 0; ; from += PAGE_SIZE) {
        const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
        if (error) return { data: null, error };
        all.push(...(data || []));
        if (!data || data.length < PAGE_SIZE) return { data: all, error: null };
    }
}

/**
 * The one loader for a month's payroll inputs, shared by the payroll page, the payroll
 * report and the Haustable summary, so a payroll number can only be computed one way.
 *   - roster rows of every status for the month (paged: no 1000-row cap)
 *   - attendance from the day before the month to 2 days after it (Bangkok days):
 *     a night shift on the last day of the previous month ends after midnight, and the
 *     last day's night shift ends on the 1st of the next month (paged: no 1000-row cap)
 *   - employee_schedules (weekly template, Sunday = 0) as weeklySchedules
 *   - payroll_deductions of the month (required: without it advances would be paid out again)
 *   - payroll_config over PAYROLL_CONFIG_DEFAULTS
 * Returns { inputs, error } where error is the first failed required query (or null).
 */
export async function loadPayrollInputs(supabase, month) {
    const [year, mon] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
    const startStr = `${month}-01`;
    const endStr = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const logFrom = new Date(`${addDaysStr(startStr, -1)}T00:00:00+07:00`).toISOString();
    const logTo = new Date(`${addDaysStr(endStr, 2)}T23:59:59.999+07:00`).toISOString();

    const [empRes, shiftRes, transRes, logRes, schedRes, deductRes, configRes] = await Promise.all([
        supabase.from('employees').select('*').order('id'),
        supabase.from('shifts').select('*').order('start_time'),
        fetchAllPages(() => supabase.from('roster_transactions').select('*')
            .gte('date', startStr).lte('date', endStr)
            .order('date', { ascending: true }).order('id', { ascending: true })),
        fetchAllPages(() => supabase.from('attendance_logs').select('*')
            .gte('timestamp', logFrom).lte('timestamp', logTo)
            .order('timestamp', { ascending: true }).order('id', { ascending: true })),
        supabase.from('employee_schedules').select('*'),
        supabase.from('payroll_deductions').select('*').eq('month', month),
        supabase.from('payroll_config').select('*'),
    ]);
    const failed = [empRes, transRes, logRes, deductRes].find((r) => r.error || !r.data);
    if (failed) return { inputs: null, error: failed.error || new Error('payroll data missing') };

    const payrollConfig = { ...PAYROLL_CONFIG_DEFAULTS };
    configRes.data?.forEach((c) => { payrollConfig[c.key] = Number(c.value); });

    return {
        error: null,
        inputs: {
            employees: empRes.data,
            logs: logRes.data,
            transactions: transRes.data,
            shifts: shiftRes.data || [],
            payrollConfig,
            deductions: deductRes.data || [],
            weeklySchedules: schedRes.data || [],
        },
    };
}

/** calculatePayroll over loadPayrollInputs. Returns { rows, error }. */
export async function computeMonthlyPayroll(supabase, month) {
    const { inputs, error } = await loadPayrollInputs(supabase, month);
    if (error) return { rows: null, error };
    const rows = calculatePayroll(
        inputs.employees,
        inputs.logs,
        inputs.transactions,
        inputs.shifts,
        inputs.payrollConfig,
        inputs.deductions,
        month,
        inputs.weeklySchedules
    );
    return { rows, error: null };
}

export async function summarizeMonthlyPayroll(supabase, month) {
    const [year, mon] = month.split('-').map(Number);
    const { rows, error } = await computeMonthlyPayroll(supabase, month);
    if (error) throw new Error(error.message);
    const paid = rows.filter((r) => r.grossEarnings > 0);
    const sum = (k) => r2(paid.reduce((s, r) => s + (Number(r[k]) || 0), 0));

    const byPosition = new Map();
    for (const r of paid) {
        const key = r.emp?.position || 'ไม่ระบุตำแหน่ง';
        const e = byPosition.get(key) || { position: key, headcount: 0, gross: 0 };
        e.headcount += 1;
        e.gross = r2(e.gross + r.grossEarnings);
        byPosition.set(key, e);
    }

    // Labour per day: shift wages and OT on the day they were worked, plus the fixed part
    // (monthly base salary, allowances, bonuses) spread evenly over the month. An estimate
    // for comparing with daily sales; the month total stays exact.
    const daysInMonth = new Date(year, mon, 0).getDate();
    const variable = new Map();
    let variableTotal = 0;
    for (const r of paid) {
        for (const d of r.dailyDetails || []) {
            const v = (Number(d.wage) || 0) + (Number(d.ot) || 0);
            if (!v || !d.date) continue;
            variable.set(d.date, (variable.get(d.date) || 0) + v);
            variableTotal += v;
        }
    }
    const fixedPerDay = Math.max(0, (sum('grossEarnings') - variableTotal) / daysInMonth);
    const byDay = Array.from({ length: daysInMonth }, (_, i) => {
        const date = `${month}-${String(i + 1).padStart(2, '0')}`;
        return { date, labor: r2((variable.get(date) || 0) + fixedPerDay) };
    });

    return {
        month,
        headcount: paid.length,
        byDay,
        gross: sum('grossEarnings'), // labour cost to the shop
        wages: sum('totalSalary'),
        overtime: sum('totalOTPay'),
        allowances: sum('totalAllowances'),
        deductions: sum('totalDeduct'),
        net: sum('netSalary'), // paid out to staff
        regularHours: sum('totalRegularHours'),
        otHours: sum('totalOTHours'),
        byPosition: [...byPosition.values()].sort((a, b) => b.gross - a.gross),
        computedAt: new Date().toISOString(),
    };
}
