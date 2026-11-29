// Booking decisions, shared by the plan and the portfolio: approving shows what other projects already take of the person.
import { call } from './backend.js';
import { dialog, esc, fmtDate } from './ui.js';
import { takenDuring } from '../../src/scheduler/resources.js';

/**
 * Approve, reject or withdraw (`cancelled`) booking `b`. `cal` is a calendar for day lengths, `loads` what plans publish
 * (other than b's project is enough), `bookings` all bookings, `person` the directory entry. Returns the new list, or null when not done.
 */
export async function decideBooking(b, decision, { cal, loads, bookings, person }) {
  const who = esc(person?.name ?? b.resource), when = fmtDate(b.from) + ' → ' + fmtDate(b.to);
  if (decision === 'approved') {
    const taken = takenDuring(cal, b, { loads, bookings }), max = person?.units ?? 100;
    if (taken + b.units > max && (await dialog('Approve booking', '<p>' + who + ' already has up to <b>' + taken + '%</b> taken by other projects on some days of ' + when + '. With this ' + b.units + '% they would be at <b>' + (taken + b.units) + '%</b> of their ' + max + '%.</p><p>Approve anyway, or reject and agree on less time or other dates.</p>', [['cancel', 'Cancel'], ['ok', 'Approve anyway', true]])) !== 'ok') return null;
  }
  if (decision === 'cancelled' && (await dialog('Withdraw booking', '<p>Withdraw the booking of ' + who + ' (' + when + ', ' + b.units + '%)? The time is free again for other projects.</p>', [['cancel', 'Keep'], ['ok', 'Withdraw', true]])) !== 'ok') return null;
  return (await call('decideBooking', { id: b.id, decision })).bookings;
}

/** Buttons for one booking row: decide (resource managers, while requested) and withdraw (whoever asked, until withdrawn). */
export const bookingActions = (b, { manage, me }) =>
  (manage && b.status === 'requested' ? '<button data-bk="' + b.id + ':approved">Approve</button><button data-bk="' + b.id + ':rejected">Reject</button>' : '') +
  (b.by === me && b.status !== 'cancelled' && b.status !== 'rejected' ? '<button data-bk="' + b.id + ':cancelled">Withdraw</button>' : '');

/** Decisions on this user's own requests since they last looked, as one line (and remembers that they have now seen them). */
export function newDecisions(bookings, me, name) {
  try { return unseen(bookings, me, name); } catch { return ''; } // storage blocked in this frame: no notice
}
function unseen(bookings, me, name) {
  const key = 'deliveryhub.bookingsSeen.' + me, seen = localStorage.getItem(key) ?? '';
  const fresh = (bookings ?? []).filter(b => b.by === me && b.decidedBy && b.decidedBy !== me && (b.decidedAt ?? '') > seen && ['approved', 'rejected'].includes(b.status));
  const latest = (bookings ?? []).map(b => b.decidedAt ?? '').sort().at(-1);
  if (latest) localStorage.setItem(key, latest > seen ? latest : seen);
  return fresh.length ? 'Your booking requests: ' + fresh.map(b => name(b.resource) + ' ' + b.status).join(', ') + '.' : '';
}
