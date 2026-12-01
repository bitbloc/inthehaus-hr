import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../lib/supabaseServer';
import { supabase } from '../../../lib/supabaseClient';
import { Client } from '@/utils/lineClient';
import { BRAND } from '@/utils/brand';
import { bkkDateStr, resolveSlot, templateDow, toMinutes } from '@/utils/shiftCatalog';

// 'YYYY-MM-DD' + n days, timezone-independent
function addDaysStr(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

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
    let startDateParam, endDateParam;
    try {
      const body = await request.json();
      startDateParam = body.startDate;
      endDateParam = body.endDate;
    } catch (e) {
      // Empty or invalid body, ignore
    }

    // Week in Asia/Bangkok: Monday of the current Bangkok week unless given.
    const isDateStr = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10));
    const todayStr = bkkDateStr();
    const startStr = isDateStr(startDateParam)
      ? startDateParam.slice(0, 10)
      : addDaysStr(todayStr, -((templateDow(todayStr) + 6) % 7)); // days since Monday (display week, not a template lookup)
    const endStr = isDateStr(endDateParam) ? endDateParam.slice(0, 10) : addDaysStr(startStr, 6);

    // 1. Fetch Roster Transactions for the selected week
    const { data: schedules, error: queryError } = await supabase
      .from('roster_transactions')
      .select(`
        date,
        employee_id,
        slot_type,
        is_off,
        status,
        shift_id,
        custom_start_time,
        custom_end_time,
        employees(name, nickname, position)
      `)
      .gte('date', startStr)
      .lte('date', endStr)
      .order('date', { ascending: true });

    if (queryError) {
      throw queryError;
    }

    const { data: catalog } = await supabase.from('shifts').select('*');

    if (!schedules || schedules.length === 0) {
      return NextResponse.json({ success: false, message: "ไม่พบตารางงานในระบบสำหรับช่วงเวลานี้" });
    }

    const daysTitle = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"];
    const rosterByDateStr = {};
    const weekDates = [];

    // Initialize days of the week starting from Monday
    for (let i = 0; i < 7; i++) {
      const dateStr = addDaysStr(startStr, i);
      weekDates.push(dateStr);
      rosterByDateStr[dateStr] = new Map();
    }

    // One line per person per day; several working slots are joined.
    schedules.forEach(item => {
      if (item.is_off) return;
      const day = rosterByDateStr[item.date];
      if (!day) return;

      const slot = resolveSlot(item, catalog || []);
      const timeStr = slot.start && slot.end ? `${slot.start}-${slot.end}` : slot.start;
      const key = String(item.employee_id);
      if (!day.has(key)) {
        day.set(key, {
          name: item.employees?.nickname || item.employees?.name || 'พนักงาน',
          position: item.employees?.position || '',
          slots: []
        });
      }
      day.get(key).slots.push({ start: slot.start, time: timeStr });
    });

    const contents = [];
    const fmtDMY = d => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
    const startFmt = fmtDMY(startStr);
    const endFmt = fmtDMY(endStr);

    weekDates.forEach(dateStr => {
      const dayName = daysTitle[templateDow(dateStr)];
      const dateLabel = `${dateStr.slice(8, 10)}/${dateStr.slice(5, 7)}`;
      const staffList = Array.from((rosterByDateStr[dateStr] || new Map()).values()).map(p => ({
        name: p.name,
        position: p.position,
        time: p.slots
          .slice()
          .sort((x, y) => (toMinutes(x.start) ?? 99999) - (toMinutes(y.start) ?? 99999))
          .map(x => x.time)
          .filter(Boolean)
          .join(', ')
      }));

      // Sort staffList by position rank (Owner -> Cooking -> Bar & Floor -> Others)
      const getPositionOrder = (position) => {
        const pos = (position || '').toLowerCase().trim();
        if (pos.includes('owner')) return 1;
        if (pos.includes('cook') || pos.includes('kitchen')) return 2;
        if (pos.includes('bar') || pos.includes('floor')) return 3;
        return 4;
      };

      staffList.sort((a, b) => {
        const orderA = getPositionOrder(a.position);
        const orderB = getPositionOrder(b.position);
        if (orderA !== orderB) return orderA - orderB;
        return (a.name || '').localeCompare(b.name || '', 'th');
      });

      if (staffList.length > 0) {
        contents.push({
          type: 'box', layout: 'horizontal', margin: 'lg',
          contents: [
            { type: 'text', text: `${dayName} ${dateLabel}`, weight: 'bold', size: 'sm', color: BRAND.charcoal, flex: 2 },
            { type: 'text', text: `${staffList.length} คน`, size: 'xs', color: BRAND.neutral, align: 'end', flex: 1 }
          ]
        });
        staffList.forEach(staff => {
          contents.push({
            type: 'box', layout: 'horizontal', margin: 'xs',
            contents: [
              { type: 'text', text: `• ${staff.name}`, size: 'xs', color: BRAND.charcoal, flex: 3 },
              { type: 'text', text: staff.time || '-', size: 'xs', color: BRAND.plum, align: 'end', flex: 2, weight: 'bold' }
            ]
          });
        });
        contents.push({ type: 'separator', margin: 'sm', color: BRAND.rule });
      } else {
        contents.push({
          type: 'box', layout: 'horizontal', margin: 'lg',
          contents: [
            { type: 'text', text: `${dayName} ${dateLabel}`, weight: 'bold', size: 'sm', color: BRAND.charcoal, flex: 2 },
            { type: 'text', text: `ไม่มีคนเข้ากะ`, size: 'xs', color: BRAND.neutral, align: 'end', flex: 1 }
          ]
        });
        contents.push({ type: 'separator', margin: 'sm', color: BRAND.rule });
      }
    });

    const message = {
      type: 'flex',
      altText: `📅 ประกาศตารางงาน (${startFmt} - ${endFmt})`,
      contents: {
        type: 'bubble',
        header: {
          type: 'box', layout: 'vertical', backgroundColor: BRAND.plum, paddingAll: '20px',
          contents: [
            { type: 'text', text: 'ตารางงานประจำสัปดาห์', weight: 'bold', size: 'lg', color: BRAND.cream, wrap: true },
            { type: 'text', text: `${startFmt} - ${endFmt}`, size: 'xs', color: BRAND.onPlum2, margin: 'xs' }
          ]
        },
        body: { type: 'box', layout: 'vertical', backgroundColor: BRAND.cream, contents: contents }
      }
    };

    await Promise.all(
      GROUP_IDS.map(groupId => client.pushMessage(groupId, [message]).catch(e => console.error("LINE Push Error:", e)))
    );

    return NextResponse.json({ success: true, message: "ประกาศตารางงานและอัปเดตสถานะสำเร็จ" });

  } catch (error) {
    console.error("Schedule broadcast error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}