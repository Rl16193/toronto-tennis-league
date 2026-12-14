// Bookings and points redemption (bookings.js, rewards.js): who may take each step, and that points
// move exactly once. Emulator only (project demo-ttl): `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run through the emulator: npm run test:functions');
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl' });
const db = admin.firestore();
const { redeemReward, reviewRedemption } = require('../rewards');
const {
  bookService, startBooking, declineBooking, cancelBooking, finishBooking, confirmBooking, lessonGroup, recordBooking,
} = require('../bookings');

const ORG = 'org-1';
const PROV = 'stringer-1';
const PROV_2 = 'stringer-2';
const COACH = 'coach-1';
const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const set = (path, data) => db.doc(path).set(data);
const get = async (path) => (await db.doc(path).get()).data() || {};
/** Calls a callable as `uid`, as the deployed onCall would. */
const call = (fn, uid, data) => fn.run({ auth: { uid, token: {} }, data });
const code = (c) => (err) => { assert.equal(err.code, c, err.message); return true; };
const notes = async (uid, type) =>
  (await db.collection('notifications').where('uid', '==', uid).where('sub_category', '==', type).get()).size;

const service = (extra = {}) => ({
  category: 'stringing', sub_category: 'stringing', provider_id: PROV, active: true, offer: 'Restring',
  total_price: 30, discounted_price: 20, points_cost: 25, booking_count: 0, redeem_booking_id: '', ...extra,
});

beforeEach(async () => {
  await clear();
  await set(`providers/${ORG}`, { roles: ['organizer'] });
  await set(`providers/${PROV}`, { roles: ['stringer'], name: 'Shop One' });
  await set(`providers/${PROV_2}`, { roles: ['stringer'], name: 'Shop Two' });
  await set(`providers/${COACH}`, { roles: ['coach'], name: 'Coach' });
  for (const u of ['m1', 'm2']) await set(`users/${u}`, { uid: u, name: `Member ${u}` });
  await set('services/s1', service());
  await set('services/s2', service({ offer: 'Restring plus' }));
  await set('services/g1', service({ category: 'coaching', sub_category: 'group', provider_id: COACH, offer: 'Group clinic' }));
});
after(() => admin.app().delete());

/** A booking by m1 on s1, moved to `status` through the real callables. */
async function booking(status = 'lead', svc = 's1') {
  const { bookingId } = await call(bookService, 'm1', { serviceId: svc });
  if (status === 'lead') return bookingId;
  await call(startBooking, PROV, { bookingId });
  if (status === 'in_progress') return bookingId;
  await call(finishBooking, PROV, { bookingId });
  return bookingId; // 'asked': waiting on the member's answer
}

// ── rewards.js ──

test('redeem passes at exactly the balance and is refused one point under', async () => {
  await set('stats/m1', { leaguePoints: 24 });
  await assert.rejects(call(redeemReward, 'm1', { rewardId: 's1' }), code('failed-precondition'));
  assert.equal((await get('stats/m1')).pointsSpent, undefined);
  await set('stats/m1', { leaguePoints: 25 });
  const out = await call(redeemReward, 'm1', { rewardId: 's1' });
  assert.match(out.code, /^RS-[A-Z2-9]{4}-[A-Z2-9]{2}$/);
  assert.equal((await get('stats/m1')).pointsSpent, 25);
  const b = await get(`bookings/${out.bookingId}`);
  assert.deepEqual([b.payment, b.points, b.redemption_code, b.status], ['points', 25, out.code, 'lead']);
});

test('two redeems at once cannot overspend', async () => {
  await set('stats/m1', { leaguePoints: 30 });
  const results = await Promise.allSettled([
    call(redeemReward, 'm1', { rewardId: 's1' }),
    call(redeemReward, 'm1', { rewardId: 's2' }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await get('stats/m1')).pointsSpent, 25);
  assert.equal((await db.collection('bookings').where('uid', '==', 'm1').get()).size, 1);
});

test('a group lesson takes one redeemed booking at a time', async () => {
  await set('stats/m1', { leaguePoints: 50 });
  await set('stats/m2', { leaguePoints: 50 });
  const first = await call(redeemReward, 'm1', { rewardId: 'g1' });
  assert.equal((await get('services/g1')).redeem_booking_id, first.bookingId);
  await assert.rejects(call(redeemReward, 'm2', { rewardId: 'g1' }), /has been redeemed/);
  await call(cancelBooking, 'm1', { bookingId: first.bookingId });
  assert.equal((await get('services/g1')).redeem_booking_id, '');
  await call(redeemReward, 'm2', { rewardId: 'g1' });
});

/** m1 redeems s1 and cancels: a refund waits for review. Returns the coupon code. */
async function pendingRefund() {
  await set('stats/m1', { leaguePoints: 25 });
  const { code: coupon, bookingId } = await call(redeemReward, 'm1', { rewardId: 's1' });
  await call(cancelBooking, 'm1', { bookingId });
  assert.equal((await get(`bookings/${bookingId}`)).refund, 'pending');
  return { coupon, bookingId };
}

test('only an organizer may approve or decline a refund', async () => {
  const { coupon } = await pendingRefund();
  for (const uid of ['m1', PROV]) {
    await assert.rejects(call(reviewRedemption, uid, { code: coupon, approve: true }), code('permission-denied'));
  }
  assert.equal((await get('stats/m1')).pointsSpent, 25);
});

test('approving lowers pointsSpent exactly once', async () => {
  const { coupon, bookingId } = await pendingRefund();
  await call(reviewRedemption, ORG, { code: coupon.toLowerCase(), approve: true });
  const b = await get(`bookings/${bookingId}`);
  assert.deepEqual([b.refund, b.reviewed_by], ['approved', ORG]);
  assert.equal((await get('stats/m1')).pointsSpent, 0);
  await assert.rejects(call(reviewRedemption, ORG, { code: coupon, approve: true }), code('failed-precondition'));
  assert.equal((await get('stats/m1')).pointsSpent, 0);
});

test('declining leaves the points spent', async () => {
  const { coupon, bookingId } = await pendingRefund();
  await call(reviewRedemption, ORG, { code: coupon, approve: false });
  assert.equal((await get(`bookings/${bookingId}`)).refund, 'declined');
  assert.equal((await get('stats/m1')).pointsSpent, 25);
});

// ── bookings.js ──

test('only the member cancels, and only while New', async () => {
  const id = await booking();
  await assert.rejects(call(cancelBooking, 'm2', { bookingId: id }), code('permission-denied'));
  await assert.rejects(call(cancelBooking, PROV, { bookingId: id }), code('permission-denied'));
  await call(cancelBooking, 'm1', { bookingId: id });
  const b = await get(`bookings/${id}`);
  assert.deepEqual([b.status, b.cancelled_by, b.refund], ['cancelled', 'member', 'none']);
  const started = await booking('in_progress', 's2');
  await assert.rejects(call(cancelBooking, 'm1', { bookingId: started }), code('failed-precondition'));
});

test('only the booking\'s own provider declines, and only while New', async () => {
  const id = await booking();
  for (const uid of [PROV_2, 'm1', ORG]) {
    await assert.rejects(call(declineBooking, uid, { bookingId: id }), code('permission-denied'));
  }
  await call(declineBooking, PROV, { bookingId: id });
  assert.equal((await get(`bookings/${id}`)).cancelled_by, 'provider');
  const started = await booking('in_progress', 's2');
  await assert.rejects(call(declineBooking, PROV, { bookingId: started }), code('failed-precondition'));
});

test('no step can be skipped', async () => {
  const id = await booking();
  await assert.rejects(call(finishBooking, PROV, { bookingId: id }), code('failed-precondition'));
  await assert.rejects(call(confirmBooking, 'm1', { bookingId: id, confirmed: true }), code('failed-precondition'));
  await call(startBooking, PROV, { bookingId: id });
  await assert.rejects(call(startBooking, PROV, { bookingId: id }), code('failed-precondition'));
  await assert.rejects(call(confirmBooking, 'm1', { bookingId: id, confirmed: true }), code('failed-precondition'));
  assert.equal((await get(`bookings/${id}`)).status, 'in_progress');
});

test('start and finish only by the booking\'s own provider', async () => {
  const id = await booking();
  for (const uid of ['m1', PROV_2, ORG]) {
    await assert.rejects(call(startBooking, uid, { bookingId: id }), code('permission-denied'));
  }
  await call(startBooking, PROV, { bookingId: id });
  for (const uid of ['m1', PROV_2, ORG]) {
    await assert.rejects(call(finishBooking, uid, { bookingId: id }), code('permission-denied'));
  }
  await call(finishBooking, PROV, { bookingId: id });
  assert.ok((await get(`bookings/${id}`)).completion_requested_at);
});

test('confirm: Yes completes; No clears the ask and alerts the provider and organizers', async () => {
  const id = await booking('asked');
  await assert.rejects(call(confirmBooking, 'm2', { bookingId: id, confirmed: true }), code('permission-denied'));
  await call(confirmBooking, 'm1', { bookingId: id, confirmed: false });
  const b = await get(`bookings/${id}`);
  assert.deepEqual([b.status, b.completion_requested_at], ['in_progress', null]);
  assert.equal(await notes(PROV, 'booking_not_back'), 1);
  assert.equal(await notes(ORG, 'booking_not_back'), 1);
  await call(finishBooking, PROV, { bookingId: id });
  await call(confirmBooking, 'm1', { bookingId: id, confirmed: true });
  const done = await get(`bookings/${id}`);
  assert.equal(done.status, 'completed');
  assert.ok(done.completed_at);
});

test('recordBooking is organizer-only, writes completed and moves no points', async () => {
  const input = { serviceId: 's1', memberUid: 'm1', payment: 'points', completedAt: Date.now() - 86400000 };
  for (const uid of ['m1', PROV]) {
    await assert.rejects(call(recordBooking, uid, input), code('permission-denied'));
  }
  const { bookingId } = await call(recordBooking, ORG, input);
  const b = await get(`bookings/${bookingId}`);
  assert.deepEqual([b.status, b.payment, b.points, b.redemption_code], ['completed', 'points', 25, '']);
  assert.equal((await get('stats/m1')).pointsSpent, undefined);
  assert.equal(await notes('m1', 'booking_created') + await notes(PROV, 'booking_created'), 0);
  await assert.rejects(call(recordBooking, ORG, { ...input, completedAt: Date.now() + 3 * 86400000 }), code('invalid-argument'));
});

test('lessonGroup is the coach\'s only; removing sends a booking back to New', async () => {
  const { bookingId } = await call(bookService, 'm1', { serviceId: 'g1' });
  const create = { action: 'create', serviceId: 'g1', bookingIds: [bookingId] };
  for (const uid of [PROV, 'm1', ORG]) {
    await assert.rejects(call(lessonGroup, uid, create), code('permission-denied'));
  }
  const { group } = await call(lessonGroup, COACH, create);
  let b = await get(`bookings/${bookingId}`);
  assert.deepEqual([b.status, b.lesson_group], ['in_progress', group]);
  await call(lessonGroup, COACH, { action: 'remove', serviceId: 'g1', group, bookingIds: [bookingId] });
  b = await get(`bookings/${bookingId}`);
  assert.deepEqual([b.status, b.lesson_group, b.started_at], ['lead', 0, null]);
});

test('booking is refused for a provider without the role, and for your own offer', async () => {
  await set('services/s3', service({ provider_id: 'not-a-provider' }));
  await assert.rejects(call(bookService, 'm1', { serviceId: 's3' }), /isn’t taking bookings/);
  await assert.rejects(call(bookService, PROV, { serviceId: 's1' }), /your own service/);
  await set('stats/m1', { leaguePoints: 100 });
  await assert.rejects(call(redeemReward, 'm1', { rewardId: 's3' }), /isn’t taking bookings/);
  assert.equal((await db.collection('bookings').get()).size, 0);
});
