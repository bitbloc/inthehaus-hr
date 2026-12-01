/**
 * ==============================================================================
 * LEAVE → ROSTER — one rule for "an approved leave changes the roster" (pure)
 * ==============================================================================
 * Used by every writer (admin roster page, admin dashboard, LINE approval).
 * Each caller keeps its own transport; this only decides WHAT the cells become.
 *
 *   - the leaver's cell becomes exactly one row: MAIN, is_off.
 *   - with a replacement: the replacement's cell becomes the leaver's working
 *     slots of that date as they were BEFORE the leave (roster rows first, else
 *     the weekly-template shift), each with its times. When the leaver had no
 *     working slot, no cell is emitted for the replacement (replacementCovered
 *     false + a Thai note: the replacement's shift must be set by hand).
 *
 * Cells use the /api/roster/bulk SAVE_CELLS shape: { employee_id, date,
 * transactions } with replace-the-cell semantics (rows of that cell whose
 * slot_type is not in `transactions` are removed).
 */
import { effectiveDaySlots } from './shiftCatalog.js';

export const LEAVE_NO_SLOT_NOTE = 'คนลาไม่มีกะทำงานในวันนั้น จึงยังไม่ได้ลงกะให้คนแทน — กรุณาลงกะคนแทนเอง';

/**
 * @param {object} p
 * @param {number|string} p.leaverId
 * @param {number|string|null} [p.replacementId]
 * @param {string} p.dateStr                 'YYYY-MM-DD'
 * @param {object[]} [p.leaverRows]          roster_transactions rows of the leaver on dateStr (before the leave)
 * @param {object|null} [p.leaverTemplate]   employee_schedules row of the leaver for that weekday
 * @param {object[]|Map} [p.shifts]          shift catalog
 * @returns {{ cells: {employee_id, date, transactions: object[]}[], replacementCovered: boolean, note: string|null }}
 */
export function buildLeaveCells({ leaverId, replacementId = null, dateStr, leaverRows = [], leaverTemplate = null, shifts = [] } = {}) {
    const date = String(dateStr).slice(0, 10);
    const cells = [{
        employee_id: leaverId,
        date,
        transactions: [{ slot_type: 'MAIN', is_off: true }]
    }];

    const hasReplacement = replacementId !== null && replacementId !== undefined && replacementId !== '';
    if (!hasReplacement) return { cells, replacementCovered: false, note: null };

    const slots = effectiveDaySlots({
        txs: (Array.isArray(leaverRows) ? leaverRows : []).filter(r => r && String(r.date ?? date).slice(0, 10) === date),
        template: leaverTemplate,
        shifts
    });

    const seen = new Set();
    const transactions = [];
    slots.forEach(s => {
        if (!s || s.isOff || !s.hasTime) return;
        if (seen.has(s.slotType)) return; // one row per slot_type (the cell's unique key)
        seen.add(s.slotType);
        transactions.push({
            slot_type: s.slotType,
            shift_id: s.shiftId ?? null,
            custom_start_time: s.start,
            custom_end_time: s.end,
            is_off: false
        });
    });

    if (transactions.length === 0) {
        return { cells, replacementCovered: false, note: LEAVE_NO_SLOT_NOTE };
    }

    cells.push({ employee_id: replacementId, date, transactions });
    return { cells, replacementCovered: true, note: null };
}
