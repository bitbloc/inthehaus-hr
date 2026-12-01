import { format } from 'date-fns';
import { cellKey } from './rosterHelpers';

const MAX_SESSION_MS = 20 * 60 * 60 * 1000; // a check-out belongs to a check-in up to 20 h later

const EMPTY_DAY = Object.freeze({ checkIn: null, checkOut: null, sessions: [], gaps: [], workedMins: 0 });
export { EMPTY_DAY };

/**
 * Pair every employee's punches ONCE and index the result per `${employee_id}|${date}`.
 *
 * Per day (local date of the check-in):
 *   checkIn   earliest check-in that day
 *   checkOut  latest check-out paired with a check-in of that day
 *             (or, for a day with no check-in, the first unpaired check-out of that day)
 *   sessions  every { in, out } that started that day (staff step out mid-day)
 *   gaps      breaks between consecutive sessions, workedMins = sum of closed sessions
 *
 * Same rules as the old getAttendanceOnDate / getDaySessions, which each re-paired
 * the logs for every cell.
 */
export function buildAttendanceIndex(logs) {
    const byEmp = new Map();
    (logs || []).forEach(l => {
        if (!l || l.employee_id === null || l.employee_id === undefined) return;
        const k = String(l.employee_id);
        if (!byEmp.has(k)) byEmp.set(k, []);
        byEmp.get(k).push(l);
    });

    const index = new Map();

    byEmp.forEach((list, empId) => {
        const sorted = [...list].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        const outs = sorted.filter(l => l.action_type === 'check_out');
        const claimed = new Set();
        const outKey = (o) => (o.id !== null && o.id !== undefined ? String(o.id) : `${o.timestamp}_${o.action_type}`);
        const days = new Map(); // date → { checkIn, checkOut, sessions }

        sorted.filter(l => l.action_type === 'check_in').forEach(inLog => {
            const inTime = new Date(inLog.timestamp);
            const maxOut = inTime.getTime() + MAX_SESSION_MS;
            const match = outs.find(o => {
                if (claimed.has(outKey(o))) return false;
                const t = new Date(o.timestamp);
                return t > inTime && t.getTime() <= maxOut;
            });
            if (match) claimed.add(outKey(match));
            const outTime = match ? new Date(match.timestamp) : null;

            const dateStr = format(inTime, 'yyyy-MM-dd');
            let day = days.get(dateStr);
            if (!day) {
                day = { checkIn: inTime, checkOut: outTime, sessions: [] };
                days.set(dateStr, day);
            } else {
                if (inTime < day.checkIn) day.checkIn = inTime;
                if (outTime && (!day.checkOut || outTime > day.checkOut)) day.checkOut = outTime;
            }
            day.sessions.push({ in: inTime, out: outTime });
        });

        // Unpaired check-outs: a day with no check-in shows its first one.
        outs.forEach(o => {
            if (claimed.has(outKey(o))) return;
            const t = new Date(o.timestamp);
            const dateStr = format(t, 'yyyy-MM-dd');
            if (!days.has(dateStr)) days.set(dateStr, { checkIn: null, checkOut: t, sessions: [] });
        });

        days.forEach((day, dateStr) => {
            const gaps = [];
            for (let k = 1; k < day.sessions.length; k++) {
                const prev = day.sessions[k - 1];
                const cur = day.sessions[k];
                if (prev.out && cur.in > prev.out) {
                    gaps.push({ from: prev.out, to: cur.in, mins: Math.round((cur.in - prev.out) / 60000) });
                }
            }
            const workedMins = day.sessions.reduce((sum, x) => sum + (x.out ? Math.round((x.out - x.in) / 60000) : 0), 0);
            index.set(cellKey(empId, dateStr), { checkIn: day.checkIn, checkOut: day.checkOut, sessions: day.sessions, gaps, workedMins });
        });
    });

    return index;
}

export function fmtMins(mins) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `${h} ชม.${m ? ` ${m} น.` : ''}` : `${m} น.`;
}

/**
 * Attendance badge for one cell, from the EFFECTIVE slots of that cell (roster rows,
 * else the weekly-template slot; a template day with an approved leave is passed as
 * no slots = off) and the paired punches. Slots may be resolved slots (isOff) or raw
 * roster rows (is_off).
 */
export function cellAttendanceStatus({ att, slots, isOwner, dateStr, todayStr }) {
    const checkIn = att ? att.checkIn : null;
    const checkOut = att ? att.checkOut : null;
    const isPast = dateStr < todayStr;
    const isToday = dateStr === todayStr;
    const list = Array.isArray(slots) ? slots : [];
    const hasWorkSlot = list.length > 0 && !list.some(s => s && (s.isOff || s.is_off));

    if (hasWorkSlot) {
        if (checkIn && checkOut) {
            return { type: 'OK', label: `เข้า ${format(checkIn, 'HH:mm')} · ออก ${format(checkOut, 'HH:mm')}`, badgeColor: 'bg-cream text-subtle border-rule' };
        }
        if (checkIn && !checkOut) {
            if (isToday) {
                return { type: 'ACTIVE', label: `กำลังทำงาน · เข้า ${format(checkIn, 'HH:mm')}`, badgeColor: 'bg-charcoal text-cream border-charcoal' };
            }
            if (isOwner) return null;
            return { type: 'MISSED_OUT', label: `ลืมลงเวลาออก · เข้า ${format(checkIn, 'HH:mm')}`, badgeColor: 'bg-plum text-cream border-plum' };
        }
        if (!checkIn && checkOut) {
            if (isOwner) return null;
            return { type: 'MISSED_IN', label: `ลืมลงเวลาเข้า · ออก ${format(checkOut, 'HH:mm')}`, badgeColor: 'bg-plum text-cream border-plum' };
        }
        if (!checkIn && !checkOut && isPast) {
            // Owner / executive is exempt from check-in and is never marked absent
            if (isOwner) return null;
            return { type: 'ABSENT', label: 'ขาดงาน', badgeColor: 'bg-plum text-cream border-plum' };
        }
        return null;
    }

    // Scheduled day off, or no roster row
    if (checkIn && checkOut) {
        return { type: 'OFF_DAY_WORK', label: `มาวันหยุด ${format(checkIn, 'HH:mm')}–${format(checkOut, 'HH:mm')}`, badgeColor: 'bg-plum/10 text-plum border-plum font-semibold' };
    }
    if (checkIn && !checkOut) {
        if (isOwner) return null;
        return { type: 'OFF_DAY_MISSED_OUT', label: `มาวันหยุด · ลืมออก (เข้า ${format(checkIn, 'HH:mm')})`, badgeColor: 'bg-plum/10 text-plum border-plum font-semibold' };
    }
    if (!checkIn && checkOut) {
        if (isOwner) return null;
        return { type: 'OFF_DAY_MISSED_IN', label: `มาวันหยุด · ลืมเข้า (ออก ${format(checkOut, 'HH:mm')})`, badgeColor: 'bg-plum/10 text-plum border-plum font-semibold' };
    }
    return null;
}

export function isOwnerEmployee(emp) {
    const pos = String(emp?.position || '').toLowerCase();
    return pos.includes('owner') || pos.includes('ceo');
}
