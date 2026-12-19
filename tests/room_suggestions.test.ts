// Room-suggestion ranking tests (Muhammad, 2026-12-19): guest count in
// the booking wizard → exact-capacity rooms first, then next size up,
// undersized last and marked. All rooms below are synthetic test data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankRoomsForGuests, roomCapacity, roomFit, suggestionSummary } from '../src/lib/roomSuggestions.ts';

const room = (room_number: string, max_adults: number, max_children = 0, base_rate = 1000) => ({
  room_number, max_adults, max_children, base_rate,
});

test('capacity = max_adults + max_children (availability convention)', () => {
  assert.equal(roomCapacity({ max_adults: 2, max_children: 1 }), 3);
  assert.equal(roomCapacity({ max_adults: 2 }), 2);
  assert.equal(roomCapacity({}), 0);
  assert.equal(roomFit(2, 2), 'exact');
  assert.equal(roomFit(3, 2), 'larger');
  assert.equal(roomFit(1, 2), 'undersized');
});

test('exact fit first, then larger ascending, undersized last', () => {
  const rooms = [room('401', 4), room('101', 1), room('201', 2), room('301', 3), room('202', 2)];
  const ranked = rankRoomsForGuests(rooms, 2);
  assert.deepEqual(ranked.map(r => r.room.room_number), ['201', '202', '301', '401', '101']);
  assert.deepEqual(ranked.map(r => r.fit), ['exact', 'exact', 'larger', 'larger', 'undersized']);
});

test('no exact fit: next size up leads (2 guests, no double → triple first)', () => {
  const rooms = [room('501', 5), room('301', 3), room('101', 1), room('401', 4)];
  const ranked = rankRoomsForGuests(rooms, 2);
  assert.deepEqual(ranked.map(r => r.room.room_number), ['301', '401', '501', '101']);
  assert.equal(ranked[0].fit, 'larger');
  const summary = suggestionSummary(rooms, 2);
  assert.deepEqual(summary, { exact: 0, larger: 3, undersized: 1 });
});

test('nothing fits: undersized closest-first, none marked suitable', () => {
  const rooms = [room('101', 1), room('301', 3), room('201', 2)];
  const ranked = rankRoomsForGuests(rooms, 6);
  assert.deepEqual(ranked.map(r => r.room.room_number), ['301', '201', '101']);
  assert.ok(ranked.every(r => r.fit === 'undersized'));
});

test('children count toward capacity', () => {
  const rooms = [room('201', 2, 0), room('301', 2, 1)];
  const ranked = rankRoomsForGuests(rooms, 3);
  assert.equal(ranked[0].room.room_number, '301');
  assert.equal(ranked[0].fit, 'exact');
  assert.equal(ranked[1].fit, 'undersized');
});

test('ties break by cheaper rate, then room number', () => {
  const rooms = [room('205', 2, 0, 1200), room('203', 2, 0, 900), room('201', 2, 0, 900)];
  const ranked = rankRoomsForGuests(rooms, 2);
  assert.deepEqual(ranked.map(r => r.room.room_number), ['201', '203', '205']);
});

test('guest count is clamped to at least 1', () => {
  const ranked = rankRoomsForGuests([room('101', 1), room('201', 2)], 0);
  assert.equal(ranked[0].fit, 'exact');
  assert.equal(ranked[0].room.room_number, '101');
});

test('input array is not mutated', () => {
  const rooms = [room('301', 3), room('201', 2)];
  rankRoomsForGuests(rooms, 2);
  assert.deepEqual(rooms.map(r => r.room_number), ['301', '201']);
});
