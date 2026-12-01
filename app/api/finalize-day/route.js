import { NextResponse } from 'next/server';
import { supabase } from '../../../lib/supabaseClient';
import { Client } from '@/utils/lineClient';
import { LATE_GRACE_MINUTES, minutesAfter } from '@/utils/attendance';
import { bkkDateStr, bkkHHMM, effectiveDaySlots, isDayOff, primarySlot, templateDow, templateRowFor } from '@/utils/shiftCatalog';
import { BRAND } from '@/utils/brand';

// Card text carries no emoji icons (brand v2).
const plainText = (t) => String(t || '').replace(/[\p{Extended_Pictographic}️‍]/gu, '').replace(/\s{2,}/g, ' ').trim();

// ✅ Group IDs (กลุ่มหลัก และ กลุ่มแผนกอื่น)
const GROUP_IDS = [
  process.env.LINE_GROUP_ID || 'C1210c7a0601b5a675060e312efe10bff',
  'C71db3c7339b11f43dc8f1ec34bf46f43'
];

const client = new Client({
  channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.CHANNEL_SECRET,
});

export async function POST(request) {
  try {
    // 1. รับวันที่ (Query Params หรือ วันนี้)
    const { searchParams } = new URL(request.url);
    const manualDate = searchParams.get('date'); // YYYY-MM-DD

    // Business day in Asia/Bangkok. Window = Bangkok midnight → next midnight for
    // check-ins; check-outs of the same business day may land up to 05:00 next day.
    const dateStr = (manualDate && /^\d{4}-\d{2}-\d{2}$/.test(manualDate)) ? manualDate : bkkDateStr();
    const startOfDayUTC = new Date(`${dateStr}T00:00:00+07:00`);
    const endOfDayUTC = new Date(startOfDayUTC.getTime() + 24 * 60 * 60 * 1000);
    const checkoutCutoffUTC = new Date(endOfDayUTC.getTime() + 5 * 60 * 60 * 1000);

    // 2. Fetch Weather (Bangkok)
    let weatherQuote = "วันนี้อากาศดี ขอให้พักผ่อนอย่างมีความสุขครับ 🌙";
    let weatherIcon = "🌙";
    try {
      const weatherRes = await fetch('https://api.open-meteo.com/v1/forecast?latitude=13.7563&longitude=100.5018&current_weather=true&timezone=Asia%2FBangkok');
      const weatherData = await weatherRes.json();
      const code = weatherData.current_weather?.weathercode;

      if (code === 0 || code === 1) {
        weatherQuote = "ฟ้าใสไร้ฝน กลับบ้านปลอดภัยนะครับ 🌌"; weatherIcon = "✨";
      } else if (code >= 2 && code <= 48) {
        weatherQuote = "วันนี้เมฆเยอะหน่อย พักผ่อนเติมพลังมนุษย์ทำงาน! ☁️"; weatherIcon = "☁️";
      } else if (code >= 51 && code <= 67) {
        weatherQuote = "ฝนตกปรอยๆ อย่าลืมกางร่มและดูแลสุขภาพด้วยนะครับ ☔"; weatherIcon = "🌧️";
      } else if (code >= 80) {
        weatherQuote = "ฝนตกหนัก! เดินทางกลับบ้านระมัดระวังด้วยนะครับ ⛈️"; weatherIcon = "⛈️";
      }
    } catch (e) { console.error("Weather fetch failed", e); }

    // 3. ตารางงานของวันนี้: roster (ทุกสถานะ) → ถ้าไม่มี ใช้ตารางประจำสัปดาห์ (อาทิตย์ = 0)
    const [{ data: rosterTxs }, { data: templates }, { data: catalog }] = await Promise.all([
      supabase.from('roster_transactions').select('*').eq('date', dateStr),
      supabase.from('employee_schedules').select('employee_id, day_of_week, shift_id, is_off').eq('day_of_week', templateDow(dateStr)),
      supabase.from('shifts').select('*')
    ]);

    const txsByEmp = new Map();
    (rosterTxs || []).forEach(tx => {
      const key = String(tx.employee_id);
      if (!txsByEmp.has(key)) txsByEmp.set(key, []);
      txsByEmp.get(key).push(tx);
    });
    const slotsFor = (empId) => effectiveDaySlots({
      txs: txsByEmp.get(String(empId)) || [],
      template: templateRowFor(templates || [], empId, dateStr),
      shifts: catalog || []
    });

    // 4. Fetch logs ของวันเป้าหมาย
    const { data: logs, error } = await supabase
      .from('attendance_logs')
      .select('*, employees(id, name, nickname, position, photo_url)')
      .gte('timestamp', startOfDayUTC.toISOString())
      .lt('timestamp', checkoutCutoffUTC.toISOString())
      .order('timestamp', { ascending: true });

    if (error) throw error;

    // 5. Process logs by employee
    const empMap = {};
    (logs || []).forEach(log => {
      const empId = log.employee_id;
      const ts = new Date(log.timestamp);
      const afterMidnight = ts >= endOfDayUTC;
      // After midnight only a check-out closing a check-in of this business day counts.
      if (afterMidnight && (log.action_type !== 'check_out' || !empMap[empId]?.checkIn)) return;

      const empPos = (log.employees?.position || '').toLowerCase();
      const isOwner = empPos.includes('owner') || empPos.includes('ceo');

      if (!empMap[empId]) {
        const slots = slotsFor(empId);
        const primary = primarySlot(slots);
        const working = slots.filter(s => !s.isOff);
        empMap[empId] = {
          name: log.employees?.name || 'Unknown',
          nickname: log.employees?.nickname ? `(${log.employees.nickname})` : '',
          position: log.employees?.position || '',
          isOwner,
          checkIn: null,
          checkOut: null,
          shift: slots.length > 0
            ? (working.length > 0
              ? working.map(s => (s.hasTime ? `${s.label} ${s.timeLabel}` : s.label)).join(', ')
              : slots[0].label)
            : (isOwner ? 'เจ้าของร้าน' : 'กะพิเศษ'),
          shiftStart: primary && !primary.isOff ? primary.start : null,
          isOff: isDayOff(slots)
        };
      }
      if (log.action_type === 'check_in') {
        if (!empMap[empId].checkIn || ts < empMap[empId].checkIn) {
          empMap[empId].checkIn = ts;
        }
      }
      if (log.action_type === 'check_out') {
        if (!empMap[empId].checkOut || ts > empMap[empId].checkOut) {
          empMap[empId].checkOut = ts;
        }
      }
    });

    const reportLines = [];
    let presentCount = 0;

    Object.values(empMap).forEach(emp => {
      // A check-out before the first check-in closes last night's shift, not today's
      if (emp.checkIn && emp.checkOut && emp.checkOut < emp.checkIn) emp.checkOut = null;
      presentCount++;
      const formatTime = (date) => (date ? bkkHHMM(date) : '-');

      const inTime = formatTime(emp.checkIn);
      const outTime = emp.checkOut ? formatTime(emp.checkOut) : '--:--';

      // Duration
      let durationStr = "";
      if (emp.checkIn && emp.checkOut) {
        const diffMs = emp.checkOut - emp.checkIn;
        const diffHrs = Math.floor(diffMs / 3600000);
        const diffMins = Math.floor((diffMs % 3600000) / 60000);
        durationStr = `${diffHrs}h ${diffMins}m`;
      }

      let status = 'ปกติ';
      let color = BRAND.plum; // normal

      if (emp.isOwner) {
        status = 'เจ้าของ';
        color = BRAND.charcoal;
      } else {
        // Late Check: เทียบกับเวลาเริ่มของกะจริงในวันนั้น
        if (emp.checkIn && emp.shiftStart) {
          const lateMins = minutesAfter(bkkHHMM(emp.checkIn), emp.shiftStart);
          if (lateMins > LATE_GRACE_MINUTES) {
            status = `สาย ${lateMins}น.`;
            color = BRAND.errorRed; // late
          }
        }

        // Check Incomplete
        if (!emp.checkOut) {
          status = 'ยังไม่ลงออก';
          color = BRAND.plum2; // pending check-out
        }
      }

      reportLines.push({
        name: `${emp.name} ${emp.nickname}`.trim(),
        time: `${inTime} - ${outTime}`,
        status: status,
        color: color,
        duration: durationStr,
        shiftName: emp.shift
      });
    });

    // 6. Construct Beautiful Flex Message
    const message = {
      type: 'flex',
      altText: `🏁 สรุปยอดลงเวลาประจำวัน: ${startOfDayUTC.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' })}`,
      contents: {
        type: 'bubble',
        size: 'mega',
        styles: {
          body: { backgroundColor: BRAND.cream },
          footer: { backgroundColor: BRAND.cream }
        },
        header: {
          type: 'box', layout: 'vertical', paddingAll: 'lg', backgroundColor: BRAND.plum,
          contents: [
            { type: 'text', text: 'สรุปลงเวลาประจำวัน', weight: 'bold', size: 'xl', color: BRAND.cream, wrap: true },
            { type: 'text', text: startOfDayUTC.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'full' }), size: 'xs', color: BRAND.onPlum2, margin: 'sm', wrap: true }
          ]
        },
        body: {
          type: 'box', layout: 'vertical', paddingAll: 'lg',
          contents: [
            // Weather note
            {
              type: 'box', layout: 'vertical', backgroundColor: BRAND.paper2, cornerRadius: 'md', paddingAll: 'md',
              contents: [
                { type: 'text', text: plainText(weatherQuote) || '-', size: 'xs', color: BRAND.muted, wrap: true }
              ]
            },
            // Stats
            {
              type: 'box', layout: 'horizontal', margin: 'lg',
              contents: [
                { type: 'text', text: 'พนักงานวันนี้', size: 'sm', color: BRAND.neutral, flex: 5 },
                { type: 'text', text: `${presentCount} คน`, size: 'sm', color: BRAND.charcoal, weight: 'bold', align: 'end', flex: 3 }
              ]
            },
            { type: 'separator', margin: 'lg', color: BRAND.rule },
            // List
            {
              type: 'box', layout: 'vertical', margin: 'lg', spacing: 'md',
              contents: reportLines.map(line => ({
                type: 'box', layout: 'vertical',
                contents: [
                  {
                    type: 'box', layout: 'horizontal', alignItems: 'center',
                    contents: [
                      { type: 'text', text: line.name || '-', size: 'sm', weight: 'bold', color: BRAND.charcoal, flex: 4, wrap: true },
                      { type: 'text', text: line.time || '-', size: 'sm', color: BRAND.charcoal, align: 'end', flex: 3 },
                      {
                        type: 'box', layout: 'vertical', flex: 2, margin: 'sm', backgroundColor: line.color, cornerRadius: 'sm', paddingAll: '2px',
                        contents: [
                          { type: 'text', text: line.status || '-', size: 'xs', color: BRAND.cream, align: 'center', weight: 'bold' }
                        ]
                      }
                    ]
                  },
                  {
                    type: 'text',
                    text: line.duration ? `${plainText(line.shiftName) || '-'}, รวม ${line.duration}` : (plainText(line.shiftName) || '-'),
                    size: 'xxs', color: BRAND.neutral, margin: 'xs', wrap: true
                  }
                ]
              }))
            }
          ]
        },
        footer: {
          type: 'box', layout: 'vertical', contents: [
            { type: 'text', text: 'Yuzu ในบ้าน', size: 'xxs', color: BRAND.neutral, align: 'center' }
          ]
        }
      }
    };

    if (presentCount > 0) {
      await Promise.all(
        GROUP_IDS.map(groupId => client.pushMessage(groupId, [message]))
      );
      return NextResponse.json({ success: true, message: "Cut-off report sent", count: presentCount });
    } else {
      return NextResponse.json({ success: true, message: "No attendance data today" });
    }

  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}