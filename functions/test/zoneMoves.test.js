// Zone changes (zoneMoves.js onZoneChanged): which old-zone seats are given up, that played matches are
// never touched, and when organizers hear. Emulator only (project demo-ttl): `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run through the emulator: npm run test:functions');
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl' });
const db = admin.firestore();
const { onZoneChanged } = require('../zoneMoves');

const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const get = async (path) => (await db.doc(`matches/${path}`).get()).data();
const alerts = async () => (await db.collection('notifications').where('uid', '==', 'org-a')
  .where('sub_category', '==', 'organizer_zone_change').get()).docs.map((d) => d.data());
/** Runs onZoneChanged for p1 moving `from` → `to`, as the deployed onDocumentUpdated would. */
const move = (from, to) => onZoneChanged.run({
  data: { before: { data: () => ({ preferred_zone: from }) }, after: { data: () => ({ preferred_zone: to }) } },
  params: { uid: 'p1' },
});

const P1 = { player_1_uid: 'p1', player_1_name: 'Pat Park' };
const LOADING = { player_2_uid: '', player_2_name: 'Player Loading' };
const BYE = { player_2_uid: '', player_2_name: 'BYE' };
const REAL = { player_2_uid: 'p2', player_2_name: 'Rae Real' };
/** A Men's Masters singles match in `zone` ('' = the default Downtown - Midtown). */
async function seat(id, zone, side, extra = {}) {
  const m = {
    event_id: 'ev1', match_id: id, category: 'tournament', sub_category: 'singles', division: "Men's", skill_group: 'Masters',
    zone, round: 'R16', status: 'accepted', winner_uid: '', ...P1, ...side, ...extra,
  };
  m.participant_uids = [m.player_1_uid, m.player_2_uid].filter(Boolean);
  await db.doc(`matches/${id}`).set(m);
}

beforeEach(async () => {
  await clear();
  await db.doc('events/ev1').set({ title: 'Fall Open', category: 'singles_tournament', status: 'active', organizer_ids: ['org-a'] });
  await db.doc('event_participants/ev1_p1').set({
    uid: 'p1', user_name: 'Pat Park', event_id: 'ev1', status: 'active', category: 'singles_tournament', division: "Men's", skill: 4.5,
  });
});
after(() => admin.app().delete());

test('decision table: only an old-zone draw where no match has a real opponent is given up', async () => {
  await seat('dt_a1', '', LOADING); // Downtown: Player Loading only → given up
  await seat('dt_a2', '', BYE); //               and a BYE → given up with it
  await seat('ny_b1', 'north_york', REAL); // North York: a real opponent → kept
  await seat('ny_b2', 'north_york', LOADING); //              its Player Loading seat is kept too
  await seat('sc_c1', 'scarborough', LOADING); // Scarborough is the new zone → kept
  await move('Downtown - Midtown', 'Scarborough');

  for (const id of ['dt_a1', 'dt_a2']) {
    const m = await get(id);
    assert.deepEqual([m.player_1_uid, m.player_1_name, m.participant_uids], ['', 'Player Loading', []], id);
  }
  for (const id of ['ny_b1', 'ny_b2', 'sc_c1']) assert.equal((await get(id)).player_1_uid, 'p1', id);
});

test('played matches are never touched', async () => {
  await seat('dt_1', '', REAL, { status: 'complete', winner_uid: 'p1' });
  await seat('dt_2', '', LOADING, { round: 'QF' }); // waiting for an opponent after a win
  await seat('ny_1', 'north_york', BYE, { status: 'complete', winner_uid: 'p1' }); // a played bye
  await move('Downtown - Midtown', 'Etobicoke');
  assert.deepEqual([(await get('dt_1')).player_1_uid, (await get('dt_1')).status, (await get('dt_1')).winner_uid], ['p1', 'complete', 'p1']);
  assert.equal((await get('dt_2')).player_1_uid, 'p1'); // its draw has a played match, so it is kept
  assert.equal((await get('ny_1')).player_1_uid, 'p1');
});

test('one alert per change, and only once the draw is generated', async () => {
  await move('Downtown - Midtown', 'Scarborough'); // no matches yet: nothing to tell
  assert.equal((await alerts()).length, 0);

  await seat('dt_1', '', LOADING);
  await seat('ny_1', 'north_york', LOADING);
  await seat('sc_1', 'scarborough', REAL, { player_1_uid: 'p3', player_1_name: 'Sam Third' }); // a Scarborough draw exists
  await move('Downtown - Midtown', 'Scarborough');
  const [alert, ...more] = await alerts();
  assert.equal(more.length, 0); // two draws given up, still one alert
  assert.match(alert.body, /taken out of 2 old-zone matches/);
  assert.match(alert.body, /from Unplaced Players/);
  assert.equal(alert.link, '/tournament?event=ev1');

  await move('Scarborough', 'Scarborough'); // the same zone again is no change
  assert.equal((await alerts()).length, 1);
  // A finished event is over: nobody hears.
  await db.doc('matches/sc_1').update({ status: 'complete' });
  for (const id of ['dt_1', 'ny_1']) await db.doc(`matches/${id}`).update({ status: 'complete' });
  await move('Scarborough', 'Etobicoke');
  assert.equal((await alerts()).length, 1);
});
