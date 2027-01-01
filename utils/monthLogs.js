// Which punches belong to a month, for one employee's history. Pure, no I/O.
// A check-out before 06:00 closes the shift that started the day before (the same 06:00
// the history table pairs with), so a shift that ends after midnight on the last day of
// the month stays whole in that month and leaves nothing behind in the next one.
import { bkkDateStr, bkkHHMM } from './shiftCatalog.js';
import { addDaysStr } from './shiftStatus.js';

const OVERNIGHT_UNTIL = '06:00';
const MAX_SHIFT_MS = 20 * 60 * 60 * 1000; // a check-out belongs to a check-in up to 20 h earlier

const nextMonthStart = (month) => {
    const [y, m] = month.split('-').map(Number);
    return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};

/**
 * What to load for `month` ('YYYY-MM'): the day before it (to know which early check-outs
 * close last month's shift) to 06:00 after it. Bangkok time; `to` is exclusive.
 */
export function monthLogRange(month) {
    return {
        from: new Date(`${addDaysStr(`${month}-01`, -1)}T00:00:00+07:00`).toISOString(),
        to: new Date(`${nextMonthStart(month)}T${OVERNIGHT_UNTIL}:00+07:00`).toISOString()
    };
}

/** One employee's rows that belong to `month`, in the order given. */
export function logsOfMonth(logs, month) {
    const list = logs || [];
    const checkIns = list.filter(l => l.action_type === 'check_in').map(l => new Date(l.timestamp).getTime());
    const workDate = (log) => {
        const own = bkkDateStr(log.timestamp);
        if (log.action_type !== 'check_out' || bkkHHMM(log.timestamp) >= OVERNIGHT_UNTIL) return own;
        const t = new Date(log.timestamp).getTime();
        const opened = Math.max(...checkIns.filter(c => c < t && t - c <= MAX_SHIFT_MS));
        return Number.isFinite(opened) ? bkkDateStr(opened) : own;
    };
    return list.filter(l => workDate(l).startsWith(month));
}
