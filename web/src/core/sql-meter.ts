// What each statement on an account's database cost, by its SQL's fingerprint, for a host that runs SQLite in this
// process (the web's `WasmSql`). Match the native apps and station (pion/station/packages/sqlite_ffi/src/meter.pion)
// on client/shell/tests/sql_fingerprints.json. Every literal and parameter becomes a `?`.
import type { SqlCost, SqlMeterEntry, SqlMeterTable, SqlTurnTop } from "../../../client/host-sql.ts";

/// Fingerprints kept apart; past them a statement counts in `other`.
const ENTRIES_MOST = 512;
/// The statements remembered for `turn` (the last ones run, by when each ended).
const RECENT_MOST = 1024;
/// The longest text kept of a fingerprint (its hash is of the whole).
const TEXT_MOST = 300;
const BUCKETS = 12;

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isAlpha = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isIdentStart = (c: number) => isAlpha(c) || c === 95 || c >= 0x80;
const isIdent = (c: number) => isAlpha(c) || isDigit(c) || c === 95 || c === 36 || c >= 0x80;

/// `sql` as its fingerprint reads it: comments and runs of white space gone
/// (one space kept where there was any), each string, number, blob, positional parameter and savepoint name a `?`,
/// a list of literals or parameters `?+`, a list of groups of them `(?)+` / `(?+)+`.
export function normalizeSql(sql: string): string {
  const b = new TextEncoder().encode(sql);
  const n = b.length;
  const text = (from: number, to: number) => new TextDecoder().decode(b.subarray(from, to));
  const out: [string, boolean][] = [];
  let space = false;
  let i = 0;
  while (i < n) {
    const c = b[i]!;
    if (isSpace(c)) {
      space = true;
      i++;
      continue;
    }
    if (c === 45 && i + 1 < n && b[i + 1] === 45) {
      while (i < n && b[i] !== 10) i++;
      space = true;
      continue;
    }
    if (c === 47 && i + 1 < n && b[i + 1] === 42) {
      i += 2;
      while (i < n && !(b[i] === 42 && i + 1 < n && b[i + 1] === 47)) i++;
      i = Math.min(i + 2, n);
      space = true;
      continue;
    }
    let token: string;
    let literal = false;
    if (c === 39) {
      i++;
      while (i < n) {
        if (b[i] === 39) {
          if (i + 1 < n && b[i + 1] === 39) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      token = "?";
      literal = true;
    } else if (c === 34 || c === 96 || c === 91) {
      const close = c === 91 ? 93 : c;
      const start = i;
      i++;
      while (i < n) {
        if (b[i] === close) {
          if (close !== 93 && i + 1 < n && b[i + 1] === close) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      token = text(start, i);
    } else if (isDigit(c)) {
      while (i < n) {
        const d = b[i]!;
        if ((d === 101 || d === 69) && i + 2 < n && (b[i + 1] === 43 || b[i + 1] === 45) && isDigit(b[i + 2]!)) {
          i += 2;
          continue;
        }
        if (isAlpha(d) || isDigit(d) || d === 95 || d === 46) {
          i++;
          continue;
        }
        break;
      }
      token = "?";
      literal = true;
    } else if (c === 63) {
      i++;
      while (i < n && isDigit(b[i]!)) i++;
      token = "?";
      literal = true;
    } else if (isIdentStart(c) || ((c === 58 || c === 64 || c === 36) && i + 1 < n && isIdentStart(b[i + 1]!))) {
      const start = i;
      i++;
      while (i < n && isIdent(b[i]!)) i++;
      token = text(start, i);
    } else {
      i++;
      token = String.fromCharCode(c);
    }
    const before = space;
    space = false;
    if (literal) {
      const k = out.length;
      if (k >= 2 && out[k - 1]![0] === "," && (out[k - 2]![0] === "?" || out[k - 2]![0] === "?+")) {
        out.pop();
        out[k - 2]![0] = "?+";
        continue;
      }
      out.push(["?", before]);
      continue;
    }
    if (token === ")") {
      const k = out.length;
      if (k >= 2 && out[k - 2]![0] === "(" && (out[k - 1]![0] === "?" || out[k - 1]![0] === "?+")) {
        const group = `(${out[k - 1]![0]})`;
        const at = out[k - 2]![1];
        out.length = k - 2;
        const m = out.length;
        if (m >= 2 && out[m - 1]![0] === "," && (out[m - 2]![0] === group || out[m - 2]![0] === `${group}+`)) {
          out.pop();
          out[m - 2]![0] = `${group}+`;
          continue;
        }
        out.push([group, at]);
        continue;
      }
    }
    out.push([token, before]);
  }
  const asciiUpper = (str: string) => str.replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32));
  let sIdx = 0;
  const total = out.length;
  while (sIdx < total) {
    let parenDepth = 0;
    let end = sIdx;
    while (end < total) {
      const t = out[end]![0];
      if (t === "(") {
        parenDepth++;
      } else if (t === ")") {
        if (parenDepth > 0) parenDepth--;
      } else if (t === ";" && parenDepth === 0) {
        break;
      } else if (t.length >= 2 && t.startsWith("$")) {
        let k = end + 1;
        while (k + 1 < total && out[k]![0] === ":" && !out[k]![1] && out[k + 1]![0].length >= 2 && out[k + 1]![0].startsWith(":") && !out[k + 1]![1]) {
          k += 2;
        }
        if (k < total && out[k]![0] === "(" && !out[k]![1]) {
          let j = k + 1;
          while (j < total && out[j]![0] !== ")") j++;
          end = j < total ? j + 1 : total;
          continue;
        }
      }
      end++;
    }
    if (sIdx < end) {
      const w0 = asciiUpper(out[sIdx]![0]);
      if (w0 === "SAVEPOINT") {
        if (sIdx + 1 < end) out[sIdx + 1]![0] = "?";
      } else if (w0 === "RELEASE") {
        if (sIdx + 2 < end && asciiUpper(out[sIdx + 1]![0]) === "SAVEPOINT") {
          out[sIdx + 2]![0] = "?";
        } else if (sIdx + 1 < end && asciiUpper(out[sIdx + 1]![0]) !== "SAVEPOINT") {
          out[sIdx + 1]![0] = "?";
        }
      } else if (w0 === "ROLLBACK") {
        let j = sIdx + 1;
        if (j < end && asciiUpper(out[j]![0]) === "TRANSACTION") j++;
        if (j < end && asciiUpper(out[j]![0]) === "TO") {
          j++;
          if (j + 1 < end && asciiUpper(out[j]![0]) === "SAVEPOINT") {
            out[j + 1]![0] = "?";
          } else if (j < end && asciiUpper(out[j]![0]) !== "SAVEPOINT") {
            out[j]![0] = "?";
          }
        }
      }
    }
    sIdx = end + 1;
  }
  let s = "";
  for (let k = 0; k < out.length; k++) {
    if (out[k]![1] && k > 0) s += " ";
    s += out[k]![0];
  }
  return s;
}

/// 64-bit FNV-1a of `text`'s UTF-8, as 16 hex digits (in two 32-bit halves: Hermes and the web alike).
export function fnv1aHex(text: string): string {
  const b = new TextEncoder().encode(text);
  // offset basis 0xcbf29ce484222325, prime 0x100000001b3 (2^40 + 0x1b3)
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < b.length; i++) {
    lo = (lo ^ b[i]!) >>> 0;
    // (hi:lo) * (2^40 + 0x1b3) mod 2^64
    const loMul = lo * 0x1b3;
    const carry = Math.floor(loMul / 0x100000000);
    const newLo = loMul >>> 0;
    const newHi = (Math.imul(hi, 0x1b3) + carry + ((lo << 8) >>> 0)) >>> 0;
    hi = newHi;
    lo = newLo;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/// A statement's fingerprint: its hash and its normalized text, cut at TEXT_MOST bytes.
/// `select`: it reads alone by its first word (`SELECT`, `WITH`: SQLite's `stmt_readonly` is true too of BEGIN, COMMIT,
/// SAVEPOINT, ATTACH and some PRAGMAs); `multi`: more than one statement, never run under a budget (SQLite would
/// prepare the first alone).
export type Print = { readonly fp: string; readonly text: string; readonly select: boolean; readonly multi: boolean };

export function printOf(sql: string): Print {
  const norm = normalizeSql(sql);
  const bytes = new TextEncoder().encode(norm);
  let text = norm;
  if (bytes.length > TEXT_MOST) {
    let cut = TEXT_MOST;
    while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
    text = new TextDecoder().decode(bytes.subarray(0, cut));
  }
  const head = norm.split(/[ (]/, 1)[0]!.toUpperCase();
  return { fp: fnv1aHex(norm), text, select: head === "SELECT" || head === "WITH", multi: norm.replace(/[; ]+$/, "").includes(";") };
}

const emptyEntry = (): Omit<SqlMeterEntry, "fp" | "text"> => ({ calls: 0, steps: 0, stepsMax: 0, fullscan: 0, sorts: 0, autoindex: 0, misses: 0, us: 0, usMax: 0, preempted: 0, hist: new Array<number>(BUCKETS).fill(0) });

function add(e: Omit<SqlMeterEntry, "fp" | "text">, cost: SqlCost, preempted: boolean): void {
  e.calls++;
  e.steps += cost.steps;
  e.stepsMax = Math.max(e.stepsMax, cost.steps);
  e.fullscan += cost.fullscan;
  e.sorts += cost.sorts;
  e.autoindex += cost.autoindex;
  e.misses += cost.misses;
  e.us += cost.us;
  e.usMax = Math.max(e.usMax, cost.us);
  if (preempted) e.preempted++;
  const ms = Math.floor(cost.us / 1000);
  const bucket = ms === 0 ? 0 : Math.min(BUCKETS - 1, 32 - Math.clz32(ms));
  e.hist[bucket]!++;
}

/// `e`'s sums added to `into`'s.
function merge(into: Omit<SqlMeterEntry, "fp" | "text">, e: Omit<SqlMeterEntry, "fp" | "text">): void {
  into.calls += e.calls;
  into.steps += e.steps;
  into.stepsMax = Math.max(into.stepsMax, e.stepsMax);
  into.fullscan += e.fullscan;
  into.sorts += e.sorts;
  into.autoindex += e.autoindex;
  into.misses += e.misses;
  into.us += e.us;
  into.usMax = Math.max(into.usMax, e.usMax);
  into.preempted += e.preempted;
  e.hist.forEach((n, b) => (into.hist[b]! += n));
}

/// The statements of a host summed by fingerprint since they were last taken, and the last ones run.
export class SqlMeter {
  #entries = new Map<string, SqlMeterEntry>();
  #other = emptyEntry();
  /// The last RECENT_MOST statements, a ring (`#next` the slot written next): when each ended, its fingerprint, text,
  /// steps and µs.
  readonly #at = new Float64Array(RECENT_MOST).fill(-Infinity);
  readonly #fp: string[] = new Array<string>(RECENT_MOST).fill("");
  readonly #text: string[] = new Array<string>(RECENT_MOST).fill("");
  readonly #steps = new Float64Array(RECENT_MOST);
  readonly #us = new Float64Array(RECENT_MOST);
  #next = 0;
  #seen = 0;

  add(print: Print, cost: SqlCost, preempted: boolean, endedMs: number): void {
    let e = this.#entries.get(print.fp);
    if (e === undefined) {
      // (a table full where nobody takes it, `turn` alone asked: spilled into `other`, so a new fingerprint always
      // has its entry; the last statements keep their own fingerprints and texts)
      if (this.#entries.size >= ENTRIES_MOST) {
        for (const kept of this.#entries.values()) merge(this.#other, kept);
        this.#entries = new Map();
      }
      e = { fp: print.fp, text: print.text, ...emptyEntry() };
      this.#entries.set(print.fp, e);
    }
    add(e, cost, preempted);
    const k = this.#next;
    this.#at[k] = endedMs;
    this.#fp[k] = print.fp;
    this.#text[k] = print.text;
    this.#steps[k] = cost.steps;
    this.#us[k] = cost.us;
    this.#next = (k + 1) % RECENT_MOST;
    this.#seen++;
    this.totalCalls++;
    this.totalUs += cost.us;
  }

  /// Every statement counted so far and its µs, only ever growing (`sql.total`): a turn's are what they grew by.
  totalCalls = 0;
  totalUs = 0;

  table(take: boolean): SqlMeterTable {
    const entries = [...this.#entries.values()].map((e) => ({ ...e, hist: e.hist.slice() }));
    entries.sort((a, b) => b.steps - a.steps || (a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0));
    const out = { entries, other: { ...this.#other, hist: this.#other.hist.slice() } };
    if (take) {
      // (the table and the last statements begun again: ENTRIES_MOST fingerprints bound a take, not the host's life;
      // a statement holds its print alone, never an entry, so nothing names one let go of)
      this.#entries = new Map();
      this.#other = emptyEntry();
      this.#at.fill(-Infinity);
      this.#next = 0;
      this.#seen = 0;
    }
    return out;
  }

  /// The `most` fingerprints of the longest total time (`us`) among the statements that ended at or after `sinceMs`,
  /// each with its calls, steps and µs summed (a thousand quick reads of one statement show as one).
  turn(sinceMs: number, most = 3): SqlTurnTop {
    const by = new Map<string, { fp: string; text: string; calls: number; steps: number; us: number }>();
    let seen = 0;
    for (let k = 0; k < RECENT_MOST; k++) {
      if (!(this.#at[k]! >= sinceMs)) continue;
      seen++;
      const fp = this.#fp[k]!;
      let e = by.get(fp);
      if (e === undefined) by.set(fp, (e = { fp, text: this.#text[k]!, calls: 0, steps: 0, us: 0 }));
      e.calls++;
      e.steps += this.#steps[k]!;
      e.us += this.#us[k]!;
    }
    const lost = this.#seen > RECENT_MOST && seen === RECENT_MOST;
    const list = [...by.values()].sort((a, b) => b.us - a.us || b.steps - a.steps || (a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0));
    return { top: list.slice(0, most), lost };
  }
}
