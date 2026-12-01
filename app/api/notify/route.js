import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../lib/supabaseServer';
import { supabase } from '../../../lib/supabaseClient';
import { Client } from '@/utils/lineClient';
import { BRAND } from '@/utils/brand';
import { LATE_GRACE_MINUTES, minutesAfter } from '@/utils/attendance';
import { bkkDateStr, bkkHHMM, effectiveDaySlots, primarySlot, templateDow, templateRowFor } from '@/utils/shiftCatalog';

// ✅ Group IDs (กลุ่มหลัก และ กลุ่มแผนกอื่น)
const GROUP_IDS = [
  'C1210c7a0601b5a675060e312efe10bff',
  'C71db3c7339b11f43dc8f1ec34bf46f43'
];

const client = new Client({
  channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.CHANNEL_SECRET,
});

export async function POST(request) {
  // Admin-only route: verify the Supabase Auth session sent by adminFetch().
  const auth = await requireAdmin(request);
  if (auth.response) return auth.response;
  try {
    // Today in Asia/Bangkok; window = Bangkok midnight → next midnight.
    const now = new Date();
    const todayStr = bkkDateStr(now);
    const dayStart = new Date(`${todayStr}T00:00:00+07:00`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const [{ data: logs, error }, { data: txs }, { data: templates }, { data: catalog }] = await Promise.all([
      supabase
        .from('attendance_logs')
        .select('employee_id, action_type, timestamp, employees(name)')
        .eq('action_type', 'check_in')
        .gte('timestamp', dayStart.toISOString())
        .lt('timestamp', dayEnd.toISOString())
        .order('timestamp', { ascending: true }),
      supabase.from('roster_transactions').select('*').eq('date', todayStr),
      supabase.from('employee_schedules').select('employee_id, day_of_week, shift_id, is_off').eq('day_of_week', templateDow(todayStr)),
      supabase.from('shifts').select('*')
    ]);

    if (error) throw error;

    // First check-in of the day per person (logs are ascending).
    const firstIn = new Map();
    (logs || []).forEach(log => {
      if (!firstIn.has(String(log.employee_id))) firstIn.set(String(log.employee_id), log);
    });

    const total = firstIn.size;
    let lateCount = 0;
    let names = [];

    firstIn.forEach((log, empKey) => {
      const slots = effectiveDaySlots({
        txs: (txs || []).filter(t => String(t.employee_id) === empKey),
        template: templateRowFor(templates || [], empKey, todayStr),
        shifts: catalog || []
      });
      const primary = primarySlot(slots);
      const working = primary && !primary.isOff && primary.hasTime ? primary : null;
      const shiftName = working ? working.label : (primary ? primary.label : '');
      const timeString = bkkHHMM(log.timestamp);

      if (working && minutesAfter(timeString, working.start) > LATE_GRACE_MINUTES) {
        lateCount++;
        names.push({ text: `${log.employees?.name || '-'} (สาย ${timeString})`, sub: `กะ ${shiftName || '-'}`, late: true });
      } else {
        names.push({ text: `${log.employees?.name || '-'} (ตรงเวลา ${timeString})`, sub: `กะ ${shiftName || '-'}`, late: false });
      }
    });

    const dateLabel = now.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });

    const message = {
      type: 'flex',
      altText: `สรุปการลงเวลาประจำวันที่ ${dateLabel}`,
      contents: {
        type: 'bubble',
        header: {
          type: 'box', layout: 'vertical', backgroundColor: BRAND.plum, paddingAll: '20px',
          contents: [
            { type: 'text', text: 'สรุปการลงเวลาประจำวัน', weight: 'bold', size: 'lg', color: BRAND.cream, wrap: true },
            { type: 'text', text: `วันที่ ${dateLabel}`, size: 'xs', color: BRAND.onPlum2, margin: 'xs' }
          ]
        },
        body: {
          type: 'box', layout: 'vertical', backgroundColor: BRAND.cream, paddingAll: '20px',
          contents: [
            { type: 'box', layout: 'horizontal', contents: [{ type: 'text', text: 'มาทำงาน', size: 'sm', color: BRAND.neutral, flex: 1 }, { type: 'text', text: `${total} คน`, size: 'sm', weight: 'bold', color: BRAND.charcoal, align: 'end', flex: 1 }] },
            { type: 'box', layout: 'horizontal', contents: [{ type: 'text', text: 'มาสาย', size: 'sm', color: lateCount > 0 ? BRAND.errorRed : BRAND.neutral, flex: 1 }, { type: 'text', text: `${lateCount} คน`, size: 'sm', weight: 'bold', color: lateCount > 0 ? BRAND.errorRed : BRAND.charcoal, align: 'end', flex: 1 }], margin: 'md' },
            { type: 'separator', margin: 'lg', color: BRAND.rule },
            { type: 'text', text: 'รายชื่อ', margin: 'lg', weight: 'bold', size: 'sm', color: BRAND.charcoal },
            ...names.map(item => ({
              type: 'box', layout: 'vertical', margin: 'sm',
              contents: [
                { type: 'text', text: item.text, size: 'xs', color: item.late ? BRAND.errorRed : BRAND.charcoal, weight: item.late ? 'bold' : 'regular', wrap: true },
                { type: 'text', text: item.sub, size: 'xxs', color: BRAND.neutral, margin: 'xs' }
              ]
            }))
          ]
        }
      }
    };

    if (total > 0) {
      // ✅ เปลี่ยนจาก broadcast เป็น pushMessage ระบุกลุ่ม
      await Promise.all(
        GROUP_IDS.map(groupId => client.pushMessage(groupId, [message]))
      );
      return NextResponse.json({ success: true, message: "Report sent" });
    } else {
      return NextResponse.json({ success: true, message: "No data" });
    }

  } catch (error) {
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}