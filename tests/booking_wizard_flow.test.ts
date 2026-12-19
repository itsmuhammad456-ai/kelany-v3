// Booking-wizard flow tests (Muhammad, 2026-12-19): payment after
// booking, receptionist-eye guards. All figures are synthetic test data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capacityShortfall,
  clampOccupancy,
  discountProblem,
  shouldOfferCollection,
  suggestedDepositAmount,
} from '../src/lib/bookingWizardFlow.ts';

test('suggested deposit is a post-booking prefill, capped at the total', () => {
  assert.equal(suggestedDepositAmount(4000, 25), 1000);
  assert.equal(suggestedDepositAmount(4000, 0), 0);
  assert.equal(suggestedDepositAmount(4000, 150), 4000);
  assert.equal(suggestedDepositAmount(0, 25), 0);
});

test('collect-now is offered only for a real desk-collectable due', () => {
  assert.equal(shouldOfferCollection({ guestDue: 2000, channelCollected: false, canRecordPayment: true }), true);
  // Channel-collected: receivable from the channel, never guest debt.
  assert.equal(shouldOfferCollection({ guestDue: 2000, channelCollected: true, canRecordPayment: true }), false);
  assert.equal(shouldOfferCollection({ guestDue: 0, channelCollected: false, canRecordPayment: true }), false);
  assert.equal(shouldOfferCollection({ guestDue: 2000, channelCollected: false, canRecordPayment: false }), false);
});

test('capacity shortfall warns without blocking the desk', () => {
  assert.equal(capacityShortfall(2, [2]), 0);
  assert.equal(capacityShortfall(4, [2, 3]), 0);
  assert.equal(capacityShortfall(4, [3]), 1);
  assert.equal(capacityShortfall(2, []), 2);
});

test('occupancy typed under pressure is clamped to sane whole numbers', () => {
  assert.deepEqual(clampOccupancy(2, 1), { adults: 2, children: 1 });
  assert.deepEqual(clampOccupancy(0, -3), { adults: 1, children: 0 });
  assert.deepEqual(clampOccupancy(2.9, 1.5), { adults: 2, children: 1 });
});

test('mistyped discounts are caught before creation', () => {
  assert.equal(discountProblem('NONE', 999, 100), null);
  assert.equal(discountProblem('PERCENT', 10, 1000), null);
  assert.equal(discountProblem('PERCENT', 150, 1000), 'PERCENT_OVER_100');
  assert.equal(discountProblem('FIXED', 1001, 1000), 'FIXED_OVER_TOTAL');
  assert.equal(discountProblem('FIXED', -5, 1000), 'NEGATIVE');
});
