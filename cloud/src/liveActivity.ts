// ActivityKit tokens are private to one sign-in session. The registration contains only
// opaque routes, salted-by-workspace digests, phase codes and clocks. Never store a notice.
import type { DirectoryDb } from "./directory/db";

const phases = ["approval", "reply", "attention", "running", "failed", "done", "unavailable"] as const;
type Phase = typeof phases[number];
interface LiveRow {
  id: string;
  number: number;
  phase: Phase;
  since: number;
}
interface AgentState {
  phase: Phase;
  at: number;
  order?: number;
}
interface Selection extends LiveRow {
  tag: string;
  agents?: Record<string, AgentState>;
  at: number;
  order?: number;
}
export interface LiveRegistration {
  group: string;
  token: string;
  app: string;
  sandbox: boolean;
  workspace: string;
  revision: number;
  expires: number;
  rows: Selection[];
}
export interface LiveChange {
  to: string[];
  tag: string;
  phase: Phase;
  at: number;
  order?: number;
}
export interface LivePush {
  sub?: string;
  sid?: string;
  group?: string;
  token: string;
  app: string;
  sandbox: boolean;
  urgent: boolean;
  aps: {
    timestamp: number;
    event: "update" | "end";
    "content-state": { rows: LiveRow[]; version: number };
    "stale-date"?: number;
    "dismissal-date"?: number;
  };
}

const uuid = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(x);
const millis = (x: unknown, max: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max;
const orderVal = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const lifetime = 8 * 3600_000;
const isTerminal = (p: Phase): boolean => p === "done" || p === "failed";
const isRequest = (p: Phase): boolean => p === "approval" || p === "reply" || p === "attention";

function rowPhaseFromAgents(agents: Record<string, AgentState>): Phase {
  const active = Object.values(agents).map((agent) => agent.phase);
  for (const phase of ["approval", "reply", "attention", "running", "failed", "unavailable"] as const) {
    if (active.includes(phase)) return phase;
  }
  return "done";
}

export function liveRegistration(input: Record<string, unknown>, now: number): LiveRegistration | null {
  const { workspace, revision } = input;
  if (typeof workspace !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(workspace) ||
      !millis(revision, now + 60_000) || revision < now - lifetime) return null;
  const r = input.registration as Record<string, unknown> | undefined;
  if (!r || !uuid(r.group) || typeof r.app !== "string" || !r.app || r.app.length > 200 ||
      (r.sandbox !== undefined && typeof r.sandbox !== "boolean") ||
      typeof r.token !== "string" || !/^(?:[a-f0-9]{2}){32,256}$/i.test(r.token) ||
      !millis(r.expires, now + lifetime + 60_000) || r.expires <= now ||
      !Array.isArray(r.rows) || r.rows.length > 8) return null;
  const rows: Selection[] = [];
  const claimed = new Set<string>();
  for (const row of r.rows) {
    if (!row || !uuid(row.id) || !Number.isSafeInteger(row.number) || row.number < 1 || row.number > 99999 ||
        !phases.includes(row.phase) || !millis(row.since, now + 60_000) ||
        typeof row.tag !== "string" || !/^[a-f0-9]{64}$/.test(row.tag) ||
        rows.some((prev) => prev.id === row.id || prev.tag === row.tag || prev.number === row.number)) return null;
    const agents: Record<string, AgentState> = {};
    if (row.agents !== undefined) {
      if (!row.agents || typeof row.agents !== "object" || Array.isArray(row.agents) || Object.keys(row.agents).length > 32) return null;
      for (const [tag, phase] of Object.entries(row.agents)) {
        if (!/^[a-f0-9]{64}$/.test(tag) || !phases.includes(phase as Phase)) return null;
        agents[tag] = { phase: phase as Phase, at: revision };
      }
    }
    const sortedTags = Object.keys(agents).sort();
    // Optional compact parallel `turns` array aligned strictly with lexicographically sorted agent tags.
    if (row.turns !== undefined) {
      if (!Array.isArray(row.turns) || row.turns.length !== sortedTags.length) return null;
      for (let i = 0; i < sortedTags.length; i++) {
        const v = row.turns[i];
        if (v === null || v === undefined) continue;
        if (!orderVal(v)) return null;
        agents[sortedTags[i]!]!.order = v;
      }
    }
    let rowOrder: number | undefined;
    if (row.turn !== undefined && row.turn !== null) {
      if (!orderVal(row.turn)) return null;
      rowOrder = row.turn;
    }
    if ([row.tag, ...sortedTags].some((tag) => claimed.has(tag))) return null;
    for (const tag of [row.tag, ...sortedTags]) claimed.add(tag);
    rows.push({ id: row.id, number: row.number, phase: row.phase, since: row.since, tag: row.tag, at: revision,
      ...(rowOrder !== undefined ? { order: rowOrder } : {}),
      ...(sortedTags.length ? { agents } : {}) });
  }
  return { group: r.group, app: r.app, sandbox: r.sandbox === true, token: r.token.toLowerCase(), workspace,
    revision, expires: Math.min(r.expires, now + lifetime), rows };
}

// Chat IDs survive a handoff. Only globally unique chat keys may match the receiving Station;
// local session names must include the Station. The signed sender and each recipient must both
// be members of this workspace. The app still resolves and authorizes the route on every tap.
export async function activityTag(workspace: string, station: string, session: string): Promise<string> {
  const path = /^chat:c-[0-9a-f]{32}$/.test(session) ? workspace : workspace + "/" + station;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path + "/" + session));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface Snapshot extends LiveRegistration {
  timestamp: number;
  // Row numbers are never reused within a group. A completed chat cannot be resurrected by
  // a stale token rotation while another chat is still running.
  highWater: number;
  // Set when an `end` push has been emitted and awaits APNs delivery confirmation (`completeActivityEnd`).
  // Kept until APNs confirms `sent` (or `gone` via `dropActivity`) so transient APNs failures can retry.
  pendingEnd?: boolean;
}

function cloneAgent(agent: AgentState): AgentState {
  return agent.order !== undefined ? { phase: agent.phase, at: agent.at, order: agent.order } : { phase: agent.phase, at: agent.at };
}

function copyRowState(target: Selection, source: Selection): void {
  target.phase = source.phase;
  target.since = source.since;
  target.at = source.at;
  if (source.order !== undefined) target.order = source.order;
  else delete target.order;
  if (source.agents) {
    const next: Record<string, AgentState> = {};
    for (const [tag, agent] of Object.entries(source.agents)) next[tag] = cloneAgent(agent);
    target.agents = next;
  } else {
    delete target.agents;
  }
}

function write(db: DirectoryDb, sub: string, sid: string, state: Snapshot): void {
  // An empty selection is a tombstone without a credential. Late registrations cannot reopen it.
  const token = state.rows.length ? state.token : null;
  db.run(`INSERT OR REPLACE INTO activity_push (sub, sid, workspace, expires, token, snapshot)
          VALUES (?, ?, ?, ?, ?, ?)`, sub, sid, state.workspace, state.expires, token,
          JSON.stringify({ ...state, token: token ?? "" }));
}

export function dropActivity(db: DirectoryDb, token: string): void {
  const [saved] = db.rows("SELECT snapshot, sub, sid FROM activity_push WHERE token = ?", token);
  if (!saved) return;
  const state: Snapshot = JSON.parse(saved.snapshot as string);
  delete state.pendingEnd;
  write(db, saved.sub as string, saved.sid as string, { ...state, rows: [] });
}

export function completeActivityEnd(db: DirectoryDb, sub: string, sid: string, group: string, timestamp: number): void {
  const [saved] = db.rows("SELECT snapshot FROM activity_push WHERE sub = ? AND sid = ?", sub, sid);
  if (!saved) return;
  const state: Snapshot = JSON.parse(saved.snapshot as string);
  // Only tombstone if this exact group is still waiting for the same `end` push timestamp.
  // A newer turn reviving the group clears `pendingEnd` and advances `timestamp`.
  if (state.group !== group || !state.pendingEnd || state.timestamp !== timestamp) return;
  delete state.pendingEnd;
  write(db, sub, sid, { ...state, rows: [] });
}

// Merge an incoming phone agent reading against a stored Cloud agent state.
// Returns `true` if `oldAgent` should be kept, `false` if `incoming` wins.
function keepOldOnRegister(oldAgent: AgentState, incoming: AgentState, rotation: boolean, revision: number): boolean {
  if (oldAgent.order !== undefined && incoming.order !== undefined) {
    if (incoming.order < oldAgent.order) return true;
    if (incoming.order > oldAgent.order) return false;
    // Same monotonic session version: terminal > pending request > running; same phase keeps stored `at`.
    if (isTerminal(oldAgent.phase) && !isTerminal(incoming.phase)) return true;
    if (isTerminal(incoming.phase) && !isTerminal(oldAgent.phase)) return false;
    if (isRequest(oldAgent.phase) && incoming.phase === "running") return true;
    if (isRequest(incoming.phase) && oldAgent.phase === "running") return false;
    if (oldAgent.phase === incoming.phase) return true;
    return oldAgent.at > revision;
  }
  // Old iOS / Old Station / missing order: preserve newer Station pushes and legacy rotation/same-phase behavior.
  return oldAgent.at > revision || rotation || oldAgent.phase === incoming.phase;
}

// Decide whether a Station LiveChange should be applied to an agent/row state.
function shouldApplyChange(storedPhase: Phase, storedAt: number, storedOrder: number | undefined, change: LiveChange): boolean {
  if (storedOrder !== undefined && change.order !== undefined) {
    if (change.order < storedOrder) return false;
    if (change.order > storedOrder) return true;
    // Exact same version: terminal strictly outranks non-terminal, pending request outranks running.
    if (isTerminal(storedPhase) && !isTerminal(change.phase)) return false;
    if (isTerminal(change.phase) && !isTerminal(storedPhase)) return true;
    if (isRequest(storedPhase) && change.phase === "running") return false;
    if (isRequest(change.phase) && storedPhase === "running") return true;
    return change.at >= storedAt;
  }
  // Old Station / Old iOS fallback: exact legacy timestamp comparison.
  return change.at >= storedAt;
}

function emitActivityPush(db: DirectoryDb, sub: string, sid: string, state: Snapshot, now: number, urgent: boolean): LivePush {
  const ended = state.rows.every((r) => r.phase === "failed" || r.phase === "done");
  if (!ended) {
    state.rows = state.rows.filter((r) => r.phase !== "done");
    delete state.pendingEnd;
  } else {
    state.pendingEnd = true;
  }
  const rows = state.rows.map(({ id, number, phase, since }) => ({ id, number, phase, since }));
  const timestamp = Math.max(Math.floor(now / 1000), state.timestamp + 1);
  const aps: LivePush["aps"] = {
    timestamp,
    event: ended ? "end" : "update",
    "content-state": { rows, version: state.revision },
    ...(ended ? { "dismissal-date": Math.floor(now / 1000) + 60 } : { "stale-date": Math.floor(now / 1000) + 900 }),
  };
  state.timestamp = timestamp;
  write(db, sub, sid, state);
  return { sub, sid, group: state.group, app: state.app, token: state.token, sandbox: state.sandbox, urgent, aps };
}

export function saveActivity(db: DirectoryDb, sub: string, sid: string, reg: LiveRegistration, now: number = reg.revision): LivePush[] | null {
  const [saved] = db.rows("SELECT snapshot FROM activity_push WHERE sub = ? AND sid = ?", sub, sid);
  const old: Snapshot | undefined = saved && JSON.parse(saved.snapshot as string);
  if (old && (old.revision >= reg.revision || (old.group === reg.group && !old.rows.length))) return [];
  if (!reg.rows.length && old && old.group !== reg.group) return [];
  if (reg.rows.length && !db.rows("SELECT 1 FROM members WHERE workspace = ? AND sub = ?", reg.workspace, sub).length) return null;
  if (db.rows("SELECT 1 FROM activity_push WHERE token = ? AND (sub <> ? OR sid <> ?)", reg.token, sub, sid).length) return null;
  const same = old?.group === reg.group;
  let becameTerminalForPhone = false;
  if (same) {
    if (old.workspace !== reg.workspace || old.app !== reg.app) return null;
    // A token rotation must not overwrite a newer transition from the Station.
    reg.expires = Math.min(old.expires, reg.expires);
    reg.rows = reg.rows.filter((row) => {
      const previous = old.rows.find((r) => r.id === row.id && r.number === row.number);
      if (!previous) return row.number > old.highWater;
      if (previous.tag !== row.tag) return true; // a local key moved to a new Station
      const phonePhase = row.phase;
      const noteTerminal = () => {
        if (!isTerminal(phonePhase) && isTerminal(row.phase)) {
          row.since = Math.max(row.since, row.at);
          becameTerminalForPhone = true;
        }
      };
      const hasAgentOrders =
        row.agents !== undefined &&
        previous.agents !== undefined &&
        (Object.values(previous.agents).some((a) => a.order !== undefined) ||
          Object.values(row.agents).some((a) => a.order !== undefined));
      if (hasAgentOrders && row.agents && previous.agents) {
        const rotation = old.token !== reg.token && row.since === previous.since;
        let anyKeptOld = false;
        let anyAcceptedNewer = false;
        for (const [tag, agent] of Object.entries(row.agents)) {
          const oldAgent = previous.agents[tag];
          if (!oldAgent) continue;
          if (keepOldOnRegister(oldAgent, agent, rotation, reg.revision)) {
            row.agents[tag] = cloneAgent(oldAgent);
            anyKeptOld = true;
          } else {
            anyAcceptedNewer = true;
          }
        }
        row.phase = rowPhaseFromAgents(row.agents);
        row.at = anyAcceptedNewer ? Math.max(previous.at, reg.revision) : anyKeptOld ? previous.at : Math.max(previous.at, reg.revision);
        noteTerminal();
        return true;
      }
      if (!row.agents && !previous.agents && (previous.order !== undefined || row.order !== undefined)) {
        const rotation = old.token !== reg.token && row.since === previous.since;
        if (keepOldOnRegister({ phase: previous.phase, at: previous.at, order: previous.order }, { phase: row.phase, at: row.at, order: row.order }, rotation, reg.revision)) {
          copyRowState(row, previous);
        }
        noteTerminal();
        return true;
      }
      if (previous.at > reg.revision || (row.since > 0 && row.since < previous.since && previous.at > old.revision)) {
        copyRowState(row, previous);
      } else if (previous.phase === row.phase) {
        row.at = previous.at;
        // A token can rotate without a new reading. Some agents may have finished
        // without changing the row, so the phone never saw their completion.
        const rotation = old.token !== reg.token && row.since === previous.since;
        for (const [tag, agent] of Object.entries(row.agents ?? {})) {
          const oldAgent = previous.agents?.[tag];
          if (oldAgent && (rotation || oldAgent.phase === agent.phase)) row.agents![tag] = cloneAgent(oldAgent);
        }
      }
      noteTerminal();
      return true;
    });
  }
  const highWater = Math.max(same ? old.highWater : 0, ...reg.rows.map((r) => r.number));
  const allTerminal = reg.rows.length > 0 && reg.rows.every((r) => isTerminal(r.phase));
  const retryPendingEnd = Boolean(same && old.pendingEnd && allTerminal);
  const state: Snapshot = {
    ...reg,
    highWater,
    timestamp: same ? old.timestamp : 0,
    ...(retryPendingEnd ? { pendingEnd: true } : {}),
  };
  if ((becameTerminalForPhone || retryPendingEnd) && state.rows.length > 0) {
    return [emitActivityPush(db, sub, sid, state, now, true)];
  }
  write(db, sub, sid, state);
  return [];
}

// A Station sends turn events for individual agents. A chat finishes only when its last
// agent finishes. A pending decision stays ahead of concurrent work on another agent.
function aggregate(row: Selection, change: LiveChange): Phase {
  if (!row.agents) {
    // If an un-ordered Old Station advances the row, clear any stale order from a previous Station.
    if (change.order !== undefined) row.order = change.order;
    else delete row.order;
    return change.phase;
  }
  // If an un-ordered Old Station advances the agent, clear any stale order so a delayed notice
  // from before a move cannot match the old order against the Old Station's turn.
  row.agents[change.tag] = {
    phase: change.phase,
    at: change.at,
    ...(change.order !== undefined ? { order: change.order } : {}),
  };
  return rowPhaseFromAgents(row.agents);
}

// Apply one signed batch synchronously in the directory object. Concurrent Stations therefore
// can't lose each other's rows. One snapshot per changed device, with a strictly newer APNs clock.
export function activityPushes(db: DirectoryDb, station: string, workspace: string, changes: LiveChange[], now: number): LivePush[] {
  if (!changes.length || !db.memberships(station).includes(workspace)) return [];
  if (!db.rows("SELECT 1 FROM activity_push WHERE workspace = ? AND expires > ? AND token IS NOT NULL LIMIT 1", workspace, now).length) return [];
  db.lowerEmails();
  const byViewer = new Map<string, LiveChange[]>();
  for (const change of changes) {
    if (!millis(change.at, now + 60_000)) continue;
    for (const to of change.to) {
      const key = to.toLowerCase();
      const list = byViewer.get(key) ?? [];
      list.push(change);
      byViewer.set(key, list);
    }
  }
  const targets = db.rows(
    `SELECT a.sub, a.sid, a.snapshot, u.email_lower FROM activity_push a
     JOIN members m ON m.workspace = a.workspace AND m.sub = a.sub JOIN users u ON u.sub = a.sub
     WHERE a.workspace = ? AND a.expires > ? AND a.token IS NOT NULL
       AND u.email_lower IN (SELECT value FROM json_each(?)) LIMIT 200`,
    workspace, now, JSON.stringify([...byViewer.keys()]),
  );
  const pushes: LivePush[] = [];
  for (const t of targets) {
    const state: Snapshot = JSON.parse(t.snapshot as string);
    let changed = false, urgent = false, touched = false, matchedPendingEnd = false;
    const ordered = [...(byViewer.get(t.email_lower as string) ?? [])].sort((a, b) => {
      if (a.tag === b.tag && a.order !== undefined && b.order !== undefined && a.order !== b.order) {
        return a.order - b.order;
      }
      return a.at - b.at;
    });
    for (const change of ordered) {
      const row = state.rows.find((r) => r.tag === change.tag || r.agents?.[change.tag] !== undefined);
      // A failed chat can retry on another device while a sibling keeps the group alive.
      // While `pendingEnd` awaits APNs confirmation, keep matching rows eligible to revive or retry `end`.
      if (!row || (row.phase === "done" && !state.pendingEnd)) continue;
      if (state.pendingEnd) matchedPendingEnd = true;
      // Batches for different agents can arrive out of order. Only a newer session version (or later
      // event when order is absent) for this agent can make its completion obsolete.
      const agent = row.agents?.[change.tag];
      const storedPhase = agent ? agent.phase : row.phase;
      const storedAt = agent ? agent.at : row.at;
      const storedOrder = agent ? agent.order : row.order;
      if (!shouldApplyChange(storedPhase, storedAt, storedOrder, change)) continue;
      const phase = aggregate(row, change);
      row.at = Math.max(row.at, change.at);
      touched = true;
      if (row.phase === phase) continue;
      if (phase !== "running" || row.phase !== "unavailable") urgent = true;
      row.phase = phase;
      row.since = change.at;
      changed = true;
    }
    if (!changed) {
      if (state.pendingEnd && matchedPendingEnd && state.rows.length > 0 && state.rows.every((r) => isTerminal(r.phase))) {
        pushes.push(emitActivityPush(db, t.sub as string, t.sid as string, state, now, true));
        continue;
      }
      if (touched) write(db, t.sub as string, t.sid as string, state);
      continue;
    }
    pushes.push(emitActivityPush(db, t.sub as string, t.sid as string, state, now, urgent));
  }
  return pushes;
}
