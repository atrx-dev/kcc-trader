export interface FeatureNote {
  id: string;
  title: string;
  body: string;
  /** ISO date (YYYY-MM-DD) when this note shipped. */
  addedAt: string;
  image?: string;
  bleed?: boolean;
  href?: string;
  linkLabel?: string;
}

export const SEEN_FEATURE_KEY = "kcc-trader:seen-feature";
export const FEATURE_REPLAY_DAYS = 30;

export const FEATURES: FeatureNote[] = [
  {
    id: "profile-sync",
    title: "Profiles refresh themselves",
    body: "If you opened KCC Trader in the last 30 days, your public profile and collection sync every 12 hours. Leaderboard numbers and trade lists stay current without pressing the sync button.",
    addedAt: "2026-12-26",
    image: "/features/profile-sync.svg",
  },
];

function newestFirst(notes: readonly FeatureNote[]): FeatureNote[] {
  return [...notes].reverse();
}

export function unseenFeatures(seenId: string | null): FeatureNote[] {
  if (!seenId) return newestFirst(FEATURES);
  const index = FEATURES.findIndex((feature) => feature.id === seenId);
  const unseen = index === -1 ? FEATURES : FEATURES.slice(index + 1);
  return newestFirst(unseen);
}

/** Features shipped within the last `withinDays` days, newest first — for manual replay. */
export function recentFeatures(withinDays = FEATURE_REPLAY_DAYS, now = Date.now()): FeatureNote[] {
  const cutoff = now - withinDays * 24 * 60 * 60 * 1000;
  return newestFirst(
    FEATURES.filter((feature) => {
      const added = Date.parse(feature.addedAt);
      return Number.isFinite(added) && added >= cutoff;
    }),
  );
}
