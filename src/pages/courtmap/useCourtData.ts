import { useEffect, useState } from 'react';
import { getDoc, doc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import type { ActivityBreakdown, CourtWithCount, TennisProgram, PickleballOnlyCourt, CsvCourt } from './courtMapUtils';
import { EMPTY_ACTIVITY, parseCourts, parsePrograms, getPickleballMappings, matchCourtName } from './courtMapUtils';
import { courtKey } from '../../utils/courtKey';

// Shape of the `activity` half of site_stats/court_counts (functions/courtCounts.js).
// byKey: court_key → { checkins, waiting_board, queue, condition }; byName: typed court name → scores.
type ActivityWindow = { byKey?: Record<string, Partial<ActivityBreakdown> | number>; byName?: Record<string, number> };
const activityTotal = (b: ActivityBreakdown) => b.scores + b.checkins + b.waiting_board + b.queue + b.condition;
type ActivityAggregate = { d7?: ActivityWindow; d30?: ActivityWindow };
const KEYED_KINDS = ['checkins', 'waiting_board', 'queue', 'condition'] as const;

// sessionStorage is ~5 MB per origin, so anything over this simply isn't cached (writing it would
// just throw QuotaExceededError into the catch below). Both CSVs now fit comfortably: the raw
// 9 MB city programs export is filtered down to tennis-only at build time — see
// scripts/build-programs-csv.mjs — so the programs file caches like the courts one.
const MAX_CACHE_BYTES = 2_000_000;

const fetchCsv = async (url: string): Promise<string> => {
  const key = `csv_cache_${url}`;
  try {
    const hit = sessionStorage.getItem(key);
    if (hit) return hit;
  } catch { /* sessionStorage unavailable */ }
  const text = await fetch(url).then((r) => (r.ok ? r.text() : ''));
  if (text && text.length <= MAX_CACHE_BYTES) {
    try { sessionStorage.setItem(key, text); } catch { /* quota exceeded */ }
  }
  return text;
};

const withTimeout = <T,>(p: Promise<T>, ms = 10_000) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

// One activity window → per-dropdown breakdown. `byKey` is keyed by court_key; `byName` holds
// free-text court names off scores and goes through matchCourtName, like the preference counts.
function resolveActivity(
  win: ActivityWindow | undefined, slugToDropdown: Map<string, string>,
  byDropdown: Map<string, CsvCourt>, byName: Map<string, CsvCourt>,
): Map<string, ActivityBreakdown> {
  const m = new Map<string, ActivityBreakdown>();
  const row = (dropdown: string) => {
    if (!m.has(dropdown)) m.set(dropdown, { ...EMPTY_ACTIVITY });
    return m.get(dropdown)!;
  };
  for (const [key, kinds] of Object.entries(win?.byKey ?? {})) {
    const dropdown = slugToDropdown.get(key);
    // A plain number is the pre-breakdown shape (function not yet redeployed): no pills.
    if (!dropdown || typeof kinds !== 'object') continue;
    const r = row(dropdown);
    for (const k of KEYED_KINDS) r[k] += kinds[k] ?? 0;
  }
  for (const [name, n] of Object.entries(win?.byName ?? {})) {
    const matched = matchCourtName(name, byDropdown, byName);
    if (matched) row(matched.dropdown).scores += n;
  }
  return m;
}

export function useCourtData(): {
  courts: CourtWithCount[];
  programs: TennisProgram[];
  pickleballOnly: PickleballOnlyCourt[];
  loading: boolean;
  loadingProgress: number;
  setPrograms: React.Dispatch<React.SetStateAction<TennisProgram[]>>;
} {
  const [courts, setCourts] = useState<CourtWithCount[]>([]);
  const [programs, setPrograms] = useState<TennisProgram[]>([]);
  const [pickleballOnly, setPickleballOnly] = useState<PickleballOnlyCourt[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingProgress, setLoadingProgress] = useState(0);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      // Only the small courts file (~36 KB) is awaited; the programs file and the Firestore
      // counts merge in behind the map, independently.
      const courtsCsv = await fetchCsv('/Tennis Courts Facilities - 4326.csv');
      if (cancelled) return;

      const rawCourts = parseCourts(courtsCsv);
      const byDropdown = new Map<string, CsvCourt>();
      const byName = new Map<string, CsvCourt>();
      for (const court of rawCourts) {
        byDropdown.set(court.dropdown.toLowerCase(), court);
        byName.set(court.name.toLowerCase(), court);
      }

      const { pbByDropdown, pbOnly } = getPickleballMappings(byDropdown, byName);
      setPickleballOnly(pbOnly);

      // `hasPrograms` starts false and is filled in by the programs pass below.
      setCourts(rawCourts.map((c) => ({
        ...c, count: 0, activity7: 0, activity30: 0,
        activityBreakdown7: EMPTY_ACTIVITY, activityBreakdown30: EMPTY_ACTIVITY,
        reports: [], reportCount: 0, hasPrograms: false,
        pickleballEntries: pbByDropdown.get(c.dropdown) ?? [],
      })));
      setLoadingProgress(100);
      setLoading(false);

      // ── Player counts, activity and reports per court ───────────────────────────
      // One document, written every 6h by aggregateCourtCounts (functions/courtCounts.js). Its
      // count keys are raw preferred_courts strings, so court-name matching still happens here.
      // There is no client fallback: if the doc is missing, counts stay 0.
      const loadCounts = async () => {
        const aggSnap = await withTimeout(getDoc(doc(db, 'site_stats', 'court_counts')));
        if (cancelled || !aggSnap.exists()) return;
        const data = aggSnap.data();
        const reports = (data.reports ?? {}) as Record<string, string[]>;
        const reportCounts = (data.report_counts ?? {}) as Record<string, number>;
        const activity = (data.activity ?? {}) as ActivityAggregate;

        const slugToDropdown = new Map(rawCourts.map((c) => [courtKey(c.dropdown), c.dropdown]));
        const a7 = resolveActivity(activity.d7, slugToDropdown, byDropdown, byName);
        const a30 = resolveActivity(activity.d30, slugToDropdown, byDropdown, byName);
        const counts = new Map<string, number>();
        for (const [pref, n] of Object.entries((data.counts ?? {}) as Record<string, number>)) {
          const matched = matchCourtName(pref, byDropdown, byName);
          if (matched) counts.set(matched.dropdown, (counts.get(matched.dropdown) ?? 0) + n);
        }

        // Functional update: the programs pass may have already patched `hasPrograms`.
        setCourts((prev) => prev.map((c) => {
          const key = courtKey(c.dropdown);
          const notes = reports[key] ?? [];
          const b7 = a7.get(c.dropdown) ?? EMPTY_ACTIVITY;
          const b30 = a30.get(c.dropdown) ?? EMPTY_ACTIVITY;
          return {
            ...c, count: counts.get(c.dropdown) ?? 0,
            reports: notes, reportCount: reportCounts[key] ?? notes.length,
            activity7: activityTotal(b7), activity30: activityTotal(b30),
            activityBreakdown7: b7, activityBreakdown30: b30,
          };
        }));
      };

      // ── Programs ───────────────────────────────────────────────────────────────
      // Tennis-only slice of the city's programs export, prebuilt by
      // scripts/build-programs-csv.mjs (~0.15 MB instead of ~9 MB). Same headers as the source,
      // so parsePrograms is unchanged — it just no longer has to discard 29k non-tennis rows.
      const loadPrograms = async () => {
        const programsCsv = await fetchCsv('/programs-tennis.csv');
        if (cancelled || !programsCsv) return;

        const parsedPrograms = parsePrograms(programsCsv, byDropdown, byName);
        const programDropdowns = new Set(parsedPrograms
          .filter((p) => p.lat !== undefined && p.matchedDropdown)
          .map((p) => p.matchedDropdown!.toLowerCase()));
        setPrograms(parsedPrograms);
        // Functional update: the counts pass may have already landed.
        setCourts((prev) => prev.map((c) => ({
          ...c, hasPrograms: programDropdowns.has(c.dropdown.toLowerCase()),
        })));
      };

      await Promise.all([
        loadCounts().catch(() => { /* Firestore unavailable — counts stay 0 */ }),
        loadPrograms().catch(() => { /* programs stay empty; courts still work */ }),
      ]);
    };

    load().catch(() => setLoading(false));
    return () => { cancelled = true; };
  }, []);

  return { courts, programs, pickleballOnly, loading, loadingProgress, setPrograms };
}
