import { supabase } from '../lib/supabaseClient.js';
import { format, addDays } from 'date-fns';
import {
    indexShifts,
    resolveSlot,
    effectiveDaySlots,
    templateDow,
    templateRowFor,
    bkkDateStr
} from './shiftCatalog.js';

/**
 * ==============================================================================
 * 1. SHIFT CATALOG
 * ==============================================================================
 * The `shifts` table is the only shift catalog; all time/name/colour logic lives
 * in ./shiftCatalog.js. PRESET_COLORS is kept as an alias for older imports.
 */
export { SHIFT_COLORS as PRESET_COLORS } from './shiftCatalog.js';

/**
 * Combine a date and a time string into a full Date object.
 * If endTime is less than startTime, it implies an overnight shift, so add 1 day to endTime.
 */
export function createTimeRange(dateStr, startTimeStr, endTimeStr) {
    if (!startTimeStr) startTimeStr = '00:00:00';
    if (!endTimeStr) endTimeStr = '23:59:59';

    const start = new Date(`${dateStr}T${startTimeStr}`);
    let end = new Date(`${dateStr}T${endTimeStr}`);

    if (endTimeStr < startTimeStr) {
        end = addDays(end, 1);
    }
    return { start, end };
}

/**
 * Same as createTimeRange but anchored to Asia/Bangkok (+07:00) so the result
 * does not depend on the server timezone. Times are 'HH:MM' (or empty).
 */
function bkkTimeRange(dateStr, startHHMM, endHHMM) {
    const s = startHHMM || '00:00';
    const e = endHHMM || '23:59';
    const start = new Date(`${dateStr}T${s}:00+07:00`);
    let end = new Date(`${dateStr}T${e}:00+07:00`);
    if (e <= s) end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    return { start, end };
}

/**
 * ==============================================================================
 * 2. PURE ROSTER AGGREGATOR (For Frontend State / Components)
 * ==============================================================================
 * overrides = roster_transactions rows (ALL statuses count — there is no draft stage).
 * schedules = weekly template, either { [employeeId]: { [dayOfWeek]: row } } with
 *             Sunday = 0, or a flat array of employee_schedules rows.
 * Template fallback is ON unless options.fallbackToTemplate === false.
 * (options.includeDrafts is accepted but ignored.)
 */
export const getEffectiveDailyRoster = (employees = [], schedules = {}, overrides = [], shifts = [], targetDate, options = {}) => {
    const dateStr = typeof targetDate === 'string'
        ? targetDate.slice(0, 10)
        : format(targetDate, 'yyyy-MM-dd');
    const dayOfWeek = templateDow(dateStr);
    const useTemplate = options?.fallbackToTemplate !== false;
    const shiftMap = indexShifts(shifts || []);

    const empTransactionMap = new Map();
    (overrides || []).forEach(item => {
        if (!item || String(item.date).slice(0, 10) !== dateStr) return;
        const eid = String(item.employee_id);
        if (!empTransactionMap.has(eid)) {
            empTransactionMap.set(eid, []);
        }
        empTransactionMap.get(eid).push(item);
    });

    const templateFor = (empId) => {
        if (!useTemplate || !schedules) return null;
        if (Array.isArray(schedules)) return templateRowFor(schedules, empId, dateStr);
        return schedules[empId]?.[dayOfWeek] || null;
    };

    const effectiveRoster = [];

    (employees || []).forEach(emp => {
        const empId = String(emp.id);
        const slots = effectiveDaySlots({
            txs: empTransactionMap.get(empId) || [],
            template: templateFor(empId),
            shifts: shiftMap
        });

        if (slots.length === 0) {
            // No roster rows and no template: employee is OFF
            effectiveRoster.push({
                employee: emp,
                shift_id: null,
                shift_name: 'OFF',
                start_time: null,
                end_time: null,
                slot_type: 'MAIN',
                is_off: true,
                source: 'NONE',
                is_custom_time: false,
                color: 'slate',
                shift_base_name: 'หยุด'
            });
            return;
        }

        slots.forEach(slot => {
            effectiveRoster.push({
                employee: emp,
                shift_id: slot.isOff ? null : slot.shiftId,
                shift_name: slot.isOff ? 'OFF' : slot.label,
                start_time: slot.isOff ? null : slot.start,
                end_time: slot.isOff ? null : slot.end,
                slot_type: slot.slotType,
                is_off: slot.isOff,
                source: slot.source === 'ROSTER' ? 'TRANSACTION' : 'TEMPLATE',
                original_record: slot.tx,
                is_custom_time: slot.isCustomTime,
                color: slot.color,
                shift_base_name: slot.name
            });
        });
    });

    return effectiveRoster;
};

/**
 * ==============================================================================
 * 3. ASYNC ROSTER AGGREGATOR (With Live Database Queries & Punch Pairing)
 * ==============================================================================
 * Server side (LINE webhook, Yuzu). All roster statuses count; employees with no
 * roster row that day fall back to their weekly template (source 'TEMPLATE').
 * options.client: optional Supabase client (default: anon client).
 */
export async function getEffectiveRoster(dateObj, options = {}) {
    const db = options?.client || supabase;
    const dateStr = typeof dateObj === 'string' ? dateObj : bkkDateStr(dateObj);
    const dayStart = new Date(`${dateStr}T00:00:00+07:00`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const windowEnd = new Date(dayStart.getTime() + 2 * 24 * 60 * 60 * 1000);

    // 1. Independent queries in parallel
    const [txRes, logRes, shiftRes, schedRes, empRes, leaveRes] = await Promise.all([
        db
            .from('roster_transactions')
            .select(`
                employee_id,
                slot_type,
                is_off,
                status,
                shift_id,
                custom_start_time,
                custom_end_time,
                employees!inner(id, name, nickname, position),
                shifts(id, name, start_time, end_time, color)
            `)
            .eq('date', dateStr),
        // Attendance for this Bangkok day and the next (to catch overnight checkouts)
        db
            .from('attendance_logs')
            .select('employee_id, action_type, timestamp')
            .gte('timestamp', dayStart.toISOString())
            .lte('timestamp', windowEnd.toISOString()),
        db
            .from('shifts')
            .select('id, name, start_time, end_time, color, is_active'),
        db
            .from('employee_schedules')
            .select('employee_id, day_of_week, shift_id, is_off')
            .eq('day_of_week', templateDow(dateStr)),
        db
            .from('employees')
            .select('id, name, nickname, position, is_active'),
        // Approved leave that day: a template day must not count as working
        db
            .from('leave_requests')
            .select('employee_id')
            .eq('leave_date', dateStr)
            .eq('status', 'approved')
    ]);

    const { data: transactions, error: transErr } = txRes;
    if (transErr) {
        console.error("Error fetching roster transactions:", transErr);
        return [];
    }

    const { data: logs, error: logErr } = logRes;
    if (logErr) {
        console.error("Error fetching attendance logs:", logErr);
    }
    if (shiftRes.error) console.error("Error fetching shifts:", shiftRes.error);
    if (schedRes.error) console.error("Error fetching employee schedules:", schedRes.error);
    if (empRes.error) console.error("Error fetching employees:", empRes.error);
    if (leaveRes.error) console.error("Error fetching approved leaves:", leaveRes.error);

    const shiftMap = indexShifts(shiftRes.data || []);
    const templates = schedRes.data || [];
    const allEmps = empRes.data || [];
    const empLookup = new Map(allEmps.map(e => [e.id, { id: e.id, name: e.name, nickname: e.nickname, position: e.position }]));
    const onLeaveIds = new Set((leaveRes.data || []).map(l => String(l.employee_id)));

    const rosterList = [];

    const pushSlot = (empInfo, slot, status, source) => {
        if (slot.isOff) {
            rosterList.push({
                ...empInfo,
                slot_type: slot.slotType,
                is_off: true,
                shift: { name: "OFF" },
                status,
                source,
                attendance: { check_in: null, check_out: null }
            });
            return;
        }

        const shiftData = {
            ...(slot.shift || {}),
            id: slot.shiftId,
            name: slot.label,
            base_name: slot.name,
            start_time: slot.start,
            end_time: slot.end,
            color: slot.color,
            is_custom_time: slot.isCustomTime
        };

        // Precise timestamps (Bangkok) for overnight handling
        const { start, end } = bkkTimeRange(dateStr, slot.start, slot.end);

        rosterList.push({
            ...empInfo,
            slot_type: slot.slotType,
            is_off: false,
            status,
            source,
            shift: shiftData,
            timeRange: { start, end },
            attendance: { check_in: null, check_out: null }
        });
    };

    // 2. Roster rows (all statuses)
    const rosteredIds = new Set();
    (transactions || []).forEach(tx => {
        rosteredIds.add(tx.employee_id);
        pushSlot(tx.employees, resolveSlot(tx, shiftMap), tx.status, 'ROSTER');
    });

    // 3. Weekly template fallback for active employees with no roster row.
    //    An approved leave that day wins over the template: OFF (source 'LEAVE').
    allEmps.forEach(emp => {
        if (emp.is_active === false || rosteredIds.has(emp.id)) return;
        if (onLeaveIds.has(String(emp.id))) {
            pushSlot(empLookup.get(emp.id), { isOff: true, slotType: 'MAIN' }, 'PUBLISHED', 'LEAVE');
            return;
        }
        const slots = effectiveDaySlots({
            txs: [],
            template: templateRowFor(templates, emp.id, dateStr),
            shifts: shiftMap
        });
        slots.forEach(slot => pushSlot(empLookup.get(emp.id), slot, 'PUBLISHED', 'TEMPLATE'));
    });

    // 4. Apply Attendance Logs to working slots and OFF slots
    if (logs && rosterList.length > 0) {
        logs.forEach(log => {
            const logTime = new Date(log.timestamp);
            const empSlots = rosterList.filter(r => r.id === log.employee_id && !r.is_off);

            if (empSlots.length > 0) {
                let bestSlot = empSlots[0];
                let minDistance = Infinity;

                empSlots.forEach(slot => {
                    if (slot.timeRange) {
                        const shiftCenterTime = (slot.timeRange.start.getTime() + slot.timeRange.end.getTime()) / 2;
                        const distance = Math.abs(logTime.getTime() - shiftCenterTime);
                        if (distance < minDistance) {
                            minDistance = distance;
                            bestSlot = slot;
                        }
                    }
                });

                if (bestSlot) {
                    if (log.action_type === 'check_in') {
                        if (!bestSlot.attendance.check_in || logTime < new Date(bestSlot.attendance.check_in)) {
                            bestSlot.attendance.check_in = log.timestamp;
                        }
                    } else if (log.action_type === 'check_out') {
                        if (!bestSlot.attendance.check_out || logTime > new Date(bestSlot.attendance.check_out)) {
                            bestSlot.attendance.check_out = log.timestamp;
                        }
                    }
                }
            } else {
                const offSlot = rosterList.find(r => r.id === log.employee_id && r.is_off);
                if (offSlot) {
                    offSlot.hasWorkedOnDayOff = true;
                    if (log.action_type === 'check_in') {
                        if (!offSlot.attendance.check_in || logTime < new Date(offSlot.attendance.check_in)) {
                            offSlot.attendance.check_in = log.timestamp;
                        }
                    } else if (log.action_type === 'check_out') {
                        if (!offSlot.attendance.check_out || logTime > new Date(offSlot.attendance.check_out)) {
                            offSlot.attendance.check_out = log.timestamp;
                        }
                    }
                }
            }
        });
    }

    // 5. Append Extra logs (employees who checked in but have NO slot at all)
    if (logs) {
        logs.forEach(log => {
            const logTime = new Date(log.timestamp);
            if (log.action_type === 'check_in' && logTime > dayEnd) {
                return;
            }

            const hasAnySlot = rosterList.some(r => r.id === log.employee_id && !r.isExtra);
            if (!hasAnySlot) {
                let extraSlot = rosterList.find(r => r.id === log.employee_id && r.isExtra);
                if (!extraSlot) {
                    const empInfo = empLookup.get(log.employee_id);
                    if (empInfo) {
                        extraSlot = {
                            ...empInfo,
                            slot_type: 'MAIN',
                            is_off: false,
                            status: 'PUBLISHED',
                            shift: { name: "Extra (Unscheduled)" },
                            isExtra: true,
                            attendance: { check_in: null, check_out: null }
                        };
                        rosterList.push(extraSlot);
                    }
                }

                if (extraSlot) {
                    if (log.action_type === 'check_in') {
                        if (!extraSlot.attendance.check_in || logTime < new Date(extraSlot.attendance.check_in)) {
                            extraSlot.attendance.check_in = log.timestamp;
                        }
                    } else if (log.action_type === 'check_out') {
                        if (!extraSlot.attendance.check_out || logTime > new Date(extraSlot.attendance.check_out)) {
                            extraSlot.attendance.check_out = log.timestamp;
                        }
                    }
                }
            }
        });
    }

    // Sort by start time
    const finalRoster = rosterList.sort((a, b) => {
        const timeA = a.shift?.start_time || '23:59';
        const timeB = b.shift?.start_time || '23:59';
        return timeA.localeCompare(timeB);
    });

    return finalRoster;
}
