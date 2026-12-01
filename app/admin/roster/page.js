"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue } from 'react';
import { Badge } from '../_components/ui/Badge';
import ShiftCatalogManager from '../_components/ShiftCatalogManager';
import { supabase } from '../../../lib/supabaseClient';
import { useRealtimeSync } from '../../../lib/useRealtimeSync';
import { startOfWeek, addDays, format, subWeeks, addWeeks, parseISO } from 'date-fns';
import { th } from 'date-fns/locale';
import { adminFetch } from '../../../lib/adminFetch';
import { activeShifts, effectiveDaySlots, hhmm, indexShifts, resolveSlot, templateDow } from '../../../utils/shiftCatalog';
import RosterCell from './_components/RosterCell';
import QuickPick from './_components/QuickPick';
import CellModal from './_components/CellModal';
import { buildAttendanceIndex, cellAttendanceStatus, isOwnerEmployee } from './_components/attendanceIndex';
import { WEEK_TABLES, copyRows, groupByKey, queryWeekTable, replaceCells } from './_components/rosterData';
import { cellKey, leaveStatusTh, leaveTypeTh, slotText, sortByPosition } from './_components/rosterHelpers';
import { buildLeaveCells } from '../../../utils/leaveRoster';

const DAYS_TITLE = ["จันทร์", "อังคาร", "พุธ", "พฤหัส", "ศุกร์", "เสาร์", "อาทิตย์"];
const EMPTY = [];
const EMPTY_CELL = { rows: EMPTY, slots: EMPTY, hint: null, leaves: EMPTY, att: null, status: null };
const LEGACY_PRESET_KEYS = ['roster_custom_presets', 'roster_hidden_presets'];

const weekLabelOf = (ws, we) => `${format(ws, 'd MMM', { locale: th })} – ${format(we, 'd MMM', { locale: th })} ${we.getFullYear() + 543}`;
const mondayKey = (d) => format(startOfWeek(d, { weekStartsOn: 1 }), 'yyyy-MM-dd');
/** Title of a weekday in DAYS_TITLE (Monday first) — display only, not the template index. */
const dayTitleOf = (d) => DAYS_TITLE[(d.getDay() + 6) % 7];

export default function AdminRosterPage() {
    // --- Week shown --------------------------------------------------------------
    const [weekKey, setWeekKey] = useState(() => mondayKey(new Date()));
    const weekStart = useMemo(() => parseISO(weekKey), [weekKey]);
    const weekEnd = useMemo(() => addDays(weekStart, 6), [weekStart]);
    const weekEndKey = format(weekEnd, 'yyyy-MM-dd');
    const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);
    const dateStrs = useMemo(() => dates.map(d => format(d, 'yyyy-MM-dd')), [dates]);
    const [todayStr] = useState(() => format(new Date(), 'yyyy-MM-dd'));

    // --- Static data (once; again after shift / employee changes) ----------------
    const [employees, setEmployees] = useState([]);
    const [shifts, setShifts] = useState([]);
    const [templates, setTemplates] = useState([]);
    const [staticLoaded, setStaticLoaded] = useState(false);

    // --- Week data -----------------------------------------------------------------
    const [transactions, setTransactions] = useState([]);
    const [leaveRequests, setLeaveRequests] = useState([]);
    const [attendanceLogs, setAttendanceLogs] = useState([]);
    const [loadedWeek, setLoadedWeek] = useState(null); // weekKey whose data is in state

    // --- UI state --------------------------------------------------------------------
    const [editingLeaveId, setEditingLeaveId] = useState(null);
    const [selectedLeaveIds, setSelectedLeaveIds] = useState([]);
    const [leaveForm, setLeaveForm] = useState({ leave_type: 'sick', reason: '', replacement_employee_id: '', startDate: '', endDate: '' });
    const [editingCell, setEditingCell] = useState(null); // { employee, date, slots: [] }
    const [quickPick, setQuickPick] = useState(null); // { emp, date, dateStr, top, left }
    const [shiftManagerOpen, setShiftManagerOpen] = useState(false);
    const [busy, setBusy] = useState(null); // non-optimistic operation in progress (string) — never unmounts the grid
    const [pendingWrites, setPendingWrites] = useState(0);

    const [showAutoGenModal, setShowAutoGenModal] = useState(false);
    const [autoGenForm, setAutoGenForm] = useState({ applyLeaves: true, syncTemplate: true, overwrite: true });
    const [learnedHabitsModal, setLearnedHabitsModal] = useState(null);
    const [isAutoGenerating, setIsAutoGenerating] = useState(false);

    const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'ACTIVE' | 'SUSPENDED' | 'VACATION'
    const [searchQuery, setSearchQuery] = useState('');
    const deferredSearch = useDeferredValue(searchQuery);
    const [adjustingEmpModal, setAdjustingEmpModal] = useState(null);
    const [auditExceptionsOnly, setAuditExceptionsOnly] = useState(false);
    const [toast, setToast] = useState(null);
    const [clearModal, setClearModal] = useState(null); // { keepLeaves }
    const [undoSnapshot, setUndoSnapshot] = useState(null); // { rows, label }

    // --- Refs (read only in handlers / async callbacks) ----------------------------
    const mountedRef = useRef(true);
    const weekKeyRef = useRef(weekKey);
    const loadedWeekRef = useRef(null);
    const seqRef = useRef({}); // per table: newest request token
    const fullSeqRef = useRef(0); // newest full (week) load
    const staticSeqRef = useRef(0);
    const pendingWritesRef = useRef(0);
    const rosterReloadDeferredRef = useRef(false);
    const cellVersionRef = useRef(new Map());
    const txRef = useRef(transactions);
    const toastTimerRef = useRef(null);
    const quickPickReturnRef = useRef(null);
    const writeChainRef = useRef(Promise.resolve()); // tail of the save queue (never rejects)

    useEffect(() => { txRef.current = transactions; }, [transactions]);
    useEffect(() => { loadedWeekRef.current = loadedWeek; }, [loadedWeek]);

    useEffect(() => {
        mountedRef.current = true;
        // The shift catalog lives in the DB now; drop the old per-browser preset lists once.
        try { LEGACY_PRESET_KEYS.forEach(k => localStorage.removeItem(k)); } catch { /* storage blocked */ }
        return () => {
            mountedRef.current = false;
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        };
    }, []);

    const showToast = useCallback((message, type = 'success') => {
        if (!mountedRef.current) return;
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        setToast({ message, type });
        toastTimerRef.current = setTimeout(() => {
            toastTimerRef.current = null;
            if (mountedRef.current) setToast(null);
        }, type === 'error' ? 6000 : 4000);
    }, []);

    // --- Loading -----------------------------------------------------------------------
    const loadStatic = useCallback(async () => {
        const seq = ++staticSeqRef.current;
        const [empRes, shiftRes, schedRes] = await Promise.all([
            supabase.from('employees').select('*').order('id'),
            supabase.from('shifts').select('*').order('start_time'),
            supabase.from('employee_schedules').select('employee_id, day_of_week, shift_id, is_off')
        ]);
        if (!mountedRef.current || seq !== staticSeqRef.current) return;
        if (empRes.error || shiftRes.error || schedRes.error) {
            console.error('Roster static load error:', empRes.error || shiftRes.error || schedRes.error);
            showToast('โหลดข้อมูลพนักงาน/กะไม่สำเร็จ', 'error');
        }
        if (empRes.data) setEmployees(sortByPosition(empRes.data));
        if (shiftRes.data) setShifts(shiftRes.data);
        if (schedRes.data) setTemplates(schedRes.data);
        setStaticLoaded(true);
    }, [showToast]);

    /**
     * Reload some week tables for week `key`. Responses for an older request of the
     * same table, or for a week that is no longer shown, are dropped. Never blanks the grid.
     */
    const loadWeek = useCallback(async (tables, key, { full = false } = {}) => {
        const tokens = {};
        tables.forEach(t => {
            seqRef.current[t] = (seqRef.current[t] || 0) + 1;
            tokens[t] = seqRef.current[t];
        });
        const fullToken = full ? ++fullSeqRef.current : 0;
        let results;
        try {
            results = await Promise.all(tables.map(t => queryWeekTable(t, parseISO(key))));
        } catch (e) {
            console.error('Roster week load error:', e);
            results = tables.map(() => ({ data: null, error: e }));
        }
        if (!mountedRef.current || weekKeyRef.current !== key) return;
        if (full && fullToken !== fullSeqRef.current) return; // a newer full load of this week is on its way

        let failed = false;
        tables.forEach((t, i) => {
            if (seqRef.current[t] !== tokens[t]) return; // superseded by a newer load or a local write
            const { data, error } = results[i] || {};
            if (error) { failed = true; console.error(`Roster load ${t}:`, error); return; }
            if (t === 'roster_transactions') {
                // Same week + own writes in flight: apply after they settle (avoids flicker).
                if (pendingWritesRef.current > 0 && loadedWeekRef.current === key) {
                    rosterReloadDeferredRef.current = true;
                    return;
                }
                setTransactions(data || []);
            } else if (t === 'leave_requests') {
                setLeaveRequests(data || []);
            } else {
                setAttendanceLogs(data || []);
            }
        });
        if (full) {
            setLoadedWeek(key);
            setSelectedLeaveIds([]);
            // A local write superseded this week's first roster load: fetch it again once it settles.
            if (tables.includes('roster_transactions') && seqRef.current.roster_transactions !== tokens.roster_transactions) {
                if (pendingWritesRef.current > 0) rosterReloadDeferredRef.current = true;
                else loadWeek(['roster_transactions'], key);
            }
        }
        if (failed) showToast('โหลดข้อมูลบางส่วนไม่สำเร็จ ลองรีเฟรชหน้าอีกครั้ง', 'error');
    }, [showToast]);

    useEffect(() => { loadStatic(); }, [loadStatic]);

    useEffect(() => {
        weekKeyRef.current = weekKey;
        loadWeek(WEEK_TABLES, weekKey, { full: true });
    }, [weekKey, loadWeek]);

    // Realtime: debounced, silent, and only the tables that changed.
    useRealtimeSync(WEEK_TABLES, (last, events) => {
        const changed = new Set((events && events.length ? events : [last]).map(e => e && e.table).filter(Boolean));
        const tables = WEEK_TABLES.filter(t => changed.has(t));
        if (tables.length > 0) loadWeek(tables, weekKeyRef.current);
    }, [], { debounceMs: 500 });

    const refreshWeekSilently = useCallback((tables = WEEK_TABLES) => loadWeek(tables, weekKeyRef.current), [loadWeek]);

    // Close the fixed-position quick pick when the page/table scrolls (not when its own list scrolls)
    useEffect(() => {
        if (!quickPick) return;
        const close = (e) => { if (e?.target?.closest?.('[role="menu"]')) return; setQuickPick(null); };
        window.addEventListener('scroll', close, true);
        window.addEventListener('resize', close);
        return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
    }, [quickPick]);

    // --- Derived data & indexes --------------------------------------------------------
    const weekReady = loadedWeek === weekKey;
    const firstLoad = !staticLoaded || loadedWeek === null;
    const weekLoading = !firstLoad && !weekReady;

    const tx = useMemo(
        () => (weekReady ? transactions.filter(t => t.date >= weekKey && t.date <= weekEndKey) : EMPTY),
        [weekReady, transactions, weekKey, weekEndKey]
    );
    const leaves = weekReady ? leaveRequests : EMPTY;
    const logs = weekReady ? attendanceLogs : EMPTY;

    const shiftMap = useMemo(() => indexShifts(shifts), [shifts]);
    const pickableShifts = useMemo(() => activeShifts(shifts), [shifts]);
    const txIndex = useMemo(() => groupByKey(tx, t => cellKey(t.employee_id, t.date)), [tx]);
    const leaveIndex = useMemo(() => groupByKey(leaves, l => cellKey(l.employee_id, l.leave_date)), [leaves]);
    const attIndex = useMemo(() => buildAttendanceIndex(logs), [logs]);
    const templateIndex = useMemo(() => {
        const m = new Map();
        templates.forEach(t => {
            const k = `${t.employee_id}|${Number(t.day_of_week)}`;
            if (!m.has(k)) m.set(k, t);
        });
        return m;
    }, [templates]);
    const approvedLeaveKeys = useMemo(
        () => new Set(leaves.filter(l => l.status === 'approved').map(l => cellKey(l.employee_id, l.leave_date))),
        [leaves]
    );
    const rosterEmpIds = useMemo(() => new Set(tx.map(t => String(t.employee_id))), [tx]);

    // Active employees, plus anyone inactive who still has a roster row this week.
    const visibleEmployees = useMemo(
        () => employees.filter(e => e.is_active !== false || rosterEmpIds.has(String(e.id))),
        [employees, rosterEmpIds]
    );

    // One model per cell, rebuilt only when its inputs change.
    const grid = useMemo(() => {
        const model = new Map();
        employees.forEach(emp => {
            const owner = isOwnerEmployee(emp);
            dateStrs.forEach(ds => {
                const k = cellKey(emp.id, ds);
                const rows = txIndex.get(k) || EMPTY;
                const slots = rows.length > 0 ? effectiveDaySlots({ txs: rows, shifts: shiftMap }) : EMPTY;
                let hint = null;
                if (rows.length === 0 && weekReady) {
                    const tpl = templateIndex.get(`${emp.id}|${templateDow(ds)}`) || null;
                    if (tpl) hint = effectiveDaySlots({ txs: [], template: tpl, shifts: shiftMap })[0] || null;
                }
                // Attendance/audit use the EFFECTIVE day: roster rows, else the template slot
                // (unless an approved leave makes that template day a day off).
                const effective = rows.length > 0
                    ? slots
                    : (hint && !approvedLeaveKeys.has(k) ? [hint] : EMPTY);
                const att = attIndex.get(k) || null;
                const status = cellAttendanceStatus({ att, slots: effective, isOwner: owner, dateStr: ds, todayStr });
                model.set(k, { rows, slots, hint, leaves: leaveIndex.get(k) || EMPTY, att, status });
            });
        });
        return model;
    }, [employees, dateStrs, txIndex, shiftMap, templateIndex, attIndex, leaveIndex, approvedLeaveKeys, todayStr, weekReady]);

    const isSuspended = (emp) => emp.employment_status === 'Suspended' || emp.is_active === false;
    const vacationIds = useMemo(
        () => new Set(leaves.filter(l => l.leave_type === 'vacation' && l.status !== 'rejected').map(l => String(l.employee_id))),
        [leaves]
    );
    const otherLeaveIds = useMemo(
        () => new Set(leaves.filter(l => (l.leave_type === 'sick' || l.leave_type === 'business') && l.status !== 'rejected').map(l => String(l.employee_id))),
        [leaves]
    );
    const hasVacation = (emp) => emp.employment_status === 'Vacation' || vacationIds.has(String(emp.id));
    const hasOtherLeave = (emp) => otherLeaveIds.has(String(emp.id));

    const suspendedCount = visibleEmployees.filter(isSuspended).length;
    const vacationCount = visibleEmployees.filter(hasVacation).length;
    const activeCount = visibleEmployees.filter(e => !isSuspended(e) && !hasVacation(e)).length;

    const weeklyAuditStats = useMemo(() => {
        let missedCount = 0;
        let offDayCount = 0;
        let absentCount = 0;
        const empWithExceptions = new Set();
        employees.forEach(emp => {
            dateStrs.forEach(ds => {
                const att = grid.get(cellKey(emp.id, ds))?.status;
                if (!att) return;
                if (att.type === 'MISSED_OUT' || att.type === 'MISSED_IN' || att.type === 'OFF_DAY_MISSED_OUT' || att.type === 'OFF_DAY_MISSED_IN') {
                    missedCount++;
                    empWithExceptions.add(emp.id);
                } else if (att.type === 'OFF_DAY_WORK') {
                    offDayCount++;
                    empWithExceptions.add(emp.id);
                } else if (att.type === 'ABSENT') {
                    absentCount++;
                    empWithExceptions.add(emp.id);
                }
            });
        });
        return { missedCount, offDayCount, absentCount, empWithExceptions };
    }, [employees, dateStrs, grid]);

    // People with a working roster row per day (template days are not counted).
    const onDutyCounts = useMemo(() => dateStrs.map(ds => new Set(
        tx.filter(t => t.date === ds && !t.is_off && t.status !== 'CANCELLED').map(t => String(t.employee_id))
    ).size), [tx, dateStrs]);

    const filteredEmployees = visibleEmployees.filter(emp => {
        if (auditExceptionsOnly && !weeklyAuditStats.empWithExceptions.has(emp.id)) return false;
        const q = deferredSearch.toLowerCase().trim();
        if (q) {
            const match = [emp.name, emp.nickname, emp.position].some(v => (v || '').toLowerCase().includes(q));
            if (!match) return false;
        }
        if (statusFilter === 'ACTIVE') return !isSuspended(emp) && !hasVacation(emp);
        if (statusFilter === 'SUSPENDED') return isSuspended(emp);
        if (statusFilter === 'VACATION') return hasVacation(emp);
        return true;
    });

    // --- Writes: local first --------------------------------------------------------------
    /**
     * Replace whole cells ({ employee_id, date, transactions }) through /api/roster/bulk.
     * The grid updates at once; the rows the API returns then replace the optimistic
     * ones. On failure the cells roll back (unless a newer write touched them) and
     * the week's roster is reloaded silently once the save queue is idle.
     * Requests go out one at a time (writeChainRef) so two quick saves can never
     * reach the server out of order; the optimistic update stays immediate.
     * Returns true on success.
     */
    const saveCells = useCallback(async (inputCells, { successMessage } = {}) => {
        const byKey = new Map();
        (inputCells || []).forEach(c => byKey.set(cellKey(c.employee_id, c.date), c)); // last one wins, like the API
        const cells = Array.from(byKey.values());
        if (cells.length === 0) return true;

        const key = weekKeyRef.current;
        const keys = Array.from(byKey.keys());
        const versions = new Map();
        keys.forEach(k => {
            const v = (cellVersionRef.current.get(k) || 0) + 1;
            cellVersionRef.current.set(k, v);
            versions.set(k, v);
        });
        const keySet = new Set(keys);
        const before = txRef.current.filter(t => keySet.has(cellKey(t.employee_id, t.date)));
        const optimistic = cells.flatMap(c => (c.transactions || []).map(t => ({
            ...t,
            id: `tmp:${c.employee_id}|${c.date}|${t.slot_type || 'MAIN'}`,
            employee_id: c.employee_id,
            date: c.date,
            slot_type: t.slot_type || 'MAIN',
            status: 'PUBLISHED',
            _pending: true
        })));
        const stillMine = () => new Set(keys.filter(k => cellVersionRef.current.get(k) === versions.get(k)));

        pendingWritesRef.current += 1;
        setPendingWrites(n => n + 1);
        // In-flight roster reloads started before this write would show the old state: drop them.
        seqRef.current.roster_transactions = (seqRef.current.roster_transactions || 0) + 1;
        setTransactions(prev => replaceCells(prev, keySet, optimistic));

        const body = cells.length === 1
            ? { action: 'SAVE_CELL', employee_id: cells[0].employee_id, date: cells[0].date, transactions: cells[0].transactions || [] }
            : { action: 'SAVE_CELLS', cells };
        const send = async () => {
            const res = await adminFetch('/api/roster/bulk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'บันทึกไม่สำเร็จ');
            return data;
        };
        // Queue behind earlier saves. The stored tail swallows errors, so one failed
        // request never blocks the ones after it.
        const job = writeChainRef.current.then(send);
        writeChainRef.current = job.catch(() => {});

        try {
            const data = await job;

            if (mountedRef.current && weekKeyRef.current === key) {
                const mine = stillMine();
                const rows = (data.rows || []).filter(r => mine.has(cellKey(r.employee_id, r.date)));
                setTransactions(prev => replaceCells(prev, mine, rows));
            }
            if (successMessage) showToast(successMessage, 'success');
            return true;
        } catch (e) {
            console.error('saveCells error:', e);
            if (mountedRef.current && weekKeyRef.current === key) {
                const mine = stillMine();
                setTransactions(prev => replaceCells(prev, mine, before.filter(t => mine.has(cellKey(t.employee_id, t.date)))));
            }
            // Re-read the week once the queue is idle (see finally) so no tmp: row can stay.
            rosterReloadDeferredRef.current = true;
            showToast(e.message || 'บันทึกไม่สำเร็จ', 'error');
            return false;
        } finally {
            pendingWritesRef.current -= 1;
            if (mountedRef.current) {
                setPendingWrites(n => Math.max(0, n - 1));
                if (pendingWritesRef.current === 0 && rosterReloadDeferredRef.current) {
                    rosterReloadDeferredRef.current = false;
                    loadWeek(['roster_transactions'], weekKeyRef.current);
                }
            }
        }
    }, [loadWeek, showToast]);

    /**
     * Roster rows of `empId` per date (Map date → rows): from the loaded week when the
     * date is inside it, otherwise fetched. Called BEFORE the leave is written.
     */
    const rosterRowsByDate = async (empId, dateList) => {
        const out = new Map(dateList.map(d => [d, []]));
        const wk = weekKeyRef.current;
        const wkEnd = format(addDays(parseISO(wk), 6), 'yyyy-MM-dd');
        const weekInState = loadedWeekRef.current === wk;
        const missing = [];
        dateList.forEach(d => {
            if (weekInState && d >= wk && d <= wkEnd) {
                out.set(d, txRef.current.filter(t => String(t.employee_id) === String(empId) && t.date === d));
            } else {
                missing.push(d);
            }
        });
        if (missing.length > 0) {
            const { data, error } = await supabase
                .from('roster_transactions')
                .select('*')
                .eq('employee_id', empId)
                .in('date', missing);
            if (error) throw error;
            (data || []).forEach(r => {
                const list = out.get(String(r.date).slice(0, 10));
                if (list) list.push(r);
            });
        }
        return out;
    };

    /** Shared rule (utils/leaveRoster): leaver OFF; replacement takes the leaver's working slots. */
    const leaveCellsFor = (req, leaverRows) => buildLeaveCells({
        leaverId: req.employee_id,
        replacementId: req.replacement_employee_id || null,
        dateStr: req.leave_date,
        leaverRows: leaverRows || EMPTY,
        leaverTemplate: templateIndex.get(`${req.employee_id}|${templateDow(req.leave_date)}`) || null,
        shifts: shiftMap
    });

    const cellLabel = (emp, date) => `${emp.nickname || emp.name} · ${format(date, 'd MMM', { locale: th })}`;

    // --- Cell interactions --------------------------------------------------------------
    const openCellModal = useCallback((emp, date, cell) => {
        const rows = (cell || EMPTY_CELL).slots;
        setEditingCell({
            employee: emp,
            date,
            slots: rows.length > 0
                ? rows.map(r => ({
                    slot_type: r.slotType,
                    is_off: r.isOff,
                    shift_id: !r.isOff && r.tx?.shift_id !== null && r.tx?.shift_id !== undefined ? String(r.tx.shift_id) : '',
                    custom_start_time: r.start,
                    custom_end_time: r.end,
                    customOpen: !r.isOff && (r.isCustomTime || (!r.shift && r.hasTime))
                }))
                : [{ slot_type: 'MAIN', is_off: false, shift_id: '', custom_start_time: '', custom_end_time: '', customOpen: false }]
        });
    }, []);

    const openCell = useCallback((emp, date, cell, el) => {
        if (!weekReady) return;
        if (cell.rows.length >= 2) {
            openCellModal(emp, date, cell);
            return;
        }
        quickPickReturnRef.current = el;
        const r = el.getBoundingClientRect();
        const W = 288;
        const H = Math.min(window.innerHeight * 0.6, 480);
        const left = Math.max(8, Math.min(r.left, window.innerWidth - W - 8));
        const top = r.bottom + 4 + H > window.innerHeight ? Math.max(8, r.top - H - 4) : r.bottom + 4;
        setQuickPick({ emp, date, dateStr: format(date, 'yyyy-MM-dd'), top, left });
    }, [weekReady, openCellModal]);

    const closeQuickPick = (restoreFocus = true) => {
        setQuickPick(null);
        const el = quickPickReturnRef.current;
        if (restoreFocus && el && typeof el.focus === 'function' && document.contains(el)) el.focus();
    };

    const saveOneSlot = (emp, date, row, what) => {
        const dateStr = format(date, 'yyyy-MM-dd');
        closeQuickPick();
        saveCells(
            [{ employee_id: emp.id, date: dateStr, transactions: row ? [{ employee_id: emp.id, date: dateStr, ...row }] : [] }],
            { successMessage: `${cellLabel(emp, date)}: ${what}` }
        );
    };

    const saveCell = () => {
        if (!editingCell) return;
        const slots = editingCell.slots;
        // A working slot needs both times, otherwise it would show up as an empty shift
        const missing = slots.findIndex(sl => !sl.is_off && (!sl.custom_start_time || !sl.custom_end_time));
        if (missing >= 0) {
            showToast(`${slots.length > 1 ? `กะที่ ${missing + 1}: ` : ''}เลือกกะ หรือใส่เวลาเริ่ม–เลิกก่อนบันทึก (หรือเลือก "หยุด")`, 'error');
            return;
        }
        const types = slots.map(s => s.slot_type || 'MAIN');
        if (new Set(types).size !== types.length) {
            showToast('มีกะประเภทเดียวกันซ้ำในวันเดียว กรุณาเปลี่ยนประเภทกะ (กะหลัก / กะแยก / OT)', 'error');
            return;
        }
        const dateStr = format(editingCell.date, 'yyyy-MM-dd');
        const empId = editingCell.employee.id;
        const payload = slots.map(s => {
            const isOff = !!s.is_off;
            return {
                employee_id: empId,
                date: dateStr,
                slot_type: s.slot_type || 'MAIN',
                shift_id: isOff || !s.shift_id ? null : parseInt(s.shift_id, 10),
                custom_start_time: isOff ? null : hhmm(s.custom_start_time),
                custom_end_time: isOff ? null : hhmm(s.custom_end_time),
                is_off: isOff
            };
        });
        const draft = editingCell;
        setEditingCell(null);
        saveCells([{ employee_id: empId, date: dateStr, transactions: payload }], { successMessage: `${cellLabel(draft.employee, draft.date)}: บันทึกแล้ว` })
            .then(ok => { if (!ok && mountedRef.current) setEditingCell(prev => prev || draft); });
    };

    // --- Copy ------------------------------------------------------------------------------
    const copyRowsFor = (empId, fromStr, toStr) => copyRows(txIndex.get(cellKey(empId, fromStr)) || EMPTY, {
        skipOff: approvedLeaveKeys.has(cellKey(empId, fromStr)),
        toStr,
        empId,
        shiftMap
    });

    const copyDayFrom = async (i) => {
        if (i === 0 || !weekReady) return;
        const fromStr = dateStrs[i - 1];
        const toStr = dateStrs[i];
        const candidates = visibleEmployees
            .filter(e => !isSuspended(e))
            .map(e => ({ e, rows: copyRowsFor(e.id, fromStr, toStr) }))
            .filter(x => x.rows.length > 0);
        const plans = candidates.filter(x => (txIndex.get(cellKey(x.e.id, toStr)) || EMPTY).length === 0);
        const skipped = candidates.length - plans.length;
        if (plans.length === 0) {
            showToast(skipped > 0 ? `วัน${DAYS_TITLE[i]}มีกะครบแล้ว ไม่ได้คัดลอก` : `วัน${DAYS_TITLE[i - 1]}ยังไม่มีกะให้คัดลอก`, 'info');
            return;
        }
        if (!confirm(`คัดลอกกะวัน${DAYS_TITLE[i - 1]} ไปวัน${DAYS_TITLE[i]} ให้ ${plans.length} คน?${skipped > 0 ? `\n(ข้าม ${skipped} คนที่มีกะวัน${DAYS_TITLE[i]}อยู่แล้ว)` : ''}`)) return;
        setBusy('copyDay');
        try {
            await saveCells(
                plans.map(x => ({ employee_id: x.e.id, date: toStr, transactions: x.rows })),
                { successMessage: `คัดลอกกะวัน${DAYS_TITLE[i - 1]} ไปวัน${DAYS_TITLE[i]} แล้ว ${plans.length} คน` }
            );
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const copyLastWeek = async () => {
        if (!weekReady) return;
        if (!confirm('คัดลอกตารางจากสัปดาห์ก่อนมาใส่สัปดาห์นี้?\n• วันที่สัปดาห์ก่อนมีกะ จะแทนที่กะของวันเดียวกันในสัปดาห์นี้\n• ช่องที่มีใบลาอนุมัติแล้วในสัปดาห์นี้จะไม่ถูกเขียนทับ\n• วันหยุดที่มาจากใบลาของสัปดาห์ก่อนจะไม่ถูกคัดลอก')) return;
        const key = weekKeyRef.current;
        const lastStart = format(subWeeks(weekStart, 1), 'yyyy-MM-dd');
        const lastEnd = format(subWeeks(weekEnd, 1), 'yyyy-MM-dd');
        setBusy('copyWeek');
        try {
            const [rowsRes, leaveRes] = await Promise.all([
                supabase.from('roster_transactions').select('*').gte('date', lastStart).lte('date', lastEnd),
                supabase.from('leave_requests').select('employee_id, leave_date').eq('status', 'approved').gte('leave_date', lastStart).lte('leave_date', lastEnd)
            ]);
            if (rowsRes.error) throw rowsRes.error;
            if (leaveRes.error) throw leaveRes.error;
            if (!mountedRef.current || weekKeyRef.current !== key) return;

            const lastLeaveKeys = new Set((leaveRes.data || []).map(l => cellKey(l.employee_id, l.leave_date)));
            const byCell = groupByKey(rowsRes.data || [], t => cellKey(t.employee_id, t.date));
            const cells = [];
            let skippedLeave = 0;
            byCell.forEach((rows, k) => {
                const { employee_id, date } = rows[0];
                const toStr = format(addWeeks(parseISO(date), 1), 'yyyy-MM-dd');
                if (approvedLeaveKeys.has(cellKey(employee_id, toStr))) { skippedLeave++; return; }
                const copied = copyRows(rows, { skipOff: lastLeaveKeys.has(k), toStr, empId: employee_id, shiftMap });
                if (copied.length > 0) cells.push({ employee_id, date: toStr, transactions: copied });
            });
            if (cells.length === 0) {
                showToast(skippedLeave > 0 ? 'ทุกช่องที่จะคัดลอกมีใบลาอนุมัติแล้ว ไม่ได้คัดลอก' : 'ไม่พบตารางของสัปดาห์ก่อน', 'info');
                return;
            }
            await saveCells(cells, {
                successMessage: `คัดลอกจากสัปดาห์ก่อนแล้ว ${cells.length} ช่อง${skippedLeave > 0 ? ` · ข้าม ${skippedLeave} ช่องที่มีใบลาอนุมัติ` : ''}`
            });
        } catch (e) {
            showToast('คัดลอกสัปดาห์ก่อนไม่สำเร็จ: ' + (e.message || e), 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    // --- Week-level actions ----------------------------------------------------------------
    const broadcastWeek = async () => {
        if (!confirm(`ส่งตารางสัปดาห์ ${weekLabelOf(weekStart, weekEnd)} เข้ากลุ่ม LINE?\nตารางในระบบมีผลกับพนักงานอยู่แล้ว ปุ่มนี้แค่ส่งแจ้งในกลุ่ม`)) return;
        setBusy('broadcast');
        try {
            const res = await adminFetch('/api/roster/bulk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'BROADCAST', startDate: weekKey, endDate: weekEndKey })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'ส่งเข้า LINE ไม่สำเร็จ');
            showToast('ส่งตารางสัปดาห์นี้เข้ากลุ่ม LINE แล้ว', 'success');
        } catch (e) {
            showToast(e.message || 'ส่งเข้า LINE ไม่สำเร็จ', 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const handleExecuteAutoGenerate = async () => {
        setIsAutoGenerating(true);
        try {
            const res = await adminFetch('/api/roster/auto-generate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'GENERATE',
                    startDate: weekKey,
                    endDate: weekEndKey,
                    overwrite: autoGenForm.overwrite,
                    applyLeaves: autoGenForm.applyLeaves,
                    syncTemplate: autoGenForm.syncTemplate
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.message || 'จัดตารางอัตโนมัติไม่สำเร็จ');

            setShowAutoGenModal(false);
            const skipped = Number(data.skipped) || 0;
            showToast(`จัดตารางอัตโนมัติแล้ว ${data.totalSlots} กะ (นำเข้าใบลา ${data.leavesApplied?.length || 0} รายการ)${skipped > 0 ? ` · ข้าม ${skipped} แถวที่ข้อมูลไม่ครบ` : ''}`, 'success');
            refreshWeekSilently();
            if (autoGenForm.syncTemplate) loadStatic();
        } catch (e) {
            showToast('เกิดข้อผิดพลาด: ' + e.message, 'error');
        } finally {
            if (mountedRef.current) setIsAutoGenerating(false);
        }
    };

    const handleViewLearnedHabits = async () => {
        try {
            const res = await adminFetch('/api/roster/auto-generate?action=LEARN');
            const data = await res.json();
            if (data.success) {
                setLearnedHabitsModal(data);
            } else {
                throw new Error(data.message || 'Failed to fetch learned habits');
            }
        } catch (e) {
            showToast('ไม่สามารถดึงข้อมูลแบบแผนได้: ' + e.message, 'error');
        }
    };

    // --- Clear the shown week -------------------------------------------------------------
    // Runs with the admin's own Supabase session (RLS: authenticated may modify
    // roster_transactions) because it needs the exact delete count for undo;
    // /api/roster/bulk also requires that admin session.
    const clearTargets = (keepLeaves) => tx.filter(t => !t._pending && !(keepLeaves && t.is_off && approvedLeaveKeys.has(cellKey(t.employee_id, t.date))));

    const clearWeek = async () => {
        const keep = clearModal?.keepLeaves !== false;
        const targets = clearTargets(keep);
        if (targets.length === 0) { setClearModal(null); return; }
        setBusy('clear');
        try {
            const ids = targets.map(t => t.id);
            const { error, count } = await supabase
                .from('roster_transactions')
                .delete({ count: 'exact' })
                .in('id', ids);
            if (error) throw error;
            if (!count) throw new Error('ลบไม่ได้ กรุณาล็อกอินแอดมินใหม่');
            const idSet = new Set(ids);
            setTransactions(prev => prev.filter(t => !idSet.has(t.id)));
            setUndoSnapshot({ rows: targets, label: weekLabelOf(weekStart, weekEnd) });
            setClearModal(null);
            showToast(`ล้างตารางแล้ว ${count} กะ`, 'success');
        } catch (e) {
            showToast('ล้างตารางไม่สำเร็จ: ' + (e.message || e), 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const undoClear = async () => {
        if (!undoSnapshot) return;
        setBusy('undo');
        try {
            const rows = undoSnapshot.rows.map(r => {
                const rest = { ...r };
                delete rest.id;
                delete rest.created_at;
                return rest;
            });
            const { error } = await supabase
                .from('roster_transactions')
                .upsert(rows, { onConflict: 'employee_id,date,slot_type' });
            if (error) throw error;
            setUndoSnapshot(null);
            refreshWeekSilently(['roster_transactions']);
            showToast(`กู้คืนตารางแล้ว ${rows.length} กะ`, 'success');
        } catch (e) {
            showToast('กู้คืนไม่สำเร็จ: ' + (e.message || e), 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    // --- Employee status modal --------------------------------------------------------------
    const openAdjustingEmpModal = (emp) => {
        setAdjustingEmpModal({
            emp,
            employment_status: emp.employment_status || 'Fulltime',
            is_active: emp.is_active !== false,
            createLeave: false,
            leave_type: emp.employment_status === 'Suspended' ? 'suspension' : 'vacation',
            startDate: weekKey,
            endDate: weekEndKey,
            replacement_employee_id: '',
            reason: '',
            autoSyncRoster: true
        });
    };

    const handleSaveAdjustingEmp = async () => {
        if (!adjustingEmpModal) return;
        setBusy('employee');
        const { emp, employment_status, is_active, createLeave, leave_type, startDate, endDate, replacement_employee_id, reason, autoSyncRoster } = adjustingEmpModal;

        try {
            // 1. Update employee status in DB
            const { error: empErr } = await supabase
                .from('employees')
                .update({ employment_status, is_active })
                .eq('id', emp.id);

            if (empErr) {
                console.warn("Update employment_status constraint note:", empErr.message);
                // Fallback: update is_active at least
                await supabase.from('employees').update({ is_active }).eq('id', emp.id);
            }

            let rosterNote = '';
            // 2. If createLeave is checked, batch create leave requests and sync roster
            if (createLeave) {
                if (!startDate || !endDate) {
                    throw new Error("กรุณาระบุช่วงวันที่ลา/พักงานให้ครบถ้วน");
                }
                const dateList = [];
                let current = parseISO(startDate);
                const last = parseISO(endDate);
                while (current <= last) {
                    dateList.push(format(current, 'yyyy-MM-dd'));
                    current = addDays(current, 1);
                }

                if (dateList.length > 0) {
                    const mappedType = leave_type === 'suspension' ? 'business' : leave_type;
                    const mappedReason = leave_type === 'suspension'
                        ? `[พักงาน] ${reason || 'พักงานชั่วคราว'}`
                        : (reason || (leave_type === 'vacation' ? 'พักร้อน' : 'ลางาน'));
                    const repId = replacement_employee_id ? parseInt(replacement_employee_id, 10) : null;

                    const { data: existingLeaves } = await supabase
                        .from('leave_requests')
                        .select('id, leave_date')
                        .eq('employee_id', emp.id)
                        .in('leave_date', dateList);
                    const existingLeaveMap = new Map((existingLeaves || []).map(l => [l.leave_date, l.id]));

                    const leavePayloads = dateList.map(dStr => {
                        const payload = {
                            employee_id: emp.id,
                            leave_date: dStr,
                            leave_type: mappedType,
                            reason: mappedReason,
                            replacement_employee_id: repId,
                            status: 'approved'
                        };
                        if (existingLeaveMap.has(dStr)) payload.id = existingLeaveMap.get(dStr);
                        return payload;
                    });

                    const { error: leaveErr } = await supabase.from('leave_requests').upsert(leavePayloads);
                    if (leaveErr) throw leaveErr;

                    // Roster (utils/leaveRoster): the employee is off on every day; the
                    // replacement takes the employee's working slots of that day.
                    if (autoSyncRoster) {
                        const rowsByDate = await rosterRowsByDate(emp.id, dateList);
                        const cells = [];
                        let noSlot = 0;
                        dateList.forEach(dStr => {
                            const r = leaveCellsFor({ employee_id: emp.id, replacement_employee_id: repId, leave_date: dStr }, rowsByDate.get(dStr));
                            cells.push(...r.cells);
                            if (repId && !r.replacementCovered) noSlot++;
                        });
                        const ok = await saveCells(cells);
                        if (!ok) throw new Error('บันทึกวันลาแล้ว แต่ปรับตารางเวรไม่สำเร็จ');
                        if (noSlot > 0) rosterNote = ` · คนแทนยังไม่ได้ลงกะ ${noSlot} วัน (คนลาไม่มีกะวันนั้น ลงกะคนแทนเอง)`;
                    }
                }
            }

            showToast(`อัปเดตข้อมูลและสถานะของ ${emp.nickname || emp.name} แล้ว${rosterNote}`, 'success');
            setAdjustingEmpModal(null);
            loadStatic();
            refreshWeekSilently(['leave_requests']);
        } catch (e) {
            console.error(e);
            showToast("เกิดข้อผิดพลาดในการบันทึก: " + e.message, 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    // --- Leave handlers (roster rule: utils/leaveRoster.buildLeaveCells) ---------------------
    const handleApproveAndSyncLeave = async (req) => {
        setBusy('leave');
        try {
            // Read the leaver's slots BEFORE anything is written
            const rowsByDate = await rosterRowsByDate(req.employee_id, [req.leave_date]);
            const { error } = await supabase.from('leave_requests').update({ status: 'approved' }).eq('id', req.id);
            if (error) throw error;
            const { cells, replacementCovered } = leaveCellsFor(req, rowsByDate.get(req.leave_date));
            const missingReplacement = !!req.replacement_employee_id && !replacementCovered;
            const ok = await saveCells(cells);
            if (ok) {
                showToast(`อนุมัติและปรับตารางแล้ว${missingReplacement ? ' · คนแทนยังไม่ได้ลงกะ (คนลาไม่มีกะวันนั้น ลงกะคนแทนเอง)' : ''}`, 'success');
            }
            refreshWeekSilently(['leave_requests']);
            return true;
        } catch (e) {
            showToast("เกิดข้อผิดพลาด: " + e.message, 'error');
            return false;
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const handleRejectLeave = async (req) => {
        if (!confirm("ไม่อนุมัติใบลานี้ใช่หรือไม่?")) return false;
        setBusy('leave');
        try {
            const { error } = await supabase.from('leave_requests').update({ status: 'rejected' }).eq('id', req.id);
            if (error) throw error;
            showToast("ไม่อนุมัติใบลาแล้ว", 'success');
            refreshWeekSilently(['leave_requests']);
            return true;
        } catch (e) {
            showToast("เกิดข้อผิดพลาด: " + e.message, 'error');
            return false;
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const handleResetLeaveStatus = async (req) => {
        if (!confirm("ต้องการยกเลิกการตัดสินใจ และเปลี่ยนสถานะกลับเป็นรออนุมัติใช่หรือไม่? (การตั้งค่าในตารางเวรจะไม่ถูกลบโดยอัตโนมัติ บอสสามารถปรับแก้เองเพิ่มเติมได้)")) return false;
        setBusy('leave');
        try {
            const { error } = await supabase.from('leave_requests').update({ status: 'pending' }).eq('id', req.id);
            if (error) throw error;
            showToast("เปลี่ยนสถานะคำขอลาหยุดกลับเป็นรออนุมัติเรียบร้อยแล้ว", "success");
            refreshWeekSilently(['leave_requests']);
            return true;
        } catch (e) {
            showToast("เกิดข้อผิดพลาด: " + e.message, "error");
            return false;
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const deleteLeaveRosterRows = async (req) => {
        const datesToDelete = [req.leave_date];
        const ids = [req.employee_id, ...(req.replacement_employee_id ? [req.replacement_employee_id] : [])];
        for (const empId of ids) {
            await supabase.from('roster_transactions').delete().eq('employee_id', empId).in('date', datesToDelete);
        }
    };

    const handleDeleteLeaveRequest = async (req) => {
        if (!confirm(`คุณต้องการลบใบลาของคุณ ${req.employees?.nickname || req.employees?.name || 'พนักงาน'} วันที่ ${req.leave_date} ใช่หรือไม่?`)) return false;
        setBusy('leave');
        try {
            const { error: delErr } = await supabase.from('leave_requests').delete().in('id', [req.id]);
            if (delErr) throw delErr;
            await deleteLeaveRosterRows(req);
            showToast("ลบข้อมูลใบลาและเคลียร์ตาราง Roster เรียบร้อยแล้ว!", "success");
            setSelectedLeaveIds(prev => prev.filter(id => id !== req.id));
            refreshWeekSilently(['roster_transactions', 'leave_requests']);
            return true;
        } catch (e) {
            showToast("เกิดข้อผิดพลาดในการลบใบลา: " + e.message, "error");
            return false;
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const handleDeleteMultipleLeaves = async () => {
        const count = selectedLeaveIds.length;
        if (count === 0) return;
        if (!confirm(`คุณต้องการลบใบลาที่เลือกทั้งหมด ${count} รายการใช่หรือไม่?`)) return;
        setBusy('leave');
        try {
            const { data: rows, error: fetchErr } = await supabase
                .from('leave_requests')
                .select('id, employee_id, leave_date, replacement_employee_id')
                .in('id', selectedLeaveIds);
            if (fetchErr) throw fetchErr;
            if (!rows || rows.length === 0) return;

            const idsToDelete = rows.map(l => l.id);
            const { error: delErr } = await supabase.from('leave_requests').delete().in('id', idsToDelete);
            if (delErr) throw delErr;
            for (const req of rows) await deleteLeaveRosterRows(req);

            showToast(`ลบใบลาสำเร็จ ${idsToDelete.length} รายการ และเคลียร์ตาราง Roster เรียบร้อยแล้ว!`, "success");
            setSelectedLeaveIds([]);
            refreshWeekSilently(['roster_transactions', 'leave_requests']);
        } catch (e) {
            showToast("เกิดข้อผิดพลาดในการลบใบลา: " + e.message, "error");
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const syncAllApprovedLeaves = async () => {
        const approved = leaves.filter(l => l.status === 'approved');
        if (approved.length === 0) {
            showToast("ไม่มีใบลาที่อนุมัติแล้วในสัปดาห์นี้ให้ซิงค์", "info");
            return;
        }
        setBusy('leave');
        try {
            const cells = [];
            let missing = 0;
            for (const req of approved) {
                const rowsByDate = await rosterRowsByDate(req.employee_id, [req.leave_date]);
                const r = leaveCellsFor(req, rowsByDate.get(req.leave_date));
                cells.push(...r.cells);
                // Synced before (the replacement already has rows that day): nothing is missing
                const repHasRows = !!req.replacement_employee_id &&
                    (txIndex.get(cellKey(req.replacement_employee_id, req.leave_date)) || EMPTY).length > 0;
                if (req.replacement_employee_id && !r.replacementCovered && !repHasRows) missing++;
            }
            await saveCells(cells, {
                successMessage: `ซิงค์ใบลาอนุมัติ ${approved.length} รายการเข้าตารางเวรแล้ว${missing > 0 ? ` · คนแทนยังไม่ได้ลงกะ ${missing} วัน (คนลาไม่มีกะวันนั้น ลงกะคนแทนเอง)` : ''}`
            });
        } catch (e) {
            showToast("เกิดข้อผิดพลาด: " + (e.message || e), 'error');
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    const startEditLeave = (req) => {
        setEditingLeaveId(req.id);
        setLeaveForm({
            leave_type: req.leave_type,
            reason: req.reason || '',
            replacement_employee_id: req.replacement_employee_id || '',
            startDate: req.leave_date,
            endDate: req.leave_date
        });
    };

    const saveLeaveEdit = async (id) => {
        if (!leaveForm.startDate || !leaveForm.endDate) return showToast("กรุณาระบุวันที่เริ่มและสิ้นสุด", "error");
        setBusy('leave');
        try {
            const req = leaves.find(l => l.id === id);
            if (!req) throw new Error("ไม่พบข้อมูลคำขอลา");

            const dateList = [];
            let current = parseISO(leaveForm.startDate);
            const last = parseISO(leaveForm.endDate);
            while (current <= last) {
                dateList.push(format(current, 'yyyy-MM-dd'));
                current = addDays(current, 1);
            }
            if (dateList.length === 0) throw new Error("ช่วงวันที่ระบุไม่ถูกต้อง");

            const repId = leaveForm.replacement_employee_id ? parseInt(leaveForm.replacement_employee_id, 10) : null;
            const { error: updateError } = await supabase
                .from('leave_requests')
                .update({ leave_date: dateList[0], leave_type: leaveForm.leave_type, reason: leaveForm.reason, replacement_employee_id: repId })
                .eq('id', id);
            if (updateError) throw updateError;

            for (const date of dateList.slice(1)) {
                const { data: existing } = await supabase
                    .from('leave_requests')
                    .select('id')
                    .eq('employee_id', req.employee_id)
                    .eq('leave_date', date)
                    .maybeSingle();
                const payload = {
                    employee_id: req.employee_id,
                    leave_date: date,
                    leave_type: leaveForm.leave_type,
                    reason: leaveForm.reason,
                    replacement_employee_id: repId,
                    status: req.status // Preserve original status
                };
                if (existing) await supabase.from('leave_requests').update(payload).eq('id', existing.id);
                else await supabase.from('leave_requests').insert(payload);
            }

            showToast("อัปเดตช่วงวันลาเรียบร้อยแล้ว", "success");
            setEditingLeaveId(null);
            refreshWeekSilently(['leave_requests']);
        } catch (e) {
            showToast("เกิดข้อผิดพลาด: " + e.message, "error");
        } finally {
            if (mountedRef.current) setBusy(null);
        }
    };

    // Cell-modal leave buttons close the modal once the action went through.
    const fromModal = (fn) => async (l) => { if (await fn(l)) setEditingCell(null); };

    // A time change may also have moved roster rows from tomorrow on: reload those too.
    const onShiftCatalogChanged = useCallback(() => {
        loadStatic();
        refreshWeekSilently(['roster_transactions']);
    }, [loadStatic, refreshWeekSilently]);

    const weekLabel = weekLabelOf(weekStart, weekEnd);
    const toolBtn = 'min-h-12 px-3 flex items-center justify-center text-center whitespace-nowrap text-base font-semibold bg-cream text-charcoal hover:bg-paper-2 active:bg-paper-3 transition-colors duration-150 disabled:opacity-50';
    const anyPending = pendingWrites > 0;
    const hasPendingRows = tx.some(t => t._pending);

    // --- Quick pick props (derived from the grid model) --------------------------------------
    let quickPickProps = null;
    if (quickPick) {
        const { emp, date, dateStr } = quickPick;
        const cell = grid.get(cellKey(emp.id, dateStr)) || EMPTY_CELL;
        const current = cell.slots.length === 1 ? cell.slots[0] : null;
        const slotType = current ? current.slotType : 'MAIN';
        const att = cell.att;
        const actualStart = att?.checkIn ? format(att.checkIn, 'HH:mm') : '';
        const actualEnd = att?.checkOut ? format(att.checkOut, 'HH:mm') : '';
        const actual = actualStart && actualEnd && actualStart !== actualEnd &&
            (!current || current.isOff || current.start !== actualStart || current.end !== actualEnd)
            ? { start: actualStart, end: actualEnd } : null;
        const prevDate = addDays(date, -1);
        const prevStr = format(prevDate, 'yyyy-MM-dd');
        const copyable = copyRowsFor(emp.id, prevStr, dateStr);
        const prevLabel = `เหมือนวัน${dayTitleOf(prevDate)}`;
        const copy = copyable.length > 0
            ? { label: prevLabel, summary: copyable.map(c => slotText(resolveSlot(c, shiftMap))).join(' + ') }
            : null;

        quickPickProps = {
            emp, date, top: quickPick.top, left: quickPick.left,
            current,
            hasRows: cell.rows.length > 0,
            leaves: cell.leaves.filter(l => l.status !== 'rejected'),
            actual,
            copy,
            shifts: pickableShifts,
            disabled: !weekReady,
            onClose: closeQuickPick,
            onPickShift: (shift) => {
                const row = { slot_type: slotType, shift_id: shift.id, custom_start_time: hhmm(shift.start_time), custom_end_time: hhmm(shift.end_time), is_off: false };
                saveOneSlot(emp, date, row, slotText(resolveSlot(row, shiftMap)));
            },
            onOff: () => saveOneSlot(emp, date, { slot_type: slotType, shift_id: null, custom_start_time: null, custom_end_time: null, is_off: true }, 'หยุด'),
            onClear: () => saveOneSlot(emp, date, null, 'ลบกะแล้ว (ช่องว่าง)'),
            onActual: () => {
                if (!actual) return;
                const keepShift = current && !current.isOff && current.shiftId ? current.shiftId : null;
                const row = { slot_type: slotType, shift_id: keepShift, custom_start_time: actual.start, custom_end_time: actual.end, is_off: false };
                saveOneSlot(emp, date, row, `ตามเวลาที่มาจริง ${actual.start}–${actual.end}`);
            },
            onCopy: () => {
                closeQuickPick();
                saveCells([{ employee_id: emp.id, date: dateStr, transactions: copyable }], { successMessage: `${cellLabel(emp, date)}: ${prevLabel}` });
            },
            onDetails: () => { closeQuickPick(false); openCellModal(emp, date, cell); }
        };
    }

    const editingLeaves = editingCell
        ? (grid.get(cellKey(editingCell.employee.id, format(editingCell.date, 'yyyy-MM-dd'))) || EMPTY_CELL).leaves
        : EMPTY;

    return (
        <div className="brand-v2 min-h-screen relative">
            {/* Toast */}
            {toast && (
                <div role="status" className={`fixed top-4 right-4 z-[80] max-w-sm flex items-start gap-3 px-4 py-3 border text-base ${
                    toast.type === 'error' ? 'bg-error text-cream border-error'
                        : toast.type === 'info' ? 'bg-cream text-charcoal border-charcoal'
                            : 'bg-charcoal text-cream border-charcoal'
                }`}>
                    <span className="flex-1">{toast.message}</span>
                    <button type="button" onClick={() => setToast(null)} className="text-sm font-semibold underline underline-offset-4 shrink-0">
                        ปิด
                    </button>
                </div>
            )}

            {/* Header: plum bar */}
            <header className="w-full bg-plum text-cream border-b border-plum-3">
                <div className="max-w-7xl mx-auto px-4 sm:px-6 flex items-stretch">
                    <a href="/admin" className="min-h-14 pr-4 flex items-center text-base text-on-plum-2 hover:text-cream transition-colors duration-150 border-r border-plum-3">
                        ← แดชบอร์ด
                    </a>
                    <div className="flex-1 px-4 py-3 min-w-0">
                        <h1 className="font-head text-2xl">จัดตารางงาน</h1>
                        <p className="text-sm text-on-plum-2">กะยืดหยุ่น ข้ามวัน และกะแยก</p>
                    </div>
                    <div className="hidden sm:flex items-center pl-4 border-l border-plum-3">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/logo-inbaan-wordmark-cream-96.png" alt="ในบ้าน" width={73} height={40} className="h-10 w-auto" />
                    </div>
                </div>
            </header>

            <main className="max-w-7xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4">

                {/* Week navigator */}
                <section className="border border-charcoal bg-cream grid grid-cols-[auto_1fr_auto] items-stretch">
                    <button type="button" onClick={() => setWeekKey(k => mondayKey(subWeeks(parseISO(k), 1)))} className="min-h-14 px-4 text-base font-semibold text-charcoal hover:bg-paper-2 border-r border-rule transition-colors duration-150">
                        <span className="sm:hidden">ก่อน</span><span className="hidden sm:inline">สัปดาห์ก่อน</span>
                    </button>
                    <div className="px-4 py-2 text-center">
                        <h2 className="text-xl font-semibold text-charcoal">{weekLabel}</h2>
                        <p className="text-sm text-neutral">
                            สัปดาห์ที่ <span className="font-num">{format(weekStart, 'w')}</span>
                            {(weekLoading || anyPending) && <span className="ml-2 text-plum">{weekLoading ? 'กำลังโหลด…' : 'กำลังบันทึก…'}</span>}
                        </p>
                    </div>
                    <button type="button" onClick={() => setWeekKey(k => mondayKey(addWeeks(parseISO(k), 1)))} className="min-h-14 px-4 text-base font-semibold text-charcoal hover:bg-paper-2 border-l border-rule transition-colors duration-150">
                        <span className="sm:hidden">ถัดไป</span><span className="hidden sm:inline">สัปดาห์ถัดไป</span>
                    </button>
                </section>

                {/* Toolbar: secondary actions as one bordered row, one charcoal primary */}
                <section className="flex flex-col lg:flex-row gap-2">
                    <div className="flex-1 grid grid-cols-1 min-[360px]:grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-px bg-rule border border-rule">
                        <button type="button" onClick={() => setShowAutoGenModal(true)} disabled={!weekReady} className={toolBtn}>จัดตารางอัตโนมัติ</button>
                        <button type="button" onClick={copyLastWeek} disabled={!weekReady || !!busy} className={toolBtn}>
                            {busy === 'copyWeek' ? 'กำลังคัดลอก…' : 'คัดลอกสัปดาห์ก่อน'}
                        </button>
                        <button type="button" onClick={() => setShiftManagerOpen(true)} className={toolBtn}>จัดการกะ</button>
                        <a href={`/admin/roster/report?start=${weekKey}`} target="_blank" rel="noopener" className={toolBtn}>ส่งออก PDF</a>
                        <button
                            type="button"
                            onClick={() => setClearModal({ keepLeaves: true })}
                            disabled={tx.length === 0 || !weekReady || anyPending || hasPendingRows}
                            className={`${toolBtn} !text-error min-[360px]:col-span-2 lg:col-span-1`}
                        >
                            ล้างตารางสัปดาห์นี้
                        </button>
                    </div>
                    <button
                        type="button"
                        onClick={broadcastWeek}
                        disabled={busy === 'broadcast'}
                        className="min-h-12 px-6 whitespace-nowrap bg-charcoal hover:bg-charcoal-2 active:bg-charcoal-3 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50 lg:min-w-[220px]"
                    >
                        {busy === 'broadcast' ? 'กำลังส่ง…' : 'ส่งตารางเข้า LINE'}
                    </button>
                </section>

                {/* Undo after clearing */}
                {undoSnapshot && (
                    <section className="border border-charcoal bg-paper-2 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <p className="text-base text-charcoal">
                            ล้างตาราง {undoSnapshot.label} แล้ว <span className="font-num">{undoSnapshot.rows.length}</span> กะ
                        </p>
                        <div className="flex gap-2 shrink-0">
                            <button type="button" onClick={undoClear} disabled={!!busy} className="min-h-12 px-4 bg-plum hover:bg-plum-2 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50">
                                {busy === 'undo' ? 'กำลังกู้คืน…' : 'เลิกทำ'}
                            </button>
                            <button type="button" onClick={() => setUndoSnapshot(null)} className="min-h-12 px-4 border border-charcoal text-base text-charcoal hover:bg-cream transition-colors duration-150">
                                ปิด
                            </button>
                        </div>
                    </section>
                )}

                {/* Empty-week notice */}
                {weekReady && tx.length === 0 && (
                    <section className="border border-rule bg-cream px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div>
                            <p className="text-base font-semibold text-charcoal">สัปดาห์นี้ยังไม่มีตารางงาน</p>
                            <p className="text-sm text-neutral">ตอนนี้ระบบใช้ &ldquo;ตารางประจำ&rdquo; ของแต่ละคน (ช่องเส้นประ) · กด &ldquo;จัดตารางอัตโนมัติ&rdquo; เพื่อลงกะจริง พร้อมใส่วันลาที่อนุมัติแล้ว</p>
                        </div>
                        <button type="button" onClick={() => setShowAutoGenModal(true)} className="min-h-12 px-4 border border-charcoal text-base font-semibold text-charcoal hover:bg-paper-2 transition-colors duration-150 shrink-0">
                            จัดตารางอัตโนมัติ
                        </button>
                    </section>
                )}

                {/* Audit summary */}
                <section className="border border-rule bg-cream flex flex-col md:flex-row md:items-stretch">
                    <div className="grid grid-cols-3 flex-1 divide-x divide-rule">
                        {[
                            { label: 'ลืมลงเวลา', n: weeklyAuditStats.missedCount },
                            { label: 'มาทำวันหยุด', n: weeklyAuditStats.offDayCount },
                            { label: 'ขาดงาน', n: weeklyAuditStats.absentCount },
                        ].map((s) => (
                            <div key={s.label} className="px-4 py-3">
                                <p className="text-sm text-neutral">{s.label}</p>
                                <p className={`font-num text-2xl ${s.n > 0 ? 'text-plum' : 'text-charcoal'}`}>{s.n}</p>
                            </div>
                        ))}
                    </div>
                    <button
                        type="button"
                        onClick={() => setAuditExceptionsOnly(!auditExceptionsOnly)}
                        aria-pressed={auditExceptionsOnly}
                        className={`min-h-12 px-4 border-t md:border-t-0 md:border-l border-rule text-base font-semibold transition-colors duration-150 ${auditExceptionsOnly ? 'bg-plum text-cream' : 'text-charcoal hover:bg-paper-2'}`}
                    >
                        {auditExceptionsOnly ? 'แสดงเฉพาะที่ผิดปกติ' : 'ดูเฉพาะที่ผิดปกติ'}
                    </button>
                </section>

                <section className="border border-charcoal bg-cream">
                    {/* Filters + search */}
                    <div className="p-4 border-b border-rule flex flex-col md:flex-row md:items-end justify-between gap-3">
                        <div>
                            <p className="text-sm font-semibold text-neutral mb-1">กรองพนักงาน</p>
                            <div className="grid w-full sm:inline-grid sm:w-auto grid-cols-2 sm:grid-cols-4 gap-px bg-rule border border-rule">
                                {[
                                    { id: 'ALL', label: 'ทั้งหมด', n: visibleEmployees.length },
                                    { id: 'ACTIVE', label: 'ทำงานปกติ', n: activeCount },
                                    { id: 'SUSPENDED', label: 'พักงาน', n: suspendedCount },
                                    { id: 'VACATION', label: 'พักร้อน', n: vacationCount },
                                ].map((f) => (
                                    <button
                                        key={f.id}
                                        type="button"
                                        onClick={() => setStatusFilter(f.id)}
                                        aria-pressed={statusFilter === f.id}
                                        className={`min-h-12 px-3 whitespace-nowrap text-base transition-colors duration-150 ${statusFilter === f.id ? 'bg-charcoal text-cream font-semibold' : 'bg-cream text-charcoal hover:bg-paper-2 active:bg-paper-3'}`}
                                    >
                                        {f.label} <span className="font-num text-sm">{f.n}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className="md:w-72">
                            <label htmlFor="roster-search" className="block text-sm font-semibold text-neutral mb-1">ค้นหา</label>
                            <input
                                id="roster-search"
                                type="search"
                                value={searchQuery}
                                onChange={e => setSearchQuery(e.target.value)}
                                placeholder="ชื่อ หรือ ตำแหน่ง"
                                className="w-full min-h-12 px-4 text-base bg-cream border border-charcoal text-charcoal placeholder:text-neutral outline-none focus-visible:border-plum"
                            />
                        </div>
                    </div>

                    <p className="px-4 py-2 border-b border-rule text-sm text-neutral">
                        กดช่องเพื่อเลือกกะ · ช่องเส้นประ &ldquo;ตารางประจำ&rdquo; = ยังไม่ได้ลงกะวันนั้น ระบบ (เช็คอิน เงินเดือน) จะใช้ตารางประจำของพนักงานแทน
                    </p>

                    {/* Roster grid: stays mounted on refresh / week change */}
                    <div className="overflow-x-auto">
                        {firstLoad ? (
                            <p className="p-16 text-center text-base text-neutral">กำลังโหลดตารางงาน…</p>
                        ) : filteredEmployees.length === 0 ? (
                            <p className="p-16 text-center text-base text-neutral">ไม่พบพนักงานตามที่กรอง</p>
                        ) : (
                            <table aria-busy={weekLoading} className={`w-full text-left border-collapse transition-opacity duration-150 ${weekLoading ? 'opacity-60' : ''}`}>
                                <thead className="border-b border-charcoal">
                                    <tr>
                                        <th className="px-4 py-3 min-w-[168px] sticky left-0 bg-cream z-20 border-r border-charcoal text-sm font-semibold text-neutral align-bottom">
                                            พนักงาน
                                        </th>
                                        {dates.map((date, i) => {
                                            const isToday = dateStrs[i] === todayStr;
                                            return (
                                                <th key={dateStrs[i]} className={`px-3 py-3 text-center min-w-[136px] border-l border-rule align-bottom ${isToday ? 'bg-charcoal text-cream' : 'bg-cream'}`}>
                                                    <div className={`text-sm font-semibold ${isToday ? 'text-cream' : 'text-charcoal'}`}>{DAYS_TITLE[i]}</div>
                                                    <div className={`font-num text-base ${isToday ? 'text-cream' : 'text-charcoal'}`}>{format(date, 'dd/MM')}</div>
                                                    <div className={`text-xs ${isToday ? 'text-dark-muted' : 'text-neutral'}`}>เข้างาน <span className="font-num">{onDutyCounts[i] || 0}</span> คน</div>
                                                    {i > 0 && (
                                                        <button
                                                            type="button"
                                                            onClick={() => copyDayFrom(i)}
                                                            disabled={!!busy || !weekReady}
                                                            className={`mt-1 min-h-12 px-2 text-xs font-normal underline underline-offset-4 disabled:opacity-50 ${isToday ? 'text-cream' : 'text-plum'}`}
                                                            title={`คัดลอกกะทุกคนจากวัน${DAYS_TITLE[i - 1]} มาใส่ช่องที่ยังว่าง`}
                                                        >
                                                            เหมือนวัน{DAYS_TITLE[i - 1]}
                                                        </button>
                                                    )}
                                                </th>
                                            );
                                        })}
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredEmployees.map(emp => {
                                        const empSuspended = isSuspended(emp);
                                        const empVacation = hasVacation(emp);
                                        const empLeave = hasOtherLeave(emp);
                                        return (
                                            <tr key={emp.id} className="border-b border-rule">
                                                <td className="p-0 sticky left-0 bg-cream z-10 border-r border-charcoal align-top">
                                                    <button
                                                        type="button"
                                                        onClick={() => openAdjustingEmpModal(emp)}
                                                        className="group/emp w-full min-h-[76px] px-4 py-3 text-left hover:bg-paper-2 transition-colors duration-150 flex flex-col"
                                                        title="ปรับสถานะ / การลา"
                                                    >
                                                        <span className="text-base font-semibold text-charcoal">{emp.nickname || emp.name}</span>
                                                        <span className="text-sm text-neutral">{emp.position}</span>
                                                        {(empSuspended || empVacation || (empLeave && !empVacation)) && (
                                                            <span className="flex flex-wrap gap-1 mt-1">
                                                                {empSuspended && <span className="px-1.5 text-xs font-semibold bg-error text-cream">พักงาน</span>}
                                                                {empVacation && <span className="px-1.5 text-xs font-semibold bg-charcoal text-cream">พักร้อน</span>}
                                                                {empLeave && !empVacation && <span className="px-1.5 text-xs font-semibold border border-plum text-plum">มีวันลา</span>}
                                                            </span>
                                                        )}
                                                        <span className="text-xs text-plum mt-1 opacity-0 group-hover/emp:opacity-100 group-focus-visible/emp:opacity-100 transition-opacity duration-150">ปรับสถานะ / การลา</span>
                                                    </button>
                                                </td>
                                                {dates.map((date, i) => (
                                                    <RosterCell
                                                        key={dateStrs[i]}
                                                        emp={emp}
                                                        date={date}
                                                        dayTitle={DAYS_TITLE[i]}
                                                        cell={grid.get(cellKey(emp.id, dateStrs[i])) || EMPTY_CELL}
                                                        suspended={empSuspended}
                                                        onActivate={openCell}
                                                    />
                                                ))}
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>
                </section>

            {/* Section: Leave Requests of the Week */}
            <div className="bg-cream border border-charcoal p-5 space-y-4">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                    <div>
                        <h2 className="text-sm font-num font-semibold text-charcoal flex items-center gap-2">
                            ข้อมูลการลาหยุดสัปดาห์นี้ ({leaves.length} รายการ)
                        </h2>
                        <p className="text-xs font-num text-neutral">จัดการ อนุมัติ ปรับรายละเอียดการลา และซิงค์เข้าสู่ตารางเวรโดยตรง</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {selectedLeaveIds.length > 0 && (
                            <button
                                type="button"
                                onClick={handleDeleteMultipleLeaves}
                                disabled={!!busy}
                                className="flex items-center gap-2 px-3 py-1.5 bg-error/10 hover:bg-error/20 text-error border border-error/30 text-xs font-num font-semibold transition-colors duration-150 cursor-pointer disabled:opacity-50"
                            >
                                ลบใบลาที่เลือก ({selectedLeaveIds.length})
                            </button>
                        )}
                        {leaves.length > 0 && (
                            <label className="flex items-center gap-1.5 px-3 py-1.5 bg-cream hover:bg-cream border border-rule text-xs font-num font-semibold transition-colors duration-150 cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={leaves.length > 0 && selectedLeaveIds.length === leaves.length}
                                    onChange={(e) => setSelectedLeaveIds(e.target.checked ? leaves.map(r => r.id) : [])}
                                    className="w-3 h-3 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                />
                                เลือกทั้งหมด
                            </label>
                        )}
                        {leaves.some(l => l.status === 'approved') && (
                            <button
                                type="button"
                                onClick={syncAllApprovedLeaves}
                                disabled={!!busy}
                                className="flex items-center gap-2 px-3 py-1.5 bg-cream hover:bg-cream text-charcoal border border-charcoal text-xs font-num font-semibold transition-colors duration-150 cursor-pointer disabled:opacity-50"
                            >
                                ซิงค์ใบลาที่อนุมัติแล้วทั้งหมดเข้าตาราง
                            </button>
                        )}
                    </div>
                </div>

                {leaves.length === 0 ? (
                    <div className="text-center py-8 text-neutral text-xs font-num bg-cream border border-dashed border-rule">
                        ไม่มีคำขอลาหยุดในสัปดาห์นี้
                    </div>
                ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                        {leaves.map((req) => {
                            const isEditing = editingLeaveId === req.id;
                            return (
                                <div key={req.id} className="bg-cream border border-rule overflow-hidden flex flex-col transition-colors duration-150">
                                    {/* Card Header */}
                                    <div className="px-4 py-3 bg-cream border-b border-rule flex justify-between items-center">
                                        <div className="flex items-center gap-2.5">
                                            <input
                                                type="checkbox"
                                                aria-label={`เลือกใบลาของ ${req.employees?.nickname || req.employees?.name || 'พนักงาน'} วันที่ ${req.leave_date}`}
                                                checked={selectedLeaveIds.includes(req.id)}
                                                onChange={(e) => setSelectedLeaveIds(prev => (e.target.checked ? [...prev, req.id] : prev.filter(id => id !== req.id)))}
                                                className="w-3.5 h-3.5 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                            />
                                            <div>
                                                <div className="font-semibold text-charcoal">{req.employees?.nickname || req.employees?.name}</div>
                                                <div className="text-xs text-neutral font-num font-semibold">{req.employees?.position || 'พนักงาน'}</div>
                                            </div>
                                        </div>
                                        <Badge color={req.status === 'approved' ? 'emerald' : req.status === 'rejected' ? 'rose' : 'amber'}>
                                            {leaveStatusTh(req.status)}
                                        </Badge>
                                    </div>

                                    {/* Card Body */}
                                    <div className="p-4 flex-1 space-y-3 text-xs text-charcoal">
                                        {isEditing ? (
                                            <div className="space-y-3">
                                                <div className="grid grid-cols-2 gap-2">
                                                    <div>
                                                        <label htmlFor={`leave-${req.id}-start`} className="block text-xs font-num font-semibold text-neutral mb-1">วันที่เริ่มลา</label>
                                                        <input
                                                            id={`leave-${req.id}-start`}
                                                            type="date"
                                                            value={leaveForm.startDate}
                                                            onChange={e => setLeaveForm({
                                                                ...leaveForm,
                                                                startDate: e.target.value,
                                                                endDate: leaveForm.endDate < e.target.value ? e.target.value : leaveForm.endDate
                                                            })}
                                                            className="w-full border border-rule p-2 text-xs font-num text-charcoal bg-cream outline-none focus:border-charcoal"
                                                        />
                                                    </div>
                                                    <div>
                                                        <label htmlFor={`leave-${req.id}-end`} className="block text-xs font-num font-semibold text-neutral mb-1">วันสิ้นสุด</label>
                                                        <input
                                                            id={`leave-${req.id}-end`}
                                                            type="date"
                                                            value={leaveForm.endDate}
                                                            onChange={e => setLeaveForm({ ...leaveForm, endDate: e.target.value })}
                                                            className="w-full border border-rule p-2 text-xs font-num text-charcoal bg-cream outline-none focus:border-charcoal"
                                                            min={leaveForm.startDate}
                                                        />
                                                    </div>
                                                </div>
                                                <div>
                                                    <label htmlFor={`leave-${req.id}-type`} className="block text-xs font-num font-semibold text-neutral mb-1">ประเภท</label>
                                                    <select
                                                        id={`leave-${req.id}-type`}
                                                        value={leaveForm.leave_type}
                                                        onChange={e => setLeaveForm({ ...leaveForm, leave_type: e.target.value })}
                                                        className="w-full border border-rule p-2 text-xs font-num text-charcoal bg-cream outline-none focus:border-charcoal cursor-pointer"
                                                    >
                                                        <option value="sick">{leaveTypeTh('sick')}</option>
                                                        <option value="business">{leaveTypeTh('business')}</option>
                                                        <option value="vacation">{leaveTypeTh('vacation')}</option>
                                                    </select>
                                                </div>
                                                <div>
                                                    <label htmlFor={`leave-${req.id}-rep`} className="block text-xs font-num font-semibold text-neutral mb-1">คนแทน</label>
                                                    <select
                                                        id={`leave-${req.id}-rep`}
                                                        value={leaveForm.replacement_employee_id}
                                                        onChange={e => setLeaveForm({ ...leaveForm, replacement_employee_id: e.target.value })}
                                                        className="w-full border border-rule p-2 text-xs font-num text-charcoal bg-cream outline-none focus:border-charcoal cursor-pointer"
                                                    >
                                                        <option value="">-- เลือกผู้ปฏิบัติหน้าที่แทน --</option>
                                                        {employees.filter(e => e.id !== req.employee_id).map(emp => (
                                                            <option key={emp.id} value={emp.id}>
                                                                {emp.name} {emp.nickname ? `(${emp.nickname})` : ""} - {emp.position || "ทั่วไป"}
                                                            </option>
                                                        ))}
                                                    </select>
                                                </div>
                                                <div>
                                                    <label htmlFor={`leave-${req.id}-reason`} className="block text-xs font-num font-semibold text-neutral mb-1">เหตุผล</label>
                                                    <input
                                                        id={`leave-${req.id}-reason`}
                                                        type="text"
                                                        value={leaveForm.reason}
                                                        onChange={e => setLeaveForm({ ...leaveForm, reason: e.target.value })}
                                                        className="w-full border border-rule p-2 text-xs font-sans text-charcoal bg-cream outline-none focus:border-charcoal"
                                                        placeholder="ระบุเหตุผล"
                                                    />
                                                </div>
                                            </div>
                                        ) : (
                                            <div className="space-y-2">
                                                <div className="flex justify-between items-center">
                                                    <span className="text-xs font-num font-semibold text-neutral">วันที่ลา:</span>
                                                    <span className="font-num text-xs font-semibold text-charcoal">
                                                        {req.leave_date ? format(parseISO(req.leave_date), 'dd/MM/yyyy') : '-'}
                                                    </span>
                                                </div>
                                                <div className="flex justify-between items-center">
                                                    <span className="text-xs font-num font-semibold text-neutral">ประเภท:</span>
                                                    <span className="font-semibold text-charcoal text-xs">{leaveTypeTh(req.leave_type)}</span>
                                                </div>
                                                <div className="flex justify-between items-center">
                                                    <span className="text-xs font-num font-semibold text-neutral">ปฏิบัติงานแทนโดย:</span>
                                                    <span className="font-semibold text-charcoal text-xs">
                                                        {req.replacement_employee ? `${req.replacement_employee.name} (${req.replacement_employee.nickname || "-"})` : '-'}
                                                    </span>
                                                </div>
                                                <div className="pt-1 border-t border-rule mt-1">
                                                    <span className="text-xs font-num font-semibold text-neutral block mb-0.5">เหตุผลการลา:</span>
                                                    <span className="text-charcoal italic block text-xs">&ldquo;{req.reason || '-'}&rdquo;</span>
                                                </div>
                                                {req.status === 'approved' && (() => {
                                                    const reqRows = txIndex.get(cellKey(req.employee_id, req.leave_date)) || EMPTY;
                                                    const isRequesterOff = reqRows.some(t => t.is_off);
                                                    const isReplacementScheduled = req.replacement_employee_id
                                                        ? (txIndex.get(cellKey(req.replacement_employee_id, req.leave_date)) || EMPTY).some(t => !t.is_off)
                                                        : false;
                                                    return (
                                                        <div className="mt-2 p-2 bg-charcoal/5 border border-charcoal/20 flex flex-col gap-1 text-xs text-charcoal font-num font-semibold">
                                                            <span>พนักงานลาหยุด: {isRequesterOff ? 'ลงวันหยุดในตารางแล้ว' : 'ยังไม่ได้ลงวันหยุดในตาราง'}</span>
                                                            {req.replacement_employee_id && (
                                                                <span>พนักงานแทน: {isReplacementScheduled ? 'ลงตารางกะแทนแล้ว' : 'ยังไม่ได้ลงตารางกะแทน'}</span>
                                                            )}
                                                        </div>
                                                    );
                                                })()}
                                            </div>
                                        )}
                                    </div>

                                    {/* Card Footer Actions */}
                                    <div className="px-4 py-3 bg-cream border-t border-rule flex flex-wrap justify-end gap-2">
                                        {isEditing ? (
                                            <>
                                                <button
                                                    type="button"
                                                    onClick={() => setEditingLeaveId(null)}
                                                    className="px-3 py-1.5 bg-cream hover:bg-neutral/10 border border-rule text-charcoal font-num font-semibold text-xs transition-colors duration-150 cursor-pointer"
                                                >
                                                    ยกเลิก
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => saveLeaveEdit(req.id)}
                                                    disabled={!!busy}
                                                    className="px-3 py-1.5 bg-plum text-cream font-num font-semibold text-xs border border-charcoal hover:bg-plum-2 transition-colors duration-150 cursor-pointer disabled:opacity-50"
                                                >
                                                    บันทึก
                                                </button>
                                            </>
                                        ) : (
                                            <>
                                                <button
                                                    type="button"
                                                    onClick={() => startEditLeave(req)}
                                                    className="px-3 py-1.5 bg-cream hover:bg-neutral/10 border border-rule text-charcoal font-num font-semibold text-xs transition-colors duration-150 cursor-pointer"
                                                >
                                                    แก้ไขข้อมูล
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleDeleteLeaveRequest(req)}
                                                    disabled={!!busy}
                                                    className="px-3 py-1.5 bg-error/10 hover:bg-error/20 text-error border border-error/20 font-num font-semibold text-xs transition-colors duration-150 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                                    title="ลบคำขอลาหยุด"
                                                >
                                                    ลบใบลา
                                                </button>
                                                {req.status === 'pending' && (
                                                    <>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleApproveAndSyncLeave(req)}
                                                            disabled={!!busy}
                                                            className="px-3 py-1.5 bg-charcoal text-cream font-num font-semibold text-xs border border-charcoal hover:bg-charcoal/90 cursor-pointer transition-colors duration-150 disabled:opacity-50"
                                                        >
                                                            อนุมัติ + ปรับตาราง
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleRejectLeave(req)}
                                                            disabled={!!busy}
                                                            className="px-3 py-1.5 bg-error text-cream font-num font-semibold text-xs border border-charcoal hover:bg-error/90 transition-colors duration-150 cursor-pointer disabled:opacity-50"
                                                        >
                                                            ไม่อนุมัติ
                                                        </button>
                                                    </>
                                                )}
                                                {req.status === 'approved' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleResetLeaveStatus(req)}
                                                        disabled={!!busy}
                                                        className="px-3 py-1.5 bg-plum text-cream font-num font-semibold text-xs border border-charcoal hover:bg-plum/90 transition-colors duration-150 cursor-pointer disabled:opacity-50"
                                                    >
                                                        ยกเลิกการอนุมัติ
                                                    </button>
                                                )}
                                            </>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            </main>

            {/* Edit Cell Modal */}
            {editingCell && (
                <CellModal
                    cell={editingCell}
                    setCell={setEditingCell}
                    shifts={pickableShifts}
                    shiftMap={shiftMap}
                    leaves={editingLeaves}
                    busy={!!busy}
                    onSave={saveCell}
                    onClose={() => setEditingCell(null)}
                    onOpenManager={() => setShiftManagerOpen(true)}
                    onApproveLeave={fromModal(handleApproveAndSyncLeave)}
                    onRejectLeave={fromModal(handleRejectLeave)}
                    onResetLeave={fromModal(handleResetLeaveStatus)}
                    onDeleteLeave={fromModal(handleDeleteLeaveRequest)}
                />
            )}

            {/* Quick pick: popover from a cell with zero or one slot */}
            {quickPickProps && <QuickPick {...quickPickProps} />}

            {/* Shift catalog (shared) */}
            <ShiftCatalogManager open={shiftManagerOpen} onClose={() => setShiftManagerOpen(false)} onChanged={onShiftCatalogChanged} />

            {/* Clear-week confirmation */}
            {clearModal && (() => {
                const keep = clearModal.keepLeaves !== false;
                const targets = clearTargets(keep);
                const people = new Set(targets.map(t => t.employee_id)).size;
                const kept = tx.length - targets.length;
                return (
                    <div className="brand-v2 !bg-charcoal/50 fixed inset-0 flex items-center justify-center z-50 p-4" role="alertdialog" aria-modal="true" aria-labelledby="clear-week-title">
                        <div className="bg-cream border border-charcoal w-full max-w-md">
                            <div className="bg-error text-cream px-4 py-3">
                                <h3 id="clear-week-title" className="text-xl font-semibold">ล้างตารางสัปดาห์นี้?</h3>
                                <p className="text-sm">{weekLabel}</p>
                            </div>
                            <div className="p-4 flex flex-col gap-3">
                                <p className="text-base text-charcoal">
                                    จะลบ <span className="font-num font-semibold">{targets.length}</span> กะ ของ <span className="font-num font-semibold">{people}</span> คน
                                    {kept > 0 && <> · เก็บไว้ <span className="font-num">{kept}</span> รายการ</>}
                                </p>
                                <label className="flex items-start gap-3 min-h-12 cursor-pointer">
                                    <input
                                        type="checkbox"
                                        checked={keep}
                                        onChange={e => setClearModal({ keepLeaves: e.target.checked })}
                                        className="mt-1 w-5 h-5 accent-charcoal"
                                    />
                                    <span className="text-base text-charcoal">
                                        เก็บวันหยุดจากใบลาที่อนุมัติแล้วไว้
                                        <span className="block text-sm text-neutral">ไม่ต้องอนุมัติใบลาซ้ำหลังจัดตารางใหม่</span>
                                    </span>
                                </label>
                                <p className="border border-plum px-3 py-2 text-sm text-plum">
                                    การล้างมีผลกับพนักงานทันที วันที่ไม่มีกะจะใช้ตารางประจำของแต่ละคนแทน (ระบบไม่ส่งแจ้งเตือน LINE ตอนล้าง)
                                </p>
                                <p className="text-sm text-neutral">กด &ldquo;เลิกทำ&rdquo; ได้ทันทีหลังล้าง ตราบใดที่ยังไม่ปิดหรือรีเฟรชหน้านี้</p>
                            </div>
                            <div className="px-4 pb-4 grid grid-cols-2 gap-3">
                                <button type="button" onClick={() => setClearModal(null)} className="min-h-12 border border-charcoal text-base text-charcoal hover:bg-paper-2 transition-colors duration-150">
                                    ยกเลิก
                                </button>
                                <button type="button" onClick={clearWeek} disabled={!!busy || targets.length === 0} className="min-h-12 bg-error hover:opacity-90 text-cream text-base font-semibold transition-opacity duration-150 disabled:opacity-50">
                                    {busy === 'clear' ? 'กำลังล้าง…' : `ล้าง ${targets.length} กะ`}
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* Employee Status & Leave Adjuster Modal */}
            {adjustingEmpModal && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center bg-charcoal/50 p-4" role="dialog" aria-modal="true" aria-labelledby="emp-modal-title">
                    <div className="bg-cream border border-charcoal w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh]">
                        <div className="px-6 py-4 border-b border-rule bg-paper-2 flex justify-between items-center">
                            <div>
                                <h3 id="emp-modal-title" className="font-num font-semibold text-sm text-charcoal flex items-center gap-2">
                                    ปรับสถานะ & วันพักงาน/พักร้อน
                                </h3>
                                <p className="text-xs font-num text-neutral block mt-0.5">
                                    {adjustingEmpModal.emp.name} ({adjustingEmpModal.emp.nickname || 'ไม่มีชื่อเล่น'}) - {adjustingEmpModal.emp.position || 'พนักงาน'}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setAdjustingEmpModal(null)}
                                className="text-neutral hover:text-charcoal font-num min-h-11 px-3 text-sm font-semibold"
                            >ปิด</button>
                        </div>

                        <div className="p-6 space-y-5 overflow-y-auto custom-scrollbar bg-cream flex-1">
                            {/* Section 1: Main Status */}
                            <div className="bg-cream p-4 border border-rule space-y-4">
                                <h4 className="text-xs font-num font-semibold text-charcoal flex items-center gap-1.5">
                                    สถานะการทำงานของพนักงาน (Employment Status)
                                </h4>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                    <div>
                                        <label htmlFor="emp-status" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                            สถานะการจ้างงาน
                                        </label>
                                        <select
                                            id="emp-status"
                                            value={adjustingEmpModal.employment_status}
                                            onChange={e => setAdjustingEmpModal(prev => ({ ...prev, employment_status: e.target.value }))}
                                            className="w-full p-2 border border-rule bg-cream text-xs font-num text-charcoal outline-none focus:border-charcoal cursor-pointer"
                                        >
                                            <option value="Fulltime">Fulltime (ประจำ)</option>
                                            <option value="Probation">Probation (ทดลองงาน)</option>
                                            <option value="Contract">Contract (สัญญาจ้าง / Part-time)</option>
                                            <option value="Suspended">Suspended (พักงาน)</option>
                                            <option value="Vacation">Vacation (พักร้อน)</option>
                                            <option value="Resigned">Resigned (ลาออก)</option>
                                        </select>
                                    </div>
                                    <div>
                                        <p className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                            สถานะบัญชี (Account Active)
                                        </p>
                                        <label className="flex items-center gap-2 p-2 border border-rule bg-cream cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={adjustingEmpModal.is_active}
                                                onChange={e => setAdjustingEmpModal(prev => ({ ...prev, is_active: e.target.checked }))}
                                                className="w-4 h-4 border-charcoal bg-cream accent-charcoal focus:ring-0 cursor-pointer"
                                            />
                                            <span className={`text-xs font-num font-semibold ${adjustingEmpModal.is_active ? 'text-charcoal' : 'text-error'}`}>
                                                {adjustingEmpModal.is_active ? 'เปิดใช้งาน (Active)' : 'ระงับบัญชี (Inactive / พักงาน)'}
                                            </span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            {/* Section 2: Create Leave or Suspension Range */}
                            <div className="bg-cream p-4 border border-rule space-y-4">
                                <label className="flex items-center justify-between cursor-pointer select-none">
                                    <span className="text-xs font-num font-semibold text-charcoal flex items-center gap-1.5">
                                        บันทึกวันพักงาน / พักร้อน / วันลา เข้าสู่ระบบ
                                    </span>
                                    <input
                                        type="checkbox"
                                        checked={adjustingEmpModal.createLeave}
                                        onChange={e => setAdjustingEmpModal(prev => ({ ...prev, createLeave: e.target.checked }))}
                                        className="w-4 h-4 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                    />
                                </label>

                                {adjustingEmpModal.createLeave && (
                                    <div className="space-y-4 pt-2 border-t border-rule">
                                        <div>
                                            <label htmlFor="emp-leave-type" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                                ประเภทการพัก/ลา
                                            </label>
                                            <select
                                                id="emp-leave-type"
                                                value={adjustingEmpModal.leave_type}
                                                onChange={e => setAdjustingEmpModal(prev => ({ ...prev, leave_type: e.target.value }))}
                                                className="w-full p-2 border border-rule bg-cream text-xs font-num text-charcoal outline-none focus:border-charcoal cursor-pointer"
                                            >
                                                <option value="vacation">พักร้อน (Vacation)</option>
                                                <option value="suspension">พักงาน (Suspension)</option>
                                                <option value="sick">ลาป่วย (Sick Leave)</option>
                                                <option value="business">ลากิจ (Business Leave)</option>
                                            </select>
                                        </div>

                                        <div className="grid grid-cols-2 gap-3">
                                            <div>
                                                <label htmlFor="emp-leave-start" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                                    วันที่เริ่ม
                                                </label>
                                                <input
                                                    id="emp-leave-start"
                                                    type="date"
                                                    value={adjustingEmpModal.startDate}
                                                    onChange={e => setAdjustingEmpModal(prev => ({
                                                        ...prev,
                                                        startDate: e.target.value,
                                                        endDate: prev.endDate < e.target.value ? e.target.value : prev.endDate
                                                    }))}
                                                    className="w-full p-2 border border-rule bg-cream text-xs font-num text-charcoal outline-none focus:border-charcoal"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor="emp-leave-end" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                                    วันที่สิ้นสุด
                                                </label>
                                                <input
                                                    id="emp-leave-end"
                                                    type="date"
                                                    value={adjustingEmpModal.endDate}
                                                    min={adjustingEmpModal.startDate}
                                                    onChange={e => setAdjustingEmpModal(prev => ({ ...prev, endDate: e.target.value }))}
                                                    className="w-full p-2 border border-rule bg-cream text-xs font-num text-charcoal outline-none focus:border-charcoal"
                                                />
                                            </div>
                                        </div>

                                        <div>
                                            <label htmlFor="emp-leave-rep" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                                พนักงานปฏิบัติงานแทน (ไม่บังคับ)
                                            </label>
                                            <select
                                                id="emp-leave-rep"
                                                value={adjustingEmpModal.replacement_employee_id}
                                                onChange={e => setAdjustingEmpModal(prev => ({ ...prev, replacement_employee_id: e.target.value }))}
                                                className="w-full p-2 border border-rule bg-cream text-xs font-num text-charcoal outline-none focus:border-charcoal cursor-pointer"
                                            >
                                                <option value="">-- ไม่ระบุผู้แทน --</option>
                                                {employees.filter(e => e.id !== adjustingEmpModal.emp.id).map(emp => (
                                                    <option key={emp.id} value={emp.id}>
                                                        {emp.name} ({emp.nickname || '-'}) - {emp.position || 'ทั่วไป'}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>

                                        <div>
                                            <label htmlFor="emp-leave-reason" className="block text-xs font-num font-semibold text-neutral mb-1.5">
                                                เหตุผล / หมายเหตุ
                                            </label>
                                            <input
                                                id="emp-leave-reason"
                                                type="text"
                                                value={adjustingEmpModal.reason}
                                                onChange={e => setAdjustingEmpModal(prev => ({ ...prev, reason: e.target.value }))}
                                                placeholder="เช่น พักงานทางวินัย 3 วัน, ลาพักร้อนประจำปี..."
                                                className="w-full p-2 border border-rule bg-cream text-xs font-sans text-charcoal outline-none focus:border-charcoal"
                                            />
                                        </div>

                                        <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                                            <input
                                                type="checkbox"
                                                checked={adjustingEmpModal.autoSyncRoster}
                                                onChange={e => setAdjustingEmpModal(prev => ({ ...prev, autoSyncRoster: e.target.checked }))}
                                                className="w-3.5 h-3.5 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                            />
                                            <span className="text-xs font-num font-semibold text-charcoal">
                                                ลงวันหยุดในตารางเวรให้อัตโนมัติ (คนแทนได้กะประจำของวันนั้น)
                                            </span>
                                        </label>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className="px-6 py-4 border-t border-rule flex justify-end gap-3 bg-paper-2 shrink-0">
                            <button
                                type="button"
                                onClick={() => setAdjustingEmpModal(null)}
                                className="px-4 py-2 text-charcoal hover:bg-neutral/10 border border-rule font-num font-semibold text-xs transition-colors duration-150 cursor-pointer"
                            >
                                ยกเลิก
                            </button>
                            <button
                                type="button"
                                onClick={handleSaveAdjustingEmp}
                                disabled={!!busy}
                                className="px-5 py-2 bg-plum text-cream font-num font-semibold text-xs border border-charcoal hover:bg-plum-2 transition-colors duration-150 cursor-pointer flex items-center gap-2 disabled:opacity-50"
                            >
                                {busy === 'employee' ? 'กำลังบันทึก...' : 'บันทึกการเปลี่ยนแปลง'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Smart Auto-Generate Roster Modal */}
            {showAutoGenModal && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center bg-charcoal/50 p-4" role="dialog" aria-modal="true" aria-labelledby="autogen-title">
                    <div className="bg-cream border border-charcoal w-full max-w-lg overflow-hidden flex flex-col">
                        {/* Header */}
                        <div className="px-6 py-4 border-b border-rule flex justify-between items-center bg-paper-2">
                            <div>
                                <h3 id="autogen-title" className="font-num font-semibold text-sm text-charcoal flex items-center gap-2">
                                    จัดตารางงานอัตโนมัติ
                                </h3>
                                <p className="text-xs font-num text-neutral mt-0.5">
                                    สัปดาห์ {format(weekStart, 'dd/MM/yyyy')} ถึง {format(weekEnd, 'dd/MM/yyyy')}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowAutoGenModal(false)}
                                className="flex items-center justify-center border border-rule hover:border-charcoal bg-cream text-charcoal font-num transition-colors duration-150 cursor-pointer min-h-11 px-3 text-sm font-semibold"
                            >ปิด</button>
                        </div>

                        {/* Body */}
                        <div className="p-6 space-y-4 max-h-[70vh] overflow-y-auto font-sans text-xs text-charcoal custom-scrollbar">
                            <div className="bg-paper-2 border border-rule p-3.5 space-y-2 font-num text-xs">
                                <p className="font-semibold text-charcoal">ระบบจะเรียนรู้และจัดตารางให้อัตโนมัติ:</p>
                                <ul className="space-y-1.5 text-neutral list-disc list-inside">
                                    <li>วิเคราะห์เวลาเข้างานและวันหยุดประจำของพนักงานทั้ง {visibleEmployees.length} คน จากสถิติย้อนหลัง 8 สัปดาห์</li>
                                    <li>ดึงใบลาที่อนุมัติแล้ว ({leaves.filter(l => l.status === 'approved').length} รายการในสัปดาห์นี้) มาเป็นวันหยุดอัตโนมัติ</li>
                                    <li>หากในใบระบุคนแทน จะสลับกะให้พนักงานปฏิบัติหน้าที่แทนโดยตรง</li>
                                    <li>ตารางที่จัดมีผลกับพนักงานทันที ปรับรายช่องได้ตลอด แล้วกด &ldquo;ส่งตารางเข้า LINE&rdquo; เมื่อพร้อมแจ้งในกลุ่ม</li>
                                </ul>
                            </div>

                            <fieldset className="space-y-2.5 pt-1">
                                <legend className="block text-xs font-num font-semibold text-charcoal mb-2.5">
                                    ตัวเลือกการจัดตาราง:
                                </legend>

                                <label className="flex items-center gap-2.5 p-2.5 border border-rule bg-paper-2 cursor-pointer select-none">
                                    <input
                                        type="checkbox"
                                        checked={autoGenForm.overwrite}
                                        onChange={e => setAutoGenForm(prev => ({ ...prev, overwrite: e.target.checked }))}
                                        className="w-4 h-4 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                    />
                                    <div>
                                        <div className="font-num font-semibold text-xs text-charcoal">เขียนทับช่องที่มีกะอยู่แล้ว</div>
                                        <div className="text-xs font-num text-neutral">ถ้าไม่เลือก ระบบจะเติมเฉพาะช่องที่ยังว่าง</div>
                                    </div>
                                </label>

                                <label className="flex items-center gap-2.5 p-2.5 border border-rule bg-paper-2 cursor-pointer select-none">
                                    <input
                                        type="checkbox"
                                        checked={autoGenForm.applyLeaves}
                                        onChange={e => setAutoGenForm(prev => ({ ...prev, applyLeaves: e.target.checked }))}
                                        className="w-4 h-4 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                    />
                                    <div>
                                        <div className="font-num font-semibold text-xs text-charcoal">รวมใบลาที่อนุมัติแล้ว</div>
                                        <div className="text-xs font-num text-neutral">ลงเป็นวันหยุด และจัดกะให้คนแทนตามข้อมูลใบลา</div>
                                    </div>
                                </label>

                                <label className="flex items-center gap-2.5 p-2.5 border border-rule bg-paper-2 cursor-pointer select-none">
                                    <input
                                        type="checkbox"
                                        checked={autoGenForm.syncTemplate}
                                        onChange={e => setAutoGenForm(prev => ({ ...prev, syncTemplate: e.target.checked }))}
                                        className="w-4 h-4 border-charcoal bg-cream accent-plum focus:ring-0 cursor-pointer"
                                    />
                                    <div>
                                        <div className="font-num font-semibold text-xs text-charcoal">อัปเดตตารางประจำของพนักงานตามที่เรียนรู้</div>
                                        <div className="text-xs font-num text-neutral">ตารางประจำใช้กับวันที่ยังไม่ได้ลงกะ (ช่องเส้นประ)</div>
                                    </div>
                                </label>
                            </fieldset>
                        </div>

                        {/* Footer */}
                        <div className="px-6 py-4 border-t border-rule flex flex-wrap justify-between items-center gap-2 bg-paper-2 shrink-0">
                            <button
                                type="button"
                                onClick={handleViewLearnedHabits}
                                className="px-3 py-2 bg-cream hover:bg-neutral/10 text-charcoal border border-rule font-num font-semibold text-xs transition-colors duration-150 cursor-pointer flex items-center gap-1.5"
                            >
                                ดูแบบแผนที่ระบบเรียนรู้
                            </button>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => setShowAutoGenModal(false)}
                                    className="px-4 py-2 text-charcoal hover:bg-neutral/10 border border-rule font-num font-semibold text-xs transition-colors duration-150 cursor-pointer"
                                >
                                    ยกเลิก
                                </button>
                                <button
                                    type="button"
                                    onClick={handleExecuteAutoGenerate}
                                    disabled={isAutoGenerating}
                                    className="px-5 py-2 bg-charcoal hover:bg-charcoal-2 text-cream font-num font-semibold text-xs border border-charcoal transition-colors duration-150 cursor-pointer flex items-center gap-2 disabled:opacity-50"
                                >
                                    {isAutoGenerating ? 'กำลังจัดตาราง...' : 'ยืนยันจัดตารางอัตโนมัติ'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Learned Habits Modal */}
            {learnedHabitsModal && (
                <div className="fixed inset-0 z-[70] flex items-center justify-center bg-charcoal/50 p-4" role="dialog" aria-modal="true" aria-labelledby="habits-title">
                    <div className="bg-cream border border-charcoal w-full max-w-3xl overflow-hidden flex flex-col">
                        <div className="px-6 py-4 border-b border-rule flex justify-between items-center bg-paper-2">
                            <div>
                                <h3 id="habits-title" className="font-num font-semibold text-sm text-charcoal flex items-center gap-2">
                                    แบบแผนเวลาทำงานที่ระบบเรียนรู้
                                </h3>
                                <p className="text-xs font-num text-neutral mt-0.5">
                                    วิเคราะห์จากสถิติย้อนหลัง {learnedHabitsModal.weeksAnalyzed} สัปดาห์{learnedHabitsModal.totalHistoricalTxs !== undefined ? ` (ข้อมูล ${learnedHabitsModal.totalHistoricalTxs} กะ)` : ''}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setLearnedHabitsModal(null)}
                                className="flex items-center justify-center border border-rule hover:border-charcoal bg-cream text-charcoal font-num transition-colors duration-150 cursor-pointer min-h-11 px-3 text-sm font-semibold"
                            >ปิด</button>
                        </div>

                        <div className="p-6 max-h-[65vh] overflow-y-auto custom-scrollbar">
                            <table className="w-full text-xs text-left border-collapse font-num">
                                <thead className="bg-paper-2 text-neutral border-b border-rule text-xs">
                                    <tr>
                                        <th className="px-3 py-2">พนักงาน</th>
                                        {DAYS_TITLE.map(d => <th key={d} className="px-2 py-2 text-center">{d}</th>)}
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-rule">
                                    {Object.values(learnedHabitsModal.learnedHabits || {}).map(empHabit => {
                                        const dayOrder = [1, 2, 3, 4, 5, 6, 0]; // Mon to Sun (Sunday = 0)
                                        return (
                                            <tr key={empHabit.employee_id} className="hover:bg-paper-2">
                                                <td className="px-3 py-2.5 font-semibold text-charcoal">
                                                    <div>{empHabit.name}</div>
                                                    <div className="text-xs text-neutral font-normal">{empHabit.position}</div>
                                                </td>
                                                {dayOrder.map(d => {
                                                    const shiftInfo = (empHabit.routine || {})[d] || { is_off: true };
                                                    const r = resolveSlot(shiftInfo, shiftMap);
                                                    return (
                                                        <td key={d} className="px-2 py-2 text-center border-l border-rule">
                                                            <div className={`p-1 text-xs font-semibold ${r.isOff ? 'bg-error/10 text-error' : 'bg-charcoal/10 text-charcoal'}`}>
                                                                {slotText(r)}
                                                            </div>
                                                            {shiftInfo.confidence !== undefined && (
                                                                <div className="text-xs text-neutral mt-0.5">{shiftInfo.confidence}%</div>
                                                            )}
                                                        </td>
                                                    );
                                                })}
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>

                        <div className="px-6 py-4 border-t border-rule flex justify-between items-center gap-3 bg-paper-2 shrink-0">
                            <span className="text-xs font-num text-neutral">
                                *ระบบจะนำแบบแผนเหล่านี้ไปลงกะอัตโนมัติเมื่อกดจัดตาราง และสามารถปรับแก้รายกะได้ตลอดเวลา
                            </span>
                            <button
                                type="button"
                                onClick={() => setLearnedHabitsModal(null)}
                                className="px-4 py-2 bg-charcoal text-cream font-num font-semibold text-xs border border-charcoal cursor-pointer"
                            >
                                ปิดหน้าต่าง
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
