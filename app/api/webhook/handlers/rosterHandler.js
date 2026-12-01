import { format, parseISO } from 'date-fns';
import { getEffectiveRoster } from '../../../../utils/roster';
import { LATE_GRACE_MINUTES, minutesAfter } from '../../../../utils/attendance';
import { getEmployeeByLineId, checkIsBoss } from '../../../../utils/memory';
import { getServiceClient } from '../../../../lib/supabaseServer';
import { buildPayloadPostbackData, readPostbackPayload, PAYLOAD_TOO_LONG_TEXT } from '../../../../utils/postbackPayload';
import { BRAND } from '@/utils/brand';
import {
  bkkDateStr,
  bkkHHMM,
  effectiveDaySlots,
  normalizeRosterRow,
  primarySlot,
  RosterValidationError,
  shiftColorClasses,
  templateDow,
  templateRowFor
} from '../../../../utils/shiftCatalog';
import { buildLeaveCells } from '../../../../utils/leaveRoster';

// LINE webhook has no user session: use the service-role client (falls back to anon until
// SUPABASE_SERVICE_ROLE_KEY is set) so roster writes keep working once anon writes are revoked.
const supabase = getServiceClient();

/** 'YYYY-MM-DD' + n days, timezone-independent */
function addDaysStr(dateStr, n) {
  const d = new Date(`${String(dateStr).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the (display) week that contains dateStr — a week boundary, not a template lookup */
function mondayOfWeek(dateStr) {
  return addDaysStr(dateStr, -((templateDow(dateStr) + 6) % 7));
}

/** The shift catalog, fetched once per handler call */
async function loadShiftCatalog() {
  const { data, error } = await supabase.from('shifts').select('*');
  if (error) console.error('Shift catalog fetch error:', error);
  return data || [];
}

/** a shift_id only when it exists in the catalog, else null (unknown ids count as missing) */
function knownShiftId(shiftId, catalog) {
  if (shiftId === null || shiftId === undefined || shiftId === '') return null;
  return (catalog || []).some(sh => String(sh.id) === String(shiftId)) ? shiftId : null;
}

/** Upsert normalized roster rows; returns the Supabase error (or null) */
async function upsertRosterRows(rows) {
  const { error } = await supabase
    .from('roster_transactions')
    .upsert(rows, { onConflict: 'employee_id, date, slot_type' });
  return error || null;
}

/**
 * Replace whole cells ({ employee_id, date, transactions }, the /api/roster/bulk
 * SAVE_CELLS shape) with the service client, in the same safe order as the API:
 * upsert the new rows first, then delete that cell's rows whose slot_type is not in
 * the new set (legacy NULL slot_type included). A cell whose rows all fail validation
 * is left untouched (never emptied). Returns the upsert error (or null); a failed
 * stale-row delete is logged only, like before.
 */
async function writeRosterCells(cells, catalog) {
  const normalized = [];
  for (const c of cells || []) {
    const bySlot = new Map();
    for (const t of c.transactions || []) {
      try {
        const row = normalizeRosterRow({ ...t, employee_id: c.employee_id, date: c.date }, catalog);
        bySlot.set(row.slot_type, row);
      } catch (err) {
        if (!(err instanceof RosterValidationError)) throw err;
        console.error('Roster row skipped:', err.message);
      }
    }
    if (bySlot.size > 0) normalized.push(Array.from(bySlot.values()));
  }

  const allRows = normalized.flat();
  if (allRows.length === 0) return null;
  const error = await upsertRosterRows(allRows);
  if (error) return error;

  for (const rows of normalized) {
    const { employee_id, date } = rows[0];
    const keep = new Set(rows.map(r => r.slot_type));
    const { data: existing, error: exErr } = await supabase
      .from('roster_transactions')
      .select('id, slot_type')
      .eq('employee_id', employee_id)
      .eq('date', date);
    if (exErr) {
      console.error('Reading cell rows failed:', exErr);
      continue;
    }
    const staleIds = (existing || []).filter(r => !keep.has(r.slot_type)).map(r => r.id);
    if (staleIds.length === 0) continue;
    const { error: delErr } = await supabase.from('roster_transactions').delete().in('id', staleIds);
    if (delErr) console.error('Removing stale slots of a cell failed:', delErr);
  }
  return null;
}

/**
 * Whole day off for one employee (the leaver cell of utils/leaveRoster): exactly one
 * MAIN OFF row; any other slot of that day (SPLIT / OVERTIME) is removed.
 */
async function markDayOff(employeeId, date, catalog) {
  const { cells } = buildLeaveCells({ leaverId: employeeId, dateStr: date, shifts: catalog });
  return writeRosterCells(cells, catalog);
}

/** Monday-Sunday of next week (Bangkok), the range AUTO_GENERATE fills. */
export function nextRosterWeek(startDateStr) {
  const monStr = startDateStr
    ? String(startDateStr).slice(0, 10)
    : addDaysStr(mondayOfWeek(bkkDateStr()), 7);
  // parseISO of a date-only string is local midnight, so format() gives back the same date.
  return { targetMon: parseISO(monStr), targetSun: parseISO(addDaysStr(monStr, 6)) };
}

export function autoGenerateSummaryText(targetMon, targetSun) {
  return `จัดตารางสัปดาห์หน้าอัตโนมัติ (${format(targetMon, 'dd/MM')} - ${format(targetSun, 'dd/MM')})
ยูซุจะสร้างกะงานใหม่ทับตารางเดิมของสัปดาห์นั้น และนำเข้าใบลาที่อนุมัติแล้ว
กดยืนยันเพื่อสร้างครับ`;
}

/** Confirm card for a roster action; the button carries `postbackData` (see utils/postbackPayload). */
export function buildRosterConfirmMessage(summaryText, isBossUser, postbackData) {
  const confirmFlex = {
    type: 'bubble',
    styles: {
      body: { backgroundColor: BRAND.cream },
      footer: { backgroundColor: BRAND.cream }
    },
    header: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '20px',
      backgroundColor: BRAND.plum,
      contents: [
        { type: 'text', text: 'ยืนยันการแก้ตารางงาน', color: BRAND.cream, weight: 'bold', size: 'md', wrap: true },
        { type: 'text', text: isBossUser ? 'คำสั่งจากบอส' : 'คำขอรอบอสอนุมัติ', color: BRAND.onPlum2, size: 'xs', margin: 'xs' }
      ]
    },
    body: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '20px',
      contents: [
        { type: 'text', text: summaryText || '-', wrap: true, size: 'sm', color: BRAND.charcoal },
        { type: 'text', text: isBossUser ? 'ตรวจรายละเอียดก่อนกดยืนยันครับ' : 'ตรวจว่าข้อมูลถูกต้อง แล้วกดส่งให้บอสพิจารณาครับ', margin: 'md', size: 'xs', color: BRAND.neutral, wrap: true }
      ]
    },
    footer: {
      type: 'box',
      layout: 'horizontal',
      paddingAll: '15px',
      spacing: 'sm',
      contents: [
        { type: 'button', style: 'primary', color: BRAND.charcoal, action: { type: 'postback', label: isBossUser ? 'ยืนยันแก้ตาราง' : 'ยืนยันส่งคำขอ', data: postbackData } },
        { type: 'button', style: 'secondary', color: BRAND.paper2, action: { type: 'postback', label: 'ยกเลิก', data: 'action=cancel_roster' } }
      ]
    }
  };
  return { type: 'flex', altText: isBossUser ? '👑 บอสสั่งแก้ตาราง' : '📝 ยืนยันข้อมูลตารางงาน', contents: confirmFlex };
}

// Roster calendar cell colours. LINE Flex needs hex: they come from the same
// SHIFT_COLORS entry the web uses (utils/shiftCatalog, `hex`), so web and LINE share
// one colour source. Each cell also carries the catalog shift name.
const CELL_WORK = { bg: BRAND.paper2, borderColor: BRAND.rule, textColor: BRAND.plum };

/** Flex cell style for a catalog colour id; CELL_WORK when that colour has no hex */
function cellStyleForColor(colorId) {
  const hex = shiftColorClasses(colorId)?.hex;
  if (!hex || !hex.bg) return CELL_WORK;
  return { bg: hex.bg, borderColor: hex.border || hex.bg, textColor: hex.text || CELL_WORK.textColor };
}

/** Short cell label: the catalog name; a time with no catalog shift shows as "HH-HH" */
function cellSlotLabel(slot) {
  const unnamed = !slot.shift && slot.hasTime && slot.name === `กะ ${slot.start}–${slot.end}`;
  if (unnamed) return `${slot.start.slice(0, 2)}-${slot.end.slice(0, 2)}`;
  return slot.name || 'กะ';
}

/** One calendar cell for one employee-day. `slots` = effectiveDaySlots of that day. */
function getCellColorsAndLabels(slots, leaveRequest) {
  if (leaveRequest) {
    let label = 'ลา';
    let time1 = 'ลาหยุด';

    if (leaveRequest.leave_type === 'vacation') {
      label = 'พัก';
      time1 = 'พักร้อน';
    } else if (leaveRequest.leave_type === 'sick') {
      label = 'ป่วย';
      time1 = 'ลาป่วย';
    } else if (leaveRequest.leave_type === 'business') {
      label = 'กิจ';
      time1 = 'ลากิจ';
    }

    return { bg: BRAND.cream, borderColor: BRAND.rule, textColor: BRAND.charcoal, text: `${label}\n${time1}` };
  }

  const working = (slots || []).filter(s => !s.isOff);
  if (working.length === 0) {
    return { bg: BRAND.cream, borderColor: BRAND.rule, textColor: BRAND.neutral, text: 'OFF\nหยุด' };
  }

  const style = cellStyleForColor((primarySlot(working) || working[0]).color);
  // One slot keeps the old 3-line cell (name / start / end); several slots list each one.
  const text = working.length === 1
    ? [cellSlotLabel(working[0]), working[0].start, working[0].end].filter(Boolean).join('\n')
    : working.map(s => [cellSlotLabel(s), s.hasTime ? `${s.start}-${s.end}` : ''].filter(Boolean).join('\n')).join('\n');

  return { ...style, text };
}

function formatLeaveRequestBubble(l, isHistory = false, showReason = false) {
  const empName = l.employees?.nickname || l.employees?.name || 'พนักงาน';
  const empPosition = l.employees?.position || 'ทั่วไป';
  const dateStr = l.leave_date ? format(parseISO(l.leave_date), 'dd/MM/yyyy') : '-';

  let typeText = 'ลาหยุด';
  if (l.leave_type === 'sick') typeText = 'ลาป่วย';
  else if (l.leave_type === 'business') typeText = 'ลากิจ';
  else if (l.leave_type === 'vacation') typeText = 'พักร้อน';

  const repEmp = l.replacement_employee;
  const replacementName = repEmp ? `${repEmp.name} (${repEmp.nickname || "-"})` : '-';
  const reasonText = l.reason || '-';

  // Status label on the plum header: pending plum-2, approved cream, rejected red
  let statusLabel = 'รออนุมัติ';
  let statusBg = BRAND.plum2;
  let statusText = BRAND.cream;
  if (l.status === 'approved') {
    statusLabel = 'อนุมัติแล้ว';
    statusBg = BRAND.cream;
    statusText = BRAND.plum;
  } else if (l.status === 'rejected') {
    statusLabel = 'ไม่อนุมัติ';
    statusBg = BRAND.errorRed;
    statusText = BRAND.cream;
  }

  const row = (label, value, extra = {}) => ({
    type: 'box',
    layout: 'horizontal',
    contents: [
      { type: 'text', text: label, color: BRAND.neutral, size: 'sm', flex: 3 },
      { type: 'text', text: value || '-', color: BRAND.charcoal, size: 'sm', flex: 5, align: 'end', wrap: true, ...extra }
    ]
  });

  const bubble = {
    type: 'bubble',
    size: 'mega',
    styles: {
      body: { backgroundColor: BRAND.cream },
      footer: { backgroundColor: BRAND.cream }
    },
    header: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '20px',
      backgroundColor: BRAND.plum,
      contents: [
        {
          type: 'text',
          text: isHistory ? 'ประวัติการลา' : 'คำขอลา',
          weight: 'bold',
          size: 'md',
          color: BRAND.cream
        },
        {
          type: 'box',
          layout: 'horizontal',
          margin: 'sm',
          spacing: 'sm',
          contents: [
            {
              type: 'text',
              text: `${empName}, ${empPosition}`,
              color: BRAND.onPlum2,
              size: 'xs',
              flex: 1,
              gravity: 'center',
              wrap: true
            },
            {
              type: 'box',
              layout: 'vertical',
              flex: 0,
              backgroundColor: statusBg,
              cornerRadius: '4px',
              paddingStart: '8px',
              paddingEnd: '8px',
              paddingTop: '2px',
              paddingBottom: '2px',
              contents: [
                { type: 'text', text: statusLabel, color: statusText, weight: 'bold', size: 'xxs' }
              ]
            }
          ]
        }
      ]
    },
    body: {
      type: 'box',
      layout: 'vertical',
      paddingAll: '20px',
      spacing: 'sm',
      contents: [
        row('วันที่ลา', dateStr, { weight: 'bold' }),
        row('ประเภท', typeText),
        row('คนแทน', replacementName),
        // The reason is private: shown only in a 1:1 chat, never on a group card.
        ...(showReason ? [{
          type: 'box',
          layout: 'vertical',
          margin: 'md',
          paddingAll: '12px',
          cornerRadius: '6px',
          backgroundColor: BRAND.paper2,
          contents: [
            { type: 'text', text: 'เหตุผลที่ลา', color: BRAND.neutral, size: 'xs', weight: 'bold' },
            { type: 'text', text: reasonText, color: BRAND.charcoal, size: 'sm', wrap: true, margin: 'xs' }
          ]
        }] : [])
      ]
    }
  };

  // Add footer buttons only if status is pending (so it can be approved/rejected)
  if (l.status === 'pending') {
    bubble.footer = {
      type: 'box',
      layout: 'horizontal',
      paddingAll: '15px',
      spacing: 'sm',
      contents: [
        {
          type: 'button',
          style: 'primary',
          color: BRAND.charcoal,
          action: {
            type: 'postback',
            label: 'อนุมัติ',
            data: `action=approve_leave&id=${l.id}`
          }
        },
        {
          type: 'button',
          style: 'secondary',
          color: BRAND.paper2,
          action: {
            type: 'postback',
            label: 'ไม่อนุมัติ',
            data: `action=reject_leave&id=${l.id}`
          }
        }
      ]
    };
  }

  return bubble;
}

export async function generateStCalendarFlex(start) {
  // `start` is a local-midnight Date (parseISO of 'YYYY-MM-DD') or a 'YYYY-MM-DD' string.
  const startStr = typeof start === 'string' ? start.slice(0, 10) : format(start, 'yyyy-MM-dd');
  const isNextWeek = startStr > mondayOfWeek(bkkDateStr());

  // 1. Fetch active employees
  const { data: employees, error: empErr } = await supabase
      .from('employees')
      .select('id, name, nickname, position, employment_status, is_active')
      .eq('is_active', true)
      .order('name', { ascending: true });

  if (empErr) {
      console.error("Error fetching employees:", empErr);
      return null;
  }

  // Sort employees by position rank (Owner -> Cooking -> Bar & Floor -> Others)
  const getPositionOrder = (position) => {
      const pos = (position || '').toLowerCase().trim();
      if (pos.includes('owner')) return 1;
      if (pos.includes('cook') || pos.includes('kitchen')) return 2;
      if (pos.includes('bar') || pos.includes('floor')) return 3;
      return 4;
  };

  employees.sort((a, b) => {
      const orderA = getPositionOrder(a.position);
      const orderB = getPositionOrder(b.position);
      if (orderA !== orderB) return orderA - orderB;
      return (a.nickname || a.name || '').localeCompare(b.nickname || b.name || '', 'th');
  });

  // 2. Fetch rosters for the 7 days in a single batch query
  const dateStrings = [];
  const daysHeader = [];
  const shortDays = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];

  for (let i = 0; i < 7; i++) {
      const dateStr = addDaysStr(startStr, i);
      dateStrings.push(dateStr);
      daysHeader.push({
          day: shortDays[templateDow(dateStr)],
          date: `${dateStr.slice(8, 10)}/${dateStr.slice(5, 7)}`
      });
  }

  // Roster rows of every status; days without any row fall back to the weekly template.
  const [txRes, leaveRes, schedRes, catalog] = await Promise.all([
      supabase
          .from('roster_transactions')
          .select('employee_id, date, is_off, slot_type, shift_id, custom_start_time, custom_end_time')
          .in('date', dateStrings),
      supabase
          .from('leave_requests')
          .select('id, employee_id, leave_date, leave_type, reason, status')
          .in('leave_date', dateStrings)
          .eq('status', 'approved'),
      supabase
          .from('employee_schedules')
          .select('employee_id, day_of_week, shift_id, is_off'),
      loadShiftCatalog()
  ]);

  const transactions = txRes.data;
  const weekLeaves = leaveRes.data;
  const templates = schedRes.data || [];

  // Map transactions and leave requests by employee_id and date
  const txMap = {}; // employee_id -> dateStr -> [tx, ...] (MAIN + SPLIT/OT)
  const leaveMap = {}; // employee_id -> dateStr -> leaveObj
  employees.forEach(emp => {
      txMap[emp.id] = {};
      leaveMap[emp.id] = {};
  });

  if (transactions) {
      transactions.forEach(tx => {
          if (txMap[tx.employee_id]) {
              if (!txMap[tx.employee_id][tx.date]) txMap[tx.employee_id][tx.date] = [];
              txMap[tx.employee_id][tx.date].push(tx);
          }
      });
  }

  if (weekLeaves) {
      weekLeaves.forEach(l => {
          if (leaveMap[l.employee_id]) {
              leaveMap[l.employee_id][l.leave_date] = l;
          }
      });
  }

  // 3. Build roster map: employeeId -> dateStr -> slots (every slot of the day)
  const rosterMap = {};
  employees.forEach(emp => {
      rosterMap[emp.id] = {};
      dateStrings.forEach(dateStr => {
          rosterMap[emp.id][dateStr] = effectiveDaySlots({
              txs: txMap[emp.id]?.[dateStr] || [],
              template: templateRowFor(templates, emp.id, dateStr),
              shifts: catalog
          });
      });
  });
  const worksOn = (empId, dateStr) => (rosterMap[empId]?.[dateStr] || []).some(s => !s.isOff);

  // Separate employees into working vs off/on-leave all week
  const workingEmployees = [];
  const offOrLeaveEmployees = [];

  employees.forEach(emp => {
      const workingDaysCount = dateStrings.filter(d => worksOn(emp.id, d)).length;
      const isSuspended = emp.employment_status === 'Suspended';

      if (workingDaysCount > 0 && !isSuspended) {
          workingEmployees.push(emp);
      } else {
          offOrLeaveEmployees.push(emp);
      }
  });

  // Helper function to build a Flex Bubble for working employees
  const buildBubbleForEmployees = (empGroup, offGroup = []) => {
      const headerContents = [
          {
              type: 'text',
              text: 'พนักงาน\n/ตำแหน่ง',
              flex: 2,
              size: '10px',
              weight: 'bold',
              color: BRAND.neutral,
              wrap: true,
              align: 'start',
              gravity: 'center'
          }
      ];

      daysHeader.forEach(dh => {
          headerContents.push({
              type: 'box',
              layout: 'vertical',
              flex: 1,
              paddingTop: '4px',
              paddingBottom: '4px',
              paddingStart: '0px',
              paddingEnd: '0px',
              contents: [
                  {
                      type: 'text',
                      text: `${dh.day}\n${dh.date}`,
                      size: '9px',
                      weight: 'bold',
                      color: BRAND.neutral,
                      wrap: true,
                      align: 'center',
                      gravity: 'center',
                      lineSpacing: '2px'
                  }
              ]
          });
      });

      const rows = [
          {
              type: 'box',
              layout: 'horizontal',
              contents: headerContents,
              paddingBottom: '8px',
              alignItems: 'center',
              spacing: 'xs',
              borderWidth: 'none',
              borderColor: BRAND.rule
          },
          {
              type: 'separator',
              color: BRAND.rule
          }
      ];

      empGroup.forEach(emp => {
          const empRowContents = [
              {
                  type: 'text',
                  text: `${emp.nickname || emp.name}\n${(emp.position || 'ทั่วไป').toUpperCase()}`,
                  flex: 2,
                  size: '10px',
                  weight: 'bold',
                  color: BRAND.charcoal,
                  wrap: true,
                  align: 'start',
                  gravity: 'center',
                  lineSpacing: '2px'
              }
          ];

          dateStrings.forEach(dateStr => {
              const leaveReq = leaveMap[emp.id]?.[dateStr];
              const cell = getCellColorsAndLabels(rosterMap[emp.id][dateStr], leaveReq);

              empRowContents.push({
                  type: 'box',
                  layout: 'vertical',
                  flex: 1,
                  backgroundColor: cell.bg,
                  cornerRadius: 'sm',
                  borderWidth: 'light',
                  borderColor: cell.borderColor,
                  paddingTop: '4px',
                  paddingBottom: '4px',
                  paddingStart: '0px',
                  paddingEnd: '0px',
                  contents: [
                      {
                          type: 'text',
                          text: cell.text,
                          wrap: true,
                          align: 'center',
                          gravity: 'center',
                          size: '8px',
                          weight: 'bold',
                          color: cell.textColor,
                          lineSpacing: '2px'
                      }
                  ]
              });
          });

          rows.push({
              type: 'box',
              layout: 'horizontal',
              contents: empRowContents,
              paddingTop: '8px',
              paddingBottom: '8px',
              alignItems: 'center',
              spacing: 'xs'
          });
          rows.push({
              type: 'separator',
              color: BRAND.rule
          });
      });

      if (rows.length > 0 && rows[rows.length - 1].type === 'separator') {
          rows.pop();
      }

      // Compact summary bar for employees on leave / vacation / suspended / off all week
      let offGroupContents = null;
      if (offGroup && offGroup.length > 0) {
          const summaryItems = [
              { type: 'separator', color: BRAND.rule, margin: 'md' },
              {
                  type: 'text',
                  text: 'พักงาน ลาหยุด หรือพักร้อนสัปดาห์นี้',
                  weight: 'bold',
                  size: '10px',
                  color: BRAND.muted,
                  margin: 'sm',
                  wrap: true
              }
          ];

          offGroup.forEach(emp => {
              const empLeaves = (weekLeaves || []).filter(l => l.employee_id === emp.id);
              let statusText = 'หยุดทั้งสัปดาห์';
              let statusColor = BRAND.neutral;

              if (emp.employment_status === 'Suspended') {
                  statusText = 'พักงาน';
                  statusColor = BRAND.charcoal;
              } else if (emp.employment_status === 'Vacation') {
                  statusText = 'พักร้อน';
                  statusColor = BRAND.plum;
              } else if (empLeaves.length > 0) {
                  const types = Array.from(new Set(empLeaves.map(l => {
                      if (l.leave_type === 'vacation') return 'พักร้อน';
                      if (l.leave_type === 'sick') return 'ลาป่วย';
                      if (l.leave_type === 'business') return 'ลากิจ';
                      return 'ลาหยุด';
                  }))).join(', ');

                  const datesSorted = empLeaves.map(l => l.leave_date).sort();
                  const firstDate = format(parseISO(datesSorted[0]), 'dd/MM');
                  const lastDate = format(parseISO(datesSorted[datesSorted.length - 1]), 'dd/MM');
                  const dateRangeStr = datesSorted.length > 1 ? `${firstDate} - ${lastDate}` : firstDate;

                  statusText = `ลา (${types}) ${dateRangeStr}`;
                  statusColor = BRAND.plum;
              }

              summaryItems.push({
                  type: 'box',
                  layout: 'horizontal',
                  backgroundColor: BRAND.paper2,
                  cornerRadius: 'sm',
                  paddingTop: '4px',
                  paddingBottom: '4px',
                  paddingStart: '8px',
                  paddingEnd: '8px',
                  margin: 'xs',
                  alignItems: 'center',
                  contents: [
                      {
                          type: 'text',
                          text: `${emp.nickname || emp.name} (${emp.position || 'ทั่วไป'})`,
                          size: '10px',
                          weight: 'bold',
                          color: BRAND.charcoal,
                          flex: 4,
                          wrap: true
                      },
                      {
                          type: 'text',
                          text: statusText,
                          size: '9px',
                          weight: 'bold',
                          color: statusColor,
                          align: 'end',
                          flex: 5,
                          wrap: true
                      }
                  ]
              });
          });

          offGroupContents = {
              type: 'box',
              layout: 'vertical',
              contents: summaryItems,
              spacing: 'xs'
          };
      }

      const bodyContents = [
          {
              type: 'box',
              layout: 'vertical',
              contents: rows,
              spacing: 'xs'
          }
      ];

      if (offGroupContents) {
          bodyContents.push(offGroupContents);
      }

      return {
          type: 'bubble',
          size: 'mega',
          styles: {
              body: { backgroundColor: BRAND.cream }
          },
          header: {
              type: 'box',
              layout: 'vertical',
              paddingAll: '16px',
              backgroundColor: BRAND.plum,
              contents: [
                  {
                      type: 'text',
                      text: isNextWeek ? 'ตารางงานสัปดาห์หน้า' : 'ตารางงานสัปดาห์นี้',
                      weight: 'bold',
                      size: 'md',
                      color: BRAND.cream
                  },
                  {
                      type: 'text',
                      text: `${daysHeader[0].date} - ${daysHeader[daysHeader.length - 1].date}`,
                      size: 'xs',
                      color: BRAND.onPlum2,
                      margin: 'xs'
                  }
              ]
          },
          body: {
              type: 'box',
              layout: 'vertical',
              paddingAll: '12px',
              spacing: 'md',
              contents: bodyContents
          }
      };
  };

  // 4. Split working employees into chunks if more than 8 to stay safe from the 150-element limit
  const chunkSize = 5;
  const bubbles = [];
  const targetList = workingEmployees.length > 0 ? workingEmployees : employees;

  if (targetList.length <= 8) {
      bubbles.push(buildBubbleForEmployees(targetList, offOrLeaveEmployees));
  } else {
      for (let i = 0; i < targetList.length; i += chunkSize) {
          const chunk = targetList.slice(i, i + chunkSize);
          const isLastChunk = i + chunkSize >= targetList.length;
          bubbles.push(buildBubbleForEmployees(chunk, isLastChunk ? offOrLeaveEmployees : []));
      }
  }

  const flexMsg = {
      type: 'flex',
      altText: isNextWeek ? 'ตารางงานสัปดาห์หน้า' : 'ตารางงานสัปดาห์นี้',
      contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles }
  };

  return flexMsg;
}

// The daily roster card answers only an explicit request ("ตารางงาน", "เช็คตาราง พรุ่งนี้",
// "yuzu ขอตารางงานวันนี้", "roster"), not a sentence that happens to contain the word.
const ROSTER_KEYWORDS = ['เช็คตารางงาน', 'เช็คตาราง', 'ตารางงาน', 'roster', 'ใครเข้ากะ'];
const ROSTER_TAIL = /^(วันนี้|พรุ่งนี้|today|tomorrow|หน่อย|บ้าง|ครับ|คับ|ค่ะ|คะ|นะ|จ้า|[\s?!.])*$/;

export function isRosterQuery(text) {
  const cmd = text.trim().replace(/^@?(yuzu|ยูซุ)\s*/, '').replace(/^(ขอ|ดู)\s*/, '');
  const keyword = ROSTER_KEYWORDS.find(k => cmd.startsWith(k));
  return !!keyword && ROSTER_TAIL.test(cmd.slice(keyword.length));
}

export async function handleRosterCommand(event, client, text, rawText, userId) {
  const isAutoGenCommand = text.includes('จัดตารางสัปดาห์หน้า') || 
                           text.includes('สร้างตารางสัปดาห์หน้า') || 
                           text.includes('สร้างตารางอัตโนมัติ') ||
                           text.includes('จัดตารางอัตโนมัติ') ||
                           text === 'auto roster' ||
                           text === 'autogenerate roster';

  if (isAutoGenCommand) {
    const isBoss = await checkIsBoss(userId);
    if (!isBoss) {
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ขออภัยครับ คำสั่งจัดตารางงานอัตโนมัติสงวนสิทธิ์เฉพาะผู้บริหาร (บอส) เท่านั้นครับ' });
      return true;
    }

    // Overwrites next week's roster, so ask first; the confirm_roster postback generates it.
    try {
      const { targetMon, targetSun } = nextRosterWeek();
      const payload = { type: 'AUTO_GENERATE', start_date: format(targetMon, 'yyyy-MM-dd') };
      const postbackData = await buildPayloadPostbackData('confirm_roster', payload, userId);
      await client.replyMessage(event.replyToken, postbackData
        ? buildRosterConfirmMessage(autoGenerateSummaryText(targetMon, targetSun), true, postbackData)
        : { type: 'text', text: PAYLOAD_TOO_LONG_TEXT });
      return true;
    } catch (err) {
      console.error('Auto Roster confirm card error in LINE command:', err);
      await client.replyMessage(event.replyToken, { type: 'text', text: 'เตรียมจัดตารางอัตโนมัติไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
      return true;
    }
  }

  if (text === 'stcalendar' || text === 'ตารางทั้งสัปดาห์' || text === 'วีคนี้' || text.includes('calendar')) {
    const start = mondayOfWeek(addDaysStr(bkkDateStr(), 1)); // Monday of tomorrow's week (Bangkok)

    const flexMsg = await generateStCalendarFlex(start);
    if (!flexMsg) {
        await client.replyMessage(event.replyToken, { type: 'text', text: 'เกิดข้อผิดพลาดในการดึงข้อมูลตารางงานจากระบบครับ' });
        return true;
    }

    await client.replyMessage(event.replyToken, flexMsg);
    return true;
  }

  if (isRosterQuery(text)) {
    const todayStr = bkkDateStr();
    const targetDateStr = text.includes('พรุ่งนี้') ? addDaysStr(todayStr, 1) : todayStr;
    const dateStr = `${targetDateStr.slice(8, 10)}/${targetDateStr.slice(5, 7)}/${targetDateStr.slice(0, 4)}`;
    const roster = await getEffectiveRoster(targetDateStr);

    if (roster.length === 0) {
      await client.replyMessage(event.replyToken, { type: 'text', text: `📅 ตารางงานวันที่ ${dateStr}\n\nยังไม่มีรายงานการลงเวลาเข้างานของทีมงานในระบบครับ` });
    } else {
      const contents = [];
      const STATUS_LABEL = { PENDING: 'ยังไม่เข้า', IN: 'เข้าแล้ว', LATE: 'สาย', OUT: 'ออกแล้ว' };

      roster.forEach((emp, idx) => {
        const shiftStart = emp.shift?.start_time?.slice(0,5);
        const shiftEnd = emp.shift?.end_time?.slice(0,5);

        let statusTag = 'PENDING';
        let statusColor = BRAND.neutral;
        let actualTimeStr = "";

        if (emp.attendance?.check_in) {
          statusTag = 'IN';
          statusColor = BRAND.plum;
          actualTimeStr = bkkHHMM(emp.attendance.check_in);

          if (shiftStart && minutesAfter(actualTimeStr, shiftStart) > LATE_GRACE_MINUTES) {
            statusColor = BRAND.errorRed;
            statusTag = 'LATE';
          }
        }
        if (emp.attendance?.check_out) {
          statusTag = 'OUT';
          statusColor = BRAND.neutral;
        }

        if (idx > 0) contents.push({ type: 'separator', margin: 'md', color: BRAND.rule });
        contents.push({
          type: 'box', layout: 'horizontal', margin: 'md',
          contents: [
            { type: 'text', text: STATUS_LABEL[statusTag], flex: 2, size: 'xs', weight: 'bold', color: statusColor },
            { type: 'text', text: `${emp.nickname || emp.name || '-'}`, flex: 3, size: 'xs', weight: 'bold', color: BRAND.charcoal, wrap: true },
            { type: 'text', text: emp.shift?.name || '-', flex: 2, size: 'xxs', color: BRAND.neutral, align: 'center', wrap: true },
            { type: 'text', text: emp.is_off ? 'หยุด' : actualTimeStr ? `${actualTimeStr} (${shiftStart || '-'})` : (shiftStart && shiftEnd ? `${shiftStart}-${shiftEnd}` : '-'), flex: 3, size: 'xs', align: 'end', color: (statusTag === 'LATE') ? BRAND.errorRed : BRAND.charcoal }
          ]
        });
      });

      await client.replyMessage(event.replyToken, {
        type: 'flex',
        altText: `ตารางงาน ${dateStr}`,
        contents: {
          type: 'bubble',
          styles: {
            body: { backgroundColor: BRAND.cream }
          },
          header: {
            type: 'box',
            layout: 'vertical',
            paddingAll: '20px',
            backgroundColor: BRAND.plum,
            contents: [
              { type: 'text', text: 'เข้างานวันนี้', weight: 'bold', size: 'md', color: BRAND.cream },
              { type: 'text', text: `วันที่ ${dateStr}`, size: 'xs', color: BRAND.onPlum2, margin: 'xs' }
            ]
          },
          body: {
            type: 'box',
            layout: 'vertical',
            paddingAll: '20px',
            contents: contents
          }
        }
      });
    }
    return true;
  }

  if (text === 'ลางาน') {
    const { data: leaves, error } = await supabase
      .from('leave_requests')
      .select('*, employees!employee_id(name, nickname, position), replacement_employee:employees!replacement_employee_id(name, nickname, position)')
      .eq('status', 'pending')
      .order('leave_date', { ascending: true });

    if (error) {
      console.error('Roster fetch error:', error);
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ดึงข้อมูลไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
      return true;
    }

    if (leaves && leaves.length > 0) {
      const bubbles = leaves.map(l => formatLeaveRequestBubble(l, false, event.source?.type === 'user'));
      const flexMsg = {
        type: 'flex',
        altText: '📋 รายการรออนุมัติลางาน',
        contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles }
      };
      await client.replyMessage(event.replyToken, flexMsg);
    } else {
      const noPendingBubble = {
        type: 'bubble',
        size: 'mega',
        styles: { body: { backgroundColor: BRAND.cream } },
        header: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          backgroundColor: BRAND.plum,
          contents: [
            { type: 'text', text: 'คำขอลารออนุมัติ', weight: 'bold', size: 'md', color: BRAND.cream }
          ]
        },
        body: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          contents: [
            {
              type: 'box',
              layout: 'vertical',
              paddingAll: '15px',
              backgroundColor: BRAND.paper2,
              cornerRadius: 'md',
              contents: [
                {
                  type: 'text',
                  text: 'ไม่มีคำขอลาที่รออนุมัติครับ',
                  color: BRAND.plum,
                  weight: 'bold',
                  size: 'sm',
                  align: 'center',
                  wrap: true
                }
              ]
            }
          ]
        }
      };
      await client.replyMessage(event.replyToken, {
        type: 'flex',
        altText: '📋 รายการรออนุมัติลางาน',
        contents: noPendingBubble
      });
    }
    return true;
  }

  if (text === 'ลางานล่าสุด' || text === 'ประวัติลางาน' || text.includes('ลางานล่าสุด') || text.includes('ประวัติลางาน')) {
    const { data: leaves, error } = await supabase
      .from('leave_requests')
      .select('*, employees!employee_id(name, nickname, position), replacement_employee:employees!replacement_employee_id(name, nickname, position)')
      .order('created_at', { ascending: false })
      .limit(5);

    if (error) {
      console.error('Roster fetch error:', error);
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ดึงข้อมูลไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
      return true;
    }

    if (leaves && leaves.length > 0) {
      const bubbles = leaves.map(l => formatLeaveRequestBubble(l, true, event.source?.type === 'user'));
      const flexMsg = {
        type: 'flex',
        altText: '📋 ประวัติการลาหยุดล่าสุด',
        contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles }
      };
      await client.replyMessage(event.replyToken, flexMsg);
    } else {
      const noHistoryBubble = {
        type: 'bubble',
        size: 'mega',
        styles: { body: { backgroundColor: BRAND.cream } },
        header: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          backgroundColor: BRAND.plum,
          contents: [
            { type: 'text', text: 'ประวัติการลาล่าสุด', weight: 'bold', size: 'md', color: BRAND.cream }
          ]
        },
        body: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          contents: [
            {
              type: 'box',
              layout: 'vertical',
              paddingAll: '15px',
              backgroundColor: BRAND.paper2,
              cornerRadius: 'md',
              contents: [
                {
                  type: 'text',
                  text: 'ยังไม่มีประวัติการลาในระบบครับ',
                  color: BRAND.neutral,
                  weight: 'bold',
                  size: 'sm',
                  align: 'center',
                  wrap: true
                }
              ]
            }
          ]
        }
      };
      await client.replyMessage(event.replyToken, {
        type: 'flex',
        altText: '📋 ประวัติการลาหยุดล่าสุด',
        contents: noHistoryBubble
      });
    }
    return true;
  }


  return false;
}

export async function handleRosterPostback(event, client, action, queryParams, userId, groupId) {
  if (action === 'confirm_roster') {
    try {
      const payload = await readPostbackPayload(queryParams);
      if (!payload) {
        await client.replyMessage(event.replyToken, { type: 'text', text: 'ไม่พบข้อมูลคำขอนี้แล้วครับ รบกวนส่งคำขอใหม่อีกครั้งครับ' });
        return true;
      }
      const isBoss = await checkIsBoss(userId);

      if (payload.type === 'AUTO_GENERATE') {
        if (!isBoss) {
          await client.replyMessage(event.replyToken, { type: 'text', text: 'ขออภัยครับ การดำเนินการนี้สงวนสิทธิ์เฉพาะผู้บริหาร (บอส) เท่านั้นครับ' });
          return true;
        }
        const { autoGenerateWeeklyRoster } = await import('../../../../utils/roster_auto_learner');
        // Use the week shown on the card (start_date), not whatever "next week" is at tap time.
        const { targetMon, targetSun } = nextRosterWeek(payload.start_date);
        const genResult = await autoGenerateWeeklyRoster({
          startDate: targetMon,
          endDate: targetSun,
          overwrite: true,
          applyLeaves: true,
          syncTemplate: true,
          client: supabase
        });
        await client.replyMessage(event.replyToken, {
          type: 'text',
          text: `🤖 ยูซุจัดตารางสัปดาห์หน้า (${format(targetMon, 'dd/MM')} - ${format(targetSun, 'dd/MM')}) เรียบร้อยแล้วครับ!\n\n• จัดกะงานทั้งหมด: ${genResult.totalSlots} กะ\n• นำเข้าใบลาอนุมัติ: ${genResult.leavesApplied.length} รายการ\n• บันทึกลงตารางงานในระบบแล้วครับ\n\nบอสสามารถเข้าไปดูและปรับแก้บางจุดบนเว็บได้เลยครับ:\nhttps://inthehaus-hr.vercel.app/admin/roster`
        });
        return true;
      }
      
      let targetEmpId = null;
      let targetNickname = payload.employee_name;

      if (isBoss && payload.employee_name) {
        const { data: targetEmp } = await supabase.from('employees').select('id, nickname').ilike('nickname', `%${payload.employee_name}%`).limit(1).maybeSingle();
        targetEmpId = targetEmp?.id;
      }

      // A boss acts on someone else's row: never fall back to the boss's own row.
      const bossSwapWithoutShift = isBoss && payload.type === 'SWAP' &&
        !payload.details?.shift_id && !payload.details?.start_time && !payload.details?.end_time;
      if (isBoss && (!targetEmpId || bossSwapWithoutShift)) {
        await client.replyMessage(event.replyToken, { type: 'text', text: 'ยูซุระบุพนักงานหรือกะที่จะเปลี่ยนจากคำขอนี้ไม่ได้ครับ รบกวนส่งคำขอใหม่อีกครั้ง พร้อมชื่อพนักงาน วันที่ และกะที่ต้องการครับ' });
        return true;
      }

      if (!targetEmpId) {
        const { data: senderEmp } = await supabase.from('employees').select('id, name, nickname').or(`line_bot_id.eq.${userId},line_user_id.eq.${userId}`).maybeSingle();
        targetEmpId = senderEmp?.id;
        targetNickname = senderEmp?.nickname || senderEmp?.name;
      }
      
      if (!targetEmpId) {
        await client.replyMessage(event.replyToken, { type: 'text', text: 'ไม่พบข้อมูลพนักงานในระบบครับ รบกวนแจ้งผู้บริหาร (บอส) เพื่อทำการลงทะเบียนและผูก Line ID ในระบบก่อนครับ' });
        return true;
      }

      const catalog = await loadShiftCatalog();
      const { data: request, error: reqErr } = await supabase.from('roster_requests').insert({
        type: payload.type,
        requester_id: (await getEmployeeByLineId(userId))?.id || targetEmpId,
        target_date: payload.date,
        reason: payload.reason || payload.details?.note || null,
        new_shift_id: payload.details?.shift_id || null,
        custom_start_time: payload.details?.start_time || null,
        custom_end_time: payload.details?.end_time || null,
        status: isBoss ? 'APPROVED' : 'PENDING',
        manager_id: isBoss ? (await getEmployeeByLineId(userId))?.id : null
      }).select().single();

      // roster_requests is a legacy log: a boss's roster write goes ahead without it.
      // A staff request needs the row (its id is on the approve button), so that still fails.
      if (reqErr) {
        if (!isBoss) throw reqErr;
        console.error('roster_requests insert failed (continuing with the roster write):', reqErr);
      }

      if (isBoss) {
        let writeErr;
        if (payload.type === 'LEAVE') {
          writeErr = await markDayOff(targetEmpId, payload.date, catalog);
        } else {
          let row;
          try {
            row = normalizeRosterRow({
              employee_id: targetEmpId,
              date: payload.date,
              slot_type: 'MAIN',
              shift_id: knownShiftId(payload.details?.shift_id, catalog),
              custom_start_time: payload.details?.start_time || null,
              custom_end_time: payload.details?.end_time || null,
              is_off: false
            }, catalog);
          } catch (err) {
            if (!(err instanceof RosterValidationError)) throw err;
            await client.replyMessage(event.replyToken, { type: 'text', text: `บันทึกตารางไม่ได้ครับ: ${err.message}` });
            return true;
          }
          writeErr = await upsertRosterRows([row]);
        }
        if (writeErr) throw writeErr;
        await client.replyMessage(event.replyToken, { type: 'text', text: `✅ ดำเนินการอัปเดตตารางเวลาของ "${targetNickname}" เรียบร้อยตามคำสั่งของผู้บริหารแล้วครับ` });
      } else {
        const approvalFlex = {
          type: 'bubble',
          styles: {
            body: { backgroundColor: BRAND.cream },
            footer: { backgroundColor: BRAND.cream }
          },
          header: {
            type: 'box',
            layout: 'vertical',
            paddingAll: '20px',
            backgroundColor: BRAND.plum,
            contents: [
              { type: 'text', text: 'คำขอปรับตารางงาน', color: BRAND.cream, weight: 'bold', size: 'md' },
              { type: 'text', text: 'รอบอสอนุมัติ', color: BRAND.onPlum2, size: 'xs', margin: 'xs' }
            ]
          },
          body: {
            type: 'box',
            layout: 'vertical',
            paddingAll: '20px',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'ผู้ขอ', size: 'sm', color: BRAND.neutral, flex: 1 },
                  { type: 'text', text: targetNickname || '-', size: 'sm', color: BRAND.charcoal, align: 'end', flex: 2, wrap: true }
                ]
              },
              {
                type: 'box',
                layout: 'horizontal',
                contents: [
                  { type: 'text', text: 'วันที่', size: 'sm', color: BRAND.neutral, flex: 1 },
                  { type: 'text', text: payload.date || '-', size: 'sm', color: BRAND.charcoal, align: 'end', flex: 2 }
                ]
              },
              { type: 'separator', margin: 'md', color: BRAND.rule },
              {
                type: 'box',
                layout: 'vertical',
                margin: 'md',
                contents: [
                  { type: 'text', text: 'รายละเอียดที่ขอเปลี่ยน', color: BRAND.neutral, size: 'xs', weight: 'bold' },
                  { type: 'text', text: payload.reason || payload.details?.note || '-', size: 'sm', color: BRAND.charcoal, wrap: true, margin: 'xs' }
                ]
              }
            ]
          },
          footer: {
            type: 'box',
            layout: 'horizontal',
            paddingAll: '15px',
            spacing: 'sm',
            contents: [
              { type: 'button', style: 'primary', color: BRAND.charcoal, action: { type: 'postback', label: 'อนุมัติ', data: `action=approve_roster&id=${request.id}` } },
              { type: 'button', style: 'secondary', color: BRAND.paper2, action: { type: 'postback', label: 'ไม่อนุมัติ', data: `action=reject_roster&id=${request.id}` } }
            ]
          }
        };

        await client.replyMessage(event.replyToken, { type: 'text', text: 'รับเรื่องคำขอเรียบร้อยครับ ระบบได้ส่งเรื่องเสนอให้ผู้บริหารพิจารณาอนุมัติเรียบร้อยแล้วครับ' });
        await client.pushMessage(groupId, { type: 'flex', altText: '🔔 คำขอปรับตารางใหม่', contents: approvalFlex });
      }
      return true;
    } catch (e) {
      console.error("Confirm Roster Error:", e);
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ส่งคำขอปรับตารางไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
      return true;
    }
  }

  if (action === 'approve_roster') {
    const requestId = queryParams.get('id');
    const isBoss = await checkIsBoss(userId);

    if (!isBoss) {
       await client.replyMessage(event.replyToken, { type: 'text', text: 'ขออภัยครับ การดำเนินการนี้สงวนสิทธิ์เฉพาะผู้บริหาร (บอส) เท่านั้นครับ' });
       return true;
    }

    const { data: req } = await supabase.from('roster_requests').select('*').eq('id', requestId).single();
    if (req && req.status === 'PENDING') {
      await supabase.from('roster_requests').update({ status: 'APPROVED', manager_id: (await getEmployeeByLineId(userId))?.id }).eq('id', requestId);
      
      const catalog = await loadShiftCatalog();
      let writeErr = null;
      if (req.type === 'LEAVE') {
        writeErr = await markDayOff(req.requester_id, req.target_date, catalog);
      } else {
        try {
          const row = normalizeRosterRow({
            employee_id: req.requester_id,
            date: req.target_date,
            slot_type: 'MAIN',
            shift_id: knownShiftId(req.new_shift_id, catalog),
            custom_start_time: req.custom_start_time,
            custom_end_time: req.custom_end_time,
            is_off: false
          }, catalog);
          writeErr = await upsertRosterRows([row]);
        } catch (err) {
          if (!(err instanceof RosterValidationError)) throw err;
          writeErr = err;
        }
      }
      if (writeErr) {
        console.error('approve_roster write failed:', writeErr);
        await client.replyMessage(event.replyToken, { type: 'text', text: 'อัปเดตตารางงานไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
        return true;
      }
      await client.replyMessage(event.replyToken, { type: 'text', text: '✅ การอนุมัติเสร็จสมบูรณ์ ระบบทำการอัปเดตตารางงานเรียบร้อยครับ' });
    }
    return true;
  }

  if (action === 'reject_roster') {
    const requestId = queryParams.get('id');
    if (await checkIsBoss(userId)) {
       await supabase.from('roster_requests').update({ status: 'REJECTED', manager_id: (await getEmployeeByLineId(userId))?.id }).eq('id', requestId);
       await client.replyMessage(event.replyToken, { type: 'text', text: '❌ ปฏิเสธคำขอเรียบร้อยครับ' });
    }
    return true;
  }

  if (action === 'approve_leave' || action === 'reject_leave') {
    const leaveId = queryParams.get('id');
    const isBoss = await checkIsBoss(userId);

    if (!isBoss) {
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ขออภัยครับ การดำเนินการนี้สงวนสิทธิ์เฉพาะผู้บริหาร (บอส) เท่านั้นครับ' });
      return true;
    }

    const newStatus = action === 'approve_leave' ? 'approved' : 'rejected';
    const ids = String(leaveId).split(',').map(Number);

    // 1. ดึงข้อมูลใบลา
    const { data: leaves, error: fetchErr } = await supabase
      .from('leave_requests')
      .select('*, employees!employee_id(name, nickname, position), replacement_employee:employees!replacement_employee_id(name, nickname, position)')
      .in('id', ids);

    if (fetchErr || !leaves || leaves.length === 0) {
      await client.replyMessage(event.replyToken, { type: 'text', text: 'ไม่พบข้อมูลใบลาหยุดดังกล่าวในระบบครับ' });
      return true;
    }

    const pendingLeaves = leaves.filter(l => l.status === 'pending');
    if (pendingLeaves.length === 0) {
      await client.replyMessage(event.replyToken, { type: 'text', text: 'รายการคำขอลาหยุดนี้ได้รับการดำเนินการเสร็จสิ้นไปก่อนหน้านี้แล้วครับ' });
      return true;
    }

    // 2. อัปเดตสถานะใบลา
    const { error: updateErr } = await supabase
      .from('leave_requests')
      .update({ status: newStatus })
      .in('id', pendingLeaves.map(l => l.id));

    if (updateErr) {
      console.error('Leave status update error:', updateErr);
      await client.replyMessage(event.replyToken, { type: 'text', text: 'อัปเดตสถานะการลาไม่สำเร็จ ลองใหม่อีกครั้งครับ' });
      return true;
    }

    // 3. ถ้าอนุมัติ: คนลาเป็นวันหยุด และคนแทนรับกะเดิมของคนลา
    if (newStatus === 'approved') {
      const catalog = await loadShiftCatalog();
      for (const req of pendingLeaves) {
        // 3.1 Read the leaver's slots of that day BEFORE anything is written
        //     (roster rows first, else the weekly template, Sunday = 0).
        let leaverRows = [];
        let leaverTemplate = null;
        if (req.replacement_employee_id) {
          const [{ data: leaverTxs, error: txErr }, { data: scheds, error: schedErr }] = await Promise.all([
            supabase
              .from('roster_transactions')
              .select('*')
              .eq('employee_id', req.employee_id)
              .eq('date', req.leave_date),
            supabase
              .from('employee_schedules')
              .select('employee_id, day_of_week, shift_id, is_off')
              .eq('employee_id', req.employee_id)
              .eq('day_of_week', templateDow(req.leave_date))
          ]);
          if (txErr) console.error('Leaver roster fetch error:', txErr);
          if (schedErr) console.error('Leaver template fetch error:', schedErr);
          leaverRows = leaverTxs || [];
          leaverTemplate = templateRowFor(scheds || [], req.employee_id, req.leave_date);
        }

        // 3.2 One rule (utils/leaveRoster): leaver → one OFF row; replacement → the
        //     leaver's working slots. Written as whole cells (upsert, then stale slots).
        const { cells, note } = buildLeaveCells({
          leaverId: req.employee_id,
          replacementId: req.replacement_employee_id || null,
          dateStr: req.leave_date,
          leaverRows,
          leaverTemplate,
          shifts: catalog
        });
        if (note) console.warn(`Leave ${req.id}: ${note}`);
        const writeErr = await writeRosterCells(cells, catalog);
        if (writeErr) console.error('Leave roster write failed:', writeErr);
      }
    }

    // 4. ส่งข้อความอัปเดตและแจ้งเตือนเข้ากลุ่ม
    const sampleReq = pendingLeaves[0];
    const name = sampleReq.employees?.nickname || sampleReq.employees?.name || 'พนักงาน';
    const isApproved = newStatus === 'approved';
    const title = isApproved ? 'อนุมัติการลาแล้ว' : 'ไม่อนุมัติการลา';
    // approved: plum header; rejected: red header (a rejection is the one state that needs attention)
    const headerBg = isApproved ? BRAND.plum : BRAND.errorRed;
    const typeText = sampleReq.leave_type === 'sick' ? 'ลาป่วย' : sampleReq.leave_type === 'business' ? 'ลากิจ' : 'พักร้อน';

    // เรียงวันที่ทั้งหมดที่อนุมัติ/ปฏิเสธ
    const datesStr = pendingLeaves.map(l => l.leave_date).join(', ');
    const repEmp = sampleReq.replacement_employee;
    const replacementName = repEmp ? `${repEmp.name} (${repEmp.nickname || "-"})` : "-";

    const row = (label, value, extra = {}) => ({
      type: 'box',
      layout: 'horizontal',
      contents: [
        { type: 'text', text: label, color: BRAND.neutral, size: 'sm', flex: 2 },
        { type: 'text', text: value || '-', color: BRAND.charcoal, size: 'sm', flex: 4, wrap: true, align: 'end', ...extra }
      ]
    });

    const message = {
      type: 'flex',
      altText: `ผลการขอลา: ${isApproved ? 'อนุมัติ' : 'ไม่อนุมัติ'}`,
      contents: {
        type: 'bubble',
        size: 'kilo',
        styles: {
          body: { backgroundColor: BRAND.cream }
        },
        header: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          backgroundColor: headerBg,
          contents: [
            { type: 'text', text: title, weight: 'bold', size: 'md', color: BRAND.cream }
          ]
        },
        body: {
          type: 'box',
          layout: 'vertical',
          paddingAll: '20px',
          spacing: 'sm',
          contents: [
            row('พนักงาน', name, { weight: 'bold' }),
            row('วันที่', datesStr),
            row('ประเภท', typeText),
            row('คนแทน', replacementName)
          ]
        }
      }
    };

    await client.replyMessage(event.replyToken, { type: 'text', text: `ยูซุดำเนินการ${isApproved ? 'อนุมัติ' : 'ปฏิเสธ'}คำขอลาหยุดของ ${name} เรียบร้อยแล้วครับ` });

    // ส่งเข้าทุกกลุ่ม
    const GROUP_IDS = [
      'C1210c7a0601b5a675060e312efe10bff',
      'C71db3c7339b11f43dc8f1ec34bf46f43'
    ];
    await Promise.all(
      GROUP_IDS.map(groupId => client.pushMessage(groupId, [message]))
    );

    return true;
  }

  if (action === 'cancel_roster') {
    await client.replyMessage(event.replyToken, { type: 'text', text: 'ยกเลิกการทำรายการเรียบร้อยครับ' });
    return true;
  }

  return false;
}
