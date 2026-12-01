import { addDays, format } from 'date-fns';
import { supabase } from '../../../../lib/supabaseClient';
import { resolveSlot } from '../../../../utils/shiftCatalog';
import { cellKey } from './rosterHelpers';

/** Tables that belong to the shown week (reloaded per week / per realtime event). */
export const WEEK_TABLES = ['roster_transactions', 'leave_requests', 'attendance_logs'];

export const LEAVE_SELECT = '*, employees!employee_id(name, nickname, position), replacement_employee:employees!replacement_employee_id(name, nickname, position)';

const PAGE_SIZE = 1000; // PostgREST returns at most 1000 rows per request

/**
 * All rows of a query, page by page with .range() until a short page.
 * `build()` must return a fresh query with a stable order. → { data, error }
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

/** One week-table query (→ Promise<{ data, error }>). weekStart = the Monday (Date). */
export function queryWeekTable(table, weekStart) {
    const ws = format(weekStart, 'yyyy-MM-dd');
    const we = format(addDays(weekStart, 6), 'yyyy-MM-dd');
    if (table === 'roster_transactions') {
        return fetchAllPages(() => supabase.from('roster_transactions').select('*')
            .gte('date', ws).lte('date', we)
            .order('date', { ascending: true }).order('id', { ascending: true }));
    }
    if (table === 'leave_requests') {
        return supabase.from('leave_requests').select(LEAVE_SELECT).gte('leave_date', ws).lte('leave_date', we);
    }
    // Punches from the day before (overnight check-outs) to two days after the week
    // (~10 days of punches: paged too, a busy staff can pass 1000 rows).
    return fetchAllPages(() => supabase.from('attendance_logs')
        .select('*')
        .gte('timestamp', addDays(weekStart, -1).toISOString())
        .lte('timestamp', addDays(weekStart, 8).toISOString())
        .order('timestamp', { ascending: true }).order('id', { ascending: true }));
}

export function groupByKey(list, keyOf) {
    const m = new Map();
    (list || []).forEach(x => {
        const k = keyOf(x);
        const arr = m.get(k);
        if (arr) arr.push(x);
        else m.set(k, [x]);
    });
    return m;
}

/** prev without the rows of `keys` cells, plus `rows`. */
export function replaceCells(prev, keys, rows) {
    if (!keys || keys.size === 0) return prev;
    return [...prev.filter(t => !keys.has(cellKey(t.employee_id, t.date))), ...(rows || [])];
}

/**
 * Rows to copy from one cell to another date: OFF rows that came from an approved
 * leave are skipped (skipOff), and so are working rows without a time.
 */
export function copyRows(rows, { skipOff, toStr, empId, shiftMap }) {
    return (rows || [])
        .filter(t => !(t.is_off && skipOff))
        .map(t => ({ t, r: resolveSlot(t, shiftMap) }))
        .filter(({ t, r }) => t.is_off || r.hasTime)
        .map(({ t, r }) => ({
            employee_id: empId,
            date: toStr,
            slot_type: t.slot_type || 'MAIN',
            shift_id: t.is_off ? null : (t.shift_id ?? null),
            custom_start_time: t.is_off ? null : r.start,
            custom_end_time: t.is_off ? null : r.end,
            is_off: !!t.is_off
        }));
}
