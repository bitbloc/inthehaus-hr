import { NextResponse } from 'next/server';
import { requireAdmin } from '../../../../lib/supabaseServer';
import { Client } from '@/utils/lineClient';
import { BRAND } from '@/utils/brand';
import { format, parseISO } from 'date-fns';
import { generateStCalendarFlex } from '../../webhook/handlers/rosterHandler';
import { autoGenerateWeeklyRoster } from '../../../../utils/roster_auto_learner';
import { normalizeRosterRow, RosterValidationError } from '../../../../utils/shiftCatalog';

const MAX_ROWS = 400;

/**
 * Validate + normalize one cell ({ employee_id, date, transactions }).
 * Every row is forced onto the cell's employee/date; duplicate slot_types in the
 * same cell keep the last one (an upsert cannot touch the same key twice).
 */
function normalizeCell(cell, shifts) {
  // Validates employee_id / date even when the cell has no rows.
  const key = normalizeRosterRow({ employee_id: cell?.employee_id, date: cell?.date, is_off: true }, shifts);
  const bySlot = new Map();
  (Array.isArray(cell?.transactions) ? cell.transactions : []).forEach(t => {
    const row = normalizeRosterRow({ ...t, employee_id: key.employee_id, date: key.date }, shifts);
    bySlot.set(row.slot_type, row);
  });
  return { employee_id: key.employee_id, date: key.date, rows: Array.from(bySlot.values()) };
}

function cellKey(employeeId, date) {
  return `${employeeId}_${String(date).slice(0, 10)}`;
}

const PAGE_SIZE = 1000; // PostgREST returns at most 1000 rows per request

/** Every row of a query, paged with .range() until a short page. `build()` returns a fresh, stably ordered query. */
async function fetchAllPages(build) {
  const all = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    all.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return all;
  }
}

/**
 * Replace whole cells (employee + date) — the one implementation behind SAVE_CELL
 * and SAVE_CELLS. Safe order: upsert the new slots first, then delete the cell's
 * slots that are no longer present (including legacy rows with a NULL slot_type),
 * so a failure never empties a day. Returns the rows of the involved cells, or
 * { tooMany: true } when the request is over MAX_ROWS.
 */
async function saveCells(supabase, inputCells, shifts) {
  const cellMap = new Map(); // last occurrence of a cell wins
  inputCells.forEach(c => {
    const cell = normalizeCell(c, shifts);
    cellMap.set(cellKey(cell.employee_id, cell.date), cell);
  });
  const cells = Array.from(cellMap.values());
  const allRows = cells.flatMap(c => c.rows);
  if (allRows.length > MAX_ROWS) return { tooMany: true };

  const empIds = Array.from(new Set(cells.map(c => c.employee_id)));
  const dates = Array.from(new Set(cells.map(c => c.date)));
  const cellRowsQuery = (columns) => () => supabase
    .from('roster_transactions')
    .select(columns)
    .in('employee_id', empIds)
    .in('date', dates)
    .order('date', { ascending: true })
    .order('id', { ascending: true });

  // 1. Upsert all new slots
  if (allRows.length > 0) {
    const { error: upErr } = await supabase
      .from('roster_transactions')
      .upsert(allRows, { onConflict: 'employee_id,date,slot_type', ignoreDuplicates: false });
    if (upErr) {
      console.error("Error upserting cells:", upErr);
      throw upErr;
    }
  }

  // 2. Find stale slots of the involved cells only (paged: employees × dates can pass 1000 rows)
  const existing = await fetchAllPages(cellRowsQuery('id, employee_id, date, slot_type'));
  const staleIds = existing
    .filter(r => {
      const cell = cellMap.get(cellKey(r.employee_id, r.date));
      return cell && !cell.rows.some(n => n.slot_type === r.slot_type);
    })
    .map(r => r.id);

  // 3. Delete them
  if (staleIds.length > 0) {
    const { error: delErr } = await supabase
      .from('roster_transactions')
      .delete()
      .in('id', staleIds);
    if (delErr) {
      console.error("Error deleting stale cell transactions:", delErr);
      throw delErr;
    }
  }

  // 4. Return the rows of the involved cells
  const after = await fetchAllPages(cellRowsQuery('*'));
  return { rows: after.filter(r => cellMap.has(cellKey(r.employee_id, r.date))) };
}

const client = new Client({
  channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.CHANNEL_SECRET,
});

const GROUP_IDS = [
  'C1210c7a0601b5a675060e312efe10bff',
  'C71db3c7339b11f43dc8f1ec34bf46f43'
];

export async function POST(request) {
  // Admin-only: verify the Supabase Auth session sent by adminFetch().
  const auth = await requireAdmin(request);
  if (auth.response) return auth.response;
  // Writes run as the signed-in admin (RLS role "authenticated"), not anon.
  const supabase = auth.db;

  try {
    const body = await request.json();
    const { action, transactions, startDate, endDate } = body;

    // The `shifts` table is the only shift catalog: every written row is normalized against it.
    const loadShifts = async () => {
      const { data, error } = await supabase
        .from('shifts')
        .select('id, name, start_time, end_time, color, is_active');
      if (error) throw error;
      return data || [];
    };

    if (action === 'SAVE_CELL' || action === 'SAVE_CELLS') {
      // SAVE_CELL is SAVE_CELLS with one cell: same code path, same replace-the-cell semantics.
      const inputCells = action === 'SAVE_CELL'
        ? [{ employee_id: body.employee_id, date: body.date, transactions: body.transactions }]
        : (Array.isArray(body.cells) ? body.cells : []);
      if (inputCells.length === 0) {
        return NextResponse.json({ success: false, message: 'Missing cells' }, { status: 400 });
      }

      const shifts = await loadShifts();
      const result = await saveCells(supabase, inputCells, shifts);
      if (result.tooMany) {
        return NextResponse.json({ success: false, message: `ส่งได้ไม่เกิน ${MAX_ROWS} แถวต่อครั้ง` }, { status: 400 });
      }
      return NextResponse.json({ success: true, rows: result.rows });

    } else if (action === 'UPSERT') {
      // Upsert rows (status is always PUBLISHED: there is no draft stage)
      // Expected transactions format: array of { employee_id, date, slot_type, shift_id, custom_start_time, custom_end_time, is_off }
      const shifts = await loadShifts();
      const upsertData = (transactions || []).map(t => normalizeRosterRow(t, shifts));

      let rows = [];
      if (upsertData.length > 0) {
        const { data, error } = await supabase
          .from('roster_transactions')
          .upsert(upsertData, {
            onConflict: 'employee_id,date,slot_type',
            ignoreDuplicates: false
          })
          .select();

        if (error) {
          throw error;
        }
        rows = data || [];
      }
      return NextResponse.json({ success: true, rows });

    } else if (action === 'PUBLISH' || action === 'BROADCAST') {
      // Send the roster for a date range to the LINE groups.
      // (Also flips any leftover legacy DRAFT rows in the range to PUBLISHED.)
      if (!startDate || !endDate) {
        return NextResponse.json({ success: false, message: 'Missing startDate or endDate' }, { status: 400 });
      }

      const { error } = await supabase
        .from('roster_transactions')
        .update({ status: 'PUBLISHED' })
        .gte('date', startDate)
        .lte('date', endDate)
        .eq('status', 'DRAFT');

      if (error) {
        throw error;
      }

      // Broadcast to LINE Groups
      const startFmt = format(parseISO(startDate), 'dd/MM/yyyy');
      const endFmt = format(parseISO(endDate), 'dd/MM/yyyy');
      
      let flexMessage = null;
      try {
        flexMessage = await generateStCalendarFlex(parseISO(startDate));
      } catch (err) {
        console.error("Failed to generate stcalendar flex message:", err);
      }

      if (!flexMessage) {
        flexMessage = {
          type: 'flex',
          altText: `📢 อัปเดตตารางงานใหม่! (${startFmt} - ${endFmt})`,
          contents: {
            type: 'bubble',
            header: {
              type: 'box', layout: 'vertical', backgroundColor: BRAND.plum, paddingAll: '20px',
              contents: [
                { type: 'text', text: 'อัปเดตตารางงานใหม่', weight: 'bold', size: 'lg', color: BRAND.cream, wrap: true },
                { type: 'text', text: `${startFmt} - ${endFmt}`, size: 'xs', color: BRAND.onPlum2, margin: 'xs' }
              ]
            },
            body: {
              type: 'box', layout: 'vertical', backgroundColor: BRAND.cream,
              contents: [
                { type: 'text', text: 'ผู้บริหารเผยแพร่ตารางงานของสัปดาห์นี้เรียบร้อยแล้วครับ', size: 'sm', color: BRAND.charcoal, wrap: true },
                { type: 'text', text: 'ทุกคนเช็คตารางของตัวเองได้ โดยพิมพ์ "ตารางทั้งสัปดาห์" หรือ "ตารางงาน" ในห้องแชทได้เลยครับ', size: 'sm', color: BRAND.muted, wrap: true, margin: 'md' }
              ]
            }
          }
        };
      }

      await Promise.all(
        GROUP_IDS.map(groupId => client.pushMessage(groupId, [flexMessage]).catch(e => console.error("Line Push Error:", e)))
      );

      return NextResponse.json({ success: true, message: 'ส่งตารางเข้า LINE แล้ว' });

    } else if (action === 'DELETE') {
        // Option to delete a slot
        const { employee_id, date, slot_type } = body;
        const { error } = await supabase
            .from('roster_transactions')
            .delete()
            .match({ employee_id, date, slot_type });
        if (error) throw error;
        return NextResponse.json({ success: true, message: 'Deleted successfully' });

    } else if (action === 'AUTO_GENERATE') {
        const result = await autoGenerateWeeklyRoster({
            startDate,
            endDate,
            overwrite: body.overwrite !== false,
            applyLeaves: body.applyLeaves !== false,
            syncTemplate: !!body.syncTemplate,
            client: supabase
        });
        return NextResponse.json(result);
    }

    return NextResponse.json({ success: false, message: 'Invalid action' }, { status: 400 });

  } catch (error) {
    if (error instanceof RosterValidationError) {
      return NextResponse.json({ success: false, message: error.message }, { status: 400 });
    }
    console.error("Roster Bulk API Error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}
