// One month's pay adjustments for a person (table payroll_deductions): what kind a row is,
// and setting the two amounts typed straight into the payroll page (owner, 2027-01-01):
// เบี้ยขยัน (added) and เบิกล่วงหน้า (deducted).

// The kind is written at the start of the reason, so no database column is needed.
const TAGS = { bonus: '[โบนัส]', advance: '[เบิกล่วงหน้า]', diligence: '[เบี้ยขยัน]' };

/** 'deduction' | 'advance' | 'bonus' | 'diligence'. The tag wins over the `type` column:
 *  adding that column later fills old rows with 'deduction', which would turn pay into a deduction. */
export const adjustmentType = (row) => {
    const reason = row?.reason || '';
    return Object.keys(TAGS).find((t) => reason.startsWith(TAGS[t])) || row?.type || 'deduction';
};

/** Typed baht → number. Empty → null (nothing set). Not a plain amount → NaN. */
export const parseBaht = (text) => {
    const s = String(text ?? '').replace(/[,\s฿]/g, '');
    if (s === '') return null;
    return /^\d+(\.\d{1,2})?$/.test(s) ? Number(s) : NaN;
};

const TABLE = 'payroll_deductions';
// A write the database's access rules refuse comes back with no error and no rows
const mustTouch = ({ data, error }, count) => {
    if (error) throw error;
    if ((data || []).length !== count) throw new Error('ฐานข้อมูลไม่ยอมให้แก้รายการนี้');
};

/**
 * Make `amount` the month's whole เบี้ยขยัน or เบิกล่วงหน้า for one person.
 * null removes it. 0 removes it too, unless keepZero (0 then overrides the automatic เบี้ยขยัน).
 * Reads the saved rows first, so a page left open never adds the same amount twice.
 */
export async function setMonthAmount(supabase, { employeeId, month, type, amount, keepZero = false }) {
    const { data, error } = await supabase.from(TABLE).select('*').eq('employee_id', employeeId).eq('month', month);
    if (error) throw error;
    const ids = (data || []).filter((r) => adjustmentType(r) === type).map((r) => r.id);
    if (type === 'advance' && ids.length > 1) throw new Error('เดือนนี้มีเบิกล่วงหน้าหลายรายการ ให้ลบรายการที่ไม่ใช้ก่อน');

    const remove = async (list) => {
        if (list.length) mustTouch(await supabase.from(TABLE).delete().in('id', list).select('id'), list.length);
    };
    if (amount === null || (amount === 0 && !keepZero)) return remove(ids);
    if (ids.length) {
        mustTouch(await supabase.from(TABLE).update({ amount, is_percentage: false }).eq('id', ids[0]).select('id'), 1);
        return remove(ids.slice(1));
    }
    mustTouch(await supabase.from(TABLE).insert({ employee_id: employeeId, month, amount, is_percentage: false, reason: TAGS[type] }).select('id'), 1);
}
