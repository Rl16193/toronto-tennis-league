// Contact access (connections.js) and the public past-results callable (scoring.js pastResults):
// who gets a connection, and that nothing private leaves pastResults. Emulator only (project demo-ttl):
// `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run through the emulator: npm run test:functions');
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl' });
const db = admin.firestore();
const { Timestamp } = require('firebase-admin/firestore');
const { onMatchConnection, onListingContact } = require('../connections');
const { pastResults } = require('../scoring');

const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const snap = (data) => ({ data: () => data });
const exists = async (path) => (await db.doc(path).get()).exists;
const connections = async () => (await db.collection('connections').get()).docs.map((d) => d.id);
/** Runs onMatchConnection as the deployed onDocumentWritten would. */
const writeMatch = (before, after) => onMatchConnection.run({ data: { before: snap(before), after: snap(after) }, params: { id: 'm1' } });
// Written in the "wrong" order on purpose, so the sorted pair id is tested.
const A = 'zed-uid';
const B = 'amy-uid';
const request = (category, status) => ({ category, sub_category: 'singles', status, player_1_uid: A, player_2_uid: B });

beforeEach(async () => { await clear(); });
after(() => admin.app().delete());

// ── connections.js ──

test('an open rally or challenge creates no connection', async () => {
  await writeMatch(undefined, request('rally', 'open'));
  await writeMatch(undefined, request('challenge', 'open'));
  await writeMatch(request('challenge', 'open'), request('challenge', 'declined'));
  assert.deepEqual(await connections(), []);
});

test('an accepted request or a tournament fixture creates one, named as the rules name it', async () => {
  // The rules' pairId(a, b): a < b ? a + '__' + b : b + '__' + a.
  const rulesPairId = (a, b) => (a < b ? `${a}__${b}` : `${b}__${a}`);
  await writeMatch(request('rally', 'open'), request('rally', 'accepted'));
  assert.deepEqual(await connections(), [rulesPairId(A, B)]);
  const doc = (await db.doc(`connections/${rulesPairId(A, B)}`).get()).data();
  assert.deepEqual([doc.uids, doc.reason], [[B, A], 'rally']);

  await clear();
  await writeMatch(undefined, { category: 'tournament', status: 'accepted', player_1_uid: 'p-9', player_2_uid: 'p-1' });
  assert.deepEqual(await connections(), [rulesPairId('p-9', 'p-1')]);
  assert.equal((await db.doc(`connections/${rulesPairId('p-9', 'p-1')}`).get()).data().reason, 'tournament');

  // A guest or a half-filled slot never links.
  await clear();
  await writeMatch(undefined, { category: 'tournament', status: 'accepted', player_1_uid: A, player_2_uid: 'guest_x' });
  await writeMatch(undefined, { category: 'tournament', status: 'accepted', player_1_uid: A, player_2_uid: '' });
  assert.deepEqual(await connections(), []);
});

test('a write that leaves the pair and status unchanged creates nothing', async () => {
  // Deleting the connection first shows the trigger does not write it again (account deletion
  // anonymises names on played matches; that must not re-link a deleted member).
  const accepted = request('challenge', 'accepted');
  await writeMatch(accepted, { ...accepted, player_1_name: 'Former member' });
  const fixture = { category: 'tournament', status: 'accepted', player_1_uid: A, player_2_uid: B };
  await writeMatch(fixture, { ...fixture, status: 'complete', winner_uid: A });
  assert.deepEqual(await connections(), []);
});

test('the first listing writes the public_contacts marker', async () => {
  await db.doc('listings/l1').set({ uid: 'seller' });
  await onListingContact.run({ data: { before: snap(undefined), after: snap({ uid: 'seller' }) }, params: { id: 'l1' } });
  const marker = (await db.doc('public_contacts/seller').get()).data();
  assert.deepEqual([marker.uid, marker.reason], ['seller', 'listing']);
});

test('the marker stays while another listing remains and goes with the last one', async () => {
  const listing = { uid: 'seller' };
  await db.doc('listings/l1').set(listing);
  await db.doc('listings/l2').set(listing);
  await db.doc('public_contacts/seller').set({ uid: 'seller', reason: 'listing', updated_at: Timestamp.now() });
  await db.doc('listings/l1').delete();
  await onListingContact.run({ data: { before: snap(listing), after: snap(undefined) }, params: { id: 'l1' } });
  assert.equal(await exists('public_contacts/seller'), true);
  await db.doc('listings/l2').delete();
  await onListingContact.run({ data: { before: snap(listing), after: snap(undefined) }, params: { id: 'l2' } });
  assert.equal(await exists('public_contacts/seller'), false);
});

// ── pastResults ──

const PEOPLE = { 'uid-ann': 'Ann Adams', 'uid-bo': 'Bo Brown', 'uid-cy': 'Cy Cole', 'uid-di': 'Di Dunn' };
const [ANN, BO, CY, DI] = Object.keys(PEOPLE);
const at = (iso) => Timestamp.fromDate(new Date(iso));
/** A finished 4-player knockout in one draw: SF1 Ann beat Bo, SF2 Cy beat Di, F Ann beat Cy. */
async function tournament(eventId, { division = "Men's", sub = 'singles', category = 'singles_tournament', completed = true } = {}) {
  await db.doc(`events/${eventId}`).set({
    title: `Open ${eventId}`, category, sub_category: 'knockout', status: 'active',
    completed_at: completed ? at('2026-11-30T20:00:00Z') : null, round_deadlines: { SF: '2026-11-20', F: '2026-11-30' },
  });
  const draw = `${sub}_${division.replace(/\W/g, '').toLowerCase()}`;
  const match = (mid, round, p1, p2, next) => ({
    event_id: eventId, match_id: mid, category: 'tournament', sub_category: sub, division, skill_group: 'Masters', zone: '',
    round, status: 'complete', winner_uid: p1, next_match_id: next, player_1_uid: p1, player_1_name: PEOPLE[p1],
    player_2_uid: p2, player_2_name: PEOPLE[p2], participant_uids: [p1, p2], format: 'knockout', drawsize: 4, group_label: 'knockout',
  });
  const rows = [['M1', 'SF', ANN, BO, 'M3'], ['M2', 'SF', CY, DI, 'M3'], ['M3', 'F', ANN, CY, '']];
  for (const [mid, round, p1, p2, next] of rows) {
    const id = `${eventId}_${draw}_${mid}`;
    await db.doc(`matches/${id}`).set(match(mid, round, p1, p2, next));
    await db.collection('submissions').add({
      event_id: eventId, match_id: id, sub_category: 'result', status: 'applied', uid: p1, winner_uid: p1,
      set_1_player_1: 6, set_1_player_2: 3, set_2_player_1: 6, set_2_player_2: 4, court: 'Ramsden Park',
      completed_at: at('2026-11-25T20:00:00Z'),
    });
  }
}

beforeEach(async () => {
  for (const [uid, name] of Object.entries(PEOPLE)) {
    await db.doc(`contacts/${uid}`).set({ uid, email: `${uid}@example.com`, phone: '(416)-555-0100', whatsapp_contact: '+14165550100' });
    await db.doc(`users/${uid}`).set({ uid, name });
  }
});

test('pastResults never returns a uid or a contact field', async () => {
  await tournament('e1');
  for (const auth of [undefined, { uid: ANN, token: {} }]) {
    const out = JSON.stringify(await pastResults.run({ auth, data: { eventId: 'e1' } }));
    for (const uid of Object.keys(PEOPLE)) assert.ok(!out.includes(uid), `uid ${uid} leaked`);
    for (const secret of ['@example.com', '555-0100', '+1416', 'email', 'phone', 'whatsapp']) assert.ok(!out.includes(secret), `${secret} leaked`);
  }
});

test('signed out: Player A, B… one letter per person per draw; Team for doubles', async () => {
  await tournament('e1');
  const { draws } = await pastResults.run({ auth: undefined, data: { eventId: 'e1' } });
  const [sf1, sf2, final] = draws[0].matches;
  assert.deepEqual([sf1.player_1_name, sf1.player_2_name, sf2.player_1_name, sf2.player_2_name], ['Player A', 'Player B', 'Player C', 'Player D']);
  assert.deepEqual([final.player_1_name, final.player_2_name], ['Player A', 'Player C']); // same person, same letter
  assert.equal(final.winner_uid, final.player_1_uid);

  await tournament('e2', { sub: 'doubles', category: 'doubles_tournament', division: "Men's Doubles" });
  const dbl = await pastResults.run({ auth: undefined, data: { eventId: 'e2' } });
  assert.deepEqual(dbl.draws[0].matches.slice(0, 2).flatMap((m) => [m.player_1_name, m.player_2_name]), ['Team A', 'Team B', 'Team C', 'Team D']);
});

test('signed in: real names', async () => {
  await tournament('e1');
  const { draws } = await pastResults.run({ auth: { uid: 'any-member', token: {} }, data: { eventId: 'e1' } });
  assert.deepEqual(draws[0].matches.map((m) => [m.player_1_name, m.player_2_name]),
    [['Ann Adams', 'Bo Brown'], ['Cy Cole', 'Di Dunn'], ['Ann Adams', 'Cy Cole']]);
  assert.deepEqual(draws[0].matches[0].result.sets[0], [6, 3]);
});

test('an event not yet completed, cancelled or not a tournament returns nothing', async () => {
  const notFound = (err) => { assert.equal(err.code, 'not-found'); return true; };
  await tournament('open', { completed: false });
  await assert.rejects(pastResults.run({ auth: undefined, data: { eventId: 'open' } }), notFound);
  await tournament('gone');
  await db.doc('events/gone').update({ status: 'cancelled' });
  await assert.rejects(pastResults.run({ auth: undefined, data: { eventId: 'gone' } }), notFound);
  await tournament('meet', { category: 'social' });
  await assert.rejects(pastResults.run({ auth: { uid: ANN, token: {} }, data: { eventId: 'meet' } }), notFound);
  await assert.rejects(pastResults.run({ auth: undefined, data: { eventId: 'no-such-event' } }), notFound);
});
