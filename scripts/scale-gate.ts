// The scale gate's judging, one for every rig that measures it (the client cores' `topic-work`, `pc-scale-gate`, the
// station's reads and what a change sets going there): what each journey ran, by its statements' fingerprints as the
// statement kernel counts them (pion/station/packages/sqlite_ffi/src/meter.pion, web/src/core/sql-meter.ts),
// at a size and at a larger one, held to what it gave out.
//
// A journey whose output does not grow with the data (`g`, its output's ratio, at most `G_EDGE`) runs no statement more
// often, none taking more steps a run than `SLACK` more and `STEP_FREE`, nor at its most, and none it did not run at the
// smaller size. One whose output grows is held to each unit of output: its statements, steps, full-scan steps and
// automatic indexes for each, each statement's steps a run to `g` times, and none it did not run at the smaller size.
// A statement that scans a table whole or builds an automatic index while a person waits is named in the rig's
// `FULLSCAN` with why. Counts, never times: the same on any machine, the same each run.
//
// What the rigs keep beside it: `KNOWN` (a defect found and not yet mended: what it is, who mends it) and `GROWS` (a
// growth the product means: which), keyed by `keyOf`, each holding the most of its measure at the larger size; both
// only fall (`held`). The daily run at ten times holds each rig to its `KNOWN_TEN` alone: everything ten times finds, at
// its most there.

/// A statement's sums in one journey: calls, VM steps, full-scan steps, sorts, automatic indexes, the most steps of one.
export type Sums = [calls: number, steps: number, fullscan: number, sorts: number, autoindex: number, stepsMax: number];
/// What a journey ran (by fingerprint) and gave out: `out`, its output (items where it says how many, else bytes).
export type Run = { sql: Record<string, Sums>; out: number };

/// The output ratio under which a journey's output is taken as not grown (an id a digit longer, a count's width).
export const G_EDGE = 1.05;
/// How far over its smaller size's a larger size's steps may come.
export const SLACK = 0.1;
/// Steps a statement may take more whatever it took (a branch of a few rows more).
export const STEP_FREE = 64;

export type Kind = "calls" | "steps" | "stepsMax" | "totalSteps" | "new" | "perOutCalls" | "perOutSteps" | "perOutFullscan" | "fullscan" | "autoindex" | "stepsPerG" | "pages";
/// `journeySteps`: every step the journey took at the larger size; `share`: what of them its statement took (none for the
/// whole journey's). Said beside a failure so that three times two thousand steps reads apart from three times two
/// million; held to nothing.
export type Violation = { journey: string; knob: string; fp: string | null; kind: Kind; small: number; big: number; most: number; g: number; journeySteps: number; share: number | null };

const most = (n: number) => Math.ceil(n * (1 + SLACK)) + STEP_FREE;
const total = (r: Run, k: number) => Object.values(r.sql).reduce((n, s) => n + s[k]!, 0);

/// Where `big` (at the larger size, `knob` grown) ran more than `small` allows.
export function judge(journey: string, knob: string, small: Run, big: Run): Violation[] {
  const out: Violation[] = [];
  const g = small.out > 0 ? big.out / small.out : 1;
  const journeySteps = total(big, 1);
  const v = (fp: string | null, kind: Kind, a: number, b: number, m: number) =>
    out.push({ journey, knob, fp, kind, small: a, big: b, most: m, g, journeySteps, share: fp === null ? null : (big.sql[fp]?.[1] ?? 0) / Math.max(1, journeySteps) });
  for (const [fp, s] of Object.entries(big.sql)) {
    if (s[2] > 0) v(fp, "fullscan", small.sql[fp]?.[2] ?? 0, s[2], 0);
    if (s[4] > 0) v(fp, "autoindex", small.sql[fp]?.[4] ?? 0, s[4], 0);
  }
  if (g <= G_EDGE) {
    const smallTotal = total(small, 1);
    const totalMost = most(smallTotal);
    if (journeySteps > totalMost) v(null, "totalSteps", smallTotal, journeySteps, totalMost);
    for (const [fp, b] of Object.entries(big.sql)) {
      const a = small.sql[fp];
      if (a === undefined) {
        v(fp, "new", 0, b[1], 0);
        continue;
      }
      if (b[0] > a[0]) v(fp, "calls", a[0], b[0], a[0]);
      const per = (x: Sums) => Math.round(x[1] / Math.max(1, x[0]));
      if (per(b) > most(per(a))) v(fp, "steps", per(a), per(b), most(per(a)));
      if (b[5] > most(a[5])) v(fp, "stepsMax", a[5], b[5], most(a[5]));
    }
    return out;
  }
  // (each unit of output: what it took for each item, or byte, at the smaller size, a tenth more)
  const unit = (k: number, free: number, kind: Kind) => {
    const a = total(small, k) / small.out;
    const b = total(big, k) / big.out;
    if (b > a * (1 + SLACK) + free / big.out) v(null, kind, total(small, k), total(big, k), Math.floor((a * (1 + SLACK)) * big.out + free));
  };
  unit(0, 1, "perOutCalls");
  unit(1, STEP_FREE, "perOutSteps");
  for (const [fp, b] of Object.entries(big.sql)) {
    const a = small.sql[fp];
    if (a === undefined) {
      v(fp, "new", 0, b[1], 0);
      continue;
    }
    const per = (x: Sums) => Math.round(x[1] / Math.max(1, x[0]));
    const m = Math.ceil(per(a) * g * (1 + SLACK)) + STEP_FREE;
    if (per(b) > m) v(fp, "stepsPerG", per(a), per(b), m);
  }
  return out;
}

/// The pages a journey touched read cold (each reader's page cache let go before it, large enough to let none go during
/// it), held to a tenth more at the larger size times its output's growth, and one more level of each tree for each
/// statement it ran (scale-gate-proposal §5.5): a violation of kind `pages` where they come to more.
export function pagesOver(journey: string, knob: string, small: { pages: number; out: number }, big: { pages: number; out: number; sql: Record<string, Sums> }): Violation | null {
  const g = small.out > 0 ? big.out / small.out : 1;
  const calls = Object.values(big.sql).reduce((n, s) => n + s[0], 0);
  const most = Math.ceil(small.pages * (1 + SLACK) * Math.max(1, g)) + 2 * calls;
  if (big.pages <= most) return null;
  return { journey, knob, fp: null, kind: "pages", small: small.pages, big: big.pages, most, g, journeySteps: Object.values(big.sql).reduce((n, s) => n + s[1], 0), share: null };
}

/// What a failure is most likely, by the shape of its counts (scale-gate-proposal §8).
export function likely(v: Violation): string {
  switch (v.kind) {
    case "calls":
      return "N+1: the statement runs once a row or a station more as the data grows";
    case "steps":
    case "stepsMax":
    case "stepsPerG":
      return "the range read grows with the data (a count or group over every row, a filter applied before LIMIT, a window over all)";
    case "totalSteps":
      return "the journey's total steps grow while its output stays constant (more statements or steps across the whole run)";
    case "new":
      return "a statement run only at the larger size: a branch the data takes, or a page more read";
    case "fullscan":
      return "a table read whole: an index or a hint missing, or a partial index's predicate not written as it is";
    case "autoindex":
      return "an automatic index built each run: an index missing";
    case "pages":
      return "the pages read cold grow: the rows it needs scattered over more pages (a lookup back into a wide table), or more read";
    default:
      return "what the journey runs grows faster than what it gives out (a list read whole again after a change)";
  }
}

/// A violation's key in `KNOWN`, `GROWS` and `FULLSCAN`: its journey, knob, statement and kind.
export const keyOf = (v: Violation) => `${v.journey} | ${v.knob} | ${v.fp ?? "*"} | ${v.kind}`;

/// A line of it for people: which statement, which journey, which measure, at each size, the likely cause.
export function said(v: Violation, text: (fp: string) => string | undefined): string {
  const sql = v.fp === null ? "" : `\n    ${text(v.fp) ?? "(text not kept)"}`;
  return `${v.journey} [${v.knob} × N] ${v.fp ?? "(whole journey)"} ${v.kind}: ${v.small} → ${v.big} (at most ${v.most}; output × ${v.g.toFixed(2)}; the journey ${v.journeySteps} steps at N${v.share === null ? "" : `, this statement ${(v.share * 100).toFixed(0)}% of them`})${sql}\n    likely: ${likely(v)}`;
}

/// What a why must say: what the statement is, and after `Mender:` who mends it (never `none` alone).
export const MENDER = /\bMender:\s*(?!none\b)\S+/;

/// The faults of `found` against the rig's tables for the size it measured (`tables`: each key's most at that size) and
/// `why` (what each statement a table names is, by fingerprint, `*` for a whole journey's): one not in any table, one
/// over what its entry says, an entry nothing fails any more (taken out) or that names a journey not measured, a
/// statement named with no why. `others`: the tables kept for the other size (at three times `KNOWN_TEN`, at ten the
/// three times' tables), held to nothing found here but that each names a journey measured and a statement with a why:
/// a size is held to its own tables alone, never to the other's. A why of a statement a table in `mended` names says
/// who mends it (`MENDER`), whichever size is measured.
export function held(found: Violation[], tables: Record<string, Record<string, number>>, why: Record<string, string>, measured: ReadonlySet<string>, text: (fp: string) => string | undefined, others: Record<string, Record<string, number>> = {}, mended: ReadonlySet<string> = TEN): string[] {
  const faults: string[] = [];
  const seen = new Set<string>();
  for (const v of found) {
    const k = keyOf(v);
    seen.add(k);
    const where = Object.entries(tables).find(([, t]) => t[k] !== undefined);
    if (where === undefined) faults.push(said(v, text));
    else if (v.big > where[1][k]!) faults.push(`${said(v, text)}\n    more than ${where[0]} says (${where[1][k]})`);
  }
  const worded = (fp: string) => typeof why[fp] === "string" && why[fp]!.trim().length > 0;
  const entries = (ts: Record<string, Record<string, number>>, takeOut: boolean) => {
    for (const [name, t] of Object.entries(ts)) {
      for (const k of Object.keys(t)) {
        const [journey, , fp] = k.split(" | ");
        if (!measured.has(journey!)) faults.push(`${name}: ${k}: its journey is measured nowhere`);
        else if (takeOut && !seen.has(k)) faults.push(`${name}: ${k}: no longer over: take it out`);
        if (!worded(fp!)) faults.push(`${name}: ${k}: says no why of ${fp}`);
        else if (mended.has(name) && !MENDER.test(why[fp!]!)) faults.push(`${name}: ${k}: the why of ${fp} names no mender ("Mender: <who>")`);
      }
    }
  };
  entries(tables, true);
  entries(others, false);
  const fps = new Set([...Object.values(tables), ...Object.values(others)].flatMap((t) => Object.keys(t).map((k) => k.split(" | ")[2]!)));
  for (const fp of Object.keys(why)) if (!fps.has(fp)) faults.push(`a why of ${fp}, which no table names: take it out`);
  return faults;
}

/// The tables whose statements' whys must say who mends them: those kept at ten times.
export const TEN: ReadonlySet<string> = new Set(["KNOWN_TEN"]);

/// The tables as they would be written of `found` (a rig's print): each violation at what it measured.
export function wouldBe(found: Violation[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of found) out[keyOf(v)] = Math.max(out[keyOf(v)] ?? 0, v.big);
  return out;
}

/// Whether the tables still hold what they must: each of `tables` less its first entry, judged again on the same
/// counts, fails on that entry's violation (the rig's own proof that what it lists would fail it, whatever is mended
/// later). True where every table is empty.
export function dropOneFails(found: Violation[], tables: Record<string, Record<string, number>>, why: Record<string, string>, measured: ReadonlySet<string>, others: Record<string, Record<string, number>> = {}): boolean {
  for (const [name, t] of Object.entries(tables)) {
    const first = Object.keys(t)[0];
    if (first === undefined) continue;
    const less = { ...tables, [name]: Object.fromEntries(Object.entries(t).filter(([k]) => k !== first)) };
    const v = found.find((x) => keyOf(x) === first);
    if (v === undefined) return false;
    const line = said(v, () => undefined).split("\n")[0]!;
    if (!held(found, less, why, measured, () => undefined, others).some((f) => f.split("\n")[0] === line)) return false;
  }
  return true;
}
