"use client";
// เบี้ยขยัน and เบิกล่วงหน้า of one person for the month, typed straight into the payroll page.

import React, { useState } from 'react';
import { supabase } from '../../../../lib/supabaseClient';
import { parseBaht, setMonthAmount } from '../../../../utils/payrollAdjustments';
import { baht } from '../../../../utils/payrollLabels';

const field = 'w-full min-h-12 px-4 mt-1 bg-cream border border-charcoal font-num text-base text-charcoal placeholder:text-neutral outline-none focus-visible:border-plum disabled:border-rule disabled:text-subtle';

export default function MonthAmounts({ item, month, onSaved, notify }) {
    const [draft, setDraft] = useState({}); // only what was typed and not saved yet
    const [saving, setSaving] = useState(false);

    const advances = item.adjustments.filter((a) => a.type === 'advance');
    const manyAdvances = advances.length > 1;
    const saved = {
        diligence: item.diligenceManual,
        advance: advances.length ? advances.reduce((s, a) => s + a.amount, 0) : null,
    };
    const shown = (type) => draft[type] ?? (saved[type] === null ? '' : String(saved[type]));
    const changed = ['diligence', 'advance'].filter((type) => draft[type] !== undefined && parseBaht(draft[type]) !== saved[type]);
    const type = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));

    const save = async (e) => {
        e.preventDefault();
        if (changed.some((key) => Number.isNaN(parseBaht(draft[key])))) {
            notify('ใส่เป็นตัวเลข เช่น 500 หรือ 1,250.50', 'error');
            return;
        }
        setSaving(true);
        const done = [];
        let failed = null;
        try {
            for (const key of changed) {
                await setMonthAmount(supabase, {
                    employeeId: item.emp.id, month, type: key, amount: parseBaht(draft[key]),
                    keepZero: key === 'diligence' && item.diligenceAllowance > 0,
                });
                done.push(key);
            }
        } catch (err) {
            failed = err;
        }
        const fresh = await onSaved();
        // What failed stays in its box, so it can be saved again
        setDraft((d) => Object.fromEntries(Object.entries(d).filter(([key]) => !done.includes(key))));
        setSaving(false);
        if (failed) notify('บันทึกไม่สำเร็จ: ' + (failed.message || failed), 'error');
        else if (fresh) notify(`บันทึกของ${item.emp.nickname || item.emp.name}แล้ว`);
    };

    return (
        <form onSubmit={save} className="border border-rule bg-cream p-4 flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
                <label className="text-sm font-semibold text-neutral">เบี้ยขยัน (บาท)
                    <input type="text" inputMode="decimal" autoComplete="off" value={shown('diligence')} onChange={type('diligence')} disabled={saving}
                        placeholder={item.isDiligenceEarned ? String(item.diligenceAllowance) : '0'} className={field} />
                </label>
                <label className="text-sm font-semibold text-neutral">หักเบิกล่วงหน้า (บาท)
                    <input type="text" inputMode="decimal" autoComplete="off" value={shown('advance')} onChange={type('advance')} disabled={saving || manyAdvances}
                        placeholder="0" className={field} />
                </label>
            </div>
            {item.diligenceAllowance > 0 && <p className="text-sm text-neutral">เว้นเบี้ยขยันว่างไว้ = คิดตามเกณฑ์ ({baht(item.diligenceAllowance)} เมื่อไม่สาย ไม่ขาด ไม่ลืมลงเวลา)</p>}
            {manyAdvances && <p className="text-sm text-neutral">เบิกล่วงหน้ามี {advances.length} รายการ แก้โดยลบรายการที่ไม่ใช้ก่อน</p>}
            <button type="submit" disabled={saving || changed.length === 0} className="min-h-12 px-4 bg-plum hover:bg-plum-2 text-cream text-base font-semibold transition-colors duration-150 disabled:bg-paper-2 disabled:text-neutral">
                {saving ? 'กำลังบันทึก…' : 'บันทึก'}
            </button>
        </form>
    );
}
