// Task claims (taskPoints.js onTaskClaimCreated, onClaimReviewed): a claim pays only on approval, and
// only once. Emulator only (project demo-ttl): `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run through the emulator: npm run test:functions');
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl' });
const db = admin.firestore();
const { onTaskClaimCreated, onClaimReviewed } = require('../taskPoints');

const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const stats = async () => (await db.doc('stats/p1').get()).data() || {};
const claim = (status) => ({ uid: 'p1', user_name: 'Pat', category: 'volunteer', sub_category: 'volunteer', status, event_title: 'Fall Open' });
const created = () => onTaskClaimCreated.run({ data: { data: () => claim('pending') }, params: { id: 'c1' } });
/** Runs onClaimReviewed for a status change, as the deployed onDocumentUpdated would. */
async function review(from, to) {
  await db.doc('task_claims/c1').set(claim(to));
  const after = await db.doc('task_claims/c1').get();
  await onClaimReviewed.run({ data: { before: { data: () => claim(from) }, after }, params: { id: 'c1' } });
}

beforeEach(async () => { await clear(); });
after(() => admin.app().delete());

test('a claim pays only when an organizer approves it', async () => {
  await db.doc('task_claims/c1').set(claim('pending'));
  await created();
  let s = await stats();
  assert.deepEqual([s.latestVolunteerStatus, s.volunteerClaimed ?? 0, s.volunteerApproved ?? 0, s.rsPoints ?? 0], ['pending', 0, 0, 0]);
  await review('pending', 'approved');
  s = await stats();
  assert.deepEqual([s.latestVolunteerStatus, s.volunteerClaimed, s.volunteerApproved, s.rsPoints], ['approved', 1, 1, 5]); // "Volunteer at 1 event": 5
});

test('approving twice pays once', async () => {
  await review('pending', 'approved');
  await review('approved', 'approved'); // a second save of an approved claim
  await review('rejected', 'approved'); // a reviewed claim is never paid again
  const s = await stats();
  assert.deepEqual([s.volunteerClaimed, s.volunteerApproved, s.rsPoints], [1, 1, 5]);
  const approved = await db.collection('notifications').where('uid', '==', 'p1').where('sub_category', '==', 'claim_approved').get();
  assert.equal(approved.size, 1);
});

test('a rejected claim counts as claimed, not approved', async () => {
  await review('pending', 'rejected');
  const s = await stats();
  assert.deepEqual([s.latestVolunteerStatus, s.volunteerClaimed, s.volunteerApproved ?? 0, s.rsPoints], ['rejected', 1, 0, 0]);
  const rejected = await db.collection('notifications').where('uid', '==', 'p1').where('sub_category', '==', 'claim_rejected').get();
  assert.equal(rejected.size, 1);
});
