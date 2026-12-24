// Matching for plays recorded by inf_daken_counter (v3's daken_counter.db),
// used by db/iidx/daken/watch.mjs. Daken identifies a chart only by title,
// play style and difficulty, so charts are found by title, with the play's
// note count settling songs that share a title.
//
// Plain, type-only TypeScript: Node runs this file directly (type stripping),
// so keep it free of enums, namespaces and path-alias imports.

import { CLEAR_LAMPS } from './grade.ts';

// Daken's enum values (src/classes.py in the app): clear_lamp 0..7,
// play_style sp=0/dp=1, difficulty beginner..leggendaria = 0..4.
const LAMP_BY_DAKEN = [null, 'FAILED', 'ASSIST_CLEAR', 'EASY_CLEAR', 'CLEAR', 'HARD_CLEAR', 'EX_HARD_CLEAR', 'FULL_COMBO'] as const;
const STYLE_BY_DAKEN = ['SP', 'DP'] as const;
const DIFFICULTY_BY_DAKEN = ['B', 'N', 'H', 'A', 'L'] as const;

/** A row of daken's `results` table, as far as this script reads it. */
export type DakenPlay = {
  id: number;
  title: string | null;
  play_style: number | null;
  difficulty: number | null;
  lamp: number | null;
  score: number | null;
  bp: number | null;
  notes: number | null;
  timestamp: number | null;
  option_battle?: number | null;
};

export type CatalogChart = {
  id: number;
  song_id: number;
  play_style: string;
  difficulty: string;
  note_count: number | null;
  songs: { title: string; title_english: string | null } | null;
};

export type ChartScore = {
  chart_id: number;
  ex_score: number | null;
  clear_lamp: string | null;
  miss_count: number | null;
};

export type PlayOutcome =
  | { kind: 'score'; score: ChartScore }
  | { kind: 'skipped'; reason: string }
  | { kind: 'unmatched'; reason: string; title: string };

/** Title as compared: width-folded, case-folded, one space between words. */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[〜⁓∼]/g, '~') // wave dashes the game and the sheet spell differently
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export type ChartLookup = Map<string, CatalogChart[]>;

/** "<normalized title>|<style>|<difficulty>" -> charts (several if songs share a title). */
export function buildChartLookup(charts: CatalogChart[]): ChartLookup {
  const lookup: ChartLookup = new Map();
  for (const chart of charts) {
    const titles = [chart.songs?.title, chart.songs?.title_english].filter((t): t is string => !!t);
    const seen = new Set<string>();
    for (const title of titles) {
      const key = `${normalizeTitle(title)}|${chart.play_style}|${chart.difficulty}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!lookup.has(key)) lookup.set(key, []);
      lookup.get(key)!.push(chart);
    }
  }
  return lookup;
}

/** Turns one daken play into a score for a catalog chart, or says why not. */
export function matchPlay(play: DakenPlay, lookup: ChartLookup): PlayOutcome {
  const lamp = play.lamp == null ? null : LAMP_BY_DAKEN[play.lamp];
  if (!lamp) return { kind: 'skipped', reason: 'no lamp' };
  if (play.option_battle) return { kind: 'skipped', reason: 'battle play' };
  if (!play.title || play.play_style == null || play.difficulty == null) return { kind: 'skipped', reason: 'incomplete row' };

  const style = STYLE_BY_DAKEN[play.play_style];
  const difficulty = DIFFICULTY_BY_DAKEN[play.difficulty];
  if (!style || !difficulty) return { kind: 'skipped', reason: 'unknown style or difficulty' };

  const candidates = lookup.get(`${normalizeTitle(play.title)}|${style}|${difficulty}`) ?? [];
  let chart: CatalogChart | undefined;
  if (candidates.length === 1) {
    chart = candidates[0];
  } else if (candidates.length > 1) {
    // Songs sharing a title: the play's note count tells them apart.
    const byNotes = play.notes ? candidates.filter((c) => c.note_count === play.notes) : [];
    if (byNotes.length === 1) chart = byNotes[0];
    else return { kind: 'unmatched', reason: `ambiguous title (${candidates.length} songs)`, title: play.title };
  } else {
    return { kind: 'unmatched', reason: 'no catalog chart', title: play.title };
  }

  // An EX score can't exceed twice the note count; a bigger one is a
  // misread, and the scores trigger would keep it forever.
  const maxEx = (chart.note_count ?? play.notes ?? 0) * 2;
  if (play.score != null && maxEx > 0 && play.score > maxEx) {
    return { kind: 'skipped', reason: `EX ${play.score} above the chart's maximum ${maxEx}` };
  }

  return {
    kind: 'score',
    score: {
      chart_id: chart.id,
      ex_score: play.score ?? null,
      clear_lamp: lamp,
      // A failed play can carry no usable BP; the database also treats a negative as none.
      miss_count: play.bp != null && play.bp >= 0 ? play.bp : null,
    },
  };
}

/** Best of each field per chart: highest EX, best lamp, fewest misses. */
export function bestPerChart(scores: ChartScore[]): ChartScore[] {
  const byChart = new Map<number, ChartScore>();
  const lampRank = (l: string | null) => (l ? CLEAR_LAMPS.indexOf(l as any) : -1);
  for (const s of scores) {
    const prev = byChart.get(s.chart_id);
    if (!prev) {
      byChart.set(s.chart_id, { ...s });
      continue;
    }
    if (s.ex_score != null && (prev.ex_score == null || s.ex_score > prev.ex_score)) prev.ex_score = s.ex_score;
    if (lampRank(s.clear_lamp) > lampRank(prev.clear_lamp)) prev.clear_lamp = s.clear_lamp;
    if (s.miss_count != null && (prev.miss_count == null || s.miss_count < prev.miss_count)) prev.miss_count = s.miss_count;
  }
  return [...byChart.values()];
}
