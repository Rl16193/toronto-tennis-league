// deleteAccount (accountLookup.js): who may delete, what is deleted, what is anonymised, and that the
// sign-in goes last. Emulator only (project demo-ttl, Firestore + Auth + Storage): `npm run test:functions`.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
  throw new Error('Run through the emulators: npm run test:functions');
}
if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl', storageBucket: 'demo-ttl.appspot.com' });
const db = admin.firestore();
const { Timestamp } = require('firebase-admin/firestore');
const { deleteAccount } = require('../accountLookup');

const ORG = 'org-1';
const SUPER = '7PvfzNtDmsOq5GLMieId7QRT7wH3';
const FORMER = 'Former member';
const clear = () => Promise.all([
  fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`, { method: 'DELETE' }),
  fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/accounts`, { method: 'DELETE' }),
]);
const set = (path, data) => db.doc(path).set(data);
const get = async (path) => (await db.doc(path).get()).data();
const exists = async (path) => (await db.doc(path).get()).exists;
const bucket = () => admin.storage().bucket();
const fileExists = async (path) => (await bucket().file(path).exists())[0];
/** Calls deleteAccount as `uid`, signed in `ageS` seconds ago. */
const del = (uid, ageS = 10) => deleteAccount.run({
  auth: { uid, token: { auth_time: Math.floor(Date.now() / 1000) - ageS } }, data: {},
});
const code = (c) => (err) => { assert.equal(err.code, c, err.message); return true; };
const member = async (uid) => {
  await admin.auth().createUser({ uid });
  await set(`users/${uid}`, { uid, name: `Name ${uid}` });
  await set(`stats/${uid}`, { name: `Name ${uid}`, leaguePoints: 10 });
};
const match = (extra) => ({
  category: 'tournament', sub_category: 'singles', event_id: 'e1', format: 'rr', round: 'RR', group_label: 'Group A',
  status: 'accepted', division: "Men's", skill_group: 'Challengers', zone: '', match_id: 'rr_g1_m1', winner_uid: '',
  player_1_uid: 'm1', player_1_name: 'Name m1', player_2_uid: 'b', player_2_name: 'Bob', participant_uids: ['m1', 'b'], ...extra,
});

beforeEach(async () => {
  await clear();
  await set('events/e1', { title: 'Test Open', organizer_ids: [ORG] });
  await set(`providers/${ORG}`, { roles: ['organizer'] });
  await member('m1');
});
after(() => admin.app().delete());

test('refused for a sign-in 5 minutes old or more; allowed just under', async () => {
  await assert.rejects(del('m1', 5 * 60 + 1), code('failed-precondition'));
  assert.equal(await exists('users/m1'), true);
  await del('m1', 5 * 60 - 5);
  assert.equal(await exists('users/m1'), false);
});

test('refused for a role holder and for the super admin', async () => {
  for (const role of ['organizer', 'stringer', 'coach']) {
    await set('providers/m1', { roles: [role] });
    await assert.rejects(del('m1'), code('failed-precondition'));
  }
  await assert.rejects(del(SUPER), code('failed-precondition'));
  assert.equal(await exists('users/m1'), true);
  await admin.auth().getUser('m1');
});

test('refused with a booking still New or in progress, allowed once it is finished', async () => {
  for (const status of ['lead', 'in_progress']) {
    await set('bookings/b1', { uid: 'm1', provider_id: 'p1', status, user_name: 'Name m1' });
    await assert.rejects(del('m1'), /booking in progress/);
  }
  await set('bookings/b1', { uid: 'm1', provider_id: 'p1', status: 'completed', user_name: 'Name m1' });
  await del('m1');
  assert.equal((await get('bookings/b1')).user_name, FORMER);
});

test('deletes the personal docs, files and rows that carry their email', async () => {
  await set('contacts/m1', { email: 'm1@example.com', phone: '555' });
  await set('preferences/m1', { preferred_zone: 'Downtown' });
  await set('public_contacts/m1', { uid: 'm1' });
  await set('mailing_list/m1', { uid: 'm1', email: 'm1@example.com' });
  await set('mailing_list/visitor-row', { uid: 'not_a_member', email: 'm1@example.com' });
  await set('mailing_list/someone-else', { uid: 'not_a_member', email: 'x@example.com' });
  await set('volunteer_signups/v1', { uid: 'not_a_member', email: 'm1@example.com' });
  await set('connections/b__m1', { uids: ['b', 'm1'] });
  await set('notifications/n1', { uid: 'm1' });
  await set('listings/l1', { uid: 'm1' });
  await set('ranking_history/m1/entries/w1', { position: 3 });
  await bucket().file('avatars/m1/me.jpg').save('x');
  await bucket().file('court_reports/members/r1.jpg').save('x');
  await set('courts/r1', { uid: 'm1', user_name: 'Name m1', category: 'report', photo_paths: ['court_reports/members/r1.jpg'], note: 'Net torn' });
  await set('courts/v1', { uid: 'm1', user_name: 'Name m1', category: 'visit', lat: 43.6, lng: -79.4, photo_paths: [] });

  await del('m1');
  for (const p of ['users/m1', 'contacts/m1', 'preferences/m1', 'public_contacts/m1', 'mailing_list/m1',
    'mailing_list/visitor-row', 'volunteer_signups/v1', 'connections/b__m1', 'notifications/n1', 'listings/l1',
    'ranking_history/m1/entries/w1']) {
    assert.equal(await exists(p), false, p);
  }
  assert.equal(await exists('mailing_list/someone-else'), true);
  assert.equal(await fileExists('avatars/m1/me.jpg'), false);
  assert.equal(await fileExists('court_reports/members/r1.jpg'), false);
  const report = await get('courts/r1');
  assert.deepEqual([report.user_name, report.photo_paths, report.note], [FORMER, [], 'Net torn']);
  const visit = await get('courts/v1');
  assert.deepEqual([visit.user_name, visit.lat, visit.lng], [FORMER, 0, 0]);
});

test('names become "Former member"; the uid and stats stay', async () => {
  await set('submissions/s1', { uid: 'm1', user_name: 'Name m1', winner_uid: 'm1', winner_name: 'Name m1' });
  await set('event_participants/e1_b', { uid: 'b', user_name: 'Bob', partner_uid: 'm1', partner_name: 'Name m1', status: 'active' });
  await set('league_seasons/m1_2025', { uid: 'm1', name: 'Name m1', season_points: 40 });
  await set('task_claims/c1', { uid: 'm1', user_name: 'Name m1' });

  await del('m1');
  const s = await get('stats/m1');
  assert.deepEqual([s.name, s.leaguePoints], [FORMER, 10]);
  const sub = await get('submissions/s1');
  assert.deepEqual([sub.uid, sub.user_name, sub.winner_uid, sub.winner_name], ['m1', FORMER, 'm1', FORMER]);
  assert.equal((await get('event_participants/e1_b')).partner_name, FORMER);
  const season = await get('league_seasons/m1_2025');
  assert.deepEqual([season.name, season.season_points], [FORMER, 40]);
  assert.equal((await get('task_claims/c1')).user_name, FORMER);
});

test('unplayed tournament matches become walkovers; unscored challenges and rallies are deleted', async () => {
  await set('event_participants/e1_m1', { uid: 'm1', event_id: 'e1', user_name: 'Name m1', status: 'active', partner_uid: '' });
  await set('matches/t1', match());
  await set('matches/t2', match({ match_id: 'rr_g1_m2', player_2_uid: '', player_2_name: 'Player Loading', participant_uids: ['m1'] }));
  const rally = { category: 'rally', sub_category: 'singles', player_1_uid: 'm1', player_1_name: 'Name m1', player_2_uid: 'b', player_2_name: 'Bob', winner_uid: '' };
  await set('matches/r-open', { ...rally, status: 'open' });
  await set('matches/r-accepted', { ...rally, status: 'accepted' });
  await set('matches/r-played', { ...rally, status: 'complete', winner_uid: 'b' });
  await set('matches/c-open', { ...rally, category: 'challenge', status: 'open' });

  await del('m1');
  const t1 = await get('matches/t1');
  assert.deepEqual([t1.status, t1.winner_uid, t1.player_1_name], ['complete', 'b', FORMER]);
  const t2 = await get('matches/t2');
  assert.deepEqual([t2.player_1_uid, t2.player_1_name, t2.participant_uids], ['', 'Player Loading', []]);
  for (const id of ['r-open', 'r-accepted', 'c-open']) assert.equal(await exists(`matches/${id}`), false, id);
  assert.equal((await get('matches/r-played')).player_1_name, FORMER);
  const reg = await get('event_participants/e1_m1');
  assert.deepEqual([reg.status, reg.user_name], ['withdrawn', FORMER]);
  const alerts = await db.collection('notifications').where('uid', '==', ORG).get();
  assert.equal(alerts.size, 1);
  assert.equal(alerts.docs[0].data().sub_category, 'organizer_account_deleted');
  assert.doesNotMatch(alerts.docs[0].data().body, /Name m1/);
});

test('the sign-in is deleted last, so a failed run can be retried', async () => {
  await admin.auth().deleteUser('m1'); // the Auth delete will fail on this run
  await set('contacts/m1', { email: 'm1@example.com' });
  await assert.rejects(del('m1'));
  assert.equal(await exists('contacts/m1'), false); // everything before it already ran
  await admin.auth().createUser({ uid: 'm1' });
  assert.deepEqual(await del('m1'), { deleted: true });
  await assert.rejects(admin.auth().getUser('m1'), /no user record|user-not-found/i);
});
