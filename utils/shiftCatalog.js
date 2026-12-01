/**
 * ==============================================================================
 * SHIFT CATALOG — single source of truth for "what shift / what time" (pure)
 * ==============================================================================
 * The `shifts` table is the only shift catalog. Nothing in here hardcodes shift
 * times. This module is pure (no supabase, no React, no date-fns) so it runs in
 * the browser, in API routes and in plain Node (see shiftCatalog.test.mjs).
 *
 * Roster row semantics (roster_transactions, snapshot model):
 *   - working row: optional shift_id (identity: name / colour) + custom_start_time
 *     and custom_end_time ALWAYS filled (the time that applies that day, frozen so
 *     later catalog edits never rewrite history).
 *   - OFF row: is_off true, shift_id null, both times null.
 *   - status is always written as 'PUBLISHED'; readers never filter by status.
 *
 * Weekly template (employee_schedules.day_of_week): Sunday = 0 … Saturday = 6.
 */

/* Shift tones (Brand v2). The ids are the values stored in shifts.color and
   stay as they are; each maps to a plum / charcoal / paper tone. bg / text /
   border / dot are literal Tailwind classes (Tailwind scans this file); hex is
   the same tone flattened onto cream for LINE Flex, which only takes hex.
   A day off is not a tone: off cells use bg-paper-2 border-rule text-subtle. */
export const SHIFT_COLORS = [
    { id: 'sky', label: 'กระดาษ', bg: 'bg-paper-3', text: 'text-charcoal', border: 'border-rule', dot: 'bg-neutral', hex: { bg: '#E3D9DE', text: '#1A1A1A', border: '#D4CBCF' } },
    { id: 'amber', label: 'พลัมอ่อน', bg: 'bg-plum/10', text: 'text-plum', border: 'border-plum/30', dot: 'bg-plum/40', hex: { bg: '#E4DAD7', text: '#41032A', border: '#C0AAB0' } },
    { id: 'indigo', label: 'ขอบพลัม', bg: 'bg-cream', text: 'text-plum', border: 'border-plum', dot: 'bg-plum-3', hex: { bg: '#F6F2EA', text: '#41032A', border: '#41032A' } },
    { id: 'rose', label: 'พลัมเข้ม', bg: 'bg-plum/20', text: 'text-plum', border: 'border-plum', dot: 'bg-plum', hex: { bg: '#D2C2C4', text: '#41032A', border: '#41032A' } },
    { id: 'emerald', label: 'เทาอ่อน', bg: 'bg-charcoal/10', text: 'text-charcoal', border: 'border-charcoal/30', dot: 'bg-charcoal/40', hex: { bg: '#E0DCD5', text: '#1A1A1A', border: '#B4B1AC' } },
    { id: 'violet', label: 'เทาเข้ม', bg: 'bg-charcoal/20', text: 'text-charcoal', border: 'border-charcoal', dot: 'bg-charcoal', hex: { bg: '#CAC7C0', text: '#1A1A1A', border: '#1A1A1A' } },
    { id: 'slate', label: 'เรียบ', bg: 'bg-cream', text: 'text-charcoal', border: 'border-rule', dot: 'bg-rule', hex: { bg: '#F6F2EA', text: '#1A1A1A', border: '#D4CBCF' } },
    { id: 'teal', label: 'ขอบเข้ม', bg: 'bg-cream', text: 'text-charcoal', border: 'border-charcoal', dot: 'bg-charcoal-3', hex: { bg: '#F6F2EA', text: '#1A1A1A', border: '#1A1A1A' } }
];

export const SLOT_TYPES = ['MAIN', 'SPLIT', 'OVERTIME'];
export const SLOT_TYPE_LABEL = { MAIN: 'กะหลัก', SPLIT: 'กะแยก', OVERTIME: 'OT' };

const OFF_NAME = 'หยุด';
const NO_TIME_NAME = 'ยังไม่ระบุเวลา';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ------------------------------------------------------------------------------
 * Time helpers
 * ---------------------------------------------------------------------------- */

/** '10:00:00' | '10:00' | '9:30' → '10:00' / '09:30' ; null / invalid → '' */
export function hhmm(t) {
    if (t === null || t === undefined) return '';
    const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(t));
    if (!m) return '';
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 24 || min > 59) return '';
    return `${String(h).padStart(2, '0')}:${m[2]}`;
}

/** 'HH:MM[:SS]' → minutes from midnight; null for empty / invalid */
export function toMinutes(t) {
    const s = hhmm(t);
    if (!s) return null;
    const [h, m] = s.split(':').map(Number);
    return h * 60 + m;
}

/** true when end <= start (both present) */
export function isOvernight(start, end) {
    const s = toMinutes(start);
    const e = toMinutes(end);
    if (s === null || e === null) return false;
    return e <= s;
}

/** duration in minutes; overnight wraps (+1440); 0 if either missing */
export function slotMinutes(start, end) {
    const s = toMinutes(start);
    const e = toMinutes(end);
    if (s === null || e === null) return 0;
    let diff = e - s;
    if (diff <= 0) diff += 1440;
    return diff;
}

/** 480 → '8 ชม.', 690 → '11 ชม. 30 น.', 0 → '' */
export function formatDuration(mins) {
    const total = Math.round(Number(mins) || 0);
    if (total <= 0) return '';
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h && m) return `${h} ชม. ${m} น.`;
    if (h) return `${h} ชม.`;
    return `${m} น.`;
}

/** SHIFT_COLORS entry for a colour id, falling back to 'slate' */
export function shiftColorClasses(colorId) {
    return SHIFT_COLORS.find(c => c.id === colorId) || SHIFT_COLORS.find(c => c.id === 'slate');
}

/* ------------------------------------------------------------------------------
 * Catalog helpers
 * ---------------------------------------------------------------------------- */

/** array | Map → Map keyed by String(id). A Map is returned unchanged. */
export function indexShifts(shifts) {
    if (shifts instanceof Map) return shifts;
    const map = new Map();
    (Array.isArray(shifts) ? shifts : []).forEach(s => {
        if (s && s.id !== null && s.id !== undefined) map.set(String(s.id), s);
    });
    return map;
}

function shiftList(shifts) {
    if (shifts instanceof Map) return Array.from(shifts.values());
    return Array.isArray(shifts) ? shifts.filter(Boolean) : [];
}

/** active shifts (is_active !== false) sorted by start, end, name (Thai), id */
export function activeShifts(shifts) {
    return shiftList(shifts)
        .filter(s => s.is_active !== false)
        .sort((a, b) => {
            const sa = toMinutes(a.start_time);
            const sb = toMinutes(b.start_time);
            if (sa !== sb) return (sa ?? 99999) - (sb ?? 99999);
            const ea = toMinutes(a.end_time);
            const eb = toMinutes(b.end_time);
            if (ea !== eb) return (ea ?? 99999) - (eb ?? 99999);
            const byName = String(a.name || '').localeCompare(String(b.name || ''), 'th');
            if (byName !== 0) return byName;
            return Number(a.id) - Number(b.id);
        });
}

/** the shift with exactly these times ONLY IF exactly one ACTIVE shift matches; else null */
export function findShiftByTime(shifts, start, end) {
    const s = hhmm(start);
    const e = hhmm(end);
    if (!s || !e) return null;
    const matches = activeShifts(shifts).filter(sh => hhmm(sh.start_time) === s && hhmm(sh.end_time) === e);
    return matches.length === 1 ? matches[0] : null;
}

function normSlotType(t) {
    return SLOT_TYPES.includes(t) ? t : 'MAIN';
}

function hasValue(v) {
    return v !== null && v !== undefined && v !== '';
}

/* ------------------------------------------------------------------------------
 * Read side: one resolver
 * ---------------------------------------------------------------------------- */

/**
 * Resolve one roster_transactions-like row against the catalog.
 * See the contract in the file header / refactor brief for the returned shape.
 */
export function resolveSlot(tx, shifts) {
    const row = tx || {};
    const slotType = normSlotType(row.slot_type);

    if (row.is_off) {
        return {
            isOff: true,
            slotType,
            shiftId: null,
            shift: null,
            start: '',
            end: '',
            hasTime: false,
            overnight: false,
            minutes: 0,
            isCustomTime: false,
            name: OFF_NAME,
            label: OFF_NAME,
            timeLabel: '',
            color: 'slate'
        };
    }

    const map = indexShifts(shifts);
    let shift = null;
    if (hasValue(row.shift_id)) {
        shift = map.get(String(row.shift_id)) || null;
        if (!shift && row.shifts && typeof row.shifts === 'object' && !Array.isArray(row.shifts)) {
            const joinedId = row.shifts.id;
            if (!hasValue(joinedId) || String(joinedId) === String(row.shift_id)) {
                shift = row.shifts;
            }
        }
    }
    const shiftId = shift ? Number(row.shift_id) : null;

    const start = hhmm(row.custom_start_time) || (shift ? hhmm(shift.start_time) : '');
    const end = hhmm(row.custom_end_time) || (shift ? hhmm(shift.end_time) : '');
    const hasTime = !!(start && end);
    const isCustomTime = !!shift && (start !== hhmm(shift.start_time) || end !== hhmm(shift.end_time));

    const matched = !shift && hasTime ? findShiftByTime(map, start, end) : null;

    let name;
    if (shift && shift.name) name = shift.name;
    else if (matched && matched.name) name = matched.name;
    else if (hasTime) name = `กะ ${start}–${end}`;
    else name = NO_TIME_NAME;

    let label = name;
    if (slotType === 'SPLIT') label = `${name} (กะแยก)`;
    else if (slotType === 'OVERTIME') label = `${name} (OT)`;

    return {
        isOff: false,
        slotType,
        shiftId,
        shift,
        start,
        end,
        hasTime,
        overnight: hasTime ? isOvernight(start, end) : false,
        minutes: hasTime ? slotMinutes(start, end) : 0,
        isCustomTime,
        name,
        label,
        timeLabel: hasTime ? `${start}–${end}` : '',
        color: (shift && shift.color) || (matched && matched.color) || 'slate'
    };
}

/* ------------------------------------------------------------------------------
 * Write side: one normalizer
 * ---------------------------------------------------------------------------- */

export class RosterValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'RosterValidationError';
    }
}

function parseIntStrict(v) {
    if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
    if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) return parseInt(v, 10);
    return NaN;
}

/**
 * Normalize one incoming roster row into the exact shape written to
 * roster_transactions. Throws RosterValidationError on invalid input.
 */
export function normalizeRosterRow(input, shifts) {
    const row = input || {};
    const employeeId = parseIntStrict(row.employee_id);
    if (!Number.isInteger(employeeId)) {
        throw new RosterValidationError(`employee_id ไม่ถูกต้อง: ${row.employee_id}`);
    }
    const date = typeof row.date === 'string' ? row.date : '';
    if (!DATE_RE.test(date)) {
        throw new RosterValidationError(`วันที่ไม่ถูกต้อง: ${row.date}`);
    }

    const base = {
        employee_id: employeeId,
        date,
        slot_type: normSlotType(row.slot_type),
        shift_id: null,
        custom_start_time: null,
        custom_end_time: null,
        is_off: false,
        status: 'PUBLISHED',
        updated_at: new Date().toISOString()
    };

    if (row.is_off) {
        base.is_off = true;
        return base;
    }

    const map = indexShifts(shifts);
    const shift = hasValue(row.shift_id) ? (map.get(String(row.shift_id)) || null) : null;

    let start = hhmm(row.custom_start_time);
    let end = hhmm(row.custom_end_time);
    if (!(start && end)) {
        start = shift ? hhmm(shift.start_time) : '';
        end = shift ? hhmm(shift.end_time) : '';
    }
    if (!start || !end) {
        throw new RosterValidationError('กะทำงานต้องมีเวลาเริ่ม–เลิก (หรือเลือก "หยุด")');
    }

    let shiftId = shift ? Number(shift.id) : null;
    if (shiftId === null) {
        const matched = findShiftByTime(map, start, end);
        if (matched) shiftId = Number(matched.id);
    }

    base.shift_id = shiftId;
    base.custom_start_time = start;
    base.custom_end_time = end;
    return base;
}

/* ------------------------------------------------------------------------------
 * Weekly template (employee_schedules, Sunday = 0)
 * ---------------------------------------------------------------------------- */

/** 'YYYY-MM-DD' → 0 (Sunday) … 6 (Saturday), timezone-independent */
export function templateDow(dateStr) {
    return new Date(String(dateStr).slice(0, 10) + 'T12:00:00Z').getUTCDay();
}

/** the employee_schedules row for that employee + weekday, or null */
export function templateRowFor(templates, employeeId, dateStr) {
    if (!Array.isArray(templates)) return null;
    const dow = templateDow(dateStr);
    return templates.find(t => t && String(t.employee_id) === String(employeeId) && Number(t.day_of_week) === dow) || null;
}

/* ------------------------------------------------------------------------------
 * One employee, one day
 * ---------------------------------------------------------------------------- */

/**
 * All slots that apply to one employee on one date.
 * Roster rows (any status) win; otherwise the weekly template; otherwise [].
 */
export function effectiveDaySlots({ txs, template, shifts } = {}) {
    const map = indexShifts(shifts);
    const rows = Array.isArray(txs) ? txs.filter(Boolean) : [];

    if (rows.length > 0) {
        const slots = rows.map(tx => ({ ...resolveSlot(tx, map), source: 'ROSTER', tx }));
        // working slots with a time (by start) → working without time → off rows last.
        // Array.prototype.sort is stable, so ties keep the input order.
        const rank = s => (s.isOff ? 2 : (s.hasTime ? 0 : 1));
        return slots.sort((a, b) => {
            const ra = rank(a);
            const rb = rank(b);
            if (ra !== rb) return ra - rb;
            if (ra === 0) return toMinutes(a.start) - toMinutes(b.start);
            return 0;
        });
    }

    if (template) {
        if (template.is_off) {
            return [{ ...resolveSlot({ is_off: true, slot_type: 'MAIN' }, map), source: 'TEMPLATE', tx: null }];
        }
        if (hasValue(template.shift_id) && map.has(String(template.shift_id))) {
            return [{ ...resolveSlot({ shift_id: template.shift_id, slot_type: 'MAIN' }, map), source: 'TEMPLATE', tx: null }];
        }
    }

    return [];
}

/** earliest-starting working slot with a time; else the first off slot; else null */
export function primarySlot(slots) {
    const list = Array.isArray(slots) ? slots : [];
    let best = null;
    list.forEach(s => {
        if (s && !s.isOff && s.hasTime) {
            if (!best || toMinutes(s.start) < toMinutes(best.start)) best = s;
        }
    });
    if (best) return best;
    return list.find(s => s && s.isOff) || null;
}

/** true when slots is non-empty and every slot is off */
export function isDayOff(slots) {
    return Array.isArray(slots) && slots.length > 0 && slots.every(s => s && s.isOff);
}

/* ------------------------------------------------------------------------------
 * Bangkok clock (server TZ independent)
 * ---------------------------------------------------------------------------- */

/** 'YYYY-MM-DD' in Asia/Bangkok */
export function bkkDateStr(d = new Date()) {
    return new Date(d).toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
}

/** 'HH:MM' in Asia/Bangkok */
export function bkkHHMM(d = new Date()) {
    const s = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Bangkok',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).format(new Date(d));
    // Some engines render midnight as "24:00" with hour12:false.
    return s.startsWith('24:') ? `00:${s.slice(3)}` : s;
}
