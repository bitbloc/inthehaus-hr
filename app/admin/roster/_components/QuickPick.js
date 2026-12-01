"use client";

import React, { useEffect, useRef } from 'react';
import { format } from 'date-fns';
import { th } from 'date-fns/locale';
import ShiftPicker from './ShiftPicker';
import { leaveStatusTh, leaveTypeTh } from './rosterHelpers';

const ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])';

/**
 * Quick-pick popover for a cell with zero or one slot.
 *
 * props
 *   emp, date, top, left
 *   current        the cell's only resolved slot, or null
 *   hasRows        the cell has at least one roster row
 *   leaves         non-rejected leave requests of that day
 *   actual         { start, end } when both punches exist and differ from `current`, else null
 *   copy           { label, summary } when the previous day can be copied, else null
 *   shifts         activeShifts(...)
 *   disabled
 *   onClose, onPickShift(shift), onOff(), onClear(), onActual(), onCopy(), onDetails()
 */
export default function QuickPick({
    emp, date, top, left, current, hasRows, leaves, actual, copy, shifts, disabled,
    onClose, onPickShift, onOff, onClear, onActual, onCopy, onDetails
}) {
    const menuRef = useRef(null);

    useEffect(() => {
        const first = menuRef.current?.querySelector(ITEM_SELECTOR);
        first?.focus();
    }, []);

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            onClose(true);
            return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = Array.from(menuRef.current?.querySelectorAll(ITEM_SELECTOR) || []);
        if (items.length === 0) return;
        e.preventDefault();
        const idx = items.indexOf(document.activeElement);
        let next = 0;
        if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
        else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
        else if (e.key === 'End') next = items.length - 1;
        items[next].focus();
    };

    const name = emp.nickname || emp.name;
    const itemCls = 'w-full min-h-12 px-4 py-2 text-left flex items-baseline justify-between gap-3 hover:bg-paper-2 focus-visible:bg-paper-2 transition-colors duration-150 disabled:opacity-50';
    const isOff = !!current && current.isOff;

    return (
        <>
            <div className="fixed inset-0 z-40" onClick={() => onClose(false)} aria-hidden="true" />
            <div
                ref={menuRef}
                role="menu"
                aria-label={`เลือกกะ ${name} ${format(date, 'dd/MM')}`}
                className="brand-v2 fixed z-50 w-72 max-h-[60vh] overflow-y-auto custom-scrollbar border border-charcoal"
                style={{ top, left }}
                onKeyDown={onKeyDown}
            >
                <div className="px-4 py-2 border-b border-rule bg-paper-2">
                    <p className="text-base font-semibold text-charcoal">{name}</p>
                    <p className="text-sm text-neutral">{format(date, 'EEEEที่ d MMM', { locale: th })}</p>
                </div>

                {leaves.length > 0 && (
                    <p className="px-4 py-2 border-b border-rule text-sm text-plum">
                        มีใบลาวันนี้: {leaveTypeTh(leaves[0].leave_type)} ({leaveStatusTh(leaves[0].status)}) จัดการได้ใน &ldquo;ปรับละเอียด…&rdquo;
                    </p>
                )}

                {actual && (
                    <button type="button" role="menuitem" disabled={disabled} onClick={onActual} className="w-full min-h-12 px-4 py-2 text-left border-b border-charcoal hover:bg-paper-2 focus-visible:bg-paper-2 transition-colors duration-150 disabled:opacity-50">
                        <span className="block text-base font-semibold text-plum">ใส่ตามเวลาที่มาจริง</span>
                        <span className="block font-num text-sm text-subtle">{actual.start}–{actual.end}</span>
                    </button>
                )}

                {copy && (
                    <button type="button" role="menuitem" disabled={disabled} onClick={onCopy} className="w-full min-h-12 px-4 py-2 text-left border-b border-charcoal hover:bg-paper-2 focus-visible:bg-paper-2 transition-colors duration-150 disabled:opacity-50">
                        <span className="block text-base font-semibold text-plum">{copy.label}</span>
                        <span className="block text-sm text-subtle">{copy.summary}</span>
                    </button>
                )}

                <div className="border-b border-rule">
                    <ShiftPicker
                        mode="menu"
                        shifts={shifts}
                        selectedId={current && !current.isOff ? current.shiftId : null}
                        onPick={onPickShift}
                        disabled={disabled}
                    />
                </div>

                <button type="button" role="menuitemradio" aria-checked={isOff} disabled={disabled} onClick={onOff} className={`${itemCls} border-b border-rule ${isOff ? '!bg-charcoal text-cream' : ''}`}>
                    <span className={`text-base ${isOff ? 'text-cream font-semibold' : 'text-charcoal'}`}>หยุด</span>
                    {isOff && <span className="text-xs font-semibold text-cream">เลือกอยู่</span>}
                </button>

                {hasRows && (
                    <button type="button" role="menuitem" disabled={disabled} onClick={onClear} className={`${itemCls} border-b border-rule`}>
                        <span className="text-base text-error">ลบกะวันนี้</span>
                        <span className="text-sm text-neutral">ให้ช่องว่าง</span>
                    </button>
                )}

                <button type="button" role="menuitem" onClick={onDetails} className={itemCls}>
                    <span className="text-base text-plum font-semibold">ปรับละเอียด…</span>
                    <span className="text-sm text-neutral">กะแยก เวลาเอง และใบลา</span>
                </button>
            </div>
        </>
    );
}
