// Run: node --test utils/payroll.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculatePayroll } from './payroll.js';

const MONTH = '2026-11';
const CONFIG = { hourly_rate: 50, ot_rate: 50 };

const SHIFTS = [
    { id: 1, name: 'เช้า', start_time: '10:00:00', end_time: '18:00:00', color: 'amber', is_active: true },
    { id: 2, name: 'ดึก', start_time: '18:00:00', end_time: '02:00:00', color: 'indigo', is_active: true },
    { id: 3, name: 'แยกเช้า', start_time: '10:00:00', end_time: '14:00:00', color: 'sky', is_active: true },
    { id: 4, name: 'แยกเย็น', start_time: '17:00:00', end_time: '22:00:00', color: 'rose', is_active: true }
];

// Daily-paid staff: an 8 h slot pays daily_rate, a short slot pays hours × hourly rate.
const EMP = { id: 7, name: 'ทดสอบ', position: 'Floor', is_active: true, employment_status: 'Parttime', shift_rates: { wage_type: 'daily', daily_rate: 400 } };

const ts = (date, hhmm) => new Date(`${date}T${hhmm}:00+07:00`).toISOString();
let logId = 0;
const punch = (date, hhmm, type) => ({ id: ++logId, employee_id: EMP.id, action_type: type, timestamp: ts(date, hhmm) });
const row = (date, extra) => ({ employee_id: EMP.id, date, slot_type: 'MAIN', is_off: false, status: 'PUBLISHED', ...extra });

function run({ txs = [], logs = [], templates = [], month = MONTH }) {
    const [res] = calculatePayroll([EMP], logs, txs, SHIFTS, CONFIG, [], month, templates);
    return res;
}
const dayOf = (res, date) => res.dailyDetails.filter(d => d.date === date);

test('normal day: on time, daily rate, no OT under 60 min', () => {
    const d = '2026-11-03';
    const res = run({
        txs: [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        logs: [punch(d, '09:55', 'check_in'), punch(d, '18:05', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.shift, '10:00-18:00 (เช้า)');
    assert.equal(day.status, 'NORMAL');
    assert.equal(day.wage, 400);
    assert.equal(day.ot, 0);
    assert.equal(res.workDays, 1);
    assert.equal(res.totalSalary, 400);
});

// The early check-in rule applies from 2026-12-01 (November was paid under the old rule).
const DEC = '2026-12';

test('checking in early earns no OT: 33 min early + 29 min late is not an OT hour', () => {
    const d = '2026-12-03';
    const res = run({
        month: DEC,
        txs: [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        logs: [punch(d, '09:27', 'check_in'), punch(d, '18:29', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.in, '09:27');      // the real punch is still shown
    assert.equal(day.status, 'NORMAL');
    assert.equal(day.wage, 400);
    assert.equal(day.regular_hours, 8);
    assert.equal(day.ot, 0);
    assert.equal(res.totalOTPay, 0);
});

test('OT counts only time after the shift: early check-in adds nothing to it', () => {
    const d = '2026-12-04';
    const res = run({
        month: DEC,
        txs: [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        logs: [punch(d, '09:00', 'check_in'), punch(d, '19:05', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.ot_hours, 65 / 60); // 18:00–19:05, not 09:00–10:00 as well
    assert.equal(day.ot, 54.17);
});

test('leaving early is not made up by checking in early (hourly pay)', () => {
    const d = '2026-12-05';
    const hourly = { ...EMP, shift_rates: { wage_type: 'hourly', hourly_rate: 50 } };
    const [res] = calculatePayroll(
        [hourly],
        [punch(d, '09:30', 'check_in'), punch(d, '17:30', 'check_out')],
        [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        SHIFTS, CONFIG, [], DEC, []
    );
    const [day] = dayOf(res, d);
    assert.equal(day.regular_hours, 7.5); // 10:00–17:30
    assert.equal(day.wage, 375);
});

test('a scheduled OT slot before the shift is still paid as OT', () => {
    const d = '2026-12-08';
    const res = run({
        month: DEC,
        txs: [
            row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' }),
            row(d, { slot_type: 'OVERTIME', shift_id: null, custom_start_time: '08:00', custom_end_time: '10:00' })
        ],
        logs: [punch(d, '07:45', 'check_in'), punch(d, '18:00', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.ot_hours, 2);       // 08:00–10:00; the 15 min before it is not counted
    assert.equal(day.ot, 100);
    assert.equal(day.wage, 400);
});

test('before 2026-12-01 the old rule stands: early check-in still counts toward OT', () => {
    const d = '2026-11-12';
    const res = run({
        txs: [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        logs: [punch(d, '09:27', 'check_in'), punch(d, '18:29', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.ot, 51.67); // 33 min early + 29 min late = 62 min, as paid in November
});

test('split day: MAIN + SPLIT share one set of punches, the scheduled break is unpaid', () => {
    const d = '2026-11-04';
    const res = run({
        txs: [
            row(d, { slot_type: 'SPLIT', shift_id: 4, custom_start_time: '17:00', custom_end_time: '22:00' }),
            row(d, { shift_id: 3, custom_start_time: '10:00', custom_end_time: '14:00' })
        ],
        logs: [
            punch(d, '09:58', 'check_in'), punch(d, '14:02', 'check_out'),
            punch(d, '16:55', 'check_in'), punch(d, '22:00', 'check_out')
        ]
    });
    const days = dayOf(res, d);
    assert.equal(days.length, 1, 'one day = one entry');
    const [day] = days;
    assert.equal(day.slot_type, 'MAIN+SPLIT');
    assert.equal(day.shift, '10:00-14:00 (แยกเช้า) + 17:00-22:00 (แยกเย็น)');
    assert.equal(day.status, 'NORMAL');
    assert.equal(day.regular_hours, 9); // 4 h + 5 h; the 14:00–17:00 break is not paid
    assert.equal(day.away_mins, 0);     // away inside the scheduled break is not deducted
    assert.equal(day.wage, 450);        // (4 + 5) h × 50, both slots are short (hour-based)
    assert.equal(day.ot, 0);
    assert.equal(res.workDays, 1);
});

test('overnight shift: check-out after midnight belongs to the shift day, lateness counted', () => {
    const d = '2026-11-05';
    const res = run({
        txs: [row(d, { shift_id: 2, custom_start_time: '18:00', custom_end_time: '02:00' })],
        logs: [punch(d, '18:20', 'check_in'), punch('2026-11-06', '02:00', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.status, 'LATE (+20M)');
    assert.equal(day.out, '02:00');
    assert.equal(day.wage, 400);
    assert.equal(day.regular_hours, 460 / 60);
    assert.equal(res.lateCount, 1);
    assert.equal(dayOf(res, '2026-11-06').length, 0, 'the 02:00 check-out is not reused by the next day');
});

test('off day worked: hourly pay, OT after 8 h', () => {
    const d = '2026-11-06';
    const res = run({
        txs: [row(d, { is_off: true, shift_id: null, custom_start_time: null, custom_end_time: null })],
        logs: [punch(d, '12:00', 'check_in'), punch(d, '21:30', 'check_out')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.status, 'OFF-DAY WORK');
    assert.equal(day.wage, 400);  // 8 h × 50
    assert.equal(day.ot, 75);     // 1.5 h × 50
    assert.equal(res.offDayWorkCount, 1);
    assert.equal(res.totalSalary, 400);
    assert.equal(res.totalOTPay, 75);
});

test('template fallback uses Sunday = 0 (Sunday works, Monday is off)', () => {
    // 2026-11-08 is a Sunday, 2026-11-09 a Monday; no roster rows at all.
    const templates = [
        { employee_id: EMP.id, day_of_week: 0, shift_id: 1, is_off: false },
        { employee_id: EMP.id, day_of_week: 1, shift_id: null, is_off: true }
    ];
    const res = run({
        templates,
        logs: [punch('2026-11-08', '10:00', 'check_in'), punch('2026-11-08', '18:00', 'check_out')]
    });
    const [sun] = dayOf(res, '2026-11-08');
    assert.equal(sun.shift, '10:00-18:00 (เช้า)');
    assert.equal(sun.status, 'NORMAL');
    assert.equal(sun.wage, 400);

    const [mon] = dayOf(res, '2026-11-09');
    assert.equal(mon.shift, 'OFF');
    assert.equal(mon.status, 'OFF');

    // Every other Sunday of the month is scheduled (and missed), every other Monday is off.
    assert.equal(dayOf(res, '2026-11-15')[0].status, 'ABSENT');
    assert.equal(dayOf(res, '2026-11-16')[0].status, 'OFF');
});

test('roster rows win over the template', () => {
    const d = '2026-11-08'; // Sunday, template says shift 1
    const res = run({
        templates: [{ employee_id: EMP.id, day_of_week: 0, shift_id: 1, is_off: false }],
        txs: [row(d, { is_off: true, shift_id: null, custom_start_time: null, custom_end_time: null })]
    });
    assert.equal(dayOf(res, d)[0].status, 'OFF');
});

test('forgot to check out: paid to the scheduled end, no OT, flagged incomplete', () => {
    const d = '2026-11-10';
    const res = run({
        txs: [row(d, { shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' })],
        logs: [punch(d, '10:00', 'check_in')]
    });
    const [day] = dayOf(res, d);
    assert.equal(day.status, 'MISSED CHECK-OUT');
    assert.equal(day.paid_to_schedule_end, true);
    assert.equal(day.out, '-');
    assert.equal(day.wage, 400);
    assert.equal(day.ot, 0);
    assert.equal(res.incompleteCount, 1);
});
