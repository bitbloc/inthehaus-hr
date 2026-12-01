"use client";

import React from 'react';
import { formatDuration, hhmm, shiftColorClasses, slotMinutes } from '../../../../utils/shiftCatalog';
import { plainText } from './rosterHelpers';

/**
 * The ONE list of choosable shifts (quick-pick popover and cell modal).
 *
 * props
 *   shifts       activeShifts(...) — already sorted by start time
 *   selectedId   id of the shift currently on the slot ('' / null = none)
 *   onPick(shift)
 *   mode         'menu'  → items are role="menuitemradio" (inside a role="menu")
 *                'radio' → a role="radiogroup" of role="radio" buttons
 *   label        accessible name of the radiogroup (mode 'radio')
 *   autoFocusFirst, disabled
 */
export default function ShiftPicker({ shifts, selectedId, onPick, mode = 'radio', label = 'เลือกกะ', autoFocusFirst = false, disabled = false }) {
    const list = shifts || [];
    const isMenu = mode === 'menu';

    if (list.length === 0) {
        return (
            <p className="px-4 py-3 text-sm text-neutral">
                ยังไม่มีกะในระบบ · เพิ่มได้ที่ &ldquo;จัดการกะ&rdquo;
            </p>
        );
    }

    const items = list.map((s, i) => {
        const selected = selectedId !== null && selectedId !== undefined && selectedId !== '' && String(selectedId) === String(s.id);
        const c = shiftColorClasses(s.color);
        const start = hhmm(s.start_time);
        const end = hhmm(s.end_time);
        const duration = formatDuration(slotMinutes(start, end));
        const name = plainText(s.name);
        return (
            <button
                key={s.id}
                type="button"
                role={isMenu ? 'menuitemradio' : 'radio'}
                aria-checked={selected}
                autoFocus={autoFocusFirst && i === 0}
                disabled={disabled}
                onClick={() => onPick(s)}
                className={`w-full min-h-12 px-4 py-2 text-left flex items-center gap-3 transition-colors duration-150 disabled:opacity-50 ${
                    selected ? 'bg-charcoal text-cream' : 'bg-cream text-charcoal hover:bg-paper-2 focus-visible:bg-paper-2'
                } ${isMenu ? '' : 'border-b border-rule last:border-b-0'}`}
            >
                <span className="shrink-0 p-0.5 bg-cream" aria-hidden="true">
                    <span className={`block w-4 h-4 border ${c.bg} ${c.border}`} />
                </span>
                <span className="flex-1 min-w-0 flex flex-col">
                    <span className="font-num text-base">{start}–{end}</span>
                    <span className={`text-sm truncate ${selected ? 'text-cream' : 'text-subtle'}`}>{name}</span>
                </span>
                <span className={`text-xs shrink-0 ${selected ? 'text-cream' : 'text-neutral'}`}>
                    {duration}
                    {selected && <span className="block font-semibold">เลือกอยู่</span>}
                </span>
            </button>
        );
    });

    if (isMenu) return <>{items}</>;

    return (
        <div role="radiogroup" aria-label={label} className="border border-rule">
            {items}
        </div>
    );
}
