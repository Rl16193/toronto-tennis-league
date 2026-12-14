// WhatsApp / SMS alerts (notifications.js twilioWebhook, remindMatch, sendQueuedMessage; lib/twilio.js).
// Twilio and Cloud Tasks are replaced by in-memory stubs before anything loads, so no test can send a
// message or queue a task. Emulator only (project demo-ttl): `npm run test:functions`.
const { test, beforeEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const admin = require('firebase-admin');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run through the emulator: npm run test:functions');
Object.assign(process.env, {
  TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_API_KEY_SID: 'SKtest', TWILIO_API_KEY_SECRET: 'secret', TWILIO_AUTH_TOKEN: 'test-token',
});

// ── stubs: every Twilio send and every queued task lands in these arrays ──
const sent = [];
const queued = [];
const realTwilio = require('twilio');
const twilioStub = Object.assign(() => ({ messages: { create: async (msg) => { sent.push(msg); return { sid: 'SMtest' }; } } }), {
  validateRequest: realTwilio.validateRequest, getExpectedTwilioSignature: realTwilio.getExpectedTwilioSignature,
});
const functionsStub = {
  getFunctions: () => ({ taskQueue: () => ({ enqueue: async (data, opts) => { queued.push({ data, opts }); } }) }),
};
const load = Module._load;
Module._load = function stubbed(request, ...rest) {
  if (request === 'twilio') return twilioStub;
  if (request === 'firebase-admin/functions') return functionsStub;
  return load.call(this, request, ...rest);
};

if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-ttl' });
const db = admin.firestore();
const { twilioWebhook, remindMatch, sendQueuedMessage } = require('../notifications');
const { queueMatchMessage, next8am } = require('../lib/twilio');
const { SUPER_ADMIN_UID } = require('../lib/constants');

const WEBHOOK_URL = 'https://us-central1-toronto-tennis-league.cloudfunctions.net/twilioWebhook';
const clear = () => fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-ttl/databases/(default)/documents`,
  { method: 'DELETE' },
);
const notes = async (uid) => (await db.collection('notifications').where('uid', '==', uid).where('sub_category', '==', 'organizer_player_reply').get())
  .docs.map((d) => d.data());
const allNotes = async () => (await db.collection('notifications').get()).size;
const code = (c) => (err) => { assert.equal(err.code, c, err.message); return true; };
/** Production only: a send or queue is skipped for any other project, so the stubs are what is tested. */
async function asProduction(fn) {
  const prev = process.env.GCLOUD_PROJECT;
  process.env.GCLOUD_PROJECT = 'toronto-tennis-league';
  try { return await fn(); } finally { process.env.GCLOUD_PROJECT = prev; }
}

/** Calls the webhook as Twilio would, signed with `token` (the real token unless a test forges one). */
async function webhook(body, { token = 'test-token', signature, query = {} } = {}) {
  const qs = new URLSearchParams(query).toString();
  const sig = signature ?? realTwilio.getExpectedTwilioSignature(token, WEBHOOK_URL + (qs ? `?${qs}` : ''), body);
  const headers = { 'x-twilio-signature': sig };
  const req = {
    method: 'POST', body, query, url: `/${qs ? `?${qs}` : ''}`, originalUrl: `/${qs ? `?${qs}` : ''}`, headers,
    get: (h) => headers[h.toLowerCase()], header: (h) => headers[h.toLowerCase()],
  };
  const res = { statusCode: 200, body: '', status(c) { this.statusCode = c; return this; }, type() { return this; }, send(b) { this.body = b; return this; } };
  await twilioWebhook(req, res);
  return res;
}

const M1 = 'member-1';
const M2 = 'member-2';
const match = (eventId, extra = {}) => ({
  event_id: eventId, match_id: 'M1', category: 'tournament', sub_category: 'singles', status: 'accepted', round: 'QF',
  player_1_uid: M1, player_1_name: 'Ann Adams', player_2_uid: M2, player_2_name: 'Bo Brown', participant_uids: [M1, M2], ...extra,
});

beforeEach(async () => {
  await clear();
  sent.length = 0;
  queued.length = 0;
  await db.doc('providers/org-x').set({ roles: ['organizer'] });
  await db.doc(`users/${M1}`).set({ uid: M1, name: 'Ann Adams' });
  await db.doc(`users/${M2}`).set({ uid: M2, name: 'Bo Brown' });
  await db.doc(`contacts/${M1}`).set({ uid: M1, phone: '(416)-555-0101', whatsapp_contact: '' });
  await db.doc(`contacts/${M2}`).set({ uid: M2, phone: '', whatsapp_contact: '+14165550102' });
  await db.doc('events/e1').set({ title: 'Fall Open', status: 'active', organizer_ids: ['org-a'] });
  await db.doc('events/e2').set({ title: 'Winter Open', status: 'active', organizer_ids: ['org-b'] });
  await db.doc('events/e3').set({ title: 'Summer Open', status: 'active', organizer_ids: ['org-c'] });
});
after(() => { Module._load = load; return admin.app().delete(); });

// ── twilioWebhook ──

test('a missing or wrong signature is refused and writes nothing', async () => {
  const body = { From: '+14165550101', Body: 'U' };
  for (const opts of [{ signature: '' }, { token: 'not-the-token' }]) {
    const res = await webhook(body, opts);
    assert.equal(res.statusCode, 403);
  }
  // A body changed after signing fails too.
  const sig = realTwilio.getExpectedTwilioSignature('test-token', WEBHOOK_URL, body);
  assert.equal((await webhook({ ...body, Body: 'H' }, { signature: sig })).statusCode, 403);
  assert.equal(await allNotes(), 0);
  assert.equal(sent.length, 0);
});

test('U or H from a member alerts the organizers of each event where they have an unplayed match', async () => {
  await db.doc('matches/e1_M1').set(match('e1'));
  await db.doc('matches/e2_M1').set(match('e2', { round: 'RR', group_label: 'Group A' }));
  await db.doc('matches/e3_M1').set(match('e3', { status: 'complete', winner_uid: M1 })); // played: no alert
  const res = await webhook({ From: '+14165550101', Body: 'u' }); // matched on contacts.phone, any case
  assert.equal(res.statusCode, 200);
  const [a] = await notes('org-a');
  const [b] = await notes('org-b');
  assert.match(a.title, /Ann Adams is unavailable to play/);
  assert.match(a.body, /Fall Open: Quarterfinal: Ann Adams vs Bo Brown/);
  assert.equal(a.link, '/tournament?event=e1');
  assert.match(b.body, /Winter Open: Group A/);
  assert.deepEqual(await notes('org-c'), []);

  await webhook({ From: 'whatsapp:+14165550102', Body: 'H' }); // matched on contacts.whatsapp_contact
  assert.ok((await notes('org-a')).some((n) => /Bo Brown is having difficulty fixing a time and court/.test(n.title)));
});

test('an unknown number alerts every organizer', async () => {
  await webhook({ From: '+19055550199', Body: 'Who is this?' });
  for (const uid of [SUPER_ADMIN_UID, 'org-x']) {
    const [n] = await notes(uid);
    assert.equal(n.title, 'Reply from an unknown number');
    assert.match(n.body, /^\+19055550199 replied: "Who is this\?"/);
  }
  assert.deepEqual(await notes('org-a'), []); // event organizers without the role are not app-wide organizers
});

test('no reply is ever sent back', async () => {
  await db.doc('matches/e1_M1').set(match('e1'));
  for (const Body of ['U', 'H', 'hello', '']) {
    const res = await webhook({ From: '+14165550101', Body });
    assert.equal(res.body, '<Response></Response>');
  }
  await webhook({ From: '+19055550199', Body: 'U' });
  assert.equal(sent.length, 0);
});

// ── remindMatch, sendQueuedMessage ──

test('remindMatch is for this event’s organizers only', async () => {
  await db.doc('matches/e1_M1').set(match('e1'));
  const remind = (uid) => remindMatch.run({ auth: { uid, token: {} }, data: { matchId: 'e1_M1' } });
  await assert.rejects(remind(M1), code('permission-denied'));
  await assert.rejects(remind('org-x'), code('permission-denied')); // an organizer, but not of this event
  await assert.rejects(remindMatch.run({ auth: undefined, data: { matchId: 'e1_M1' } }), code('unauthenticated'));
  assert.deepEqual(await asProduction(() => remind('org-a')), { sent: 2 });
  assert.deepEqual(await asProduction(() => remind(SUPER_ADMIN_UID)), { sent: 2 });
  assert.equal(queued.length, 4);
  assert.equal(sent.length, 0); // queued, not sent
  await db.doc('matches/e1_M1').update({ status: 'complete' });
  await assert.rejects(remind('org-a'), code('failed-precondition'));
});

const dispatch = (data) => asProduction(() => sendQueuedMessage.run({ data }));
const task = { kind: 'reminder', uid: M1, matchId: 'e1_M1', opponent: M2 };

test('a queued message is sent while the match is unplayed, and dropped once it is played', async () => {
  await db.doc('matches/e1_M1').set(match('e1'));
  await dispatch(task);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'whatsapp:+14165550101');
  await db.doc('matches/e1_M1').update({ status: 'complete', winner_uid: M1 });
  await dispatch(task);
  assert.equal(sent.length, 1);
});

test('a queued message is dropped when the players changed or the event was cancelled', async () => {
  await db.doc('matches/e1_M1').set(match('e1', { player_2_uid: 'member-9', player_2_name: 'New Opponent' }));
  await dispatch(task); // opponent replaced
  await db.doc('matches/e1_M1').set(match('e1', { player_1_uid: 'member-9' }));
  await dispatch(task); // the player was moved out
  await db.doc('matches/e1_M1').set(match('e1'));
  await db.doc('events/e1').update({ status: 'cancelled' });
  await dispatch(task);
  await db.doc('events/e1').delete();
  await dispatch(task);
  assert.equal(sent.length, 0);
});

/** Toronto wall time → Date, for 2026-12-14 (EST, UTC-5). */
const toronto = (hhmm, day = 14) => new Date(`2026-12-${day}T${hhmm}:00-05:00`);

test('sending hours: next8am at 7:59 is 8:00 today; at 8:00 it is 8:00 tomorrow', () => {
  assert.equal(next8am(toronto('07:59')).toISOString(), toronto('08:00').toISOString());
  assert.equal(next8am(toronto('08:00')).toISOString(), toronto('08:00', 15).toISOString());
  assert.equal(next8am(toronto('23:30')).toISOString(), toronto('08:00', 15).toISOString());
  // Summer time (EDT, UTC-4): 8:00 Toronto is 12:00 UTC.
  assert.equal(next8am(new Date('2026-07-01T06:00:00-04:00')).toISOString(), '2026-07-01T12:00:00.000Z');
});

test('sending hours: a next-opponent message goes at once from 8:00 to 15:59; otherwise at the next 8:00', async () => {
  const m = match('e1');
  const when = async (hhmm, kind = 'nextOpponent') => {
    mock.timers.enable({ apis: ['Date'], now: toronto(hhmm) });
    try {
      queued.length = 0;
      await asProduction(() => queueMatchMessage(kind, M1, 'e1_M1', m));
      return queued[0].opts.scheduleTime.toISOString();
    } finally { mock.timers.reset(); }
  };
  assert.equal(await when('07:59'), toronto('08:00').toISOString());
  assert.equal(await when('08:00'), toronto('08:00').toISOString());
  assert.equal(await when('15:59'), toronto('15:59').toISOString());
  assert.equal(await when('16:00'), toronto('08:00', 15).toISOString());
  assert.equal(await when('12:00', 'reminder'), toronto('08:00', 15).toISOString()); // reminders always wait
});

test('no number: skipped; a guest: never', async () => {
  await db.doc(`contacts/${M1}`).set({ uid: M1, phone: '', whatsapp_contact: '' });
  await db.doc('contacts/guest_abc').set({ uid: 'guest_abc', phone: '(416)-555-0103', whatsapp_contact: '' });
  const m = match('e1', { player_2_uid: 'guest_abc', player_2_name: 'Guest' });
  await db.doc('matches/e1_M1').set(m);
  assert.equal(await asProduction(() => queueMatchMessage('reminder', M1, 'e1_M1', m)), false);
  assert.equal(await asProduction(() => queueMatchMessage('reminder', 'guest_abc', 'e1_M1', m)), false);
  await dispatch({ kind: 'reminder', uid: 'guest_abc', matchId: 'e1_M1', opponent: M1 });
  await dispatch({ kind: 'reminder', uid: M1, matchId: 'e1_M1', opponent: 'guest_abc' });
  assert.deepEqual([queued.length, sent.length], [0, 0]);
});
