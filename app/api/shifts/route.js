import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../lib/supabaseServer';
import { SHIFT_COLORS, bkkDateStr, hhmm } from '../../../utils/shiftCatalog';

/**
 * Shift catalog writes (the `shifts` table is the only shift catalog).
 * Admin only. Shifts are never deleted: they are hidden (is_active = false) so
 * old roster rows keep their name and colour.
 *
 * POST { action: 'CREATE', name, start_time, end_time, color }
 * POST { action: 'UPDATE', id, name?, start_time?, end_time?, color? }
 *      → when the time changes, roster rows from tomorrow on (Bangkok) that use
 *        this shift with exactly the OLD time follow the new time. Rows the owner
 *        adjusted by hand are left alone.  Returns { success, shift, updatedRosterRows }
 * POST { action: 'SET_ACTIVE', id, is_active }
 */

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/;
const COLOR_IDS = SHIFT_COLORS.map(c => c.id);

class InputError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function cleanName(v) {
    const name = typeof v === 'string' ? v.trim() : '';
    if (!name) throw new InputError('กรุณาใส่ชื่อกะ');
    if (name.length > 60) throw new InputError('ชื่อกะยาวเกินไป (ไม่เกิน 60 ตัวอักษร)');
    return name;
}

function cleanTime(v, label) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!TIME_RE.test(s)) throw new InputError(`${label}ต้องเป็นเวลาแบบ HH:MM`);
    return s.slice(0, 5);
}

function cleanColor(v) {
    if (v === undefined || v === null || v === '') return 'slate';
    if (!COLOR_IDS.includes(v)) throw new InputError('สีของกะไม่ถูกต้อง');
    return v;
}

function cleanId(v) {
    const id = typeof v === 'number' ? v : (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN);
    if (!Number.isInteger(id) || id <= 0) throw new InputError('ไม่พบรหัสกะ');
    return id;
}

function checkTimes(start, end) {
    if (start === end) throw new InputError('เวลาเริ่มและเวลาเลิกต้องไม่เท่ากัน');
}

/** 409 when another ACTIVE shift already has the same name + start + end. */
async function assertNoDuplicate(db, { id = null, name, start, end }) {
    const { data, error } = await db
        .from('shifts')
        .select('id, name, start_time, end_time, is_active');
    if (error) throw error;
    const dup = (data || []).find(s =>
        s.is_active !== false &&
        (id === null || Number(s.id) !== Number(id)) &&
        String(s.name || '').trim() === name &&
        hhmm(s.start_time) === start &&
        hhmm(s.end_time) === end
    );
    if (dup) {
        throw new InputError(`มีกะ "${name}" ${start}–${end} ที่ใช้งานอยู่แล้ว`, 409);
    }
}

async function loadShift(db, id) {
    const { data, error } = await db
        .from('shifts')
        .select('*')
        .eq('id', id)
        .maybeSingle();
    if (error) throw error;
    if (!data) throw new InputError('ไม่พบกะนี้ในระบบ', 404);
    return data;
}

export async function POST(request) {
    const auth = await requireAdmin(request);
    if (auth.response) return auth.response;
    const db = auth.db;

    try {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') throw new InputError('ข้อมูลที่ส่งมาไม่ถูกต้อง');
        const { action } = body;

        if (action === 'CREATE') {
            const name = cleanName(body.name);
            const start = cleanTime(body.start_time, 'เวลาเริ่ม');
            const end = cleanTime(body.end_time, 'เวลาเลิก');
            checkTimes(start, end);
            const color = cleanColor(body.color);
            await assertNoDuplicate(db, { name, start, end });

            const { data: shift, error } = await db
                .from('shifts')
                .insert({ name, start_time: start, end_time: end, color, is_active: true })
                .select()
                .single();
            if (error) throw error;
            return NextResponse.json({ success: true, shift });
        }

        if (action === 'UPDATE') {
            const id = cleanId(body.id);
            const old = await loadShift(db, id);

            const name = body.name !== undefined ? cleanName(body.name) : cleanName(old.name);
            const start = body.start_time !== undefined ? cleanTime(body.start_time, 'เวลาเริ่ม') : hhmm(old.start_time);
            const end = body.end_time !== undefined ? cleanTime(body.end_time, 'เวลาเลิก') : hhmm(old.end_time);
            if (!start || !end) throw new InputError('กะนี้ยังไม่มีเวลาเริ่ม–เลิก กรุณาใส่ให้ครบ');
            checkTimes(start, end);
            const color = body.color !== undefined ? cleanColor(body.color) : (COLOR_IDS.includes(old.color) ? old.color : 'slate');

            if (old.is_active !== false) await assertNoDuplicate(db, { id, name, start, end });

            const oldStart = hhmm(old.start_time);
            const oldEnd = hhmm(old.end_time);
            const timeChanged = start !== oldStart || end !== oldEnd;

            const patch = { name, color };
            if (start !== oldStart) patch.start_time = start;
            if (end !== oldEnd) patch.end_time = end;

            const { data: shift, error } = await db
                .from('shifts')
                .update(patch)
                .eq('id', id)
                .select()
                .single();
            if (error) throw error;

            let updatedRosterRows = 0;
            if (timeChanged && oldStart && oldEnd) {
                // Rows from tomorrow (Bangkok) that still carry the old standard time.
                const { data: moved, error: rErr } = await db
                    .from('roster_transactions')
                    .update({ custom_start_time: start, custom_end_time: end, updated_at: new Date().toISOString() })
                    .gt('date', bkkDateStr())
                    .eq('shift_id', id)
                    .eq('is_off', false)
                    .eq('custom_start_time', oldStart)
                    .eq('custom_end_time', oldEnd)
                    .select('id');
                if (rErr) {
                    // Compensate: put the shift row back as it was, so the catalog and the
                    // roster never end up half-changed and the owner can simply retry.
                    console.error('Roster rows not updated, reverting shift:', rErr);
                    const { data: reverted, error: revErr } = await db
                        .from('shifts')
                        .update({ name: old.name, color: old.color, start_time: old.start_time, end_time: old.end_time })
                        .eq('id', id)
                        .select()
                        .single();
                    if (revErr) {
                        console.error('Shift revert failed:', revErr);
                        return NextResponse.json({
                            success: false,
                            shift,
                            updatedRosterRows: 0,
                            message: `บันทึกกะแล้ว แต่ปรับเวลาในตารางเวรที่ลงไว้ไม่สำเร็จ และย้อนกะกลับไม่ได้: ${rErr.message}`
                        }, { status: 500 });
                    }
                    return NextResponse.json({
                        success: false,
                        shift: reverted,
                        updatedRosterRows: 0,
                        message: `ยังไม่ได้บันทึก: ปรับเวลาในตารางเวรที่ลงไว้ไม่สำเร็จ (${rErr.message}) กรุณาลองใหม่`
                    }, { status: 500 });
                }
                updatedRosterRows = (moved || []).length;
            }

            return NextResponse.json({ success: true, shift, updatedRosterRows });
        }

        if (action === 'SET_ACTIVE') {
            const id = cleanId(body.id);
            if (typeof body.is_active !== 'boolean') throw new InputError('ต้องระบุว่าจะซ่อนหรือนำกะกลับมาใช้');
            const old = await loadShift(db, id);

            if (body.is_active && old.is_active === false) {
                const name = String(old.name || '').trim();
                const start = hhmm(old.start_time);
                const end = hhmm(old.end_time);
                if (name && start && end) await assertNoDuplicate(db, { id, name, start, end });
            }

            const { data: shift, error } = await db
                .from('shifts')
                .update({ is_active: body.is_active })
                .eq('id', id)
                .select()
                .single();
            if (error) throw error;
            return NextResponse.json({ success: true, shift });
        }

        throw new InputError('Invalid action');
    } catch (error) {
        if (error instanceof InputError) {
            return NextResponse.json({ success: false, message: error.message }, { status: error.status });
        }
        console.error('Shifts API Error:', error);
        return NextResponse.json({ success: false, message: error.message || 'เกิดข้อผิดพลาด' }, { status: 500 });
    }
}
