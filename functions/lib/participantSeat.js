/**
 * Registration helpers for participantWorkflow.js (member-partner rows, the
 * doubles partner pool) and zoneMoves.js. Helpers only, so they can be tested against the emulator.
 */
const { logger } = require('firebase-functions');
const admin = require('firebase-admin');
const { Timestamp } = require('firebase-admin/firestore');
const { notify } = require('./notify');
const { isGuest } = require('./constants');

const db = () => admin.firestore();

// MIRRORS src/pages/tournament/utils.ts — functions/ is a separate package and can't import from
// src/, so these have to be changed together. A match with no `zone` predates zones and belongs to
// the DEFAULT zone, not to a fourth category.
const DEFAULT_ZONE = 'Downtown - Midtown';
const zoneBucketId = (zone) => String(zone || '').replace(/[^a-z0-9]+/gi, '_').toLowerCase();
const effectiveZone = (zone) => zone || zoneBucketId(DEFAULT_ZONE);
const skillBand = (s) => (s < 3 ? 'Beginners' : s < 4 ? 'Challengers' : 'Masters');
/** Follow a zone through the event's merges to the one it actually plays in (cycles bail out). */
const resolveMergedZone = (bucketId, merges = {}) => {
  let id = bucketId;
  for (let i = 0; i < 10 && merges[id] && merges[id] !== id; i += 1) id = merges[id];
  return id;
};
// A member with no Toronto zone plays in the Unassigned draw, which can be merged like any zone
// (zoneBucketFor in utils.ts).
const UNASSIGNED_ZONE_ID = 'unassigned';
const playerZone = (preferredZone, merges) =>
  resolveMergedZone(preferredZone ? zoneBucketId(preferredZone) : UNASSIGNED_ZONE_ID, merges);
// A doubles registration's id carries its division: {eventId}_{uid}_{mensdoubles|womensdoubles|mixeddoubles}.
const DBL = { "men's": 'mensdoubles', "women's": 'womensdoubles', 'mixed doubles': 'mixeddoubles' };
const registrationId = (eventId, uid, category, division) =>
  `${eventId}_${uid}${category === 'doubles_tournament' ? `_${DBL[String(division || '').toLowerCase()] || 'doubles'}` : ''}`;

/** A match's order in its round or group: the last number in its `match_id` (`m3`, `rr_g2_m4`). */
const orderOf = (matchId) => Number((String(matchId || '').match(/(\d+)\D*$/) || [])[1] || 0);

/** A full event_participants doc. */
const registrationDoc = (fields) => ({
  uid: '', user_name: '', event_id: '', event_name: '', category: '', sub_category: '', division: '', skill: 0,
  partner_uid: '', partner_name: '', status: 'active', withdrawn_reason: '', withdrawn_at: null, withdrawn_by: '',
  created_at: Timestamp.now(), ...fields,
});

/**
 * Doubles with a member partner: the partner gets their own registration (pointing back), unless
 * they already hold one in that division. Guests (`guest_…`) are linked by an organizer instead.
 */
async function registerMemberPartner(p) {
  if (p.category !== 'doubles_tournament' || p.status !== 'active') return;
  const partnerUid = p.partner_uid;
  if (!partnerUid || partnerUid === p.uid || isGuest(partnerUid)) return;
  const ref = db().doc(`event_participants/${registrationId(p.event_id, partnerUid, p.category, p.division)}`);
  const [existing, userSnap, statsSnap] = await Promise.all([ref.get(), db().doc(`users/${partnerUid}`).get(), db().doc(`stats/${partnerUid}`).get()]);
  // A withdrawn row (they left, or declined before) is invited again on the same row.
  if ((existing.exists && existing.data().status !== 'withdrawn') || !userSnap.exists) return;
  await ref.set(registrationDoc({
    uid: partnerUid, user_name: userSnap.data().name || p.partner_name || 'Partner', event_id: p.event_id, event_name: p.event_name || '',
    category: p.category, sub_category: p.sub_category, division: p.division || '',
    skill: statsSnap.exists ? Number(statsSnap.data().skill_level || 0) : Number(p.skill || 0),
    partner_uid: p.uid, partner_name: p.user_name || '',
    ...(existing.exists ? { created_at: existing.data().created_at } : {}),
    // Nobody is entered without saying yes: the row waits as 'invited' until they accept.
    status: 'invited',
  }));
  await notify(partnerUid, {
    type: 'partner_registered',
    title: `${p.user_name || 'A player'} named you as their doubles partner`,
    body: `Accept or decline on your Player Dash to play ${p.event_name || 'the tournament'} with them.`,
    link: '/profile?dash=player',
  }).catch(() => {});
  logger.info('doubles partner registered', { event: p.event_id, partnerUid });
}

/**
 * The partner pool is the event's active doubles registrations with no partner, per division. A new
 * one is connected to everyone already looking there (so they can read each other's contacts), and
 * those players are told someone joined.
 */
async function joinPartnerPool(p, linkPlayers) {
  if (p.category !== 'doubles_tournament' || p.status !== 'active' || p.partner_uid) return;
  const snap = await db().collection('event_participants')
    .where('event_id', '==', p.event_id).where('category', '==', 'doubles_tournament').where('status', '==', 'active').get();
  const others = snap.docs.map((d) => d.data())
    .filter((o) => o.uid && o.uid !== p.uid && !o.partner_uid && o.division === p.division && !isGuest(o.uid))
    .map((o) => o.uid);
  await Promise.all(others.map((o) => linkPlayers(p.uid, o, 'partner_pool')));
  await notify(others, {
    type: 'partner_pool_joined',
    title: 'A new player is looking for a doubles partner',
    body: `${p.user_name || 'A player'} joined the partner pool for ${p.event_name || 'your event'}.`,
    link: `/tournament?event=${p.event_id}`,
  }).catch(() => {});
}

/**
 * A partner declined (their 'invited' row went to withdrawn): the captain's row drops them, which
 * puts the captain in the partner pool, and the captain is told.
 */
async function partnerDeclined(p) {
  const captainRef = db().doc(`event_participants/${registrationId(p.event_id, p.partner_uid, p.category, p.division)}`);
  const captain = await captainRef.get();
  if (!captain.exists || captain.data().partner_uid !== p.uid) return;
  await captainRef.update({ partner_uid: '', partner_name: '' });
  await notify(p.partner_uid, {
    type: 'partner_declined',
    title: `${p.user_name || 'Your partner'} declined your doubles invite`,
    body: `You are still in ${p.event_name || 'the tournament'}, looking for a partner. Name another one from the tournament page.`,
    link: `/tournament?event=${p.event_id}`,
  }).catch(() => {});
}

module.exports = {
  registerMemberPartner, partnerDeclined, joinPartnerPool, registrationId,
  effectiveZone, skillBand, resolveMergedZone, playerZone, orderOf,
};
