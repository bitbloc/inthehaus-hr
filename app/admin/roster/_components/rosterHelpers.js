/**
 * Small pure helpers shared by the roster admin page and its PDF report.
 */

/** Owner → kitchen → bar/floor → everyone else, then by nickname/name (Thai). */
export function positionOrder(position) {
    const pos = String(position || '').toLowerCase().trim();
    if (pos.includes('owner')) return 1;
    if (pos.includes('cook') || pos.includes('kitchen')) return 2;
    if (pos.includes('bar') || pos.includes('floor')) return 3;
    return 4;
}

/** A sorted copy of the employees list (the input is not mutated). */
export function sortByPosition(employees) {
    return [...(employees || [])].sort((a, b) => {
        const oa = positionOrder(a.position);
        const ob = positionOrder(b.position);
        if (oa !== ob) return oa - ob;
        return (a.nickname || a.name || '').localeCompare(b.nickname || b.name || '', 'th');
    });
}

/** Strip emoji / joiners and collapse spaces (shift names in the DB may carry emoji). */
export function plainText(s) {
    return String(s ?? '').replace(/[\p{Extended_Pictographic}️‍]/gu, '').replace(/\s{2,}/g, ' ').trim();
}

export function leaveTypeTh(t) {
    if (t === 'sick') return 'ลาป่วย';
    if (t === 'business') return 'ลากิจ';
    return 'พักร้อน';
}

export function leaveStatusTh(status) {
    if (status === 'approved') return 'อนุมัติแล้ว';
    if (status === 'rejected') return 'ไม่อนุมัติ';
    return 'รออนุมัติ';
}

/** Map key for one employee on one date. */
export function cellKey(employeeId, dateStr) {
    return `${employeeId}|${String(dateStr).slice(0, 10)}`;
}

/** Show a resolved slot (from resolveSlot) as one short line: "เชฟ 10:00–21:30" / "หยุด". */
export function slotText(r) {
    if (!r) return '';
    if (r.isOff) return 'หยุด';
    const name = plainText(r.name);
    if (!r.hasTime) return name;
    if (name === `กะ ${r.timeLabel}`) return name;
    return `${name} ${r.timeLabel}`;
}
