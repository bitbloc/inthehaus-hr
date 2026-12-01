// Run: node --test utils/leaveRoster.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLeaveCells, LEAVE_NO_SLOT_NOTE } from './leaveRoster.js';

const SHIFTS = [
    { id: 1, name: 'กะเช้า', start_time: '10:00', end_time: '18:00', color: 'amber', is_active: true },
    { id: 3, name: 'กะบ่าย', start_time: '16:00', end_time: '22:00', color: 'sky', is_active: true }
];
const D = '2026-12-01'; // Tuesday (day_of_week 2)
const OFF_CELL = { employee_id: 7, date: D, transactions: [{ slot_type: 'MAIN', is_off: true }] };

test('rostered leaver: replacement gets the slot with its custom time', () => {
    const r = buildLeaveCells({
        leaverId: 7, replacementId: 9, dateStr: D, shifts: SHIFTS,
        leaverRows: [{ employee_id: 7, date: D, slot_type: 'MAIN', shift_id: 1, custom_start_time: '11:00:00', custom_end_time: '19:00:00' }],
        leaverTemplate: { employee_id: 7, day_of_week: 2, shift_id: 3, is_off: false }
    });
    assert.equal(r.replacementCovered, true);
    assert.equal(r.note, null);
    assert.deepEqual(r.cells, [
        OFF_CELL,
        { employee_id: 9, date: D, transactions: [{ slot_type: 'MAIN', shift_id: 1, custom_start_time: '11:00', custom_end_time: '19:00', is_off: false }] }
    ]);
});

test('leaver with MAIN + SPLIT: both go to the replacement, leaver ends with one OFF row', () => {
    const r = buildLeaveCells({
        leaverId: 7, replacementId: 9, dateStr: D, shifts: SHIFTS,
        leaverRows: [
            { employee_id: 7, date: D, slot_type: 'SPLIT', shift_id: null, custom_start_time: '17:00', custom_end_time: '22:00' },
            { employee_id: 7, date: D, slot_type: 'MAIN', shift_id: 1, custom_start_time: '10:00', custom_end_time: '14:00' }
        ]
    });
    assert.equal(r.cells.length, 2);
    assert.deepEqual(r.cells[0], OFF_CELL);
    assert.deepEqual(r.cells[1].transactions, [
        { slot_type: 'MAIN', shift_id: 1, custom_start_time: '10:00', custom_end_time: '14:00', is_off: false },
        { slot_type: 'SPLIT', shift_id: null, custom_start_time: '17:00', custom_end_time: '22:00', is_off: false }
    ]);
    assert.equal(r.replacementCovered, true);
});

test('leaver with only a template shift: replacement gets the catalog shift', () => {
    const r = buildLeaveCells({
        leaverId: 7, replacementId: 9, dateStr: D, shifts: SHIFTS,
        leaverRows: [],
        leaverTemplate: { employee_id: 7, day_of_week: 2, shift_id: 3, is_off: false }
    });
    assert.equal(r.replacementCovered, true);
    assert.deepEqual(r.cells[1], {
        employee_id: 9, date: D,
        transactions: [{ slot_type: 'MAIN', shift_id: 3, custom_start_time: '16:00', custom_end_time: '22:00', is_off: false }]
    });
});

test('leaver with nothing (or only OFF): no replacement cell, note set', () => {
    const none = buildLeaveCells({ leaverId: 7, replacementId: 9, dateStr: D, shifts: SHIFTS });
    assert.deepEqual(none.cells, [OFF_CELL]);
    assert.equal(none.replacementCovered, false);
    assert.equal(none.note, LEAVE_NO_SLOT_NOTE);

    const off = buildLeaveCells({
        leaverId: 7, replacementId: 9, dateStr: D, shifts: SHIFTS,
        leaverRows: [{ employee_id: 7, date: D, slot_type: 'MAIN', is_off: true }],
        leaverTemplate: { employee_id: 7, day_of_week: 2, shift_id: 1, is_off: false }
    });
    assert.deepEqual(off.cells, [OFF_CELL]);
    assert.equal(off.replacementCovered, false);
});

test('no replacement: only the leaver OFF cell, no note', () => {
    const r = buildLeaveCells({
        leaverId: 7, replacementId: null, dateStr: D, shifts: SHIFTS,
        leaverRows: [{ employee_id: 7, date: D, slot_type: 'MAIN', shift_id: 1, custom_start_time: '10:00', custom_end_time: '18:00' }]
    });
    assert.deepEqual(r.cells, [OFF_CELL]);
    assert.equal(r.replacementCovered, false);
    assert.equal(r.note, null);
});
