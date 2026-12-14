import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { doc, getDoc } from 'firebase/firestore';
import { ArrowLeft, Award, Mail, MapPin, Phone, Star, Users } from 'lucide-react';
import { motion } from 'motion/react';
import { fadeUp, staggerDelay } from '../lib/motion';
import { db } from '../lib/firebase';
import { Button, buttonCls } from '../components/Button';
import { RacquetIcon } from '../components/RacquetIcon';
import { ContactData, MemberInfo, ProviderDoc, ProviderRole, TennisEvent, UserData, UserPreferences, UserStats } from '../types';
import type { TournamentMatch } from './tournament/types';
import { BadgeRow } from '../features/tasks/BadgePicker';
import { skillTier, leagueDivision, leagueAgeCategory } from '../utils/skillLevels';
import { isCancelledEvent, providerTags } from '../utils/eventTypes';
import { JOBS_PILL_CLS, jobsLabel } from '../features/services/types';
import { contactChannels } from '../components/ContactOpponentButton';

import { deriveResults } from '../features/matches/tournamentResults';
import { playerRecord, useUserMatches } from '../features/matches/useUserMatches';

const SectionLabel: React.FC<{ icon?: React.ReactNode; label: string }> = ({ icon, label }) => (
  <span className="text-xs font-bold text-fg/70 flex items-center gap-1.5">{icon}{label}</span>
);

const Pill: React.FC<{ label: string }> = ({ label }) => (
  <span className="px-2.5 py-1 rounded-2xl text-xs font-bold bg-fg/5 text-fg/70">{label}</span>
);

// Read-only view of another player's profile — mirrors the user's own profile page
// (vertical, centred Profile Card + match stats + availability) with no edit controls.
export const PlayerProfile: React.FC = () => {
  const { userId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const eventId = searchParams.get('event') || null;

  const [player, setPlayer] = useState<MemberInfo | null>(null);
  const [stats, setStats] = useState<UserStats | null>(null);
  const [preferences, setPreferences] = useState<UserPreferences | null>(null);
  const [organizer, setOrganizer] = useState<MemberInfo | null>(null);
  const [roles, setRoles] = useState<ProviderRole[]>([]);
  const [jobsCompleted, setJobsCompleted] = useState(0);
  const [loading, setLoading] = useState(true);
  // The same played matches, streak and P/G Won as the Player Dash (useUserMatches, playerRecord).
  const { matches: played, upcoming } = useUserMatches(userId);
  const record = playerRecord(played, stats);
  const results = useMemo(() => deriveResults(
    [...played, ...upcoming].map((m) => m.tournamentMatch).filter((m): m is TournamentMatch => !!m),
    userId ?? '',
  ), [played, upcoming, userId]);
  // Server-computed on the stats doc (tiers reached + initiation + task awards).
  const rsPoints = stats?.rsPoints ?? 0;

  useEffect(() => { document.title = 'Player Profile · Racquets & Strings'; }, []);

  useEffect(() => {
    const loadPlayer = async () => {
      setLoading(true);
      if (!userId) { setLoading(false); return; }
      try {
        // Contact details are a separate, sign-in-gated doc. A signed-out visitor still sees the
        // public card (name, badges, stats) — the contacts read just fails and resolves to null.
        const [userDoc, statsDoc, prefsDoc, contactsDoc, providerDoc] = await Promise.all([
          getDoc(doc(db, 'users', userId)),
          getDoc(doc(db, 'stats', userId)),
          getDoc(doc(db, 'preferences', userId)),
          getDoc(doc(db, 'contacts', userId)).catch(() => null),
          getDoc(doc(db, 'providers', userId)).catch(() => null),
        ]);
        setRoles(providerDoc?.exists() ? ((providerDoc.data() as ProviderDoc).roles ?? []) : []);
        setJobsCompleted(providerDoc?.exists() ? Number((providerDoc.data() as ProviderDoc).jobs_completed) || 0 : 0);

        const playerData = userDoc.exists()
          ? { ...(userDoc.data() as UserData), ...(contactsDoc?.exists() ? (contactsDoc.data() as ContactData) : {}) }
          : null;
        setPlayer(playerData);
        if (playerData?.name) document.title = `${playerData.name} · Racquets & Strings`;
        setStats(statsDoc.exists() ? (statsDoc.data() as UserStats) : null);
        setPreferences(prefsDoc.exists() ? (prefsDoc.data() as UserPreferences) : null);

        // Reset before resolving — otherwise a previous player's organizer can keep showing
        // if this player has no event/organizer to resolve (switching :userId doesn't remount).
        setOrganizer(null);
        if (eventId) {
          const eventDoc = await getDoc(doc(db, 'events', eventId));
          if (eventDoc.exists() && !isCancelledEvent(eventDoc.data())) {
            // The creator is the first of the event's organizers.
            const creatorId = (eventDoc.data() as TennisEvent).organizer_ids?.[0];
            if (creatorId) {
              const [creatorDoc, creatorContacts] = await Promise.all([
                getDoc(doc(db, 'users', creatorId)),
                getDoc(doc(db, 'contacts', creatorId)).catch(() => null),
              ]);
              if (creatorDoc.exists()) {
                setOrganizer({
                  ...(creatorDoc.data() as UserData),
                  ...(creatorContacts?.exists() ? (creatorContacts.data() as ContactData) : {}),
                });
              }
            }
          }
        }
      } finally {
        setLoading(false);
      }
    };

    loadPlayer();
  }, [userId, eventId]);

  if (loading) {
    return (
      <div className="min-h-[50vh] flex items-center justify-center">
        <div className="w-14 h-14 border-4 border-clay border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!player) {
    return (
      <div className="max-w-xl mx-auto px-4 sm:px-6 lg:px-8 py-16 text-center">
        <h1 className="text-3xl font-black text-fg mb-3">Player Not Found</h1>
        <p className="text-fg mb-6">This player profile is not available.</p>
        <Button variant="outline" onClick={() => navigate('/matches?mode=tournament')}>Back to Tournament</Button>
      </div>
    );
  }

  const initial = (player.name || player.email || '?').trim().charAt(0).toUpperCase();
  // Empty unless the rules let this viewer read the player's `contacts` doc — i.e. unless they
  // are opponents. `player` merges users + contacts, so a refused read simply leaves these unset.
  const channels = contactChannels({
    phone: player.phone,
    email: player.email,
    whatsappContact: player.whatsapp_contact,
    preferred: player.preferred_mode_of_contact,
  });
  const courts = [...(preferences?.preferred_courts ?? []), ...(preferences?.custom_courts ?? [])];
  const favourites = preferences?.favourite_players ?? [];

  const s = stats;
  const statTiles = [
    { label: 'Streak', value: record.streak ?? '—', accent: 'text-fg' },
    { label: 'RS Points', value: `${rsPoints}`, accent: 'text-fg' },
    { label: 'League Points', value: `${s?.leaguePoints ?? 0}`, accent: 'text-fg' },
    { label: 'Matches', value: `${s?.matchesPlayed ?? 0}`, accent: 'text-fg' },
    // Abbreviated to fit the tile; Final stays spelled out.
    {
      label: 'Best Finish',
      value: ({ 'Round of 64': 'R64', 'Round of 32': 'R32', 'Round of 16': 'R16', Quarterfinal: 'QF', Semifinal: 'SF' } as Record<string, string>)[results.bestFinish] ?? results.bestFinish,
      accent: 'text-fg',
    },
    { label: 'P/G Won', value: record.pgWon === null ? '—' : `${record.pgWon}%`, accent: 'text-fg' },
  ];

  return (
    <div className="max-w-xl mx-auto px-4 sm:px-6 pb-20 pt-8 space-y-4">
      <Button variant="ghost" size="sm" onClick={() => navigate(-1)} className="px-2">
        <ArrowLeft className="w-4 h-4" />Back
      </Button>

      {/* Profile Card — read-only mirror of ProfileInfo */}
      <div className="rounded-2xl bg-fg/5 p-5 sm:p-7">
        <h2 className="text-xl font-bold text-fg mb-5">Profile Card</h2>

        <div className="flex flex-col items-center gap-4 pb-5 border-b border-fg/5">
          <div className="w-24 h-24 rounded-full bg-tennis-surface flex items-center justify-center overflow-hidden">
            {player.avatar
              ? <img src={player.avatar} alt={player.name} className="w-full h-full object-cover" referrerPolicy="no-referrer" />
              : <span className="text-4xl font-black text-fg">{initial}</span>}
          </div>
        </div>

        <div className="divide-y divide-white/5">
          <div className="py-3">
            <SectionLabel label="Name" />
            <p className="text-lg font-bold text-fg mt-0.5">
              {player.name || '—'}
            </p>
            {jobsCompleted > 0 && <span className={`${JOBS_PILL_CLS} mt-1`}>{jobsLabel(jobsCompleted, roles.includes('coach'))}</span>}
          </div>

          {/* Three channel buttons rather than the raw number/address printed on screen. The app
              deliberately carries no messaging of its own, so contact details are shared — but
              only with someone you're actually arranging a game with. A non-opponent's `contacts`
              read is refused by the rules, so `channels` comes back empty and this row says so
              instead of leaking anything. */}
          <div className="py-3">
            <SectionLabel label="Contact" />
            {channels.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-2">
                {channels.map((c) => (
                  <a
                    key={c.key}
                    href={c.href}
                    target={c.key === 'whatsapp' ? '_blank' : undefined}
                    rel="noopener noreferrer"
                    className={buttonCls('clay', 'sm')}
                  >
                    <c.icon className="w-3.5 h-3.5" />{c.label}
                  </a>
                ))}
              </div>
            ) : (
              <p className="text-sm text-fg/70 mt-0.5">
                Contact details unlock once you have an accepted challenge or rally with this
                player, or you are drawn against each other.
              </p>
            )}
          </div>

          <div className="py-3">
            <SectionLabel label="Bio" />
            <p className="text-sm text-fg/70 mt-0.5">
              {player.bio?.trim() || <span className="text-fg/70">No bio yet.</span>}
            </p>
          </div>

          <div className="py-3">
            <SectionLabel icon={<RacquetIcon className="w-3.5 h-3.5 text-clay" />} label="Skill Level" />
            {stats ? (
              <div className="mt-1 flex items-center gap-2">
                <span className="text-lg font-bold text-fg">NTRP {stats.skill_level}</span>
              </div>
            ) : <p className="text-sm text-fg/70 mt-1">Not set.</p>}
          </div>

          <div className="py-3">
            <SectionLabel icon={<Award className="w-3.5 h-3.5 text-clay" />} label="Badges" />
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {stats && (
                <span className="px-2.5 py-1 rounded-2xl text-xs font-bold bg-amber-500/15 text-badge border border-amber-500/25">
                  {skillTier(stats.skill_level)}
                </span>
              )}
              {providerTags(roles).map((t) => (
                <span key={t} className="px-2.5 py-1 rounded-2xl text-xs font-bold bg-amber-500/15 text-badge border border-amber-500/25">{t}</span>
              ))}
              <BadgeRow ids={player.display_badges} />
            </div>
          </div>

          {/* League — always shown. */}
          {leagueDivision(stats?.league) && (
            <div className="py-3">
              <SectionLabel icon={<Users className="w-3.5 h-3.5 text-clay" />} label="League" />
              <div className="mt-1 flex flex-wrap gap-1.5">
                <Pill label={`${leagueDivision(stats?.league)} League`} />
                {leagueAgeCategory(stats?.league) && <Pill label={leagueAgeCategory(stats?.league)} />}
              </div>
            </div>
          )}

          <div className="py-3">
            <SectionLabel icon={<MapPin className="w-3.5 h-3.5 text-clay" />} label="Courts" />
            <div className="mt-1 flex flex-wrap gap-1.5">
              {courts.length > 0 ? courts.map((c) => <Pill key={c} label={c} />) : <span className="text-sm text-fg/70">None set.</span>}
            </div>
          </div>

          <div className="py-3">
            <SectionLabel icon={<Star className="w-3.5 h-3.5 text-clay" />} label="Favourites" />
            <div className="mt-1 flex flex-wrap gap-1.5">
              {favourites.length > 0 ? favourites.map((p) => <Pill key={p} label={p} />) : <span className="text-sm text-fg/70">None set.</span>}
            </div>
          </div>
        </div>
      </div>

      {/* Match Stats — read-only mirror of ProfileStats */}
      <div className="bg-fg/5 rounded-2xl p-6">
        <h2 className="text-lg font-bold text-fg flex items-center mb-4">
          <Star className="w-5 h-5 mr-2 text-clay" />Match Stats
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {statTiles.map((t, i) => (
            <motion.div key={t.label} {...fadeUp} transition={{ ...fadeUp.transition, delay: staggerDelay(i) }} className="min-w-0 rounded-2xl bg-fg/5 px-3 py-4 text-center flex flex-col justify-center">
              {/* Long values (a round name) drop a size so they stay inside the tile. */}
              <p className={`${t.value.length > 6 ? 'text-lg' : 'text-2xl'} font-black leading-tight break-words ${t.accent}`}>{t.value}</p>
              <p className="text-xs font-bold text-fg/70 mt-1">{t.label}</p>
            </motion.div>
          ))}
        </div>
      </div>

      {organizer && (
        <div className="rounded-2xl bg-fg/5 p-6">
          <h2 className="text-base font-black text-fg mb-3">Contact organizer if you require any assistance</h2>
          <div className="flex flex-wrap gap-6">
            {organizer.email && (
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-clay shrink-0" />
                <span className="text-fg font-semibold break-all">{organizer.email}</span>
              </div>
            )}
            {organizer.phone && (
              <div className="flex items-center gap-2">
                <Phone className="w-4 h-4 text-clay shrink-0" />
                <span className="text-fg font-semibold">{organizer.phone}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
