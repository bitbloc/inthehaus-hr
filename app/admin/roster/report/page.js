"use client";

import React, { useState, useEffect, useMemo, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { supabase } from "../../../../lib/supabaseClient";
import { format, startOfWeek, addDays, parseISO } from "date-fns";
import { SLOT_TYPE_LABEL, effectiveDaySlots, indexShifts, shiftColorClasses } from "../../../../utils/shiftCatalog";
import { cellKey, plainText, sortByPosition } from "../_components/rosterHelpers";

const DAYS_TITLE = ["จันทร์", "อังคาร", "พุธ", "พฤหัส", "ศุกร์", "เสาร์", "อาทิตย์"];
const EMPTY = [];

function slotClasses(r) {
    if (r.isOff) return 'bg-paper-2 border-rule text-subtle font-semibold';
    if (!r.hasTime) return 'bg-cream border-plum text-plum';
    const c = shiftColorClasses(r.color);
    return `${c.bg} ${c.border} ${c.text}`;
}

function RosterPDFReportContent() {
    const searchParams = useSearchParams();
    const startParam = searchParams.get('start') || format(new Date(), 'yyyy-MM-dd');
    const weekKey = format(startOfWeek(parseISO(startParam), { weekStartsOn: 1 }), 'yyyy-MM-dd');

    const [employees, setEmployees] = useState([]);
    const [shifts, setShifts] = useState([]);
    const [transactions, setTransactions] = useState([]);
    const [loadedWeek, setLoadedWeek] = useState(null);

    const weekStart = useMemo(() => parseISO(weekKey), [weekKey]);
    const weekEnd = useMemo(() => addDays(weekStart, 6), [weekStart]);
    const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);
    const dateStrs = useMemo(() => dates.map(d => format(d, 'yyyy-MM-dd')), [dates]);

    useEffect(() => {
        let cancelled = false;
        const startStr = weekKey;
        const endStr = format(addDays(parseISO(weekKey), 6), 'yyyy-MM-dd');
        Promise.all([
            supabase.from('employees').select('*').order('id'),
            supabase.from('shifts').select('*').order('start_time'),
            supabase.from('roster_transactions').select('*').gte('date', startStr).lte('date', endStr)
        ]).then(([empRes, shiftRes, transRes]) => {
            if (cancelled) return;
            if (empRes.data) setEmployees(sortByPosition(empRes.data));
            if (shiftRes.data) setShifts(shiftRes.data);
            setTransactions(transRes.data || []);
            setLoadedWeek(weekKey);
        });
        return () => { cancelled = true; };
    }, [weekKey]);

    const shiftMap = useMemo(() => indexShifts(shifts), [shifts]);
    const txIndex = useMemo(() => {
        const m = new Map();
        transactions.forEach(t => {
            const k = cellKey(t.employee_id, t.date);
            if (!m.has(k)) m.set(k, []);
            m.get(k).push(t);
        });
        return m;
    }, [transactions]);

    // Active employees, plus anyone inactive who has a roster row this week
    const shownEmployees = useMemo(() => {
        const withRows = new Set(transactions.map(t => String(t.employee_id)));
        return employees.filter(e => e.is_active !== false || withRows.has(String(e.id)));
    }, [employees, transactions]);

    const onDutyCounts = useMemo(() => dateStrs.map(ds => new Set(
        transactions.filter(t => t.date === ds && !t.is_off && t.status !== 'CANCELLED').map(t => String(t.employee_id))
    ).size), [transactions, dateStrs]);

    if (loadedWeek !== weekKey) return <div className="brand-v2 min-h-screen p-20 text-center text-base text-neutral">กำลังสร้างตารางงาน…</div>;

    const printDateRangeStr = `${format(weekStart, 'dd/MM/yyyy')} - ${format(weekEnd, 'dd/MM/yyyy')}`;

    return (
        <div className="brand-v2 min-h-screen p-6 md:p-10">
            {/* Header with Logo */}
            <div className="flex justify-between items-center border-b-2 border-charcoal pb-6 mb-6">
                <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/logo.png" className="h-10 w-auto object-contain" alt="In The Haus Logo" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                    <div>
                        <h1 className="font-head text-2xl text-charcoal">ตารางงานรายสัปดาห์</h1>
                        <p className="text-sm text-neutral">In The Haus · Weekly schedule</p>
                    </div>
                </div>
                <div className="text-right">
                    <div className="font-num text-lg text-charcoal">{printDateRangeStr}</div>
                    <div className="text-sm text-neutral mt-0.5">พิมพ์เมื่อ <span className="font-num">{format(new Date(), 'dd/MM/yyyy HH:mm')}</span></div>
                </div>
            </div>

            {/* Roster Grid Table */}
            <div className="overflow-x-auto border border-charcoal bg-cream">
                <table className="w-full text-xs text-left border-collapse">
                    <thead>
                        <tr className="bg-paper-2 text-charcoal border-b border-charcoal">
                            <th className="px-4 py-3 text-sm font-semibold border-r border-charcoal w-[180px]">พนักงาน / ตำแหน่ง</th>
                            {dates.map((date, i) => (
                                <th key={dateStrs[i]} className="px-3 py-3 font-semibold text-center border-r border-rule min-w-[120px]">
                                    <div className="text-sm text-charcoal">{DAYS_TITLE[i]}</div>
                                    <div className="font-num text-sm text-charcoal">{format(date, 'dd/MM')}</div>
                                    <div className="text-xs font-normal text-neutral">
                                        ทำงาน <span className="font-num">{onDutyCounts[i] || 0}</span> คน
                                    </div>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-rule">
                        {shownEmployees.map((emp, empIdx) => (
                            <tr key={emp.id} className={empIdx % 2 === 1 ? 'bg-paper-2' : 'bg-cream'}>
                                <td className="px-4 py-3 font-semibold text-charcoal border-r border-charcoal align-middle">
                                    <div className="text-sm font-semibold">{emp.nickname || emp.name}</div>
                                    <div className="text-xs font-normal text-neutral">{emp.position}</div>
                                </td>
                                {dateStrs.map((ds) => {
                                    const rows = txIndex.get(cellKey(emp.id, ds)) || EMPTY;
                                    const slots = rows.length > 0 ? effectiveDaySlots({ txs: rows, shifts: shiftMap }) : EMPTY;
                                    return (
                                        <td key={ds} className="px-2 py-2 border-r border-rule align-top h-full min-h-[75px]">
                                            <div className="space-y-1.5 flex flex-col h-full justify-start">
                                                {slots.length === 0 ? (
                                                    <span className="text-neutral text-xs m-auto block text-center">-</span>
                                                ) : (
                                                    slots.map((r, idx) => {
                                                        const label = r.isOff ? 'หยุด' : plainText(r.name);
                                                        const showTime = !r.isOff && r.hasTime && label !== `กะ ${r.timeLabel}`;
                                                        return (
                                                            <div key={r.tx?.id ?? idx} className={`p-1.5 border ${slotClasses(r)} text-center relative flex flex-col justify-center items-center`}>
                                                                <div className="font-semibold text-xs">{label}</div>
                                                                {showTime && <div className="font-num text-xs mt-0.5">{r.timeLabel}</div>}
                                                                {r.slotType !== 'MAIN' && (
                                                                    <div className="text-xs mt-0.5">{SLOT_TYPE_LABEL[r.slotType] || r.slotType}</div>
                                                                )}
                                                            </div>
                                                        );
                                                    })
                                                )}
                                            </div>
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                    <tfoot>
                        <tr className="border-t-2 border-charcoal bg-paper-2">
                            <td className="px-4 py-3 font-semibold text-charcoal border-r border-charcoal text-sm">
                                รวมคนทำงาน
                            </td>
                            {dateStrs.map((ds, i) => (
                                <td key={`rep-total-${ds}`} className="px-3 py-2.5 text-center text-sm text-charcoal border-r border-rule">
                                    <span className="font-num">{onDutyCounts[i] || 0}</span> คน
                                </td>
                            ))}
                        </tr>
                    </tfoot>
                </table>
            </div>

            {/* Verification & Notes Footer */}
            <div className="mt-16 pt-8 border-t border-rule">
                <div className="flex justify-between items-end flex-wrap gap-4">
                    <div className="max-w-sm">
                        <p className="text-sm font-semibold mb-1 text-charcoal">หมายเหตุ</p>
                        <p className="text-sm text-neutral">
                            ตารางงานทางการของ In The Haus · การเปลี่ยนแปลงทุกครั้งต้องได้รับอนุมัติจากผู้จัดการ
                        </p>
                    </div>
                    <div className="text-right">
                        <p className="text-sm text-charcoal">Yuzu × In The Haus</p>
                        <p className="text-xs text-neutral mt-1">ONHAUS · <span className="font-num">{new Date().getFullYear()}</span></p>
                    </div>
                </div>
            </div>

            <style jsx global>{`
                @media print {
                    .no-print { display: none !important; }
                    body {
                        padding: 0 !important;
                        margin: 0 !important;
                        background: white !important;
                        -webkit-print-color-adjust: exact !important;
                        print-color-adjust: exact !important;
                    }
                    .min-h-screen { min-height: auto !important; padding: 0 !important; }
                }
            `}</style>

            <button
                type="button"
                onClick={() => window.print()}
                className="fixed bottom-8 right-8 no-print min-h-12 bg-charcoal hover:bg-charcoal-2 border border-charcoal text-cream px-6 text-base font-semibold transition-colors duration-150 cursor-pointer z-50"
            >
                พิมพ์ / บันทึก PDF
            </button>
        </div>
    );
}

export default function RosterPDFReport() {
    return (
        <Suspense fallback={<div className="brand-v2 min-h-screen p-20 text-center text-base text-neutral">กำลังโหลดตารางงาน…</div>}>
            <RosterPDFReportContent />
        </Suspense>
    );
}
