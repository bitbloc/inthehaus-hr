// Run: node --test utils/punchProof.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDuplicatePunch, findSavedPunch, photoState } from './punchProof.js';

const at = (hhmmss) => `2026-12-04T${hhmmss}+07:00`;

test('isDuplicatePunch: same action seconds later is a retry', () => {
    const last = { action_type: 'check_in', timestamp: at('09:00:00') };
    assert.equal(isDuplicatePunch(last, 'check_in', at('09:00:20')), true);
    assert.equal(isDuplicatePunch(last, 'check_in', at('09:02:00')), true);
});

test('isDuplicatePunch: outside the window, another action, or no row is a real punch', () => {
    const last = { action_type: 'check_in', timestamp: at('09:00:00') };
    assert.equal(isDuplicatePunch(last, 'check_in', at('09:02:01')), false);
    assert.equal(isDuplicatePunch(last, 'check_out', at('09:00:20')), false); // stepping out right after arriving
    assert.equal(isDuplicatePunch(null, 'check_in', at('09:00:20')), false);
    assert.equal(isDuplicatePunch(last, 'check_in', at('08:59:00')), false);  // row from "the future": not a retry
    assert.equal(isDuplicatePunch({ action_type: 'check_in', timestamp: 'nonsense' }, 'check_in', at('09:00:20')), false);
});

test('findSavedPunch: the lost answer was in fact saved', () => {
    const logs = [{ id: 502, action: 'check_in', timestamp: at('09:00:05') }, { id: 480, action: 'check_out', timestamp: at('01:10:00') }];
    const hit = findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:40'), beforeId: 480 });
    assert.equal(hit?.id, 502);
});

test('findSavedPunch: nothing new means not saved', () => {
    const logs = [{ id: 480, action: 'check_out', timestamp: at('01:10:00') }];
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:40'), beforeId: 480 }), null);
    assert.equal(findSavedPunch({ logs: [], intendedAction: 'check_in', serverNow: at('09:00:40') }), null);
    assert.equal(findSavedPunch({ logs: null, intendedAction: 'check_in', serverNow: at('09:00:40') }), null);
});

test('findSavedPunch: an old row of the same action is not mistaken for this punch', () => {
    // Yesterday's forgotten check-in is still the newest row; today's check-in did not land.
    const logs = [{ id: 480, action: 'check_in', timestamp: '2026-12-03T17:00:00+07:00' }];
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:40'), beforeId: 480 }), null);
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:40') }), null); // beforeId unknown: age rule alone
});

test('findSavedPunch: the row already known before the punch never counts', () => {
    // Checked in at 09:00:00, tried to check out at 09:01, answer lost, list still shows the check-in.
    const logs = [{ id: 502, action: 'check_in', timestamp: at('09:00:00') }];
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_out', serverNow: at('09:01:10'), beforeId: 502 }), null);
    // Same action as the newest row but it is the row we already had (double tap guard on the phone).
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:30'), beforeId: 502 }), null);
});

test('findSavedPunch: ids compare as text (bigint ids arrive as number or string)', () => {
    const logs = [{ id: '502', action: 'check_in', timestamp: at('09:00:05') }];
    assert.equal(findSavedPunch({ logs, intendedAction: 'check_in', serverNow: at('09:00:40'), beforeId: 502 }), null);
});

test('photoState', () => {
    assert.equal(photoState({ requested: true, saved: true }), 'saved');
    assert.equal(photoState({ requested: true, saved: false }), 'failed');
    assert.equal(photoState({ requested: false, saved: false }), 'none');
});
