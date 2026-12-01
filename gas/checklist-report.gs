/**
 * IN THE HAUS: checklist form report (Brand v2)
 *
 * Google Apps Script bound to the "Checklist_Data" response sheet. It runs on
 * every form submit and asks the HR app to post the report card to the LINE
 * group. The card design, the shop logo and the LINE token all live in the HR
 * app (app/api/notify-checklist/route.js), so this script holds no secrets and
 * no Flex JSON.
 *
 * Install (Apps Script editor of the response sheet):
 *   1. In the existing code, rename the old `onFormSubmit` to `onFormSubmitOld`.
 *   2. Add a new script file and paste this whole file into it. Save.
 * The "On form submit" trigger keeps working because the function name is the
 * same. To go back: delete the new file and rename the old function back.
 */
const CHECKLIST_REPORT_ENDPOINT = 'https://inthehaus-hr.vercel.app/api/notify-checklist';

/**
 * @param {Object} e Form submit event of the sheet; e.values follows the sheet columns.
 */
function onFormSubmit(e) {
  if (!e || !e.values) {
    console.log('onFormSubmit: no form values (run from the editor?). Nothing sent.');
    return;
  }
  const v = e.values.map(function (x) {
    return x === null || x === undefined ? '' : String(x).trim();
  });

  // Sheet columns: A time, B staff, C shift,
  // opening = D + E checklists, F cash; closing = J + K checklists, L cash.
  const shiftRaw = v[2] || '';
  const isOpening = shiftRaw.indexOf('เปิด') !== -1;
  const itemsCount = isOpening
    ? countTicked_(v[3]) + countTicked_(v[4])
    : countTicked_(v[9]) + countTicked_(v[10]);
  const cash = cashNumber_(isOpening ? v[5] : v[11]);

  const payload = {
    shiftName: cleanShiftName_(shiftRaw) || 'ตรวจสอบร้าน',
    staffName: v[1] || 'ไม่ระบุชื่อ',
    itemsCount: itemsCount || undefined,
    cashAmount: cash || undefined,
    timestamp: formatReportTime_(v[0])
  };

  const res = UrlFetchApp.fetch(CHECKLIST_REPORT_ENDPOINT, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  console.log('Checklist report: ' + res.getResponseCode() + ' ' + res.getContentText());
}

/**
 * Counts ticked boxes in one checkbox answer. Sheets joins the ticked choices
 * with commas, and some choices carry commas inside brackets ("ส้ม, มังคุด"),
 * so commas inside ( ) do not count as separators.
 */
function countTicked_(answer) {
  if (!answer) return 0;
  let depth = 0;
  let count = 0;
  let hasText = false;
  for (const ch of String(answer)) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (hasText) count++;
      hasText = false;
    } else if (ch.trim()) {
      hasText = true;
    }
  }
  return hasText ? count + 1 : count;
}

/** "3,924 บาท" -> 3924. Returns 0 when there is no number. */
function cashNumber_(value) {
  const n = parseFloat(String(value || '').replace(/[^0-9.]/g, ''));
  return isNaN(n) ? 0 : n;
}

/** Drops the emoji in front of the form's shift choice: "☀️ เปิดร้าน" -> "เปิดร้าน". */
function cleanShiftName_(value) {
  return String(value || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
    .trim();
}

/** "1/12/2026, 16:37:06" -> "01/12/2026 16:37 น." (undefined if it does not parse). */
function formatReportTime_(value) {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})/.exec(String(value || ''));
  if (!m) return undefined;
  const pad = function (s) { return s.length === 1 ? '0' + s : s; };
  return pad(m[1]) + '/' + pad(m[2]) + '/' + m[3] + ' ' + pad(m[4]) + ':' + m[5] + ' น.';
}
