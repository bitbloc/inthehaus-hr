import { NextResponse } from 'next/server';
import { supabase } from '../../../lib/supabaseClient';
import { Client } from '@/utils/lineClient';
import { BRAND } from '@/utils/brand';
import { LATE_GRACE_MINUTES } from '@/utils/attendance';
import { bkkDateStr, bkkHHMM, effectiveDaySlots, primarySlot, templateDow, templateRowFor, toMinutes } from '@/utils/shiftCatalog';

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
  try {
    // 1. วันและเวลาปัจจุบัน (Asia/Bangkok ไม่ขึ้นกับ timezone ของเซิร์ฟเวอร์)
    const now = new Date();
    const todayStr = bkkDateStr(now);
    const nowMinutes = toMinutes(bkkHHMM(now));

    // ขอบเขตเวลาของวันนี้ (เที่ยงคืนเวลาไทย → ตอนนี้) สำหรับดึง attendance_logs
    const todayStartUTC = new Date(`${todayStr}T00:00:00+07:00`);
    const todayEndUTC = new Date(todayStartUTC.getTime() + 24 * 60 * 60 * 1000);

    // 2. ดึง Approved Leaves ของวันนี้ (คนลาที่อนุมัติแล้ว จะไม่ถูกนับว่าขาดงาน)
    const { data: approvedLeaves, error: leaveErr } = await supabase
      .from('leave_requests')
      .select('employee_id, leave_type')
      .eq('leave_date', todayStr)
      .eq('status', 'approved');

    // ถ้าดึงข้อมูลการลาไม่ได้ ห้ามแจ้ง "ขาดงาน" (อาจแจ้งคนที่ลาถูกต้องผิด) — หยุดที่นี่
    if (leaveErr) {
      console.error('Absence Check: cannot load approved leaves:', leaveErr);
      return NextResponse.json({ error: 'cannot load approved leaves' }, { status: 500 });
    }

    const approvedLeaveEmpIds = new Set((approvedLeaves || []).map(l => Number(l.employee_id)));

    // 3. ตารางงานของวันนี้ต่อคน: roster (ทุกสถานะ) → ถ้าคนนั้นไม่มี roster ใช้ตารางประจำสัปดาห์ (อาทิตย์ = 0)
    const [{ data: employees }, { data: transactions }, { data: templates }, { data: catalog }] = await Promise.all([
      supabase.from('employees').select('id, name, nickname, position, is_active'),
      supabase.from('roster_transactions').select('*').eq('date', todayStr),
      supabase.from('employee_schedules').select('employee_id, day_of_week, shift_id, is_off').eq('day_of_week', templateDow(todayStr)),
      supabase.from('shifts').select('*')
    ]);

    const txsByEmp = new Map();
    (transactions || []).forEach(tx => {
      const key = String(tx.employee_id);
      if (!txsByEmp.has(key)) txsByEmp.set(key, []);
      txsByEmp.get(key).push(tx);
    });

    // หนึ่งคนหนึ่งรายการ; นับว่า "ควรมาแล้ว" เมื่อเลยเวลาเริ่มกะแรก + เวลาผ่อนผัน
    const scheduledList = [];
    (employees || []).forEach(emp => {
      if (emp.is_active === false) return;
      const pos = (emp.position || '').toLowerCase();
      if (pos.includes('owner') || pos.includes('ceo') || pos.includes('develop')) return;
      // ลาที่อนุมัติแล้ววันนี้ → ไม่ใช่ขาดงาน (แม้วันนั้นจะมาจากตารางประจำสัปดาห์หรือ roster)
      if (approvedLeaveEmpIds.has(Number(emp.id))) return;

      const slots = effectiveDaySlots({
        txs: txsByEmp.get(String(emp.id)) || [],
        template: templateRowFor(templates || [], emp.id, todayStr),
        shifts: catalog || []
      });
      const primary = primarySlot(slots);
      if (!primary || primary.isOff || !primary.hasTime) return;
      if (nowMinutes < toMinutes(primary.start) + LATE_GRACE_MINUTES) return;

      scheduledList.push({
        employee_id: emp.id,
        name: emp.name || 'พนักงาน',
        nickname: emp.nickname || '',
        shift_name: primary.label,
        start_time: primary.start
      });
    });

    // กรองคนที่มีเวร แต่ต้องไม่รวมคนที่ได้รับอนุมัติลาหยุด
    const activeScheduled = scheduledList.filter(s => !approvedLeaveEmpIds.has(Number(s.employee_id)));

    if (activeScheduled.length === 0) {
      return NextResponse.json({ message: "วันนี้ไม่มีใครมีตารางงาน หรือทุกคนลาหยุดถูกต้องตามระบบ" });
    }

    // 4. ดึง "Log การเข้างาน (Attendance Logs)" ของวันนี้
    const { data: logs } = await supabase
      .from('attendance_logs')
      .select('employee_id')
      .gte('timestamp', todayStartUTC.toISOString())
      .lt('timestamp', todayEndUTC.toISOString());

    // สร้าง Set ของ ID คนที่ลงเวลาเข้างานแล้ว
    const presentEmployeeIds = new Set((logs || []).map(l => Number(l.employee_id)));

    // 5. หาคนหาย (คนมีเวรที่ไม่ได้ลา และยังไม่ได้ลงเวลา)
    const absentList = activeScheduled.filter(s => !presentEmployeeIds.has(Number(s.employee_id)));

    if (absentList.length === 0) {
      return NextResponse.json({ message: "ทุกคนเข้างานครบตามตารางแล้ว" });
    }

    // 6. จัดรูปแบบ Flex Message แจ้งเตือน
    const dateString = now.toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' });

    const namesText = absentList.map(a =>
      `• ${a.name} ${a.nickname ? `(${a.nickname})` : ''} \n  (รอเข้า: ${a.shift_name} ${a.start_time ? a.start_time.slice(0, 5) : ''})`
    ).join('\n');

    const message = {
      type: 'flex',
      altText: `⚠️ แจ้งเตือนยังไม่ลงเวลาเข้างาน (${absentList.length} คน)`,
      contents: {
        type: 'bubble',
        header: {
          type: 'box',
          layout: 'vertical',
          backgroundColor: BRAND.plum,
          paddingAll: '20px',
          contents: [
            { type: 'text', text: 'ยังไม่ลงเวลาเข้างาน', color: BRAND.cream, weight: 'bold', size: 'lg', wrap: true },
            { type: 'text', text: `ประจำวัน${dateString}`, color: BRAND.onPlum2, size: 'xs', margin: 'xs', wrap: true }
          ]
        },
        body: {
          type: 'box',
          layout: 'vertical',
          backgroundColor: BRAND.cream,
          paddingAll: '20px',
          contents: [
            {
              type: 'text',
              text: `ขาด ${absentList.length} คน`,
              weight: 'bold',
              size: 'md',
              color: BRAND.errorRed
            },
            { type: 'separator', margin: 'md', color: BRAND.rule },
            {
              type: 'text',
              text: namesText || '-',
              wrap: true,
              margin: 'md',
              size: 'sm',
              color: BRAND.charcoal,
              lineSpacing: '4px'
            }
          ]
        },
        footer: {
          type: 'box',
          layout: 'vertical',
          backgroundColor: BRAND.cream,
          contents: [
            { type: 'text', text: 'Yuzu ในบ้าน', size: 'xxs', color: BRAND.neutral, align: 'center' }
          ]
        }
      }
    };

    // 7. ส่งเข้ากลุ่ม LINE
    await Promise.all(
      GROUP_IDS.map(groupId => client.pushMessage(groupId, [message]))
    );

    return NextResponse.json({ success: true, absent_count: absentList.length, absent_list: absentList });

  } catch (error) {
    console.error("Absence Check Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}