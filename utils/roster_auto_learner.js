import { format, addDays, startOfWeek, parseISO, subWeeks, differenceInCalendarWeeks } from 'date-fns';
import { supabase } from '../lib/supabaseClient.js';
import { normalizeRosterRow, RosterValidationError, findShiftByTime, templateDow, hhmm, bkkDateStr } from './shiftCatalog.js';

/**
 * ==============================================================================
 * ROSTER AUTO-LEARNING & SMART GENERATION ENGINE
 * ==============================================================================
 * Automatically learns recurring shift habits from historical rosters,
 * factors in approved leaves & designated replacements, validates station coverage,
 * and generates a clean weekly schedule (written live: there is no draft stage)
 * so the manager only has to tweak minor exceptions rather than manual keying.
 *
 * Weekday convention everywhere (employee_schedules.day_of_week): Sunday = 0 … Saturday = 6.
 */

async function fetchShiftCatalog(db) {
    const { data, error } = await db
        .from('shifts')
        .select('id, name, start_time, end_time, color, is_active');
    if (error) {
        throw new Error('Failed to fetch shift catalog: ' + error.message);
    }
    return data || [];
}

/** the ACTIVE catalog shift with this id, or null (hidden / unknown / empty id) */
function activeShiftById(shifts, id) {
    if (id === null || id === undefined || id === '') return null;
    const s = (shifts || []).find(x => x && String(x.id) === String(id));
    return s && s.is_active !== false ? s : null;
}

/**
 * The working row a learned entry ({ shift_id, custom_start_time, custom_end_time })
 * stands for in the CURRENT catalog:
 *   - shift_id of an active shift → that shift with its catalog times (learned times ignored);
 *   - else exactly one active shift with the learned times → that shift;
 *   - else both learned times → a free-time row (shift_id null);
 *   - else null (cannot be generated).
 * So auto-generate never re-creates hidden shifts or stale times.
 */
export function catalogWorkRow(entry, shifts) {
    const e = entry || {};
    const active = activeShiftById(shifts, e.shift_id);
    if (active) {
        return { shift_id: active.id, custom_start_time: hhmm(active.start_time) || null, custom_end_time: hhmm(active.end_time) || null };
    }
    const start = hhmm(e.custom_start_time);
    const end = hhmm(e.custom_end_time);
    const match = findShiftByTime(shifts, start, end);
    if (match) return { shift_id: match.id, custom_start_time: hhmm(match.start_time), custom_end_time: hhmm(match.end_time) };
    if (start && end) return { shift_id: null, custom_start_time: start, custom_end_time: end };
    return null;
}

/**
 * Vote key of a learned working entry: votes for the same active shift merge whatever
 * times they carried; free-time rows vote by their times. null = no vote.
 */
function workVoteKey(entry, slotType, shifts) {
    const w = catalogWorkRow(entry, shifts);
    if (!w) return null;
    return JSON.stringify(w.shift_id !== null
        ? { shift_id: w.shift_id, custom_start_time: null, custom_end_time: null, slot_type: slotType }
        : { shift_id: null, custom_start_time: w.custom_start_time, custom_end_time: w.custom_end_time, slot_type: slotType });
}

/**
 * 1. Learn regular shift patterns for each active employee
 * Analyzes historical roster_transactions with recency weighting.
 */
export async function learnEmployeePatterns(options = { weeksBack: 8, client: supabase }) {
    const db = options.client || supabase;
    const weeksBack = options.weeksBack || 8;
    // Votes are keyed on the CURRENT catalog (see catalogWorkRow)
    const shifts = Array.isArray(options.shifts) ? options.shifts : await fetchShiftCatalog(db);

    // 1. Fetch active employees
    const { data: employees, error: empErr } = await db
        .from('employees')
        .select('id, name, nickname, position, employment_status')
        .eq('is_active', true)
        .order('id');

    if (empErr || !employees) {
        throw new Error('Failed to fetch active employees: ' + (empErr?.message || 'Empty'));
    }

    // 2. Fetch roster transactions (all statuses) for the learning window
    const today = new Date();
    const windowStart = format(subWeeks(today, weeksBack), 'yyyy-MM-dd');

    const { data: txs, error: txErr } = await db
        .from('roster_transactions')
        .select('date, employee_id, slot_type, shift_id, custom_start_time, custom_end_time, is_off, status')
        .gte('date', windowStart)
        .order('date', { ascending: false });

    if (txErr) {
        throw new Error('Failed to fetch historical transactions: ' + txErr.message);
    }

    // 3. Fetch template schedules as secondary fallback baseline
    const { data: fallbackTemplates } = await db
        .from('employee_schedules')
        .select('*');

    const templateMap = {};
    (fallbackTemplates || []).forEach(t => {
        if (!templateMap[t.employee_id]) templateMap[t.employee_id] = {};
        templateMap[t.employee_id][t.day_of_week] = t;
    });

    // 4. Group by employee and day_of_week (0 = Sunday ... 6 = Saturday) with recency weighting
    const patterns = {};
    employees.forEach(emp => {
        patterns[emp.id] = {
            employee: emp,
            days: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} }
        };
    });

    // Inject master template baseline with strong weight so configured schedules are honored
    Object.keys(templateMap).forEach(empId => {
        if (!patterns[empId]) return;
        for (let dow = 0; dow < 7; dow++) {
            const tmpl = templateMap[empId]?.[dow];
            if (tmpl) {
                const key = tmpl.is_off
                    ? 'OFF'
                    : workVoteKey({ shift_id: tmpl.shift_id }, 'MAIN', shifts);
                if (!key) continue; // hidden / unknown template shift: no vote
                patterns[empId].days[dow][key] = (patterns[empId].days[dow][key] || 0) + 15;
            }
        }
    });

    (txs || []).forEach(tx => {
        if (!patterns[tx.employee_id]) return;
        const txDate = parseISO(tx.date);
        const dow = templateDow(tx.date); // 0 = Sunday, server-TZ independent

        // Recency weighting with calendar week awareness:
        // When operating hours or shift policies change (e.g. from 9 Nov 2026), the latest week holds highest authority
        const ageWeeks = differenceInCalendarWeeks(today, txDate, { weekStartsOn: 1 });
        let weight = 1;
        if (ageWeeks <= 0) weight = 25; // Current & newly published week
        else if (ageWeeks === 1) weight = 8;
        else if (ageWeeks === 2) weight = 4;
        else if (ageWeeks === 3) weight = 2;
        else weight = 1;

        const key = tx.is_off
            ? 'OFF'
            : workVoteKey(tx, tx.slot_type || 'MAIN', shifts);
        if (!key) return; // cannot be generated from the current catalog: no vote

        patterns[tx.employee_id].days[dow][key] = (patterns[tx.employee_id].days[dow][key] || 0) + weight;
    });

    // 5. Resolve best learned schedule for each day of week (0 to 6)
    const learnedHabits = {};

    employees.forEach(emp => {
        learnedHabits[emp.id] = {
            employee_id: emp.id,
            name: emp.nickname || emp.name,
            position: emp.position,
            routine: {}
        };

        for (let d = 0; d < 7; d++) {
            const candidates = patterns[emp.id].days[d];
            let bestKey = null;
            let maxWeight = 0;
            let totalWeight = 0;

            Object.entries(candidates).forEach(([k, w]) => {
                totalWeight += w;
                if (w > maxWeight) {
                    maxWeight = w;
                    bestKey = k;
                }
            });

            // If no history found, check template fallback
            if (!bestKey) {
                const tmpl = templateMap[emp.id]?.[d];
                if (tmpl) {
                    learnedHabits[emp.id].routine[d] = {
                        is_off: !!tmpl.is_off,
                        shift_id: tmpl.is_off ? null : tmpl.shift_id,
                        custom_start_time: null,
                        custom_end_time: null,
                        slot_type: 'MAIN',
                        confidence: 50,
                        source: 'TEMPLATE'
                    };
                    continue;
                }
                // Default OFF if completely unknown
                learnedHabits[emp.id].routine[d] = {
                    is_off: true,
                    shift_id: null,
                    custom_start_time: null,
                    custom_end_time: null,
                    slot_type: 'MAIN',
                    confidence: 0,
                    source: 'DEFAULT'
                };
                continue;
            }

            const confidence = totalWeight > 0 ? Math.round((maxWeight / totalWeight) * 100) : 0;

            if (bestKey === 'OFF') {
                learnedHabits[emp.id].routine[d] = {
                    is_off: true,
                    shift_id: null,
                    custom_start_time: null,
                    custom_end_time: null,
                    slot_type: 'MAIN',
                    confidence,
                    source: 'HISTORY'
                };
            } else {
                const parsed = JSON.parse(bestKey);
                learnedHabits[emp.id].routine[d] = {
                    is_off: false,
                    shift_id: parsed.shift_id,
                    custom_start_time: parsed.custom_start_time,
                    custom_end_time: parsed.custom_end_time,
                    slot_type: parsed.slot_type || 'MAIN',
                    confidence,
                    source: 'HISTORY'
                };
            }
        }
    });

    return {
        employees,
        learnedHabits,
        weeksAnalyzed: weeksBack,
        totalHistoricalTxs: txs?.length || 0
    };
}

/**
 * 2. Save learned habits to employee_schedules table
 * Syncs the learned routine so the DB template is always accurate.
 */
export async function syncLearnedToTemplates(learnedHabits, client = supabase, shifts = null) {
    const db = client || supabase;
    const habitsMap = learnedHabits?.learnedHabits || learnedHabits || {};
    const catalog = Array.isArray(shifts) ? shifts : await fetchShiftCatalog(db);
    const upserts = [];

    Object.values(habitsMap).forEach(item => {
        if (!item || !item.routine) return;
        const empId = item.employee_id;
        for (let d = 0; d < 7; d++) { // d: 0 = Sunday … 6 = Saturday
            const shiftInfo = item.routine[d];
            if (!shiftInfo) continue;

            if (shiftInfo.is_off) {
                upserts.push({ employee_id: empId, day_of_week: d, is_off: true, shift_id: null });
                continue;
            }

            // A working template day needs a catalog shift. Learned custom-time days
            // are linked only when exactly one active shift has those times;
            // otherwise the day is left untouched (never write is_off:false + shift_id:null).
            let shiftId = shiftInfo.shift_id || null;
            if (shiftId && !catalog.some(s => String(s.id) === String(shiftId))) shiftId = null;
            if (!shiftId) {
                const match = findShiftByTime(catalog, shiftInfo.custom_start_time, shiftInfo.custom_end_time);
                shiftId = match ? match.id : null;
            }
            if (!shiftId) continue;

            upserts.push({ employee_id: empId, day_of_week: d, is_off: false, shift_id: shiftId });
        }
    });

    if (upserts.length > 0) {
        const { error } = await db
            .from('employee_schedules')
            .upsert(upserts, { onConflict: 'employee_id, day_of_week' });
        if (error) {
            console.error('Failed to sync templates to employee_schedules:', error);
            throw error;
        }
    }

    return upserts.length;
}

/**
 * 3. Smart Auto-Generate Weekly Schedule
 * Combines learned routine, approved leaves, replacement assignments, and coverage checks.
 */
export async function autoGenerateWeeklyRoster({
    startDate,
    endDate,
    overwrite = true,
    applyLeaves = true,
    syncTemplate = false,
    client = supabase
}) {
    const db = client || supabase;

    // 1. Determine target week (Monday to Sunday)
    const targetStart = typeof startDate === 'string'
        ? startOfWeek(parseISO(startDate), { weekStartsOn: 1 })
        : (startDate ? startOfWeek(startDate, { weekStartsOn: 1 }) : startOfWeek(addDays(new Date(), 7), { weekStartsOn: 1 }));

    const startStr = format(targetStart, 'yyyy-MM-dd');
    const endStr = endDate ? (typeof endDate === 'string' ? endDate : format(endDate, 'yyyy-MM-dd')) : format(addDays(targetStart, 6), 'yyyy-MM-dd');

    const weekDates = [];
    for (let i = 0; i < 7; i++) {
        weekDates.push(addDays(targetStart, i));
    }

    // 2. Load the shift catalog once, then run the Learning Engine against it
    const shifts = await fetchShiftCatalog(db);
    const { employees, learnedHabits } = await learnEmployeePatterns({ client: db, weeksBack: 8, shifts });

    if (syncTemplate) {
        await syncLearnedToTemplates(learnedHabits, db, shifts);
    }

    // 3. Fetch approved leaves for the target week
    let approvedLeaves = [];
    if (applyLeaves) {
        const { data: leaves } = await db
            .from('leave_requests')
            .select('id, employee_id, leave_date, leave_type, reason, status, replacement_employee_id, employees!employee_id(name, nickname), replacement_employee:employees!replacement_employee_id(name, nickname)')
            .gte('leave_date', startStr)
            .lte('leave_date', endStr)
            .eq('status', 'approved');
        approvedLeaves = leaves || [];
    }

    // Map leaves by employee_id and date
    const leaveMap = new Map();
    const replacementMap = new Map(); // date -> replacement_employee_id -> original shift
    approvedLeaves.forEach(l => {
        const key = `${l.employee_id}_${l.leave_date}`;
        leaveMap.set(key, l);
    });

    // 4. Build roster rows for all 7 days
    const generatedTransactions = [];
    const leavesApplied = [];
    const replacementsAssigned = [];

    weekDates.forEach(date => {
        const dateStr = format(date, 'yyyy-MM-dd');
        const dow = templateDow(dateStr); // 0 = Sun, 1 = Mon ... (server-TZ independent)

        // First pass: regular routine and direct leaves
        employees.forEach(emp => {
            const habit = learnedHabits[emp.id]?.routine[dow] || { is_off: true, slot_type: 'MAIN' };
            const leaveKey = `${emp.id}_${dateStr}`;
            const leave = leaveMap.get(leaveKey);

            if (leave) {
                // Employee is on approved leave
                generatedTransactions.push({
                    employee_id: emp.id,
                    date: dateStr,
                    slot_type: 'MAIN',
                    shift_id: null,
                    custom_start_time: null,
                    custom_end_time: null,
                    is_off: true,
                    status: 'PUBLISHED',
                    note: `LEAVE:${leave.leave_type.toUpperCase()}`
                });

                leavesApplied.push({
                    employee_name: emp.nickname || emp.name,
                    date: dateStr,
                    type: leave.leave_type,
                    reason: leave.reason
                });

                // Check if a replacement is designated
                if (leave.replacement_employee_id && !habit.is_off) {
                    replacementMap.set(`${leave.replacement_employee_id}_${dateStr}`, {
                        originalShift: habit,
                        replacedFor: emp.nickname || emp.name
                    });
                }
            } else {
                // Regular habit schedule, on the CURRENT catalog (a row that cannot be
                // resolved keeps null times and is skipped by normalizeRosterRow below)
                const work = habit.is_off ? null : catalogWorkRow(habit, shifts);
                generatedTransactions.push({
                    employee_id: emp.id,
                    date: dateStr,
                    slot_type: habit.slot_type || 'MAIN',
                    shift_id: work ? work.shift_id : null,
                    custom_start_time: work ? work.custom_start_time : null,
                    custom_end_time: work ? work.custom_end_time : null,
                    is_off: !!habit.is_off,
                    status: 'PUBLISHED'
                });
            }
        });

        // Second pass: apply replacement shifts
        replacementMap.forEach((repInfo, repKey) => {
            const [repEmpIdStr, repDateStr] = repKey.split('_');
            if (repDateStr !== dateStr) return;
            const repEmpId = parseInt(repEmpIdStr, 10);

            // Find replacement employee's transaction for today and assign shift
            const repTx = generatedTransactions.find(t => t.employee_id === repEmpId && t.date === dateStr);
            if (repTx) {
                const work = catalogWorkRow(repInfo.originalShift, shifts);
                repTx.is_off = false;
                repTx.shift_id = work ? work.shift_id : null;
                repTx.custom_start_time = work ? work.custom_start_time : null;
                repTx.custom_end_time = work ? work.custom_end_time : null;
                repTx.note = `SUB_FOR:${repInfo.replacedFor}`;

                replacementsAssigned.push({
                    replacement_id: repEmpId,
                    date: dateStr,
                    sub_for: repInfo.replacedFor
                });
            }
        });
    });

    // 5. Coverage Health Check (Stations check)
    const coverageHealth = [];
    const daysTitle = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];

    weekDates.forEach(date => {
        const dateStr = format(date, 'yyyy-MM-dd');
        const dayTxs = generatedTransactions.filter(t => t.date === dateStr && !t.is_off);

        let kitchenCount = 0;
        let floorCount = 0;

        dayTxs.forEach(t => {
            const emp = employees.find(e => e.id === t.employee_id);
            const pos = (emp?.position || '').toLowerCase();
            if (pos.includes('cook') || pos.includes('kitchen') || pos.includes('chef')) kitchenCount++;
            if (pos.includes('bar') || pos.includes('floor') || pos.includes('owner') || pos.includes('part-time')) floorCount++;
        });

        const dayName = daysTitle[templateDow(dateStr)];
        const warnings = [];
        if (kitchenCount === 0) warnings.push('ไม่มีพนักงานครัว');
        if (floorCount === 0) warnings.push('ไม่มีพนักงานหน้าร้าน/บาร์');

        coverageHealth.push({
            date: dateStr,
            dayName,
            totalOnDuty: dayTxs.length,
            kitchenCount,
            floorCount,
            warnings
        });
    });

    // 6. Database Persistence (rows are live — no draft stage, owner 2026-11-25)
    // Normalize every row against the shift catalog (fills times for template-sourced
    // rows that only carry shift_id). Invalid rows are skipped, not fatal.
    let skipped = 0;
    const normalizedByCell = new Map(); // `${employee_id}_${date}` -> Map(slot_type -> row)
    generatedTransactions.forEach(t => {
        let row;
        try {
            row = normalizeRosterRow(t, shifts);
        } catch (err) {
            if (err instanceof RosterValidationError) {
                skipped++;
                return;
            }
            throw err;
        }
        const key = `${row.employee_id}_${row.date}`;
        if (!normalizedByCell.has(key)) normalizedByCell.set(key, new Map());
        normalizedByCell.get(key).set(row.slot_type, row);
    });

    // Existing rows of the target range, by cell
    const { data: existingRows, error: exErr } = await db
        .from('roster_transactions')
        .select('id, employee_id, date, slot_type')
        .gte('date', startStr)
        .lte('date', endStr);
    if (exErr) {
        throw new Error('Database error reading existing roster: ' + exErr.message);
    }
    const existingCells = new Set((existingRows || []).map(r => `${r.employee_id}_${String(r.date).slice(0, 10)}`));

    // overwrite === false → fill empty cells only.
    // overwrite === true never replaces cells of dates BEFORE today (Bangkok): those
    // days were worked (their SPLIT/OT rows drive pay), so they are only filled when empty.
    const todayBkk = bkkDateStr();
    const cellsToWrite = Array.from(normalizedByCell.entries())
        .filter(([key, slotMap]) => {
            if (!existingCells.has(key)) return true;
            const cellDate = Array.from(slotMap.values())[0]?.date || '';
            return overwrite && cellDate >= todayBkk;
        });
    const cleanRows = cellsToWrite.flatMap(([, slotMap]) => Array.from(slotMap.values()));

    if (cleanRows.length > 0) {
        const { error: insErr } = await db
            .from('roster_transactions')
            .upsert(cleanRows, {
                onConflict: 'employee_id,date,slot_type',
                ignoreDuplicates: false
            });

        if (insErr) {
            console.error('Failed to save auto-generated roster:', insErr);
            throw new Error('Database error saving generated roster: ' + insErr.message);
        }
    }

    // overwrite === true → replace the generated cells: after the upsert, remove
    // slots of those cells that are not in the generated set (same safe order as SAVE_CELL).
    if (overwrite && cellsToWrite.length > 0) {
        const written = new Map(cellsToWrite);
        const staleIds = (existingRows || [])
            .filter(r => {
                const slotMap = written.get(`${r.employee_id}_${String(r.date).slice(0, 10)}`);
                return slotMap && !slotMap.has(r.slot_type);
            })
            .map(r => r.id);

        if (staleIds.length > 0) {
            const { error: delErr } = await db
                .from('roster_transactions')
                .delete()
                .in('id', staleIds);
            if (delErr) {
                console.error('Failed to remove replaced roster slots:', delErr);
                throw new Error('Database error replacing roster slots: ' + delErr.message);
            }
        }
    }

    return {
        success: true,
        startDate: startStr,
        endDate: endStr,
        totalSlots: cleanRows.length,
        skipped,
        workingSlots: cleanRows.filter(t => !t.is_off).length,
        offSlots: cleanRows.filter(t => t.is_off).length,
        leavesApplied,
        replacementsAssigned,
        coverageHealth,
        message: `จัดตารางอัตโนมัติสำเร็จ ${cleanRows.length} กะ (นำเข้าใบลาอนุมัติ ${leavesApplied.length} รายการ)`
    };
}

