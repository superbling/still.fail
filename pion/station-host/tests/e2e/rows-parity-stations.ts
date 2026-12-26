// The stations of rows-parity.test.ts and rows-parity-handover.test.ts: a judge (the last release on Node, the
// harness's "old") and a subject (either engine) beside it on cross-engine-harness.ts's Twins, each event given to
// both, the judge first; what each did compared (rows-parity-compare.ts) and held to one form of rows-parity-baseline.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { FakeSlack, bot } from "../../../../station/test/slack-fake.ts";
import { Station, Twins, alive, mcp, oldRelease, script, settled, until, type Engine, type Made } from "./cross-engine-harness.ts";
import { Ids, Namer, asJudgeTold, checkDerived, checkKept, compare, compareCalls, comparePrompts, compareReads, counted, dump, normalize, laterNotes, promptsIn, tableOf, withoutLaterNotes, type Derived, type Diff, type Kept, type Run } from "./rows-parity-compare.ts";

const KEPT = new URL("./rows-parity-baseline.json", import.meta.url);
export const KEPT_NAME = "pion/station-host/tests/e2e/rows-parity-baseline.json";

/// A station's config.json with a second Claude Code account (`cc2`) and, `slack`, a Slack connect (`sl`) of its own
/// fake Slack.
function configured(s: Station, slack: boolean) {
  const path = join(s.data, "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  cfg.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2" });
  mkdirSync(join(s.data, "homes", "cc2"), { recursive: true });
  writeFileSync(join(s.data, "homes", "cc2", ".credentials.json"), "{}");
  if (slack) cfg.connects = [{ id: "sl", kind: "slack", enabled: true, mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, slack: { appToken: "xapp-1-test", botToken: "xoxb-test", team: { id: "T1", name: "Acme" }, botName: "bot" } }];
  writeFileSync(path, JSON.stringify(cfg));
}

/// The prompts session `key`'s agent was given on a station, in order: the text of each user message the fake Claude
/// Code took (`$FAKE_OUT/<runtime session>-<n>-prompt.json`), every runtime session the session ran in.
export function promptsOf(s: Station, key: string): string[] {
  const db = s.db();
  let ids: string[];
  try {
    const rows = db.prepare("SELECT runtime_session_id AS id FROM sessions WHERE key = ?1 UNION SELECT id FROM runtime_sessions WHERE session_key = ?1").all(key) as { id: string | null }[];
    ids = rows.map((r) => r.id).filter((id): id is string => typeof id === "string" && id !== "");
  } finally {
    db.close();
  }
  return promptsIn(s.out, ids);
}

/// The key of a session `connect` made last on a station.
export function lastOf(s: Station, connect: string): string | null {
  const db = s.db();
  try {
    return (db.prepare("SELECT key FROM sessions WHERE connect = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(connect) as { key: string } | undefined)?.key ?? null;
  } finally {
    db.close();
  }
}

/// The ids of a session's turns so far: what a turn after them is told apart from.
export function turnsOf(s: Station, key: string): Set<string> {
  const db = s.db();
  try {
    return new Set((db.prepare("SELECT id FROM turns WHERE session_key = ?").all(key) as { id: string }[]).map((r) => r.id));
  } finally {
    db.close();
  }
}

/// Whether session `key` has no open turn and `sessions.running === 0`.
export function turnClosed(s: Station, key: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = s.db();
    const open = (db.prepare("SELECT count(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL").get(key) as { n: number }).n;
    const session = db.prepare("SELECT running FROM sessions WHERE key = ?").get(key) as { running: number } | undefined;
    return session !== undefined && open === 0 && session.running === 0;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/// Whether `config.json` enables automatic chat titling (`askToName` defaults to `true` when absent).
function askToNameEnabled(dataDir: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as { askToName?: unknown } | null;
    return cfg?.askToName !== false;
  } catch {
    return true;
  }
}

/// Whether a turn of the session not among `before` (none of its own turns, for `before` empty: any) has ended with a
/// state, the session has settled with `running === 0`, and any automatic `title` turn that both engines start after a
/// non-waiting turn on an untitled visible thread has finished too (Node starts it after 4 async RPCs; Pion calls
/// `name_untitled_after` after committing Turn 1's end and clearing `running`).
export function endedAfter(s: Station, key: string, before: Set<string>): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = s.db();
    const rows = db.prepare("SELECT id, declared, ended_at FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC").all(key) as { id: string; declared: string | null; ended_at: number | null }[];
    if (!rows.some((r) => !before.has(r.id) && r.declared !== null && r.ended_at !== null)) return false;
    const last = rows[0];
    if (last === undefined || last.ended_at === null || last.declared === null) return false;
    if (rows.some((r) => r.ended_at === null)) return false;
    const session = db.prepare("SELECT running FROM sessions WHERE key = ?").get(key) as { running: number } | undefined;
    if (session === undefined || session.running !== 0) return false;
    if (last.declared !== "waiting" && askToNameEnabled(s.data)) {
      const thread = db.prepare(
        "SELECT t.id, t.title, t.auto_title, t.hidden_at FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? ORDER BY ts.joined_at DESC, ts.rowid DESC LIMIT 1",
      ).get(key) as { id: number; title: string | null; auto_title: string | null; hidden_at: number | null } | undefined;
      if (thread !== undefined && thread.hidden_at === null) {
        const hasPerson = db.prepare("SELECT 1 FROM entries WHERE thread = ? AND author_kind IN ('person', 'user') LIMIT 1").get(thread.id) !== undefined;
        const titled = (thread.title !== null && thread.title.trim() !== "") || thread.auto_title !== null;
        if (hasPerson && !titled) return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/// Whether a chat's thread has, past its entry `after`, a station notice of one of `codes` (entries.notice's key).
export function noticedAfter(s: Station, made: Made, after: number, codes: string[]): boolean {
  const db = s.db();
  try {
    const rows = db.prepare("SELECT notice FROM entries WHERE thread = ? AND n > ? AND notice IS NOT NULL").all(made.thread, after) as { notice: string }[];
    return rows.some((r) => codes.some((c) => r.notice.includes(`"${c}"`)));
  } finally {
    db.close();
  }
}

/// Whether a person's `text` said in a chat's thread past its entry `after` was marked given to the chat's session.
export function givenAfter(s: Station, made: Made, after: number, text: string): boolean {
  const db = s.db();
  try {
    return db.prepare("SELECT 1 FROM entries e JOIN deliveries d ON d.thread = e.thread AND d.n = e.n WHERE e.thread = ? AND e.n > ? AND e.text = ? AND d.session = ? AND d.delivered_at IS NOT NULL").get(made.thread, after, text, made.key) !== undefined;
  } finally {
    db.close();
  }
}

/// The thread a session first joined.
export function threadOf(s: Station, key: string): number {
  const db = s.db();
  try {
    return Number((db.prepare("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY joined_at LIMIT 1").get(key) as { thread: number }).thread);
  } finally {
    db.close();
  }
}

/// The newest entry's seq of a chat's thread.
export function lastEntry(s: Station, made: Made): number {
  const db = s.db();
  try {
    return Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = ?").get(made.thread) as { n: number }).n);
  } finally {
    db.close();
  }
}

/// What a thread's -compact is done by: the station's notice that it compacted, or that it could not.
export const COMPACTED = ["station.notice.compacted", "station.context.cannotCompact", "station.context.tooShort", "station.context.empty", "station.context.busy"];

/// The seq of the last card the agent posted in a chat.
export function cardOf(s: Station, made: Made): number {
  const db = s.db();
  try {
    return Number((db.prepare("SELECT n FROM entries WHERE thread = ? AND card IS NOT NULL ORDER BY n DESC LIMIT 1").get(made.thread) as { n: number }).n);
  } finally {
    db.close();
  }
}

/// The tables code of either station makes (a `CREATE TABLE` of each: the judge's in its release, this host's in its
/// sources), read once.
let tables: Set<string> | undefined;
const made = (name: string): boolean => (tables ??= new Set([
  readFileSync(join(oldRelease, "station", "main.js"), "utf8"),
  execFileSync("git", ["grep", "-hE", "CREATE TABLE", "--", "pion/station", "pion/station-main", "pion/station-host"],
    { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), encoding: "utf8", maxBuffer: 1 << 26 }),
].flatMap((code) => [...code.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"?([A-Za-z0-9_]+)/g)].map((m) => m[1]!)))).has(name);

/// The last note on how agents work the release on Node (0.1.17960) has, and those this host has since.
const NOTES = laterNotes(readFileSync(new URL("../../../station-main/packages/station_drivers/src/migrations.pion", import.meta.url), "utf8"), 226);

const cell = (s: string) => (s.length > 160 ? s.slice(0, 157) + "…" : s).replaceAll("|", "\\|").replaceAll("\n", " ");

/// The judge and the subject, what each event did on each, and how they compare.
export class Pair {
  readonly twins = new Twins();
  judge!: Station;
  subject!: Station;
  /// Each station's fake Slack, where it has a Slack connect.
  readonly slacks = new Map<Station, FakeSlack>();
  /// Each station's time as each event began on it: what its times are said by.
  readonly marks = new Map<Station, [string, number][]>();
  /// Each station's ordered credential `iat` claims issued by the harness (`<cred_iat#1>`, ...).
  private readonly credBase = new Map<Station, number>();
  private readonly credIats = new Map<Station, number[]>();
  /// The test's chats on each station: a name for each, its session's key there.
  readonly roles = new Map<Station, Map<string, string>>();
  /// The subject's sessions begun on the release on Node: how many prompts each had when first handed over.
  private readonly begunOld = new Map<string, number | null>();
  /// Each difference, by the event after which it came first (for the report: what is held is what differs at the end).
  private readonly seen: { event: string; diff: Diff }[] = [];
  private readonly keys = new Set<string>();
  final: Diff[] = [];
  /// Each station's engine now (a hand-over changes it).
  readonly engine = new Map<Station, Engine>();
  /// Each station's database as the events left it, copied before a read-back hands it to Node (`end`).
  private readonly snapshots = new Map<Station, string>();
  /// What the same reader (Node's: the stillfail-pion reader behind its member door) gives the app of each station's
  /// database once the events are done: its list of chats and each of the test's chats' page (`end`).
  readonly reads = new Map<Station, Record<string, unknown>>();
  /// How many calls each station had made of its Slack as its database was copied: what a read-back's hand-over calls
  /// after it is the hand-over's, not the events'.
  private readonly slackCut = new Map<Station, number>();

  /// Which of rows-parity-baseline.json's forms this is held to.
  readonly form: string;
  /// Whether what the stations did is compared and written at all (false: a case only told, held to nothing).
  readonly compared: boolean;
  constructor(form: string, compared = true) {
    this.form = form;
    this.compared = compared;
  }

  /// Both stations launched (the judge on Node, the subject on `subject`), each with Slack where `slack` says.
  async start(subject: Engine, slack: boolean) {
    this.told(`start (subject ${subject}): begins`);
    await this.twins.start([]);
    // (what the fake agent does with a prompt naming no script of its own: as the harness's, but a compaction's (the
    // runtime's own /compact, as a thread's -compact or the app's compact sends it) posts nothing and says no state, as
    // a real agent's compaction does not)
    writeFileSync(join(this.twins.scripts, "nudge.sh"), `if /usr/bin/grep -q '"/compact' "$FAKE_OUT/$SID-$N-prompt.json"; then exit 0; fi\n` + script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Twin chat", kind: "all_done", done: "named the chat" })]]));
    const prepared: { kind: Engine; s: Station; extraEnv: Record<string, string> }[] = [];
    for (const kind of ["old", subject] as const) {
      const s = await this.twins.station(kind, { later: true, name: kind === "old" ? "node" : kind });
      configured(s, slack);
      this.mark(s, "start");
      const extraEnv: Record<string, string> = {};
      if (slack) {
        const fake = await FakeSlack.start();
        bot(fake);
        this.slacks.set(s, fake);
        extraEnv.STILLFAIL_SLACK_API = fake.base;
      }
      this.twins.stations.push(s);
      this.engine.set(s, kind);
      prepared.push({ kind, s, extraEnv });
    }
    await Promise.all(prepared.map(async ({ kind, s, extraEnv }) => {
      await this.twins.launch(s, extraEnv, this.nextCredIat(s));
      if (slack) {
        const fake = this.slacks.get(s)!;
        await fake.until(`${kind}: Socket Mode open`, () => fake.sockets.length > 0);
        fake.send({ type: "hello" });
      }
    }));
    [this.judge, this.subject] = this.twins.stations as [Station, Station];
    this.after("start");
    this.told("start: ended");
  }

  mark(s: Station, event: string) {
    this.marks.set(s, [...(this.marks.get(s) ?? []), [event, Date.now()]]);
  }

  private nextCredIat(s: Station): number {
    // Keep per-station issued `iat` values strictly increasing and in the past so two connects in the same wall-clock
    // second still receive distinct ordinals and remain valid for `exp = now + 3600`.
    const base = this.credBase.get(s) ?? Math.floor(Date.now() / 1000) - 60;
    this.credBase.set(s, base);
    const list = this.credIats.get(s) ?? [];
    const iat = base + list.length;
    list.push(iat);
    this.credIats.set(s, list);
    return iat;
  }

  role(s: Station, name: string, key: string) {
    this.roles.set(s, (this.roles.get(s) ?? new Map()).set(name, key));
    if (s === this.subject && this.engine.get(s) === "old") this.begunOld.set(key, null);
  }

  /// A line said at once (stderr, past the test runner's buffering): where a run cut off by its job's limit stopped.
  told(what: string) {
    process.stderr.write(`[rows-parity ${this.form}] ${what}\n`);
  }

  /// `event` given to each station at once (judge index 0, subject index 1), its time marked on each, its beginning and end said.
  async each(event: string, f: (s: Station, i: number) => Promise<void>) {
    await Promise.all(this.twins.stations.map(async (s, i) => {
      this.told(`${event} on ${i === 0 ? "the judge" : "the subject"} (${s.kind}): begins`);
      this.mark(s, event);
      await f(s, i);
      this.told(`${event} on ${i === 0 ? "the judge" : "the subject"} (${s.kind}): ended`);
    }));
    this.after(event);
  }

  /// A chat made in the app on each station (`profile`, or the engine's pick), known as `name`.
  async chat(name: string, profile?: string): Promise<Made[]> {
    const made: Made[] = [];
    await this.each(name, async (s, i) => {
      const said = await s.ask("POST", "/sessions", { runtime: "claude", ...(profile ? { profile } : {}) });
      assert.equal(said.status, 200, `${s.kind}: ${said.text}`);
      made[i] = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
      this.role(s, name, said.json.key);
    });
    return made;
  }

  /// A person's message `text` in each station's chat of `made`, and the turn it starts ended with a state.
  async say(event: string, made: Made[], text: string) {
    await this.each(event, async (s, i) => {
      const before = turnsOf(s, made[i]!.key);
      const sent = await s.ask("POST", `/threads/${made[i]!.thread}/messages`, { text });
      assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
      await until(`${s.kind}: the turn of "${text}" ended with its state`, () => endedAfter(s, made[i]!.key, before), s.tail, 60_000, s.exited);
    });
  }

  /// A thread's command (`-compact`, `-clear`, `-stop`) said in station `s`'s chat of `made`, and what it is done by
  /// waited for: the station's notice of it (one of `codes`), or, where the station took it as words, its prompt given
  /// and the turn it began ended. `meanwhile`: what to do once it is sent (let a held agent go).
  async command(s: Station, made: Made, word: string, codes: string[], meanwhile?: () => void) {
    const after = lastEntry(s, made);
    const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: word });
    assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}`);
    if (meanwhile) {
      // (once the station took it: marked given to the session, which it is as the command is done or handed on)
      await until(`${s.kind}: ${word} taken`, () => givenAfter(s, made, after, word), s.tail, 60_000, s.exited);
      meanwhile();
    }
    const said = () => promptsOf(s, made.key).some((p) => p.includes(`\n${word}\n`));
    await until(`${s.kind}: ${word} done`, () => (noticedAfter(s, made, after, codes) || (said() && settled(s, made.key))) && turnClosed(s, made.key), s.tail, 60_000, s.exited);
  }

  /// Station `s` handed over by its launcher to `to` (SIGUSR2), as an update does: the next process taken over, the one
  /// before gone, the mesh and its Slack open again.
  async handOver(s: Station, to: Engine) {
    const before = s.takenOver().at(-1)!;
    const seen = s.takenOver().length;
    const seenMesh = s.meshPorts().length;
    const seenServing = s.memberDoorServing();
    const slack = this.slacks.get(s);
    const sockets = slack?.sockets.length ?? 0;
    this.told(`hand-over of ${s === this.judge ? "the judge" : "the subject"} to ${to}: begins`);
    if (s === this.subject) for (const [key, given] of this.begunOld) this.begunOld.set(key, given ?? promptsOf(s, key).length);
    Twins.layOut(s.app, to);
    s.child.kill("SIGUSR2");
    await until(`${s.kind} → ${to}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
    await until(`${s.kind} → ${to}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
    await until(`${s.kind} → ${to}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
    if (to === "pion") await until(`${s.kind} → ${to}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
    await this.twins.connect(s, "owner", "w1", undefined, this.nextCredIat(s));
    if (slack) {
      await slack.until(`${s.kind} → ${to}: Socket Mode open again`, () => slack.sockets.length > sockets);
      slack.send({ type: "hello" });
    }
    this.engine.set(s, to);
    this.told(`hand-over of ${s === this.judge ? "the judge" : "the subject"} to ${to}: ended`);
  }

  /// What each station did, compared now, the judge's the judge: its database, then the calls it made of its Slack,
  /// then what each of the test's chats gave its agent. One namer a station for all three, so an id a call or a prompt
  /// carries is named as its row is.
  diffs(): Diff[] {
    const [node, pion] = [this.judge, this.subject];
    // (the addresses the test gave a station: its control plane, its Slack, each mesh it listened on; any other said as
    // it is)
    const addrs = (s: Station): [string, string][] => [
      [this.twins.plane.origin.replace(/^http:\/\//, ""), "<plane>"],
      ...(this.slacks.has(s) ? [[new URL(this.slacks.get(s)!.base).host, "<slack>"] as [string, string]] : []),
      ...s.meshPorts().map((p): [string, string] => [`127.0.0.1:${p}`, "<mesh>"]),
    ];
    const run = (s: Station): Run => ({ dirs: [[s.data, "<data>"], [s.app, "<app>"], [s.out, "<out>"], [s.bin, "<bin>"]], addrs: addrs(s), marks: this.marks.get(s)!, credIats: this.credIats.get(s) });
    const namers = { node: new Namer(run(node)), pion: new Namer(run(pion)) };
    const db = (s: Station) => this.snapshots.get(s) ?? join(s.data, "stillfail.db");
    const subjectRows = dump(db(pion));
    // (those given nothing since the hand-over: the later notes are told with the next thing said)
    const waiting = new Set([...this.begunOld].filter(([key, given]) => given === null || promptsOf(pion, key).length === given).map(([key]) => key));
    const dumps = { node: normalize(dump(db(node)), run(node), namers.node), pion: normalize(asJudgeTold(subjectRows, NOTES, waiting), run(pion), namers.pion) };
    // (each station's chats of the test by their session keys as normalized: a row of one is said with its name)
    const chats = (s: Station, namer: Namer) => new Map([...(this.roles.get(s) ?? new Map<string, string>())].map(([role, key]) => [namer.text(key, "sessions.key"), role]));
    // (one map of ids for the database, the calls, the prompts and the reads: an id is one id wherever it comes)
    const ids = new Ids();
    const out = compare(dumps.node, dumps.pion, { ids, chats: { node: chats(node, namers.node), pion: chats(pion, namers.pion) } });
    const calls = (s: Station) => this.slacks.get(s)!.seen.slice(0, this.slackCut.get(s));
    if (this.slacks.size > 0) out.push(...compareCalls("slack", calls(node), calls(pion), namers, ids));
    for (const role of this.roles.get(node)?.keys() ?? []) {
      const key = this.roles.get(pion)?.get(role) ?? "";
      const workspace = subjectRows.sessions?.rows.find((r) => r.key === key)?.workspace;
      const later = withoutLaterNotes(role, promptsOf(pion, key), NOTES, `${String(workspace)}/.stillfail-instructions.md`, this.begunOld.has(key) && !waiting.has(key));
      out.push(...later.diffs, ...comparePrompts(role, promptsOf(node, this.roles.get(node)!.get(role)!), later.prompts, namers, ids));
    }
    if (this.reads.size === 2) out.push(...compareReads(this.reads.get(node)!, this.reads.get(pion)!, namers, ids));
    return out;
  }

  /// What the app is given of each station's database, read by one reader: each database copied as the events left it
  /// (compared as it was), each station not on Node handed to it, and of each its list of chats, and each of the test's
  /// chats' page (`GET /threads/:id`), entries and session (`GET /sessions/:key`) asked as the app asks them.
  private async readBack() {
    for (const s of this.twins.stations) {
      // (beside the station's own outputs: a directory of its own, whatever else runs at once)
      const path = join(s.out, "stillfail-snapshot.db");
      const db = s.db();
      try {
        db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
      } finally {
        db.close();
      }
      this.snapshots.set(s, path);
      const slack = this.slacks.get(s);
      if (slack) this.slackCut.set(s, slack.seen.length);
    }
    const handed = this.twins.stations.filter((s) => this.engine.get(s) !== "old");
    await Promise.all(handed.map((s) => this.handOver(s, "old")));
    // (a Node taking over knows none of the Slack people the station before learned, as Pion keeps no names-book:
    // its first read gives a person as the Slack id alone and looks them up in the background (surface.ts
    // `knownPerson`), so the chats are read again until each person is named; the first read is the baseline's
    // `known`, never held, as when the lookup lands is a race)
    const bare = (p: unknown) => /^U[A-Z0-9]+$/.test(String((p as { name?: unknown } | null | undefined)?.name ?? ""));
    await Promise.all(handed.map(async (s) => {
      if (!this.slacks.has(s)) return;
      await until(`${s.kind}: the Slack people named on Node after the hand-over`, async () => {
        const said = await s.ask("GET", "/chats");
        if (said.status !== 200) return false;
        const j = said.json as unknown;
        const chats = (Array.isArray(j) ? j : ((j as { chats?: unknown[] } | null)?.chats ?? [])) as { creator?: unknown; people?: unknown[] }[];
        return chats.every((c) => !bare(c.creator) && (c.people ?? []).every((p) => !bare(p)));
      }, s.tail, 30_000, s.exited);
    }));
    await Promise.all(this.twins.stations.map(async (s) => {
      const got: Record<string, unknown> = {};
      const ask = async (name: string, path: string) => {
        const said = await s.ask("GET", path);
        got[name] = said.status === 200 ? said.json : { status: said.status };
      };
      await ask("chats", "/chats");
      for (const [role, key] of this.roles.get(s) ?? new Map<string, string>()) {
        const db = s.db();
        let thread: number | undefined;
        try {
          thread = (db.prepare("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY joined_at LIMIT 1").get(key) as { thread: number } | undefined)?.thread;
        } finally {
          db.close();
        }
        await ask(`session ${role}`, `/sessions/${encodeURIComponent(key)}`);
        if (thread === undefined) continue;
        await ask(`thread ${role}`, `/threads/${thread}`);
        await ask(`entries ${role}`, `/threads/${thread}/entries`);
      }
      this.reads.set(s, got);
    }));
  }

  /// Each station's Slack done with what the last turn of each Slack chat says: where the thread stands is put under its
  /// newest message of the agent's by an edit (chat.update with a context block), which both engines send after the turn
  /// has ended and never wait on (Node surface.ts `standsAt`), so
  /// its edit is waited for by the edit itself before the stations stop: what is compared is never cut before it.
  private async slackSettled() {
    await Promise.all([...this.slacks].map(async ([s, slack]) => {
      const key = this.roles.get(s)?.get("slack");
      if (key === undefined) return;
      const db = s.db();
      let ts: string | undefined;
      try {
        ts = (db.prepare("SELECT e.ts FROM thread_sessions m JOIN entries e ON e.thread = m.thread WHERE m.session = ? AND e.author_kind = 'agent' AND e.ts IS NOT NULL ORDER BY e.n DESC LIMIT 1").get(key) as { ts: string } | undefined)?.ts;
      } finally {
        db.close();
      }
      if (ts === undefined) return;
      await slack.until(`${s.kind}: where the Slack thread stands said under its newest post (${ts})`, () => slack.calls("chat.update").some((c) => c.params.ts === ts && /"type":"context"/.test(c.params.blocks ?? "")));
    }));
  }

  /// What differs after `event` that did not before, said as that event's.
  after(event: string) {
    for (const d of this.diffs()) {
      if (this.keys.has(d.key)) continue;
      this.keys.add(d.key);
      this.seen.push({ event, diff: d });
    }
  }

  /// Both stopped, what differs then compared: called once the events are done.
  async end(readBack = false) {
    this.told("stop and compare: begins");
    await this.slackSettled();
    if (readBack) await this.readBack();
    await this.twins.stop();
    this.final = this.diffs();
    for (const d of this.final) if (!this.keys.has(d.key)) { this.keys.add(d.key); this.seen.push({ event: "stop", diff: d }); }
    this.told("stop and compare: ended");
  }

  /// Everything stopped, and with ROWS_PARITY_OUT a report of what differs written to `<out>/<form>/`: called in a
  /// finally.
  async close() {
    await this.twins.stop();
    for (const slack of this.slacks.values()) await slack.close().catch(() => undefined);
    const dir = process.env.ROWS_PARITY_OUT;
    if (!dir || this.judge === undefined || !this.compared) return;
    const out = join(dir, this.form);
    mkdirSync(out, { recursive: true });
    const { derived, kept } = this.kept();
    const first = new Map(this.seen.map(({ event, diff }) => [diff.key, event]));
    const held = new Set(this.final.map((d) => d.key));
    const passing = this.seen.filter(({ diff }) => !held.has(diff.key)).map(({ event, diff }) => `${event} ${diff.key}`);
    const { explained, unexplained, unlisted, absent } = checkDerived(this.final, made, derived, kept, KEPT_NAME);
    writeFileSync(join(out, "diffs.json"), JSON.stringify({ final: this.final.map((d) => ({ ...d, first: first.get(d.key) })), passing, derived: { explained, unexplained, unlisted, absent } }, null, 1));
    const md = [
      `| first after | where | ${this.judge.kind} (judge) | ${this.subject.kind} |`, "|---|---|---|---|", ...this.final.map((d) => `| ${first.get(d.key)} | \`${d.key}\` | ${cell(d.node)} | ${cell(d.pion)} |`), "",
      "Differing after an event, not once both stopped:", ...passing.map((p) => `- ${p}`), "",
      `In tables a background step fills, following from a difference held (${explained.length}):`, ...explained.map(([k, root]) => `- \`${k}\` from \`${root}\``), "",
      `In tables a background step fills, following from none (${unexplained.length}; not in the kept list's record: ${unlisted.length}):`, ...unexplained.map((k) => `- \`${k}\`${unlisted.includes(k) ? " (new)" : ""}`), "",
      `Listed as following from none, not found this run (${absent.length}):`, ...absent.map((k) => `- \`${k}\``),
    ];
    writeFileSync(join(out, "diffs.md"), md.join("\n") + "\n");
    // (what each station said to its Slack and gave its agents, as they were: to read a difference by)
    for (const [s, who] of [[this.judge, "judge"], [this.subject, "subject"]] as const) {
      const slack = this.slacks.get(s);
      if (slack) writeFileSync(join(out, `slack-${who}.json`), JSON.stringify(slack.seen.map(({ method, params }) => ({ method, params })), null, 1));
      const chats = this.roles.get(s) ?? new Map<string, string>();
      writeFileSync(join(out, `prompts-${who}.json`), JSON.stringify(Object.fromEntries([...chats].map(([name, key]) => [name, promptsOf(s, key)])), null, 1));
      // (each event's start on the station and the test's chats' turns as kept, raw: to read a time by)
      writeFileSync(join(out, `marks-${who}.json`), JSON.stringify(this.marks.get(s) ?? [], null, 1));
      const db = new DatabaseSync(this.snapshots.get(s) ?? join(s.data, "stillfail.db"), { readOnly: true });
      try {
        const turns = Object.fromEntries([...chats].map(([name, key]) => [name, db.prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY started_at, rowid").all(key)]));
        writeFileSync(join(out, `turns-${who}.json`), JSON.stringify(turns, (_, v) => (typeof v === "bigint" ? Number(v) : v), 1));
      } finally {
        db.close();
      }
    }
  }

  private kept(): { derived: Derived; kept: Kept } {
    const file = JSON.parse(readFileSync(KEPT, "utf8")) as { derived: Derived; forms: Record<string, Kept> };
    const kept = file.forms[this.form];
    assert.ok(kept !== undefined, `${KEPT_NAME} has no form ${JSON.stringify(this.form)}`);
    return { derived: file.derived, kept };
  }

  /// Each station's compaction turns (kind `compact`, where an engine keeps one) begun no earlier than any turn of their
  /// session before them: the latest turn is the one begun last (`started_at DESC`), so one begun at an older time would
  /// leave the session's state another turn's.
  compactionsInOrder() {
    for (const s of this.twins.stations) {
      const db = new DatabaseSync(this.snapshots.get(s) ?? join(s.data, "stillfail.db"), { readOnly: true });
      try {
        const late = db.prepare("SELECT c.session_key, c.started_at, MAX(t.started_at) AS before FROM turns c JOIN turns t ON t.session_key = c.session_key AND t.rowid < c.rowid WHERE c.kind = 'compact' GROUP BY c.id HAVING c.started_at < MAX(t.started_at)").all();
        assert.deepEqual(late, [], `${s.kind}: a compaction's turn begun before a turn of its session before it`);
      } finally {
        db.close();
      }
    }
  }

  /// What differs at the end held to this form's kept list: a difference of a table no background step fills, a call
  /// made of a platform or a prompt not listed, or one listed and gone, fails the test, as does a derived table no code
  /// makes; what differs in the derived tables is said (logged), never held (checkDerived).
  hold() {
    const { derived, kept } = this.kept();
    // (what the app is given of a session's spend is read of the usage counter's tables: derived, said and not held)
    const spend = (k: string) => /^read [^ ]+ [^ ]+ (session\.)?usage\./.test(k);
    const keys = [...new Set(this.final.map((d) => d.key))];
    const spent = keys.filter(spend);
    if (spent.length > 0) console.log(`${this.form}: read of the usage counter's, said and not held: ${spent.join(", ")}`);
    const held = keys.filter((k) => derived[tableOf(k)] === undefined && !spend(k));
    const times = counted(this.final.filter((d) => held.includes(d.key)));
    const checked = checkDerived(this.final, made, derived, kept, KEPT_NAME);
    if (checked.unlisted.length > 0) console.log(`${this.form}: in derived tables, following from no difference held, not in the record: ${checked.unlisted.join(", ")}`);
    if (checked.absent.length > 0) console.log(`${this.form}: in the derived record, not found this run: ${checked.absent.join(", ")}`);
    const deferred = kept.visibleDeferred ?? {};
    const found = new Set(held);
    this.told(`held: ${held.length} differences, of which visible and deferred ${Object.keys(deferred).filter((k) => found.has(k)).length}`);
    const errors = [...checkKept(times, { ...kept.differences, ...deferred }, `${KEPT_NAME} (${this.form})`), ...checked.errors];
    assert.deepEqual(errors, [], errors.join("\n"));
  }
}
