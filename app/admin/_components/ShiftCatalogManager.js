"use client";

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../../../lib/supabaseClient';
import { adminFetch } from '../../../lib/adminFetch';
import { SHIFT_COLORS, activeShifts, formatDuration, hhmm, shiftColorClasses, slotMinutes } from '../../../utils/shiftCatalog';

/**
 * The ONE place to manage shifts (table `shifts`). Shared by every admin page.
 * props: { open, onClose, onChanged }   onChanged() runs after every successful change.
 * Shifts are never deleted: "ซ่อนกะ" hides one (old roster rows keep its name).
 */
export default function ShiftCatalogManager({ open, onClose, onChanged }) {
    if (!open) return null;
    return <ManagerDialog onClose={onClose} onChanged={onChanged} />;
}

const plain = (s) => String(s ?? '').replace(/[\p{Extended_Pictographic}️‍]/gu, '').replace(/\s{2,}/g, ' ').trim();

const toDraft = (s) => ({ name: s.name || '', start: hhmm(s.start_time), end: hhmm(s.end_time), color: s.color || 'slate' });
const sameDraft = (a, b) => a.name.trim() === b.name.trim() && a.start === b.start && a.end === b.end && a.color === b.color;

const inputCls = 'w-full min-h-12 px-3 border border-charcoal bg-cream text-base text-charcoal outline-none focus-visible:border-plum';

async function postShifts(payload) {
    const res = await adminFetch('/api/shifts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.message || 'บันทึกไม่สำเร็จ');
    return data;
}

/** Small bordered square in a shift tone (cream behind, so translucent tones read as on cream). */
function ToneSwatch({ colorId }) {
    const c = shiftColorClasses(colorId);
    return (
        <span className="shrink-0 p-0.5 bg-cream" aria-hidden="true">
            <span className={`block w-5 h-5 border ${c.bg} ${c.border}`} />
        </span>
    );
}

/** Tone chooser: a radiogroup of labelled swatch buttons (arrow keys move the choice). */
function ToneChooser({ labelId, value, onChange }) {
    const current = shiftColorClasses(value).id;
    const groupRef = useRef(null);
    const onKeyDown = (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const idx = SHIFT_COLORS.findIndex(col => col.id === current);
        const next = SHIFT_COLORS[(idx + step + SHIFT_COLORS.length) % SHIFT_COLORS.length];
        onChange(next.id);
        groupRef.current?.querySelector(`[data-tone="${next.id}"]`)?.focus();
    };
    return (
        <div ref={groupRef} role="radiogroup" aria-labelledby={labelId} onKeyDown={onKeyDown} className="mt-1 grid grid-cols-2 min-[400px]:grid-cols-4 gap-px bg-rule border border-rule">
            {SHIFT_COLORS.map(col => {
                const selected = col.id === current;
                return (
                    <button
                        key={col.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        data-tone={col.id}
                        onClick={() => onChange(col.id)}
                        className={`min-h-12 px-2 flex items-center gap-2 text-left text-sm transition-colors duration-150 ${selected ? 'bg-charcoal text-cream font-semibold' : 'bg-cream text-charcoal hover:bg-paper-2'}`}
                    >
                        <ToneSwatch colorId={col.id} />
                        <span className="min-w-0">{col.label}</span>
                    </button>
                );
            })}
        </div>
    );
}

function ShiftFields({ idPrefix, draft, setDraft }) {
    const mins = slotMinutes(draft.start, draft.end);
    return (
        <div className="grid grid-cols-2 sm:grid-cols-[1fr_auto_auto] gap-3">
            <label htmlFor={`${idPrefix}-name`} className="col-span-2 sm:col-span-1 text-sm text-neutral">
                ชื่อกะ
                <input id={`${idPrefix}-name`} type="text" value={draft.name} maxLength={60} onChange={e => setDraft({ ...draft, name: e.target.value })} className={`mt-1 ${inputCls}`} placeholder="เช่น กะเช้า" />
            </label>
            <label htmlFor={`${idPrefix}-start`} className="text-sm text-neutral">
                เริ่ม
                <input id={`${idPrefix}-start`} type="time" value={draft.start} onChange={e => setDraft({ ...draft, start: e.target.value })} className={`mt-1 ${inputCls} font-num`} />
            </label>
            <label htmlFor={`${idPrefix}-end`} className="text-sm text-neutral">
                เลิก
                <input id={`${idPrefix}-end`} type="time" value={draft.end} onChange={e => setDraft({ ...draft, end: e.target.value })} className={`mt-1 ${inputCls} font-num`} />
            </label>
            <div className="col-span-2 sm:col-span-3">
                <div className="flex items-baseline justify-between gap-3">
                    <span id={`${idPrefix}-tone`} className="text-sm text-neutral">โทนสี</span>
                    <span className="text-sm text-neutral">{mins ? `รวม ${formatDuration(mins)}` : ''}</span>
                </div>
                <ToneChooser labelId={`${idPrefix}-tone`} value={draft.color} onChange={color => setDraft({ ...draft, color })} />
            </div>
        </div>
    );
}

function ManagerDialog({ onClose, onChanged }) {
    const [shifts, setShifts] = useState(null); // null = loading
    const [loadError, setLoadError] = useState('');
    const [drafts, setDrafts] = useState({});
    const [newDraft, setNewDraft] = useState({ name: '', start: '10:00', end: '18:00', color: 'sky' });
    const [busyId, setBusyId] = useState(null);
    const [message, setMessage] = useState(null); // { text, type }
    const mountedRef = useRef(true);
    const headingRef = useRef(null);
    const onCloseRef = useRef(onClose);
    useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

    const load = useCallback(async () => {
        const { data, error } = await supabase.from('shifts').select('*').order('start_time');
        if (!mountedRef.current) return;
        if (error) {
            setLoadError(error.message || 'โหลดรายการกะไม่สำเร็จ');
            setShifts([]);
            return;
        }
        setLoadError('');
        setShifts(data || []);
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        load();
        headingRef.current?.focus();
        const onKey = (e) => { if (e.key === 'Escape') onCloseRef.current?.(); };
        window.addEventListener('keydown', onKey);
        return () => { mountedRef.current = false; window.removeEventListener('keydown', onKey); };
    }, [load]);

    const replaceShift = (shift) => {
        setShifts(prev => (prev || []).some(s => s.id === shift.id) ? prev.map(s => (s.id === shift.id ? shift : s)) : [...(prev || []), shift]);
        setDrafts(prev => {
            const next = { ...prev };
            delete next[shift.id];
            return next;
        });
    };

    const saveRow = async (s) => {
        const d = drafts[s.id];
        if (!d) return;
        const oldStart = hhmm(s.start_time);
        const oldEnd = hhmm(s.end_time);
        const timeChanged = d.start !== oldStart || d.end !== oldEnd;
        if (timeChanged && !confirm(`เปลี่ยนเวลา "${plain(d.name)}" เป็น ${d.start}–${d.end}?\nเวรที่ลงไว้ตั้งแต่พรุ่งนี้ที่ยังใช้เวลาเดิม ${oldStart}–${oldEnd} จะถูกปรับตามเวลาใหม่ (เวรที่ปรับเวลาเองไว้จะไม่ถูกแตะ)`)) return;
        setBusyId(s.id);
        setMessage(null);
        try {
            const data = await postShifts({ action: 'UPDATE', id: s.id, name: d.name, start_time: d.start, end_time: d.end, color: d.color });
            if (!mountedRef.current) return;
            replaceShift(data.shift);
            const n = Number(data.updatedRosterRows) || 0;
            setMessage({
                type: 'success',
                text: timeChanged && n > 0
                    ? `บันทึกกะ "${plain(data.shift.name)}" แล้ว · อัปเดตเวรที่ลงไว้ตั้งแต่พรุ่งนี้ ${n} แถวให้ตรงเวลาใหม่แล้ว`
                    : `บันทึกกะ "${plain(data.shift.name)}" แล้ว`
            });
            onChanged?.();
        } catch (e) {
            if (mountedRef.current) setMessage({ type: 'error', text: e.message });
        } finally {
            if (mountedRef.current) setBusyId(null);
        }
    };

    const setActive = async (s, isActive) => {
        setBusyId(s.id);
        setMessage(null);
        try {
            const data = await postShifts({ action: 'SET_ACTIVE', id: s.id, is_active: isActive });
            if (!mountedRef.current) return;
            replaceShift(data.shift);
            setMessage({ type: 'success', text: isActive ? `นำกะ "${plain(s.name)}" กลับมาใช้แล้ว` : `ซ่อนกะ "${plain(s.name)}" แล้ว (เวรเดิมที่ใช้กะนี้ยังแสดงชื่อเดิม)` });
            onChanged?.();
        } catch (e) {
            if (mountedRef.current) setMessage({ type: 'error', text: e.message });
        } finally {
            if (mountedRef.current) setBusyId(null);
        }
    };

    const createShift = async (e) => {
        e.preventDefault();
        if (!newDraft.name.trim()) { setMessage({ type: 'error', text: 'กรุณาใส่ชื่อกะ' }); return; }
        if (!newDraft.start || !newDraft.end) { setMessage({ type: 'error', text: 'กรุณาใส่เวลาเริ่มและเวลาเลิก' }); return; }
        setBusyId('new');
        setMessage(null);
        try {
            const data = await postShifts({ action: 'CREATE', name: newDraft.name, start_time: newDraft.start, end_time: newDraft.end, color: newDraft.color });
            if (!mountedRef.current) return;
            replaceShift(data.shift);
            setNewDraft({ name: '', start: newDraft.start, end: newDraft.end, color: newDraft.color });
            setMessage({ type: 'success', text: `เพิ่มกะ "${plain(data.shift.name)}" แล้ว` });
            onChanged?.();
        } catch (err) {
            if (mountedRef.current) setMessage({ type: 'error', text: err.message });
        } finally {
            if (mountedRef.current) setBusyId(null);
        }
    };

    const active = activeShifts(shifts || []);
    const inactive = (shifts || []).filter(s => s.is_active === false);

    const renderRow = (s, isActive) => {
        const base = toDraft(s);
        const d = drafts[s.id] || base;
        const dirty = !sameDraft(d, base);
        const c = shiftColorClasses(s.color);
        const busy = busyId === s.id;
        return (
            <li key={s.id} className={`border ${isActive ? 'border-charcoal' : 'border-rule'} bg-cream`}>
                <div className={`px-4 py-2 border-b flex items-center gap-2 ${c.bg} ${c.text} ${c.border}`}>
                    <span className="text-base font-semibold truncate">{plain(s.name)}</span>
                    <span className="font-num text-sm ml-auto shrink-0">{hhmm(s.start_time)}–{hhmm(s.end_time)}</span>
                </div>
                <div className="p-4 flex flex-col gap-3">
                    <ShiftFields idPrefix={`shift-${s.id}`} draft={d} setDraft={(next) => setDrafts(prev => ({ ...prev, [s.id]: next }))} />
                    <div className="grid grid-cols-2 gap-3">
                        {isActive ? (
                            <button type="button" onClick={() => setActive(s, false)} disabled={busy} className="min-h-12 border border-charcoal text-base text-charcoal hover:bg-paper-2 transition-colors duration-150 disabled:opacity-50">
                                ซ่อนกะ
                            </button>
                        ) : (
                            <button type="button" onClick={() => setActive(s, true)} disabled={busy} className="min-h-12 border border-charcoal text-base text-charcoal hover:bg-paper-2 transition-colors duration-150 disabled:opacity-50">
                                นำกลับมาใช้
                            </button>
                        )}
                        <button type="button" onClick={() => saveRow(s)} disabled={!dirty || busy} className={`min-h-12 text-base font-semibold transition-colors duration-150 ${dirty ? 'bg-charcoal hover:bg-charcoal-2 text-cream disabled:opacity-50' : 'bg-paper-2 text-neutral border border-rule'}`}>
                            {busy ? 'กำลังบันทึก…' : 'บันทึก'}
                        </button>
                    </div>
                </div>
            </li>
        );
    };

    return (
        <div className="brand-v2 !bg-charcoal/50 fixed inset-0 flex items-center justify-center z-[70] p-3 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="shift-manager-title">
            <div className="bg-cream border border-charcoal w-full max-w-2xl flex flex-col max-h-[92vh]">
                <div className="bg-plum text-cream flex items-stretch shrink-0">
                    <div className="flex-1 px-4 py-3 min-w-0">
                        <h3 id="shift-manager-title" ref={headingRef} tabIndex={-1} className="font-head text-2xl outline-none">จัดการกะ</h3>
                        <p className="text-sm text-on-plum-2">รายการกะที่ใช้ทั้งระบบ (ตารางงาน เช็คอิน เงินเดือน)</p>
                    </div>
                    <button type="button" onClick={onClose} className="min-w-16 px-4 border-l border-plum-3 text-base font-semibold hover:bg-plum-2 transition-colors duration-150">
                        ปิด
                    </button>
                </div>

                <div className="p-4 flex flex-col gap-4 overflow-y-auto custom-scrollbar">
                    {message && (
                        <p role="status" className={`px-4 py-3 border text-base ${message.type === 'error' ? 'border-error text-error' : 'border-charcoal text-charcoal bg-paper-2'}`}>
                            {message.text}
                        </p>
                    )}
                    {loadError && <p role="alert" className="px-4 py-3 border border-error text-base text-error">{loadError}</p>}

                    {shifts === null ? (
                        <p className="p-8 text-center text-base text-neutral">กำลังโหลดรายการกะ…</p>
                    ) : (
                        <>
                            <section aria-labelledby="shift-manager-active">
                                <h4 id="shift-manager-active" className="text-sm font-semibold text-neutral mb-2">กะที่ใช้อยู่ <span className="font-num">{active.length}</span></h4>
                                {active.length === 0 ? (
                                    <p className="px-4 py-3 border border-dashed border-rule text-base text-neutral">ยังไม่มีกะ · เพิ่มได้ด้านล่าง</p>
                                ) : (
                                    <ul className="flex flex-col gap-3">{active.map(s => renderRow(s, true))}</ul>
                                )}
                                <p className="mt-2 text-sm text-neutral">แก้เวลาแล้ว เวรที่ลงไว้ตั้งแต่พรุ่งนี้ที่ใช้เวลาเดิมจะปรับตาม · เวรที่ผ่านมาแล้วไม่เปลี่ยน</p>
                            </section>

                            {inactive.length > 0 && (
                                <details className="border border-rule">
                                    <summary className="min-h-12 px-4 flex items-center cursor-pointer text-base font-semibold text-charcoal hover:bg-paper-2">
                                        กะที่ซ่อนไว้ (<span className="font-num">{inactive.length}</span>)
                                    </summary>
                                    <ul className="p-4 pt-0 flex flex-col gap-3">{inactive.map(s => renderRow(s, false))}</ul>
                                </details>
                            )}

                            <form onSubmit={createShift} className="border border-charcoal" aria-labelledby="shift-manager-new">
                                <h4 id="shift-manager-new" className="px-4 py-2 border-b border-rule bg-paper-2 text-base font-semibold text-charcoal">เพิ่มกะใหม่</h4>
                                <div className="p-4 flex flex-col gap-3">
                                    <ShiftFields idPrefix="shift-new" draft={newDraft} setDraft={setNewDraft} />
                                    <button type="submit" disabled={busyId === 'new'} className="min-h-12 bg-plum hover:bg-plum-2 text-cream text-base font-semibold transition-colors duration-150 disabled:opacity-50">
                                        {busyId === 'new' ? 'กำลังเพิ่ม…' : 'เพิ่มกะ'}
                                    </button>
                                </div>
                            </form>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
