// The staff's own latest punches, read fresh from the database.
//
// GET /api/checkins/mine?userId=<LINE user id>
// /checkin uses it to (1) show "your records" with the time the server stored, and
// (2) find out whether a punch was saved when its answer never reached the phone.
// Times are sent as Asia/Bangkok text plus the server clock, so nothing depends on
// the phone's own clock.

import { NextResponse } from 'next/server';
import { supabase } from '../../../../lib/supabaseClient';
import { bkkDateStr, bkkHHMM } from '../../../../utils/shiftCatalog';
import { MY_LOG_HOURS, MY_LOG_LIMIT, toPunchRecord } from '../../../../utils/punchProof';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store, max-age=0' };

export async function GET(request) {
    try {
        const userId = new URL(request.url).searchParams.get('userId') || '';
        // The id goes into a PostgREST filter string: letters, digits, _ and - only.
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
            return NextResponse.json({ success: false, error: 'Missing user identity' }, { status: 400, headers: noStore });
        }

        const { data: employee, error: empErr } = await supabase
            .from('employees')
            .select('id, is_active')
            .or(`line_user_id.eq.${userId},line_bot_id.eq.${userId}`)
            .maybeSingle();

        if (empErr) throw empErr;
        if (!employee) {
            return NextResponse.json({ success: false, error: 'ไม่พบข้อมูลพนักงานในระบบ' }, { status: 404, headers: noStore });
        }

        const serverNow = new Date();
        const since = new Date(serverNow.getTime() - MY_LOG_HOURS * 60 * 60 * 1000).toISOString();

        const { data: rows, error: logErr } = await supabase
            .from('attendance_logs')
            .select('id, action_type, timestamp, photo_url, verification_method')
            .eq('employee_id', employee.id)
            .gte('timestamp', since)
            .order('timestamp', { ascending: false })
            .limit(MY_LOG_LIMIT);

        if (logErr) throw logErr;

        return NextResponse.json({
            success: true,
            serverTime: serverNow.toISOString(),
            serverDate: bkkDateStr(serverNow),
            serverClock: bkkHHMM(serverNow),
            logs: (rows || []).map(toPunchRecord)
        }, { headers: noStore });
    } catch (error) {
        console.error('[checkins/mine]', error);
        return NextResponse.json(
            { success: false, error: 'อ่านบันทึกจากระบบไม่สำเร็จ กรุณาลองใหม่' },
            { status: 500, headers: noStore }
        );
    }
}
