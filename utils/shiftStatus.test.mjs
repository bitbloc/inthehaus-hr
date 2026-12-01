// Run: node --test utils/shiftStatus.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    addDaysStr, templateFor, createShiftLookup,
    lateMinutesFor, isLateBy, evaluateCheckIn, describeLogStatus, slotForCheckIn
} from './shiftStatus.js';
import { LATE_GRACE_MINUTES, minutesAfter } from './attendance.js';
import { effectiveDaySlots } from './shiftCatalog.js';

const SHIFTS = [
    { id: 1, name: 'กะเช้า', start_time: '10:00', end_time: '18:00', color: 'amber', is_active: true },
    { id: 2, name: 'กะดึก', start_time: '22:00', end_time: '06:00', color: 'indigo', is_active: true },
    { id: 3, name: 'กะบ่าย', start_time: '16:00', end_time: '22:00', color: 'sky', is_active: true }
];

// Bangkok wall-clock → ISO timestamp
const bkk = (date, time) => `${date}T${time}:00+07:00`;

// 2026-12-01 is a Tuesday (day_of_week 2, Sunday = 0)
const D = '2026-12-01';

test('addDaysStr crosses month and year boundaries', () => {
    assert.equal(addDaysStr('2026-12-31', 1), '2027-01-01');
    assert.equal(addDaysStr('2026-12-01', -1), '2026-11-30');
});

test('templateFor accepts a flat array and a Sunday=0 map', () => {
    const row = { employee_id: 7, day_of_week: 2, shift_id: 1, is_off: false };
    assert.equal(templateFor([row], 7, D), row);
    assert.equal(templateFor({ 7: { 2: row } }, 7, D), row);
    assert.equal(templateFor({ 7: { 1: row } }, 7, D), null); // Monday=0 key must not match a Tuesday
});

test('on time: check-in before start', () => {
    const lookup = createShiftLookup({
        txs: [{ employee_id: 7, date: D, shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00', slot_type: 'MAIN' }],
        shifts: SHIFTS
    });
    const r = evaluateCheckIn(lookup, 7, bkk(D, '09:52'));
    assert.equal(r.kind, 'ON_TIME');
    assert.equal(r.isLate, false);
    assert.equal(r.shiftDate, D);
});

test('late within grace is on time; beyond grace is late', () => {
    const lookup = createShiftLookup({
        txs: [{ employee_id: 7, date: D, shift_id: 1, slot_type: 'MAIN' }],
        shifts: SHIFTS
    });
    const within = evaluateCheckIn(lookup, 7, bkk(D, `10:${String(LATE_GRACE_MINUTES).padStart(2, '0')}`));
    assert.equal(within.kind, 'ON_TIME');
    const beyond = evaluateCheckIn(lookup, 7, bkk(D, '10:16'));
    assert.equal(beyond.kind, 'LATE');
    assert.equal(beyond.lateMinutes, 16);
});

test('custom start time wins over the catalog time', () => {
    const lookup = createShiftLookup({
        txs: [{ employee_id: 7, date: D, shift_id: 1, custom_start_time: '11:00', custom_end_time: '19:00' }],
        shifts: SHIFTS
    });
    assert.equal(evaluateCheckIn(lookup, 7, bkk(D, '10:30')).kind, 'ON_TIME');
    const r = evaluateCheckIn(lookup, 7, bkk(D, '11:20'));
    assert.equal(r.kind, 'LATE');
    assert.equal(r.lateMinutes, 20);
});

test('off-day work: roster row is_off', () => {
    const lookup = createShiftLookup({
        txs: [{ employee_id: 7, date: D, is_off: true, shift_id: null }],
        shifts: SHIFTS
    });
    const r = evaluateCheckIn(lookup, 7, bkk(D, '12:00'));
    assert.equal(r.kind, 'OFF_DAY');
    const badge = describeLogStatus(lookup, { employee_id: 7, action_type: 'check_in', timestamp: bkk(D, '12:00') });
    assert.equal(badge.label, 'ทำงานวันหยุด');
    assert.equal(badge.isLate, false);
});

test('template day: no roster row → weekly template (Sunday = 0)', () => {
    const templates = { 7: { 2: { employee_id: 7, day_of_week: 2, shift_id: 3, is_off: false } } };
    const lookup = createShiftLookup({ txs: [], templates, shifts: SHIFTS });
    const r = evaluateCheckIn(lookup, 7, bkk(D, '16:40'));
    assert.equal(r.kind, 'LATE');
    assert.equal(r.lateMinutes, 40);
    assert.equal(r.slot.source, 'TEMPLATE');
});

test('no roster row and no template → NO_SCHEDULE', () => {
    const lookup = createShiftLookup({ txs: [], templates: {}, shifts: SHIFTS });
    const r = evaluateCheckIn(lookup, 7, bkk(D, '10:00'));
    assert.equal(r.kind, 'NO_SCHEDULE');
    assert.equal(describeLogStatus(lookup, { employee_id: 7, action_type: 'check_in', timestamp: bkk(D, '10:00') }).label, 'ยังไม่มีตาราง');
});

test('split day: each check-in is judged against the slot it belongs to', () => {
    const lookup = createShiftLookup({
        txs: [
            { employee_id: 7, date: D, slot_type: 'SPLIT', custom_start_time: '17:00', custom_end_time: '22:00' },
            { employee_id: 7, date: D, slot_type: 'MAIN', custom_start_time: '10:00', custom_end_time: '14:00' }
        ],
        shifts: SHIFTS
    });
    const first = evaluateCheckIn(lookup, 7, bkk(D, '10:20'));
    assert.equal(first.slot.start, '10:00');
    assert.equal(first.kind, 'LATE');
    assert.equal(first.lateMinutes, 20);

    const back = evaluateCheckIn(lookup, 7, bkk(D, '16:50'));
    assert.equal(back.slot.start, '17:00');
    assert.equal(back.kind, 'ON_TIME');

    const backLate = evaluateCheckIn(lookup, 7, bkk(D, '17:25'));
    assert.equal(backLate.slot.start, '17:00');
    assert.equal(backLate.kind, 'LATE');
    assert.equal(backLate.lateMinutes, 25);

    const early = evaluateCheckIn(lookup, 7, bkk(D, '08:30'));
    assert.equal(early.slot.start, '10:00');
    assert.equal(early.kind, 'ON_TIME');
});

test('slotForCheckIn: single slot unchanged, no working slot → primarySlot', () => {
    const one = effectiveDaySlots({ txs: [{ slot_type: 'MAIN', custom_start_time: '10:00', custom_end_time: '18:00' }], shifts: SHIFTS });
    assert.equal(slotForCheckIn(one, '07:00').start, '10:00');
    assert.equal(slotForCheckIn(one, '22:30').start, '10:00');
    const off = effectiveDaySlots({ txs: [{ is_off: true }], shifts: SHIFTS });
    assert.equal(slotForCheckIn(off, '10:00').isOff, true);
    assert.equal(slotForCheckIn([], '10:00'), null);
});

test('a check-in far after the start is late, not "early" (no positive wrap)', () => {
    assert.equal(minutesAfter('22:30', '10:00'), 750);
    assert.equal(minutesAfter('00:10', '23:30'), 40); // negative wrap kept
    const lookup = createShiftLookup({
        txs: [{ employee_id: 7, date: D, shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00', slot_type: 'MAIN' }],
        shifts: SHIFTS
    });
    const r = evaluateCheckIn(lookup, 7, bkk(D, '22:30'));
    assert.equal(r.kind, 'LATE');
    assert.equal(r.lateMinutes, 750);
});

test('overnight shift: check-in after midnight counts against yesterday\'s slot', () => {
    const lookup = createShiftLookup({
        txs: [
            { employee_id: 7, date: D, shift_id: 2, slot_type: 'MAIN' },       // 22:00–06:00 on Dec 1
            { employee_id: 7, date: '2026-12-02', is_off: true }               // Dec 2 is off
        ],
        shifts: SHIFTS
    });
    const r = evaluateCheckIn(lookup, 7, bkk('2026-12-02', '00:30'));
    assert.equal(r.shiftDate, D);
    assert.equal(r.kind, 'LATE');
    assert.equal(r.lateMinutes, 150);
    // On time just before the start, same evening
    assert.equal(evaluateCheckIn(lookup, 7, bkk(D, '21:55')).kind, 'ON_TIME');
});

test('check-out after midnight is reported as an overnight shift of the check-in day', () => {
    const lookup = createShiftLookup({ txs: [], shifts: SHIFTS });
    const logs = [{ employee_id: 7, action_type: 'check_in', timestamp: bkk(D, '17:00') }];
    const r = describeLogStatus(lookup, { employee_id: 7, action_type: 'check_out', timestamp: bkk('2026-12-02', '01:10') }, { logs });
    assert.equal(r.isOvernight, true);
    assert.equal(r.shiftDate, D);
});

test('helpers', () => {
    assert.equal(lateMinutesFor('10:20', { isOff: false, hasTime: true, start: '10:00' }), 20);
    assert.equal(lateMinutesFor('10:20', { isOff: true }), null);
    assert.equal(isLateBy(LATE_GRACE_MINUTES), false);
    assert.equal(isLateBy(LATE_GRACE_MINUTES + 1), true);
    assert.equal(isLateBy(null), false);
});
