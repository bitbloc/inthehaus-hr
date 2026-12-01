"use client";

import React, { memo } from 'react';
import { format } from 'date-fns';
import { SLOT_TYPE_LABEL, shiftColorClasses } from '../../../../utils/shiftCatalog';
import { leaveStatusTh, leaveTypeTh, plainText } from './rosterHelpers';
import { fmtMins } from './attendanceIndex';

/** Colour classes for one resolved slot (from resolveSlot). */
export function slotChipClasses(r) {
    if (r.isOff) return 'bg-paper-2 border-rule text-subtle';
    if (!r.hasTime) return 'bg-cream border-plum text-plum';
    const c = shiftColorClasses(r.color);
    return `${c.bg} ${c.border} ${c.text}`;
}

function SlotChip({ r, approvedLeave }) {
    const label = r.isOff
        ? (approvedLeave ? `หยุด · ${leaveTypeTh(approvedLeave.leave_type)}` : 'หยุด')
        : plainText(r.name);
    const showTime = !r.isOff && r.hasTime && label !== `กะ ${r.timeLabel}`;
    return (
        <span className={`block px-1.5 py-1 border ${slotChipClasses(r)}`}>
            <span className="block text-sm font-semibold">{label}</span>
            {showTime && <span className="block font-num text-xs">{r.timeLabel}</span>}
            {!r.isOff && r.isCustomTime && <span className="block text-xs font-semibold underline underline-offset-2">ปรับเวลา</span>}
            {r.slotType !== 'MAIN' && <span className="block text-xs opacity-70">{SLOT_TYPE_LABEL[r.slotType] || r.slotType}</span>}
        </span>
    );
}

function TemplateHint({ hint }) {
    const text = hint.isOff ? 'ตารางประจำ · หยุด' : `ตารางประจำ · ${plainText(hint.name)}`;
    return (
        <span className="block px-1.5 py-1 border border-dashed border-rule text-neutral">
            <span className="block text-xs">{text}</span>
            {!hint.isOff && hint.hasTime && <span className="block font-num text-xs">{hint.timeLabel}</span>}
        </span>
    );
}

/**
 * One roster grid cell. `cell` comes from the page's memoised grid model
 * ({ rows, slots, hint, leaves, att, status }) so unrelated renders skip it.
 */
function RosterCell({ emp, date, dayTitle, cell, suspended, onActivate }) {
    const { rows, slots, hint, leaves, att, status } = cell;
    const hasDiscrepancy = status && (status.type === 'OFF_DAY_WORK' || status.type.includes('MISSED') || status.type === 'ABSENT');
    const approvedLeave = leaves.find(l => l.status === 'approved');
    const gaps = att ? att.gaps : [];
    const empName = emp.nickname || emp.name;

    return (
        <td className={`p-1.5 border-l border-rule align-top ${suspended ? 'bg-paper-2' : ''}`}>
            <button
                type="button"
                onClick={(e) => onActivate(emp, date, cell, e.currentTarget)}
                aria-haspopup={rows.length <= 1 ? 'menu' : 'dialog'}
                aria-label={`แก้กะ ${empName} ${dayTitle} ${format(date, 'dd/MM')}`}
                className={`group w-full min-h-[76px] p-1.5 flex flex-col gap-1 text-left transition-colors duration-150 border ${
                    hasDiscrepancy ? 'border-transparent bg-plum/5 hover:bg-plum/10' : 'border-transparent hover:border-charcoal hover:bg-paper-2'
                }`}
            >
                {rows.length === 0 && leaves.length === 0 && !status && !hint && (
                    <span className="m-auto text-sm text-neutral opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity duration-150">
                        + เพิ่มกะ
                    </span>
                )}

                {status && (
                    <span className={`px-1.5 py-0.5 text-xs border ${status.badgeColor}`}>{status.label}</span>
                )}

                {gaps.length > 0 && (
                    <span className="block px-1.5 py-0.5 text-xs text-plum border-l-2 border-plum">
                        {gaps.map((g, gi) => (
                            <span key={gi} className="block">ออกระหว่างวัน <span className="font-num">{format(g.from, 'HH:mm')}–{format(g.to, 'HH:mm')}</span> ({fmtMins(g.mins)})</span>
                        ))}
                        <span className="block text-subtle">ทำงานจริง {fmtMins(att.workedMins)}</span>
                    </span>
                )}

                {leaves.map((l, idx) => (
                    <span
                        key={l.id ?? `leave-${idx}`}
                        className={`px-1.5 py-0.5 text-xs border ${
                            l.status === 'approved' ? 'border-charcoal text-charcoal'
                                : l.status === 'rejected' ? 'border-rule text-neutral line-through'
                                    : 'border-plum text-plum font-semibold'
                        }`}
                    >
                        {leaveTypeTh(l.leave_type)} · {leaveStatusTh(l.status)}
                    </span>
                ))}

                {slots.map((r, idx) => (
                    <SlotChip key={r.tx?.id ?? `${r.slotType}-${idx}`} r={r} approvedLeave={approvedLeave} />
                ))}

                {rows.length === 0 && hint && <TemplateHint hint={hint} />}
            </button>
        </td>
    );
}

export default memo(RosterCell);
