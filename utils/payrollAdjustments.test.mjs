// Run: node --test utils/payrollAdjustments.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjustmentType, parseBaht, setMonthAmount } from './payrollAdjustments.js';

// Just enough of a Supabase table for setMonthAmount. refuse: access rules drop every change.
function fakeDb(rows, { refuse = false } = {}) {
    let nextId = 100;
    const from = () => {
        const filters = [];
        let op = 'select', payload = null;
        const q = {
            select: () => q,
            eq: (k, v) => { filters.push((r) => r[k] === v); return q; },
            in: (k, v) => { filters.push((r) => v.includes(r[k])); return q; },
            insert: (p) => { op = 'insert'; payload = p; return q; },
            update: (p) => { op = 'update'; payload = p; return q; },
            delete: () => { op = 'delete'; return q; },
            then: (ok, fail) => Promise.resolve().then(() => {
                if (op !== 'select' && refuse) return { data: [], error: null };
                if (op === 'insert') { const r = { id: nextId++, ...payload }; rows.push(r); return { data: [r], error: null }; }
                const hit = rows.filter((r) => filters.every((f) => f(r)));
                if (op === 'update') hit.forEach((r) => Object.assign(r, payload));
                if (op === 'delete') hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
                return { data: hit.map((r) => ({ ...r })), error: null };
            }).then(ok, fail),
        };
        return q;
    };
    return { from, rows };
}
const at = { employeeId: 3, month: '2026-12' };
const saved = (reason, amount, extra) => ({ id: amount, employee_id: 3, month: '2026-12', is_percentage: false, reason, amount, ...extra });
const brief = (db) => db.rows.map((r) => [r.employee_id, r.month, r.reason, r.amount]);

test('reads typed baht', () => {
    assert.equal(parseBaht(''), null);
    assert.equal(parseBaht('  '), null);
    assert.equal(parseBaht('0'), 0);
    assert.equal(parseBaht('1,250.50'), 1250.5);
    for (const bad of ['-500', 'abc', '5oo', '1.234', '1e3']) assert.ok(Number.isNaN(parseBaht(bad)), bad);
});

test('kind of a row: tag first, then the column, then deduction', () => {
    assert.equal(adjustmentType({ reason: '[เบี้ยขยัน]', type: 'deduction' }), 'diligence');
    assert.equal(adjustmentType({ reason: 'กลางเดือน', type: 'advance' }), 'advance');
    assert.equal(adjustmentType({ reason: 'ของเสียหาย' }), 'deduction');
    assert.equal(adjustmentType({ reason: null }), 'deduction');
});

test('saves once, then changes the same row; the other amount and other people are untouched', async () => {
    const db = fakeDb([saved('[เบี้ยขยัน]', 700, { employee_id: 5 })]);
    await setMonthAmount(db, { ...at, type: 'diligence', amount: 500 });
    await setMonthAmount(db, { ...at, type: 'advance', amount: 1000 });
    await setMonthAmount(db, { ...at, type: 'diligence', amount: 600 });
    assert.deepEqual(brief(db), [
        [5, '2026-12', '[เบี้ยขยัน]', 700], [3, '2026-12', '[เบี้ยขยัน]', 600], [3, '2026-12', '[เบิกล่วงหน้า]', 1000],
    ]);
});

test('empty or 0 removes the amount; 0 is kept when it overrides the automatic one', async () => {
    const db = fakeDb([saved('[เบี้ยขยัน]', 500), saved('[เบิกล่วงหน้า]', 1000)]);
    await setMonthAmount(db, { ...at, type: 'advance', amount: 0 });
    await setMonthAmount(db, { ...at, type: 'diligence', amount: 0, keepZero: true });
    assert.deepEqual(brief(db), [[3, '2026-12', '[เบี้ยขยัน]', 0]]);
    await setMonthAmount(db, { ...at, type: 'diligence', amount: null });
    assert.deepEqual(brief(db), []);
});

test('an advance keeps the reason it was entered with', async () => {
    const db = fakeDb([saved('[เบิกล่วงหน้า] กลางเดือน', 500)]);
    await setMonthAmount(db, { ...at, type: 'advance', amount: 800 });
    assert.deepEqual(brief(db), [[3, '2026-12', '[เบิกล่วงหน้า] กลางเดือน', 800]]);
});

test('several advances are never merged into one', async () => {
    const db = fakeDb([saved('[เบิกล่วงหน้า] ก', 500), saved('[เบิกล่วงหน้า] ข', 300)]);
    await assert.rejects(setMonthAmount(db, { ...at, type: 'advance', amount: 900 }), /หลายรายการ/);
    assert.equal(db.rows.length, 2);
});

test('a change the database silently refuses is reported, not shown as saved', async () => {
    const db = fakeDb([saved('[เบิกล่วงหน้า]', 500)], { refuse: true });
    await assert.rejects(setMonthAmount(db, { ...at, type: 'advance', amount: 800 }));
    await assert.rejects(setMonthAmount(db, { ...at, type: 'advance', amount: null }));
    await assert.rejects(setMonthAmount(db, { ...at, type: 'diligence', amount: 100 }));
});
