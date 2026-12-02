"use client";
import React, { useState } from "react";

// A staff member who switched LINE accounts registers again and shows up as a new
// pending request. This moves that new LINE onto their existing profile instead of
// creating a second employee.
export default function LinkLineModal({ pending, employees = [], busy = false, onClose, onConfirm }) {
    // The caller keys this component by the pending row, so the choice resets per request.
    const [targetId, setTargetId] = useState("");

    if (!pending) return null;

    const candidates = employees.filter(e => e.id !== pending.id && e.is_active !== false);
    const target = candidates.find(e => String(e.id) === String(targetId));

    return (
        <div className="fixed inset-0 z-[60] bg-charcoal/50 flex items-center justify-center p-4">
            <div className="bg-cream border border-charcoal w-full max-w-md">
                <div className="px-5 py-4 border-b border-rule bg-paper-2 flex justify-between items-center">
                    <h3 className="text-base font-semibold text-charcoal">ผูก LINE ใหม่กับพนักงานเดิม</h3>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={busy}
                        className="min-h-11 px-3 text-sm font-semibold text-charcoal border border-rule hover:border-charcoal cursor-pointer disabled:opacity-50"
                    >ปิด</button>
                </div>

                <div className="p-5 space-y-4">
                    <p className="text-sm text-charcoal leading-relaxed">
                        <span className="font-semibold">{pending.name || "ผู้สมัครใหม่"}</span> สมัครเข้ามาด้วย LINE บัญชีใหม่
                        เลือกพนักงานเดิมที่เป็นคนเดียวกัน
                    </p>

                    <div>
                        <label htmlFor="link-line-target" className="block text-xs font-semibold text-neutral mb-1.5">
                            พนักงานเดิม
                        </label>
                        <select
                            id="link-line-target"
                            value={targetId}
                            onChange={e => setTargetId(e.target.value)}
                            disabled={busy}
                            className="w-full p-2.5 border border-rule focus:border-charcoal outline-none bg-cream text-charcoal text-sm cursor-pointer"
                        >
                            <option value="">เลือกพนักงาน</option>
                            {candidates.map(e => (
                                <option key={e.id} value={e.id}>
                                    {e.name}{e.nickname ? ` (${e.nickname})` : ""}{e.position ? ` · ${e.position}` : ""}
                                </option>
                            ))}
                        </select>
                    </div>

                    <ul className="text-xs text-neutral leading-relaxed list-disc list-inside space-y-0.5 bg-paper-2 border border-rule p-3">
                        <li>{target ? target.name : "พนักงานเดิม"} จะลงเวลาด้วย LINE ใหม่ได้ทันที</li>
                        <li>ประวัติลงเวลา ตารางงาน และค่าจ้างเดิมอยู่ครบ</li>
                        <li>LINE เก่าจะใช้เข้าระบบไม่ได้อีก และคำขอสมัครใหม่นี้จะถูกลบ</li>
                    </ul>
                </div>

                <div className="px-5 py-4 border-t border-rule flex justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={busy}
                        className="min-h-11 px-4 text-sm font-semibold text-charcoal hover:bg-paper-2 cursor-pointer disabled:opacity-50"
                    >ยกเลิก</button>
                    <button
                        type="button"
                        onClick={() => target && onConfirm(pending, target)}
                        disabled={!target || busy}
                        className="min-h-11 px-5 text-sm font-semibold text-cream bg-charcoal border border-charcoal hover:bg-charcoal-2 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >{busy ? "กำลังผูก LINE..." : "ผูก LINE กับคนนี้"}</button>
                </div>
            </div>
        </div>
    );
}
