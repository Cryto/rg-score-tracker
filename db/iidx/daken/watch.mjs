// Watches inf_daken_counter's local database (daken_counter.db, daken v3) and
// sends each play to your rg-score-tracker IIDX scores as it is recorded.
// Run it on the PC that runs daken. Reads the database read-only.
//
// How it works:
//   * First run (no saved position): reads every play already in the
//     database, keeps the best of each field per chart, and imports that.
//   * After that it checks for new plays every few seconds and sends each one
//     as it appears, in order, so every play is also logged in the chart's
//     score history (stamped with the time it was synced, i.e. just now).
//   * The scores trigger keeps the best of each field, so a worse play never
//     lowers a score, and an unchanged one changes nothing.
//   * Daken has no song ID, so charts are matched by title + play style +
//     difficulty (note count settles songs that share a title). Plays that
//     match no chart go to <out>/unmatched.csv and are not sent.
//   * Skipped: plays with no lamp, battle plays, and EX scores above the
//     chart's maximum (a screen-reading error would stick forever).
//
// Usage (Node 22.13 or newer, from the repo folder):
//   node --env-file=.env db/iidx/daken/watch.mjs --dry-run --once
//   node --env-file=.env db/iidx/daken/watch.mjs
//
// Options:
//   --db <path>        daken_counter.db (default C:\DakenCounter\daken_counter.db)
//   --dry-run          Report only: no login, no writes, position not saved.
//   --once             Do one pass and exit instead of watching.
//   --backfill         Ignore the saved position and import the whole history
//                      (best per chart) again.
//   --interval <sec>   Seconds between checks (default 10).
//   --out <dir>        Where unmatched.csv and state.json go (default daken-export).
//
// Env (.env locally; never commit it):
//   PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY
//   IIDX_OWNER_EMAIL, IIDX_OWNER_PASSWORD     your rg-score-tracker login

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { selectAll } from '../../../src/lib/select-all.ts';
import { bestPerChart, buildChartLookup, matchPlay } from '../../../src/games/iidx/daken-match.ts';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const dbPath = option('--db') ?? 'C:\\DakenCounter\\daken_counter.db';
const dryRun = flag('--dry-run');
const once = flag('--once');
const forceBackfill = flag('--backfill');
const intervalMs = Math.max(2, Number(option('--interval') ?? 10)) * 1000;
const outDir = option('--out') ?? 'daken-export';
const statePath = join(outDir, 'state.json');
const unmatchedPath = join(outDir, 'unmatched.csv');

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  console.error('This needs Node 22.13 or newer (it uses the built-in node:sqlite).');
  process.exit(1);
}

function requireEnv(...names) {
  const values = names.map((n) => process.env[n]?.trim());
  const missing = names.filter((n, i) => !values[i]);
  if (missing.length) {
    console.error(`Missing env: ${missing.join(', ')}`);
    process.exit(1);
  }
  return values;
}

// --- Supabase ---------------------------------------------------------------

const [supabaseUrl, anonKey] = requireEnv('PUBLIC_SUPABASE_URL', 'PUBLIC_SUPABASE_ANON_KEY');
const supabase = createClient(supabaseUrl, anonKey, { auth: { persistSession: false } });

async function login() {
  const [email, password] = requireEnv('IIDX_OWNER_EMAIL', 'IIDX_OWNER_PASSWORD');
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`Supabase login failed: ${error.message}`);
}

let lookup = new Map();
let lookupLoadedAt = 0;
async function loadCatalog() {
  const charts = await selectAll(supabase, 'charts', 'id, song_id, play_style, difficulty, note_count, songs ( title, title_english )');
  lookup = buildChartLookup(charts);
  lookupLoadedAt = Date.now();
  log(`Catalog loaded: ${charts.length} charts.`);
}

// Sends scores as the owner. RLS turns a refused write into a silent no-op,
// so fewer rows back than sent means something was refused.
async function writeScores(rows) {
  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const { data, error } = await supabase.from('scores').upsert(chunk, { onConflict: 'chart_id' }).select('chart_id');
    if (error) throw new Error(error.message);
    written += data?.length ?? 0;
  }
  if (written < rows.length) throw new Error(`only ${written} of ${rows.length} score(s) were accepted (is the owner login valid?)`);
}

// --- Daken database ---------------------------------------------------------

const WANTED = ['id', 'title', 'play_style', 'difficulty', 'lamp', 'score', 'bp', 'notes', 'timestamp', 'option_battle'];
const REQUIRED = ['id', 'title', 'play_style', 'difficulty', 'lamp', 'score', 'bp'];

function readPlays(afterId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(results)').all().map((c) => c.name);
    const missing = REQUIRED.filter((c) => !columns.includes(c));
    if (!columns.length || missing.length) {
      throw new Error(`${dbPath}: no usable "results" table (missing: ${missing.join(', ') || 'table'}). Columns: ${columns.join(', ')}`);
    }
    const select = WANTED.filter((c) => columns.includes(c)).join(', ');
    return db.prepare(`SELECT ${select} FROM results WHERE id > ? ORDER BY id`).all(afterId);
  } finally {
    db.close();
  }
}

// --- State and unmatched report ---------------------------------------------

mkdirSync(outDir, { recursive: true });
const loadState = () => {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
};
const saveState = (lastId) => !dryRun && writeFileSync(statePath, JSON.stringify({ db: dbPath, lastId }, null, 2));

const reportedUnmatched = new Set();
function reportUnmatched(items) {
  const fresh = items.filter((u) => !reportedUnmatched.has(`${u.title}|${u.reason}`));
  for (const u of fresh) reportedUnmatched.add(`${u.title}|${u.reason}`);
  if (!fresh.length) return;
  if (!existsSync(unmatchedPath)) writeFileSync(unmatchedPath, 'title,reason\n');
  appendFileSync(unmatchedPath, fresh.map((u) => `"${u.title.replaceAll('"', '""')}",${u.reason}`).join('\n') + '\n');
  log(`${fresh.length} play(s) matched no chart; titles listed in ${unmatchedPath}.`);
}

// --- Passes -----------------------------------------------------------------

function classify(plays) {
  const scores = [];
  const unmatched = [];
  const skipped = new Map();
  for (const play of plays) {
    const outcome = matchPlay(play, lookup);
    if (outcome.kind === 'score') scores.push({ play, score: outcome.score });
    else if (outcome.kind === 'unmatched') unmatched.push(outcome);
    else skipped.set(outcome.reason, (skipped.get(outcome.reason) ?? 0) + 1);
  }
  return { scores, unmatched, skipped };
}

let warnedAhead = false;
async function pass(state) {
  const backfill = !state || state.db !== dbPath;
  let plays = readPlays(backfill ? 0 : state.lastId);
  if (!backfill && !plays.length) {
    // A replaced or reset database restarts its ids below the saved position.
    const newest = readPlays(Math.max(0, state.lastId - 1));
    if (!newest.length && !warnedAhead) {
      warnedAhead = true;
      log('Saved position is ahead of the database (was it reset?). Re-run with --backfill to import it again.');
    }
    return state;
  }
  if (!plays.length) {
    log('No plays in the database yet.');
    return state;
  }

  if (Date.now() - lookupLoadedAt > 6 * 3600_000) await loadCatalog();
  let { scores, unmatched, skipped } = classify(plays);
  // New titles may have been added to the catalog since it was loaded.
  if (unmatched.length && Date.now() - lookupLoadedAt > 5 * 60_000) {
    await loadCatalog();
    ({ scores, unmatched, skipped } = classify(plays));
  }

  const lastId = plays[plays.length - 1].id;
  const skippedText = [...skipped].map(([r, n]) => `${n} ${r}`).join(', ');
  const summary = `${plays.length} play(s): ${scores.length} matched, ${unmatched.length} unmatched${skippedText ? `, skipped: ${skippedText}` : ''}.`;
  reportUnmatched(unmatched);

  if (backfill) {
    const best = bestPerChart(scores.map((s) => s.score));
    log(`${dryRun ? 'Dry run, whole history' : 'Importing whole history'}: ${summary} ${best.length} chart(s) to send.`);
    if (!dryRun && best.length) await writeScores(best);
  } else {
    log(`${dryRun ? 'Dry run' : 'New'} ${summary}`);
    if (!dryRun) for (const { score } of scores) await writeScores([score]);
  }
  const next = { db: dbPath, lastId, backfilled: true };
  saveState(lastId);
  return next;
}

// --- Main -------------------------------------------------------------------

if (!existsSync(dbPath)) {
  console.error(`Database not found: ${dbPath} (pass --db)`);
  process.exit(1);
}
if (!dryRun) await login();
await loadCatalog();

let state = forceBackfill ? null : loadState();
log(`${dryRun ? 'Dry run. ' : ''}${once ? 'One pass' : 'Watching'} ${dbPath}${state ? ` from play #${state.lastId}` : ' (first run: importing history)'}.`);

async function safePass() {
  try {
    state = await pass(state);
  } catch (err) {
    log(`Error: ${err.message}${once ? '' : ' (will retry)'}`);
    if (once) process.exitCode = 1;
  }
}

await safePass();
if (!once) {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    await safePass();
    running = false;
  }, intervalMs);
}
