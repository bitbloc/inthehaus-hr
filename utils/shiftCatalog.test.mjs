// Run: node --test utils/shiftCatalog.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    SHIFT_COLORS, SLOT_TYPES, SLOT_TYPE_LABEL,
    hhmm, toMinutes, isOvernight, slotMinutes, formatDuration, shiftColorClasses,
    indexShifts, activeShifts, findShiftByTime,
    resolveSlot, normalizeRosterRow, RosterValidationError,
    templateDow, templateRowFor, effectiveDaySlots, primarySlot, isDayOff,
    bkkDateStr, bkkHHMM
} from './shiftCatalog.js';

const SHIFTS = [
    { id: 1, name: 'กะเช้า ☀️', start_time: '10:00', end_time: '18:00', color: 'amber', is_active: true },
    { id: 2, name: 'กะค่ำ (ดึก) 🌙', start_time: '16:30', end_time: '00:30', color: 'indigo', is_active: true },
    { id: 6, name: 'ผู้ช่วยครัว', start_time: '10:00', end_time: '21:30', color: 'violet', is_active: true },
    { id: 9, name: 'CHEF', start_time: '10:00', end_time: '21:30', color: 'emerald', is_active: true },
    { id: 13, name: 'PART-TIME', start_time: '10:00', end_time: '21:30', color: 'rose', is_active: true },
    { id: 4, name: 'กลางกะ', start_time: '12:00:00', end_time: '20:00:00', color: 'sky', is_active: true },
    { id: 20, name: 'กะเก่า', start_time: '14:00', end_time: '22:00', color: 'teal', is_active: false },
    { id: 21, name: 'กะค่ำ', start_time: '14:00', end_time: '22:00', color: 'indigo', is_active: true }
];

test('constants', () => {
    assert.deepEqual(SHIFT_COLORS.map(c => c.id), ['sky', 'amber', 'indigo', 'rose', 'emerald', 'violet', 'slate', 'teal']);
    assert.deepEqual(SLOT_TYPES, ['MAIN', 'SPLIT', 'OVERTIME']);
    assert.equal(SLOT_TYPE_LABEL.SPLIT, 'กะแยก');
});

test('time helpers', () => {
    assert.equal(hhmm('10:00:00'), '10:00');
    assert.equal(hhmm('10:00'), '10:00');
    assert.equal(hhmm('9:30'), '09:30');
    assert.equal(hhmm(null), '');
    assert.equal(hhmm('abc'), '');
    assert.equal(toMinutes('10:30:00'), 630);
    assert.equal(toMinutes(''), null);
    assert.equal(toMinutes('nope'), null);
    assert.equal(isOvernight('16:30', '00:30'), true);
    assert.equal(isOvernight('10:00', '18:00'), false);
    assert.equal(isOvernight('10:00', null), false);
    assert.equal(slotMinutes('16:30', '00:30'), 480);
    assert.equal(slotMinutes('10:00', '21:30'), 690);
    assert.equal(slotMinutes('10:00', ''), 0);
    assert.equal(formatDuration(480), '8 ชม.');
    assert.equal(formatDuration(690), '11 ชม. 30 น.');
    assert.equal(formatDuration(0), '');
    assert.equal(shiftColorClasses('rose').id, 'rose');
    assert.equal(shiftColorClasses('nope').id, 'slate');
});

test('indexShifts / activeShifts', () => {
    const m = indexShifts(SHIFTS);
    assert.equal(m.get('6').name, 'ผู้ช่วยครัว');
    assert.equal(indexShifts(m), m);
    assert.equal(indexShifts(undefined).size, 0);
    const act = activeShifts(SHIFTS);
    assert.ok(!act.some(s => s.id === 20));
    assert.equal(act[0].id, 1); // 10:00-18:00 first
    assert.equal(act[act.length - 1].id, 2); // 16:30 start last
});

test('findShiftByTime: unique, ambiguous, inactive ignored', () => {
    assert.equal(findShiftByTime(SHIFTS, '10:00', '18:00').id, 1);
    assert.equal(findShiftByTime(SHIFTS, '12:00', '20:00:00').id, 4);
    assert.equal(findShiftByTime(SHIFTS, '10:00', '21:30'), null); // 6, 9, 13 share it
    assert.equal(findShiftByTime(SHIFTS, '14:00', '22:00').id, 21); // 20 is inactive
    assert.equal(findShiftByTime(SHIFTS, '11:00', '19:00'), null);
    assert.equal(findShiftByTime(SHIFTS, '', '19:00'), null);
});

test('resolveSlot: custom time beats catalog time', () => {
    const s = resolveSlot({ shift_id: 6, custom_start_time: '12:30:00', custom_end_time: '23:30:00' }, SHIFTS);
    assert.equal(s.start, '12:30');
    assert.equal(s.end, '23:30');
    assert.equal(s.shiftId, 6);
    assert.equal(s.name, 'ผู้ช่วยครัว');
    assert.equal(s.isCustomTime, true);
    assert.equal(s.color, 'violet');
    assert.equal(s.timeLabel, '12:30–23:30');
    assert.equal(s.minutes, 660);
});

test('resolveSlot: null custom falls back to catalog, isCustomTime false', () => {
    const s = resolveSlot({ shift_id: 1, custom_start_time: null, custom_end_time: null }, SHIFTS);
    assert.equal(s.start, '10:00');
    assert.equal(s.end, '18:00');
    assert.equal(s.isCustomTime, false);
    assert.equal(s.hasTime, true);
    assert.equal(s.slotType, 'MAIN');
    assert.equal(s.label, 'กะเช้า ☀️');
    // custom equal to catalog is not custom
    const s2 = resolveSlot({ shift_id: 1, custom_start_time: '10:00:00', custom_end_time: '18:00' }, indexShifts(SHIFTS));
    assert.equal(s2.isCustomTime, false);
});

test('resolveSlot: off row', () => {
    const s = resolveSlot({ is_off: true, shift_id: 1, custom_start_time: '10:00' }, SHIFTS);
    assert.equal(s.isOff, true);
    assert.equal(s.shiftId, null);
    assert.equal(s.shift, null);
    assert.equal(s.start, '');
    assert.equal(s.name, 'หยุด');
    assert.equal(s.label, 'หยุด');
    assert.equal(s.hasTime, false);
    assert.equal(s.minutes, 0);
    assert.equal(s.color, 'slate');
});

test('resolveSlot: unknown shift_id, time match / fallback names', () => {
    const s = resolveSlot({ shift_id: 999, custom_start_time: '10:00', custom_end_time: '18:00' }, SHIFTS);
    assert.equal(s.shiftId, null);
    assert.equal(s.shift, null);
    assert.equal(s.isCustomTime, false);
    assert.equal(s.name, 'กะเช้า ☀️'); // via findShiftByTime
    assert.equal(s.color, 'amber');

    const s2 = resolveSlot({ shift_id: null, custom_start_time: '10:00', custom_end_time: '21:30' }, SHIFTS);
    assert.equal(s2.name, 'กะ 10:00–21:30'); // ambiguous → generic
    assert.equal(s2.color, 'slate');

    const s3 = resolveSlot({ shift_id: 999 }, SHIFTS);
    assert.equal(s3.name, 'ยังไม่ระบุเวลา');
    assert.equal(s3.hasTime, false);
    assert.equal(s3.timeLabel, '');

    const s4 = resolveSlot({ shift_id: 1 }, undefined);
    assert.equal(s4.shiftId, null);
    assert.equal(s4.name, 'ยังไม่ระบุเวลา');
});

test('resolveSlot: joined tx.shifts fallback', () => {
    const tx = { shift_id: 77, custom_start_time: null, custom_end_time: null, shifts: { id: 77, name: 'กะพิเศษ', start_time: '09:00:00', end_time: '17:00:00', color: 'teal' } };
    const s = resolveSlot(tx, []);
    assert.equal(s.shiftId, 77);
    assert.equal(s.name, 'กะพิเศษ');
    assert.equal(s.start, '09:00');
    assert.equal(s.end, '17:00');
    assert.equal(s.color, 'teal');
    // catalog wins over the joined row when present
    const s2 = resolveSlot({ shift_id: 1, shifts: { id: 1, name: 'stale', start_time: '01:00', end_time: '02:00' } }, SHIFTS);
    assert.equal(s2.name, 'กะเช้า ☀️');
});

test('resolveSlot: overnight 16:30–00:30 = 480 min', () => {
    const s = resolveSlot({ shift_id: 2 }, SHIFTS);
    assert.equal(s.overnight, true);
    assert.equal(s.minutes, 480);
});

test('resolveSlot: SPLIT / OT labels, bad slot type → MAIN', () => {
    assert.equal(resolveSlot({ shift_id: 1, slot_type: 'SPLIT' }, SHIFTS).label, 'กะเช้า ☀️ (กะแยก)');
    assert.equal(resolveSlot({ shift_id: 1, slot_type: 'OVERTIME' }, SHIFTS).label, 'กะเช้า ☀️ (OT)');
    assert.equal(resolveSlot({ shift_id: 1, slot_type: 'OVERTIME' }, SHIFTS).name, 'กะเช้า ☀️');
    assert.equal(resolveSlot({ is_off: true, slot_type: 'SPLIT' }, SHIFTS).label, 'หยุด');
    assert.equal(resolveSlot({ shift_id: 1, slot_type: 'X' }, SHIFTS).slotType, 'MAIN');
});

test('normalizeRosterRow: working row with shift fills catalog times', () => {
    const r = normalizeRosterRow({ employee_id: '5', date: '2026-12-07', shift_id: '1', id: 99, created_at: 'x', status: 'DRAFT' }, SHIFTS);
    assert.equal(r.employee_id, 5);
    assert.equal(r.shift_id, 1);
    assert.equal(r.custom_start_time, '10:00');
    assert.equal(r.custom_end_time, '18:00');
    assert.equal(r.is_off, false);
    assert.equal(r.status, 'PUBLISHED');
    assert.equal(r.slot_type, 'MAIN');
    assert.ok(!('id' in r));
    assert.ok(!('created_at' in r));
    assert.ok(!Number.isNaN(Date.parse(r.updated_at)));
    assert.deepEqual(Object.keys(r).sort(), ['custom_end_time', 'custom_start_time', 'date', 'employee_id', 'is_off', 'shift_id', 'slot_type', 'status', 'updated_at']);
});

test('normalizeRosterRow: custom times kept when both given', () => {
    const r = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', shift_id: 6, custom_start_time: '12:30:00', custom_end_time: '23:30:00', slot_type: 'SPLIT' }, SHIFTS);
    assert.equal(r.shift_id, 6);
    assert.equal(r.custom_start_time, '12:30');
    assert.equal(r.custom_end_time, '23:30');
    assert.equal(r.slot_type, 'SPLIT');
    // only one custom time → catalog times
    const r2 = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', shift_id: 6, custom_start_time: '12:30' }, SHIFTS);
    assert.equal(r2.custom_start_time, '10:00');
    assert.equal(r2.custom_end_time, '21:30');
});

test('normalizeRosterRow: off row clears shift and times', () => {
    const r = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00', is_off: true }, SHIFTS);
    assert.equal(r.is_off, true);
    assert.equal(r.shift_id, null);
    assert.equal(r.custom_start_time, null);
    assert.equal(r.custom_end_time, null);
});

test('normalizeRosterRow: bad slot_type → MAIN, unknown shift_id dropped', () => {
    const r = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', slot_type: 'WEIRD', shift_id: 999, custom_start_time: '11:00', custom_end_time: '19:00' }, SHIFTS);
    assert.equal(r.slot_type, 'MAIN');
    assert.equal(r.shift_id, null);
    assert.equal(r.custom_start_time, '11:00');
});

test('normalizeRosterRow: auto-link unique time match only', () => {
    const r = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', custom_start_time: '10:00', custom_end_time: '18:00' }, SHIFTS);
    assert.equal(r.shift_id, 1);
    const r2 = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', custom_start_time: '10:00', custom_end_time: '21:30' }, SHIFTS);
    assert.equal(r2.shift_id, null); // ambiguous
    const r3 = normalizeRosterRow({ employee_id: 5, date: '2026-12-07', custom_start_time: '14:00', custom_end_time: '22:00' }, SHIFTS);
    assert.equal(r3.shift_id, 21); // inactive 20 ignored
});

test('normalizeRosterRow: throws', () => {
    assert.throws(() => normalizeRosterRow({ employee_id: 'abc', date: '2026-12-07', is_off: true }, SHIFTS), RosterValidationError);
    assert.throws(() => normalizeRosterRow({ employee_id: 5, date: '7/12/2026', is_off: true }, SHIFTS), RosterValidationError);
    assert.throws(() => normalizeRosterRow({ employee_id: 5, date: '2026-12-07' }, SHIFTS),
        { name: 'RosterValidationError', message: 'กะทำงานต้องมีเวลาเริ่ม–เลิก (หรือเลือก "หยุด")' });
    assert.throws(() => normalizeRosterRow({ employee_id: 5, date: '2026-12-07', shift_id: 999 }, SHIFTS), RosterValidationError);
    assert.throws(() => normalizeRosterRow({ employee_id: 5, date: '2026-12-07', custom_start_time: '10:00' }, SHIFTS), RosterValidationError);
    const e = new RosterValidationError('x');
    assert.ok(e instanceof Error);
    assert.equal(e.name, 'RosterValidationError');
});

test('templateDow / templateRowFor (Sunday = 0)', () => {
    assert.equal(templateDow('2026-12-06'), 0);
    assert.equal(templateDow('2026-12-07'), 1);
    assert.equal(templateDow('2026-12-12'), 6);
    const tpl = [
        { employee_id: 5, day_of_week: 0, is_off: true, shift_id: null },
        { employee_id: 5, day_of_week: 1, is_off: false, shift_id: 1 },
        { employee_id: 6, day_of_week: 1, is_off: false, shift_id: 2 }
    ];
    assert.equal(templateRowFor(tpl, '5', '2026-12-07').shift_id, 1);
    assert.equal(templateRowFor(tpl, 5, '2026-12-06').is_off, true);
    assert.equal(templateRowFor(tpl, 5, '2026-12-08'), null);
    assert.equal(templateRowFor(null, 5, '2026-12-08'), null);
});

test('effectiveDaySlots: roster rows win, sorted, off last', () => {
    const txs = [
        { id: 'a', is_off: true, slot_type: 'OVERTIME' },
        { id: 'b', shift_id: 2, slot_type: 'SPLIT' },
        { id: 'c', shift_id: 1, slot_type: 'MAIN' }
    ];
    const slots = effectiveDaySlots({ txs, template: { is_off: false, shift_id: 4 }, shifts: SHIFTS });
    assert.equal(slots.length, 3);
    assert.deepEqual(slots.map(s => s.tx.id), ['c', 'b', 'a']);
    assert.ok(slots.every(s => s.source === 'ROSTER'));
    assert.ok(!('_i' in slots[0]));
    assert.equal(primarySlot(slots).tx.id, 'c');
    assert.equal(isDayOff(slots), false);
});

test('effectiveDaySlots: template off / template shift / nothing', () => {
    const off = effectiveDaySlots({ txs: [], template: { is_off: true }, shifts: SHIFTS });
    assert.equal(off.length, 1);
    assert.equal(off[0].isOff, true);
    assert.equal(off[0].source, 'TEMPLATE');
    assert.equal(off[0].tx, null);
    assert.equal(isDayOff(off), true);
    assert.equal(primarySlot(off), off[0]);

    const work = effectiveDaySlots({ txs: [], template: { is_off: false, shift_id: 4 }, shifts: SHIFTS });
    assert.equal(work.length, 1);
    assert.equal(work[0].source, 'TEMPLATE');
    assert.equal(work[0].shiftId, 4);
    assert.equal(work[0].start, '12:00');
    assert.equal(work[0].slotType, 'MAIN');

    assert.deepEqual(effectiveDaySlots({ txs: [], template: { is_off: false, shift_id: 999 }, shifts: SHIFTS }), []);
    assert.deepEqual(effectiveDaySlots({ txs: [], template: null, shifts: SHIFTS }), []);
    assert.deepEqual(effectiveDaySlots({}), []);
    assert.equal(isDayOff([]), false);
    assert.equal(primarySlot([]), null);
});

test('primarySlot picks the earliest of two working slots', () => {
    const slots = [
        { isOff: false, hasTime: true, start: '16:30', end: '00:30' },
        { isOff: false, hasTime: true, start: '10:00', end: '14:00' }
    ];
    assert.equal(primarySlot(slots).start, '10:00');
});

test('Bangkok clock', () => {
    assert.equal(bkkDateStr(new Date('2026-12-01T18:30:00Z')), '2026-12-02');
    assert.equal(bkkDateStr(new Date('2026-12-01T16:59:00Z')), '2026-12-01');
    assert.equal(bkkHHMM(new Date('2026-12-01T18:30:00Z')), '01:30');
    assert.equal(bkkHHMM(new Date('2026-12-01T17:00:00Z')), '00:00');
});
