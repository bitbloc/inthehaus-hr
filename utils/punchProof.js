// "Is this punch really in the database?" Small pure rules shared by the punch API,
// the staff's own-record API and the /checkin page. No I/O here.
import { bkkDateStr, bkkHHMM } from './shiftCatalog.js';

/** A second identical punch this soon after the first is a retry, not a new punch. */
export const DUPLICATE_WINDOW_SEC = 120;

/** How far back a saved row may be and still count as "the punch I just sent". */
export const CONFIRM_WINDOW_SEC = 180;

/** The staff's own-record list covers one working stretch (same 18 h the punch API uses). */
export const MY_LOG_HOURS = 18;
export const MY_LOG_LIMIT = 6;

const ms = (t) => new Date(t).getTime();

/**
 * An attendance_logs row as the staff's phone gets it: the id and server time are the
 * proof it is stored; date/time are Asia/Bangkok text so the phone's clock and time
 * zone never change what is shown. The photo URL itself is not sent.
 */
export function toPunchRecord(row) {
    if (!row) return null;
    return {
        id: row.id,
        action: row.action_type,
        timestamp: row.timestamp,
        date: bkkDateStr(row.timestamp),
        time: bkkHHMM(row.timestamp),
        hasPhoto: Boolean(row.photo_url),
        method: row.verification_method || null
    };
}

/**
 * True when `lastLog` is the same action, saved moments ago: the phone is repeating a
 * punch whose answer it never received. The API then answers with that row instead of
 * writing a second one.
 */
export function isDuplicatePunch(lastLog, action, now = new Date(), windowSec = DUPLICATE_WINDOW_SEC) {
    if (!lastLog || !action || lastLog.action_type !== action) return false;
    const age = ms(now) - ms(lastLog.timestamp);
    return Number.isFinite(age) && age >= 0 && age <= windowSec * 1000;
}

/**
 * After a punch whose answer was lost (timeout, dropped signal, server error), look at
 * the staff's latest rows and decide whether it was saved.
 *
 * @param logs          rows newest first, each { id, action, timestamp }
 * @param intendedAction 'check_in' | 'check_out'
 * @param serverNow     the server's clock when `logs` was read (never the phone's clock)
 * @param beforeId      id of the newest row known before the punch was sent, if any
 * @returns the saved row, or null when nothing matching is there
 */
export function findSavedPunch({ logs, intendedAction, serverNow, beforeId = null, windowSec = CONFIRM_WINDOW_SEC }) {
    const latest = Array.isArray(logs) ? logs[0] : null;
    if (!latest || latest.action !== intendedAction) return null;
    if (beforeId !== null && beforeId !== undefined && String(latest.id) === String(beforeId)) return null;
    const age = ms(serverNow) - ms(latest.timestamp);
    if (!Number.isFinite(age) || age < -5000 || age > windowSec * 1000) return null;
    return latest;
}

/** What the staff sees about the photo that went with a punch. */
export function photoState({ requested, saved }) {
    if (saved) return 'saved';
    return requested ? 'failed' : 'none';
}
