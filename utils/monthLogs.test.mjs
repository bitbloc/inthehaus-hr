// Run: node --test utils/monthLogs.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logsOfMonth, monthLogRange } from './monthLogs.js';

let id = 0;
const punch = (date, hhmm, type) => ({ id: ++id, action_type: type, timestamp: new Date(`${date}T${hhmm}:00+07:00`).toISOString() });
const ids = (rows) => rows.map(r => r.id);

test('range: the day before the month to 06:00 after it, Bangkok time, across a year', () => {
    assert.deepEqual(monthLogRange('2026-12'), {
        from: new Date('2026-11-30T00:00:00+07:00').toISOString(),
        to: new Date('2027-01-01T06:00:00+07:00').toISOString()
    });
    assert.equal(monthLogRange('2027-02').to, new Date('2027-03-01T06:00:00+07:00').toISOString());
});

test('New Year shift: in and out are both in December, January starts clean', () => {
    const inDec = punch('2026-12-31', '09:29', 'check_in');
    const outAfterMidnight = punch('2027-01-01', '00:32', 'check_out');
    const inJan = punch('2027-01-01', '09:50', 'check_in');
    const logs = [inJan, outAfterMidnight, inDec]; // newest first, as loaded
    assert.deepEqual(ids(logsOfMonth(logs, '2026-12')), [outAfterMidnight.id, inDec.id]);
    assert.deepEqual(ids(logsOfMonth(logs, '2027-01')), [inJan.id]);
});

test('the day before is loaded but not shown', () => {
    const logs = [punch('2026-11-30', '10:00', 'check_in'), punch('2026-11-30', '18:00', 'check_out'), punch('2026-12-01', '10:00', 'check_in')];
    assert.deepEqual(ids(logsOfMonth(logs, '2026-12')), [logs[2].id]);
});

test('an early check-out with no check-in the night before stays on its own date', () => {
    const logs = [punch('2027-01-01', '00:32', 'check_out')];
    assert.deepEqual(ids(logsOfMonth(logs, '2027-01')), [logs[0].id]);
    assert.deepEqual(ids(logsOfMonth(logs, '2026-12')), []);
});

test('a check-in after midnight on the 1st belongs to the new month, with its check-out', () => {
    const logs = [
        punch('2026-12-31', '10:00', 'check_in'), punch('2026-12-31', '18:00', 'check_out'),
        punch('2027-01-01', '00:30', 'check_in'), punch('2027-01-01', '03:00', 'check_out')
    ];
    assert.deepEqual(ids(logsOfMonth(logs, '2026-12')), [logs[0].id, logs[1].id]);
    assert.deepEqual(ids(logsOfMonth(logs, '2027-01')), [logs[2].id, logs[3].id]);
});

test('no rows', () => {
    assert.deepEqual(logsOfMonth(null, '2026-12'), []);
});
