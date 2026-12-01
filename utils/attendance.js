// Minutes after the shift start before a check-in counts as late.
// Shared by every lateness check (check-in, LINE summaries, payroll card) so all agree.
export const LATE_GRACE_MINUTES = 15;

// Minutes between two "HH:mm" strings (positive when `actual` is after `scheduled`).
//
// Both values are times of day without a date. Assumption: a check-in is never
// more than 12 hours before its shift start. So a raw difference below −12 h means
// the check-in happened on the NEXT calendar day (e.g. shift 23:30, check-in 00:10
// → raw −1400 → +1440 → 40 minutes late).
// A large POSITIVE difference is taken literally (no wrap): a 22:30 check-in for a
// 10:00 shift is 750 minutes late, never "early for tomorrow's shift".
export function minutesAfter(actual, scheduled) {
  const [aH, aM] = String(actual).split(':').map(Number);
  const [sH, sM] = String(scheduled).split(':').map(Number);
  let diff = (aH * 60 + aM) - (sH * 60 + sM);
  if (diff < -720) diff += 1440;
  return diff;
}
