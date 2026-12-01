"use client";

import React, { useEffect, useRef } from 'react';
import { format } from 'date-fns';
import { th } from 'date-fns/locale';
import { SLOT_TYPES, SLOT_TYPE_LABEL, formatDuration, hhmm, resolveSlot } from '../../../../utils/shiftCatalog';
import ShiftPicker from './ShiftPicker';
import { leaveStatusTh, leaveTypeTh, plainText } from './rosterHelpers';

/**
 * Detailed editor for one cell (split shifts, custom time, leave actions).
 *
 * cell: { employee, date, slots: [{ slot_type, is_off, shift_id ('' | id string),
 *         custom_start_time, custom_end_time, customOpen }] }
 * setCell(updater)  — state setter of the page
 */
export default function CellModal({
    cell, setCell, shifts, shiftMap, leaves, busy, onSave, onClose, onOpenManager,
    onApproveLeave, onRejectLeave, onResetLeave, onDeleteLeave
}) {
    const headingRef = useRef(null);
    useEffect(() => { headingRef.current?.focus(); }, []);

    const updateSlot = (index, updates) => {
        setCell(prev => {
            if (!prev) return prev;
            return { ...prev, slots: prev.slots.map((s, i) => (i === index ? { ...s, ...updates } : s)) };
        });
    };
    const removeSlot = (index) => {
        setCell(prev => (prev ? { ...prev, slots: prev.slots.filter((_, i) => i !== index) } : prev));
    };
    const usedTypes = new Set(cell.slots.map(s => s.slot_type || 'MAIN'));
    const nextType = usedTypes.size === 0 ? 'MAIN' : ['SPLIT', 'OVERTIME', 'MAIN'].find(t => !usedTypes.has(t));
    const addSlot = () => {
        if (!nextType) return;
        setCell(prev => (prev ? {
            ...prev,
            slots: [...prev.slots, { slot_type: nextType, is_off: false, shift_id: '', custom_start_time: '', custom_end_time: '', customOpen: false }]
        } : prev));
    };

    const pickShift = (index, shift) => updateSlot(index, {
        is_off: false,
        shift_id: String(shift.id),
        custom_start_time: hhmm(shift.start_time),
        custom_end_time: hhmm(shift.end_time),
        customOpen: false
    });

    const multi = cell.slots.length > 1;
    const empName = cell.employee.nickname || cell.employee.name;

    return (
        <div
            className="brand-v2 !bg-charcoal/50 fixed inset-0 flex items-center justify-center z-50 p-3 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cell-modal-title"
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
        >
            <div className="bg-cream border border-charcoal w-full max-w-lg flex flex-col max-h-[92vh]">
                <div className="bg-plum text-cream flex items-stretch shrink-0">
                    <div className="flex-1 px-4 py-3 min-w-0">
                        <h3 id="cell-modal-title" ref={headingRef} tabIndex={-1} className="font-head text-2xl truncate outline-none">{empName}</h3>
                        <p className="text-sm text-on-plum-2">{format(cell.date, 'EEEEที่ d MMMM', { locale: th })} {cell.date.getFullYear() + 543}</p>
                    </div>
                    <button type="button" onClick={onClose} className="min-w-16 px-4 border-l border-plum-3 text-base font-semibold hover:bg-plum-2 transition-colors duration-150">
                        ปิด
                    </button>
                </div>

                <div className="p-4 flex flex-col gap-4 overflow-y-auto custom-scrollbar">
                    {/* Leave on this day */}
                    {leaves.map((l, idx) => (
                        <section key={l.id ?? idx} className="border border-plum">
                            <div className="px-4 py-2 bg-plum/5 border-b border-plum flex items-baseline justify-between gap-3">
                                <p className="text-base font-semibold text-plum">วันลา · {leaveTypeTh(l.leave_type)}</p>
                                <p className="text-sm font-semibold text-charcoal">{leaveStatusTh(l.status)}</p>
                            </div>
                            <dl className="px-4 py-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-base">
                                <dt className="text-sm text-neutral">เหตุผล</dt>
                                <dd className="text-charcoal">{l.reason || '-'}</dd>
                                <dt className="text-sm text-neutral">คนแทน</dt>
                                <dd className="text-charcoal">{l.replacement_employee ? (l.replacement_employee.nickname || l.replacement_employee.name) : '-'}</dd>
                            </dl>
                            <div className="grid grid-cols-2 gap-px bg-rule border-t border-rule">
                                {l.status === 'pending' && (
                                    <>
                                        <button type="button" disabled={busy} onClick={() => onApproveLeave(l)} className="min-h-12 px-3 bg-plum hover:bg-plum-2 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50">
                                            อนุมัติ + ปรับตาราง
                                        </button>
                                        <button type="button" disabled={busy} onClick={() => onRejectLeave(l)} className="min-h-12 px-3 bg-cream hover:bg-paper-2 text-charcoal text-base transition-colors duration-150 disabled:opacity-50">
                                            ไม่อนุมัติ
                                        </button>
                                    </>
                                )}
                                {l.status === 'approved' && (
                                    <button type="button" disabled={busy} onClick={() => onResetLeave(l)} className="min-h-12 px-3 bg-cream hover:bg-paper-2 text-charcoal text-base transition-colors duration-150 disabled:opacity-50">
                                        ยกเลิกการอนุมัติ
                                    </button>
                                )}
                                <button type="button" disabled={busy} onClick={() => onDeleteLeave(l)} className={`min-h-12 px-3 bg-cream hover:bg-paper-2 text-error text-base transition-colors duration-150 disabled:opacity-50 ${l.status === 'rejected' ? 'col-span-2' : ''}`}>
                                    ลบใบลา
                                </button>
                            </div>
                        </section>
                    ))}

                    {cell.slots.length === 0 && (
                        <p className="px-4 py-3 border border-dashed border-rule text-base text-neutral">
                            ไม่มีกะในวันนี้ · กด &ldquo;บันทึก&rdquo; เพื่อให้ช่องนี้ว่าง หรือเพิ่มกะด้านล่าง
                        </p>
                    )}

                    {cell.slots.map((slot, index) => {
                        const r = slot.is_off ? null : resolveSlot({
                            shift_id: slot.shift_id || null,
                            custom_start_time: slot.custom_start_time,
                            custom_end_time: slot.custom_end_time,
                            slot_type: slot.slot_type
                        }, shiftMap);
                        const hasShift = !!(r && r.shift);
                        const std = hasShift ? `${hhmm(r.shift.start_time)}–${hhmm(r.shift.end_time)}` : '';
                        const customOpen = !!slot.customOpen;
                        const framed = multi || slot.slot_type !== 'MAIN';
                        const idp = `slot-${index}`;

                        return (
                            <section key={index} className={framed ? 'border border-rule' : ''} aria-label={framed ? `กะที่ ${index + 1}` : undefined}>
                                {framed && (
                                    <div className="px-4 py-2 border-b border-rule flex items-center justify-between gap-3">
                                        <label className="flex items-center gap-2 text-sm text-neutral">
                                            <span>กะที่ <span className="font-num">{index + 1}</span></span>
                                            <select
                                                value={slot.slot_type}
                                                onChange={e => updateSlot(index, { slot_type: e.target.value })}
                                                className="min-h-12 px-2 bg-cream border border-rule text-base text-charcoal"
                                            >
                                                {SLOT_TYPES.map(v => <option key={v} value={v}>{SLOT_TYPE_LABEL[v]}</option>)}
                                            </select>
                                        </label>
                                        <button type="button" onClick={() => removeSlot(index)} className="min-h-12 px-3 text-base text-error hover:bg-paper-2 transition-colors duration-150">
                                            ลบกะนี้
                                        </button>
                                    </div>
                                )}

                                <div className={`${framed ? 'p-4' : ''} flex flex-col gap-4`}>
                                    {/* Work / day off */}
                                    <div className="grid grid-cols-2 gap-px bg-rule border border-charcoal" role="radiogroup" aria-label="สถานะวันนี้">
                                        {[{ off: false, label: 'ทำงาน' }, { off: true, label: 'หยุด' }].map(o => (
                                            <button
                                                key={o.label}
                                                type="button"
                                                role="radio"
                                                aria-checked={!!slot.is_off === o.off}
                                                onClick={() => updateSlot(index, o.off
                                                    ? { is_off: true, shift_id: '', custom_start_time: '', custom_end_time: '', customOpen: false }
                                                    : { is_off: false })}
                                                className={`min-h-12 text-base transition-colors duration-150 ${!!slot.is_off === o.off ? 'bg-charcoal text-cream font-semibold' : 'bg-cream text-charcoal hover:bg-paper-2'}`}
                                            >
                                                {o.label}
                                            </button>
                                        ))}
                                    </div>

                                    {!slot.is_off && (
                                        <>
                                            <div>
                                                <p className="text-sm font-semibold text-neutral mb-1">เลือกกะ</p>
                                                <ShiftPicker
                                                    mode="radio"
                                                    label={`เลือกกะ (กะที่ ${index + 1})`}
                                                    shifts={shifts}
                                                    selectedId={slot.shift_id}
                                                    onPick={(shift) => pickShift(index, shift)}
                                                />
                                            </div>

                                            {/* Time summary + optional manual edit (keeps the chosen shift) */}
                                            <div className="border border-rule">
                                                <div className="px-4 py-3 flex items-center justify-between gap-3">
                                                    <div className="min-w-0">
                                                        <p className="text-sm text-neutral">เวลาทำงาน</p>
                                                        <p className="text-base text-charcoal">
                                                            {r && r.hasTime
                                                                ? <><span className="font-num">{r.timeLabel}</span> · รวม {formatDuration(r.minutes)}</>
                                                                : 'ยังไม่ได้เลือกกะ'}
                                                        </p>
                                                        {r && r.isCustomTime && (
                                                            <p className="text-sm text-plum">ปรับเวลาเฉพาะวันนี้ · เวลามาตรฐาน <span className="font-num">{std}</span></p>
                                                        )}
                                                        {r && !hasShift && r.hasTime && (
                                                            <p className="text-sm text-neutral">เวลาอิสระ (ไม่ผูกกับกะ)</p>
                                                        )}
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => updateSlot(index, { customOpen: !customOpen })}
                                                        aria-expanded={customOpen}
                                                        aria-controls={`${idp}-custom`}
                                                        className="min-h-12 px-3 text-base text-plum font-semibold hover:bg-paper-2 transition-colors duration-150 shrink-0"
                                                    >
                                                        {customOpen ? 'ซ่อน' : 'ปรับเวลาเอง'}
                                                    </button>
                                                </div>
                                                {r && r.isCustomTime && (
                                                    <div className="px-4 pb-3">
                                                        <button
                                                            type="button"
                                                            onClick={() => updateSlot(index, { custom_start_time: hhmm(r.shift.start_time), custom_end_time: hhmm(r.shift.end_time) })}
                                                            className="min-h-12 text-base text-plum font-semibold underline underline-offset-4"
                                                        >
                                                            ใช้เวลามาตรฐาน ({std})
                                                        </button>
                                                    </div>
                                                )}
                                                {customOpen && (
                                                    <div id={`${idp}-custom`} className="px-4 pb-4 flex flex-col gap-3">
                                                        <div className="grid grid-cols-2 gap-3">
                                                            <label htmlFor={`${idp}-start`} className="text-sm text-neutral">
                                                                เริ่ม
                                                                <input id={`${idp}-start`} type="time" value={slot.custom_start_time || ''} onChange={e => updateSlot(index, { custom_start_time: e.target.value, is_off: false })} className="mt-1 w-full min-h-12 px-3 border border-charcoal bg-cream font-num text-base text-charcoal" />
                                                            </label>
                                                            <label htmlFor={`${idp}-end`} className="text-sm text-neutral">
                                                                เลิก
                                                                <input id={`${idp}-end`} type="time" value={slot.custom_end_time || ''} onChange={e => updateSlot(index, { custom_end_time: e.target.value, is_off: false })} className="mt-1 w-full min-h-12 px-3 border border-charcoal bg-cream font-num text-base text-charcoal" />
                                                            </label>
                                                        </div>
                                                        <p className="text-sm text-neutral">
                                                            {hasShift
                                                                ? <>ยังเป็นกะ &ldquo;{plainText(r.shift.name)}&rdquo; แค่เปลี่ยนเวลาเฉพาะวันนี้</>
                                                                : 'ไม่ได้เลือกกะ: บันทึกเป็นเวลาอิสระ'}
                                                        </p>
                                                        {hasShift && (
                                                            <button type="button" onClick={() => updateSlot(index, { shift_id: '' })} className="self-start min-h-12 text-sm text-neutral underline underline-offset-4">
                                                                ไม่ผูกกับกะ (ใช้เป็นเวลาอิสระ)
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </div>
                                        </>
                                    )}
                                </div>
                            </section>
                        );
                    })}

                    {nextType && (
                        <button type="button" onClick={addSlot} className="min-h-12 border border-charcoal text-base text-charcoal hover:bg-paper-2 transition-colors duration-150">
                            {cell.slots.length === 0 ? '+ เพิ่มกะ' : `+ เพิ่ม${SLOT_TYPE_LABEL[nextType]}ในวันนี้`}
                        </button>
                    )}

                    <button type="button" onClick={onOpenManager} className="self-start min-h-12 text-sm text-plum underline underline-offset-4">
                        จัดการกะ…
                    </button>
                </div>

                <div className="px-4 py-3 border-t border-rule grid grid-cols-2 gap-3 shrink-0">
                    <button type="button" onClick={onClose} className="min-h-12 border border-charcoal text-base text-charcoal hover:bg-paper-2 transition-colors duration-150">
                        ยกเลิก
                    </button>
                    <button type="button" onClick={onSave} disabled={busy} className="min-h-12 bg-charcoal hover:bg-charcoal-2 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50">
                        บันทึก
                    </button>
                </div>
            </div>
        </div>
    );
}
