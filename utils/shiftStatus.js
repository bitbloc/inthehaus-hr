/**
 * ==============================================================================
 * SHIFT STATUS — "was this check-in on time?" (pure, shared)
 * ==============================================================================
 * One answer for every screen (admin activity feed, dashboard, individual
 * history). Built only on utils/shiftCatalog.js + LATE_GRACE_MINUTES:
 *   - the day's slots come from effectiveDaySlots (roster rows of any status,
 *     else the weekly template, Sunday = 0);
 *   - lateness is measured against slotForCheckIn (on a split day: the latest
 *     slot that starts at most 2 h after the check-in, else the earliest slot),
 *     using the slot's resolved start (custom_start_time first);
 *   - late = more than LATE_GRACE_MINUTES after that start;
 *   - a check-in after midnight that falls inside yesterday's overnight slot
 *     counts against yesterday's slot.
 * Dates/times are read in Asia/Bangkok, independent of the machine timezone.
 */
import {
    indexShifts,
    effectiveDaySlots,
    primarySlot,
    isDayOff,
    templateDow,
    templateRowFor,
    toMinutes,
    bkkDateStr,
    bkkHHMM
} from './shiftCatalog.js';
import { LATE_GRACE_MINUTES, minutesAfter } from './attendance.js';

/** 'YYYY-MM-DD' + n days → 'YYYY-MM-DD' (timezone-independent) */
export function addDaysStr(dateStr, n) {
    const d = new Date(String(dateStr).slice(0, 10) + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

/**
 * Weekly-template row for one employee/date. `templates` may be a flat array of
 * employee_schedules rows or a map { [employeeId]: { [dayOfWeek]: row } } (Sunday = 0).
 */
export function templateFor(templates, employeeId, dateStr) {
    if (!templates) return null;
    if (Array.isArray(templates)) return templateRowFor(templates, employeeId, dateStr);
    return templates[String(employeeId)]?.[templateDow(dateStr)] || null;
}

/**
 * Build a lookup over already-loaded data.
 *   txs:       roster_transactions rows (any employees / dates / status)
 *   templates: employee_schedules (array or map, Sunday = 0)
 *   shifts:    shift catalog (array or Map)
 * Returns { slotsFor(employeeId, dateStr) → effectiveDaySlots(...) }.
 */
export function createShiftLookup({ txs = [], templates = null, shifts = [] } = {}) {
    const shiftMap = indexShifts(shifts);
    const byKey = new Map();
    (Array.isArray(txs) ? txs : []).forEach(tx => {
        if (!tx) return;
        const key = `${tx.employee_id}|${String(tx.date).slice(0, 10)}`;
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(tx);
    });
    return {
        slotsFor(employeeId, dateStr) {
            const d = String(dateStr).slice(0, 10);
            return effectiveDaySlots({
                txs: byKey.get(`${employeeId}|${d}`) || [],
                template: templateFor(templates, employeeId, d),
                shifts: shiftMap
            });
        }
    };
}

/** minutes the check-in ('HH:MM') is after the slot's start; null if the slot has no time */
export function lateMinutesFor(checkInHHMM, slot) {
    if (!slot || slot.isOff || !slot.hasTime || !checkInHHMM) return null;
    return minutesAfter(checkInHHMM, slot.start);
}

/** how early (minutes) a check-in may be and still belong to a later slot of the same day */
export const SLOT_EARLY_WINDOW_MINUTES = 120;

/**
 * The slot a check-in at `timeHHMM` belongs to.
 * Among working slots with a time: the LATEST-starting one whose start is at most
 * SLOT_EARLY_WINDOW_MINUTES after the check-in (start − 120 ≤ check-in, same-day
 * minutes); if none qualifies, the earliest one. Without working timed slots →
 * primarySlot(slots) (an off slot or null). A single slot is always that slot.
 */
export function slotForCheckIn(slots, timeHHMM) {
    const list = Array.isArray(slots) ? slots : [];
    const working = list.filter(s => s && !s.isOff && s.hasTime);
    if (working.length === 0) return primarySlot(list);
    const t = toMinutes(timeHHMM);
    let best = null;
    if (t !== null) {
        working.forEach(s => {
            const start = toMinutes(s.start);
            if (start - SLOT_EARLY_WINDOW_MINUTES <= t && (!best || start > toMinutes(best.start))) best = s;
        });
    }
    if (best) return best;
    return working.reduce((a, b) => (toMinutes(b.start) < toMinutes(a.start) ? b : a));
}

/** true when `lateMinutes` is beyond the grace period */
export function isLateBy(lateMinutes, graceMinutes = LATE_GRACE_MINUTES) {
    return typeof lateMinutes === 'number' && lateMinutes > graceMinutes;
}

/**
 * Evaluate one check-in.
 * → { kind, isLate, lateMinutes, slot, slots, shiftDate }
 *   kind: 'ON_TIME' | 'LATE' | 'OFF_DAY' (worked on a day off)
 *       | 'NO_SCHEDULE' (no roster row and no template) | 'NO_TIME' (working slot without a time)
 */
export function evaluateCheckIn(lookup, employeeId, timestamp, { graceMinutes = LATE_GRACE_MINUTES } = {}) {
    const dateStr = bkkDateStr(timestamp);
    const time = bkkHHMM(timestamp);
    const t = toMinutes(time);

    let shiftDate = dateStr;
    let slots = lookup.slotsFor(employeeId, dateStr);

    // After midnight, still inside yesterday's overnight slot → that slot.
    const todayStarted = slots.some(s => !s.isOff && s.hasTime && toMinutes(s.start) <= t);
    if (!todayStarted) {
        const prevDate = addDaysStr(dateStr, -1);
        const prevOvernight = lookup.slotsFor(employeeId, prevDate)
            .filter(s => !s.isOff && s.hasTime && s.overnight && t < toMinutes(s.end));
        if (prevOvernight.length > 0) {
            shiftDate = prevDate;
            slots = prevOvernight;
        }
    }

    const base = { slots, shiftDate, slot: null, isLate: false, lateMinutes: 0 };
    if (slots.length === 0) return { ...base, kind: 'NO_SCHEDULE' };
    if (isDayOff(slots)) return { ...base, kind: 'OFF_DAY', slot: slots[0] };

    const slot = slotForCheckIn(slots, time);
    if (!slot || slot.isOff) return { ...base, kind: 'NO_TIME' };

    const diff = lateMinutesFor(time, slot);
    const late = isLateBy(diff, graceMinutes);
    return {
        ...base,
        slot,
        kind: late ? 'LATE' : 'ON_TIME',
        isLate: late,
        lateMinutes: late ? diff : 0
    };
}

function shortDate(dateStr) {
    const [, m, d] = String(dateStr).split('-');
    return `${Number(d)}/${Number(m)}`;
}

/**
 * Badge for one attendance log (check_in / check_out / absent).
 * → { label, color, isLate, lateMinutes, isOvernight?, shiftDate?, kind? }
 * `logs` (optional) is used to find the check-in that an after-midnight check-out belongs to.
 */
export function describeLogStatus(lookup, log, { logs = [], graceMinutes = LATE_GRACE_MINUTES } = {}) {
    const none = { label: '-', color: 'slate', isLate: false, lateMinutes: 0 };
    if (!log || !log.timestamp) return none;

    if (log.action_type === 'absent') {
        return { label: 'ขาดงาน', color: 'rose', isLate: false, lateMinutes: 0 };
    }

    if (log.action_type === 'check_out') {
        const ts = new Date(log.timestamp);
        const hour = Number(bkkHHMM(ts).slice(0, 2));
        if (hour < 6) {
            const prior = (logs || []).find(l =>
                l && String(l.employee_id) === String(log.employee_id) &&
                l.action_type === 'check_in' &&
                new Date(l.timestamp) < ts &&
                (ts - new Date(l.timestamp)) <= 18 * 60 * 60 * 1000
            );
            const shiftDate = prior ? bkkDateStr(prior.timestamp) : addDaysStr(bkkDateStr(ts), -1);
            return {
                label: `กะข้ามคืน (${shortDate(shiftDate)})`,
                color: 'purple',
                isLate: false,
                lateMinutes: 0,
                isOvernight: true,
                shiftDate
            };
        }
        return { label: 'ออกงาน', color: 'slate', isLate: false, lateMinutes: 0 };
    }

    if (log.action_type !== 'check_in') return none;

    const r = evaluateCheckIn(lookup, log.employee_id, log.timestamp, { graceMinutes });
    const extra = { kind: r.kind, shiftDate: r.shiftDate, slot: r.slot };
    switch (r.kind) {
        case 'LATE':
            return { label: `สาย +${r.lateMinutes}น.`, color: 'amber', isLate: true, lateMinutes: r.lateMinutes, ...extra };
        case 'ON_TIME':
            return { label: 'ตรงเวลา', color: 'emerald', isLate: false, lateMinutes: 0, ...extra };
        case 'OFF_DAY':
            return { label: 'ทำงานวันหยุด', color: 'purple', isLate: false, lateMinutes: 0, ...extra };
        case 'NO_SCHEDULE':
            return { label: 'ยังไม่มีตาราง', color: 'slate', isLate: false, lateMinutes: 0, ...extra };
        default:
            return { ...none, ...extra };
    }
}
