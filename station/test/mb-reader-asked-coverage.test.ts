// Bidirectional contract coverage gate for `host <-> --sessions` (W2-B0):
// 1. Statically scans production Pion sources in `pion/station/packages/{reader_sessions,sessions_*}/src/*.pion`
//    for every outbound RPC/tell/envelope/frame and inbound post/call op, resolving local-variable string-literal
//    branches and failing closed on any unresolved non-literal op argument.
// 2. Asserts 100% bidirectional set equality against the frozen machine-readable whitelist
//    `station/test/sessions-host-ops.json` (any missing or unregistered op fails immediately).
// 3. Runs negative self-tests proving the scanner rejects unregistered ops, unresolved non-literal ops and
//    stale whitelist entries.
// It reads sources alone, with nothing installed: scripts/check.sh runs it on a pull request with the static guards.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const station = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(station, "..");
const pionStationPkgs = join(repoRoot, "pion", "station", "packages");
const opsJsonPath = join(station, "test", "sessions-host-ops.json");

type Sources = Record<string, string>;

type OpsManifest = {
  schemaVersion: number;
  protocol: string;
  sourcePackages: string[];
  outbound: {
    envelopes: {
      actors: string[];
      agents: string[];
    };
    actor: {
      store: string[];
      storeLocalSqlite: string[];
      deps: string[];
      agent: string[];
      node: string[];
      words: string[];
      tell: string[];
    };
    jobs: { node: string[]; store: string[]; tell: string[] };
    live: { node: string[]; tell: string[] };
    remote: { node: string[]; store: string[]; tell: string[] };
  };
  inbound: {
    posts: { actors: string[]; agents: string[] };
    calls: { actor: string[]; jobs: string[]; live: string[]; remote: string[] };
  };
};

const read = (p: string) => readFileSync(p, "utf8");

const walk = (dir: string, keep: (p: string) => boolean): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, keep) : keep(p) ? [p] : [];
  });

function sortedUnique(items: Iterable<string>): string[] {
  return [...new Set(items)].sort();
}

function diffSets(label: string, actual: Iterable<string>, expected: Iterable<string>): string[] {
  const a = new Set(actual);
  const e = new Set(expected);
  const errors: string[] = [];
  for (const item of sortedUnique(a)) {
    if (!e.has(item)) errors.push(`${label}: unregistered op in source "${item}" (add to station/test/sessions-host-ops.json and sessions-host-contract.md)`);
  }
  for (const item of sortedUnique(e)) {
    if (!a.has(item)) errors.push(`${label}: stale op in station/test/sessions-host-ops.json "${item}" (no longer emitted/handled in Pion source)`);
  }
  return errors;
}

function loadManifest(): OpsManifest {
  assert.ok(existsSync(opsJsonPath), `missing whitelist JSON: ${opsJsonPath}`);
  return JSON.parse(read(opsJsonPath)) as OpsManifest;
}

function loadPionSources(pkgs: readonly string[]): Sources {
  const out: Sources = {};
  for (const pkg of pkgs) {
    const srcDir = join(pionStationPkgs, pkg, "src");
    assert.ok(existsSync(srcDir), `missing Pion package src dir: ${srcDir}`);
    const files = readdirSync(srcDir)
      .filter((n) => n.endsWith(".pion") && !n.endsWith("_test.pion"))
      .sort();
    assert.ok(files.length > 0, `Pion package ${pkg} has no production src/*.pion`);
    for (const f of files) {
      out[`${pkg}/${f}`] = read(join(srcDir, f));
    }
  }
  return out;
}

/// Strip single-line `//` comments while preserving line count and string literals.
function stripLineComments(text: string): string {
  let out = "";
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/// Parse top-level comma-separated arguments starting at `openParenIdx` (`(`).
function parseCallArgs(text: string, openParenIdx: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let start = openParenIdx + 1;
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        const tail = text.slice(start, i).trim();
        if (tail.length > 0) args.push(tail);
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

/// Find every call `<fnName>(...)` in `cleanText`, skipping function declarations (`fn ...`).
function findCalls(cleanText: string, fnName: string): Array<{ index: number; line: number; args: string[] }> {
  const out: Array<{ index: number; line: number; args: string[] }> = [];
  const re = new RegExp(`(?<![A-Za-z0-9_:])${fnName}\\s*\\(`, "g");
  for (const m of cleanText.matchAll(re)) {
    const idx = m.index!;
    const lineStart = cleanText.lastIndexOf("\n", idx) + 1;
    const prefix = cleanText.slice(lineStart, idx);
    if (/\bfn\s+(?:[A-Za-z0-9_]+::)?$/.test(prefix)) continue;
    const openParen = idx + m[0].length - 1;
    const line = cleanText.slice(0, idx).split("\n").length;
    out.push({ index: idx, line, args: parseCallArgs(cleanText, openParen) });
  }
  return out;
}

/// Resolve an op argument expression to one or more string literals:
/// - direct string literal `"foo"` -> `["foo"]`
/// - local identifier `words_key` -> parses the nearest preceding `let <ident> = if ... { "A" } else { "B" }`
///   and verifies every branch yields a string literal.
/// Returns `null` if the expression cannot be statically resolved (caller fails closed).
function resolveStringOpExpr(cleanText: string, callIndex: number, expr: string): string[] | null {
  const trimmed = expr.trim();
  const lit = /^"([^"\\]+)"$/.exec(trimmed);
  if (lit) return [lit[1]!];

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return null;

  // Search backward for `let <trimmed> = ...` before this call site.
  const before = cleanText.slice(0, callIndex);
  const letRe = new RegExp(`\\blet\\s+${trimmed}\\s*=\\s*`, "g");
  let lastMatch: RegExpExecArray | null = null;
  for (const m of before.matchAll(letRe)) lastMatch = m;
  if (!lastMatch) return null;

  const rhsStart = lastMatch.index! + lastMatch[0].length;
  const rhsText = before.slice(rhsStart);
  const direct = /^"([^"\\]+)"/.exec(rhsText.trimStart());
  if (direct) return [direct[1]!];

  // Parse `if ... { "A" } else if ... { "B" } else { "C" }` block sequence.
  if (!rhsText.trimStart().startsWith("if ")) return null;
  let pos = rhsText.indexOf("if ");
  const values: string[] = [];
  let sawElse = false;
  while (pos < rhsText.length) {
    const openBrace = rhsText.indexOf("{", pos);
    if (openBrace < 0) return null;
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < rhsText.length; i++) {
      if (rhsText[i] === "{") depth++;
      else if (rhsText[i] === "}") {
        depth--;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace < 0) return null;
    const body = rhsText.slice(openBrace + 1, closeBrace).trim();
    const branchLit = /^"([^"\\]+)"$/.exec(body);
    if (!branchLit) return null;
    values.push(branchLit[1]!);

    const rest = rhsText.slice(closeBrace + 1);
    const nextElseIf = /^\s*else\s+if\b/.exec(rest);
    if (nextElseIf) {
      pos = closeBrace + 1 + nextElseIf[0].length;
      continue;
    }
    const nextElse = /^\s*else\b/.exec(rest);
    if (nextElse) {
      sawElse = true;
      pos = closeBrace + 1 + nextElse[0].length;
      continue;
    }
    break;
  }
  return sawElse && values.length > 0 ? values : null;
}

/// Known internal wrapper-forwarding expressions (e.g. `store_k` forwarding `"store." + f` to `rpc_k`).
const KNOWN_FORWARDING_RPCS = new Set([
  'sessions_actors/actor_base.pion:"store." + f',
  'sessions_actors/actor_base.pion:"deps." + f',
  'sessions_actors/actor_base.pion:"agent." + f',
  'sessions_actors/actors.pion:f',
  'sessions_jobs_live/jobs.pion:"store." + f',
  'sessions_jobs_live/jobs.pion:"node." + f',
  'sessions_jobs_live/live.pion:f',
  'sessions_remote/dirsync_port.pion:"node." + f',
  'sessions_remote/remote.pion:"node." + f',
  'sessions_remote/remote.pion:"store." + f',
]);

function extractMethodChecks(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:else\s+)?if\s+method\s*==\s*"([^"]+)"/g)) {
    out.add(m[1]!);
  }
  return out;
}

function scanPionOps(pion: Sources) {
  const unresolved: string[] = [];
  const cleanByFile: Sources = {};
  for (const [name, text] of Object.entries(pion)) {
    cleanByFile[name] = stripLineComments(text);
  }

  const actorStore = new Set<string>();
  const actorStoreLocal = new Set<string>();
  const actorDeps = new Set<string>();
  const actorAgent = new Set<string>();
  const actorNode = new Set<string>();
  const actorWords = new Set<string>();
  const actorTell = new Set<string>();
  const jobsNode = new Set<string>();
  const jobsStore = new Set<string>();
  const jobsTell = new Set<string>();
  const liveNode = new Set<string>();
  const liveTell = new Set<string>();
  const remoteNode = new Set<string>();
  const remoteStore = new Set<string>();
  const remoteTell = new Set<string>();

  const collectHelper = (
    file: string,
    clean: string,
    fnName: string,
    argIdx: number,
    target: Set<string>,
  ) => {
    for (const call of findCalls(clean, fnName)) {
      const expr = call.args[argIdx];
      if (expr === undefined) {
        unresolved.push(`${file}:${call.line} ${fnName} missing arg[${argIdx}]`);
        continue;
      }
      // (`failed_words_k` forwards its own `how`, collected at its callers)
      if (fnName === "coded_words_k" && file === "sessions_actors/actor_run_turn.pion" && expr.trim() === "how") continue;
      const resolved = resolveStringOpExpr(clean, call.index, expr);
      if (resolved === null) {
        unresolved.push(`${file}:${call.line} unresolved non-literal op in ${fnName}: ${expr}`);
      } else {
        for (const op of resolved) target.add(op);
      }
    }
  };

  for (const [file, clean] of Object.entries(cleanByFile)) {
    if (file === "sessions_actors/actor_store.pion") {
      for (const m of clean.matchAll(/^\s*if f == "([^"]+)" \{/gm)) {
        actorStoreLocal.add(m[1]!);
      }
    }

    collectHelper(file, clean, "store_k", 1, actorStore);
    collectHelper(file, clean, "store_direct_k", 1, actorStore);
    collectHelper(file, clean, "deps_k", 1, actorDeps);
    collectHelper(file, clean, "agent_do_k", 2, actorAgent);
    collectHelper(file, clean, "words_k", 1, actorWords);
    collectHelper(file, clean, "failed_words_k", 1, actorWords);
    collectHelper(file, clean, "coded_words_k", 1, actorWords);
    collectHelper(file, clean, "jnode_k", 0, jobsNode);
    collectHelper(file, clean, "jstore_k", 0, jobsStore);
    collectHelper(file, clean, "lnode_k", 0, liveNode);
    collectHelper(file, clean, "rnode_k", 0, remoteNode);
    collectHelper(file, clean, "rstore_k", 0, remoteStore);

    // `rpc_k` (2-arg on ActorsGen or 3-arg on HubGen) and `rpc_direct_k` (2-arg on ActorsGen).
    for (const fnName of ["rpc_k", "rpc_direct_k"] as const) {
      for (const call of findCalls(clean, fnName)) {
        // HubGen::rpc_k(host, key, f, args, mirror, k) has 6 args; ActorsGen::rpc_k(key, f, args, k) has 4 args.
        const opIdx = fnName === "rpc_k" && call.args.length >= 5 ? 2 : 1;
        const expr = call.args[opIdx];
        if (expr === undefined) {
          unresolved.push(`${file}:${call.line} ${fnName} missing op arg`);
          continue;
        }
        if (KNOWN_FORWARDING_RPCS.has(`${file}:${expr}`)) continue;
        const resolved = resolveStringOpExpr(clean, call.index, expr);
        if (resolved === null) {
          unresolved.push(`${file}:${call.line} unresolved non-literal op in ${fnName}: ${expr}`);
          continue;
        }
        for (const f of resolved) {
          if (f === "t" || f.startsWith("node.")) actorNode.add(f);
          else if (f.startsWith("agent.")) actorAgent.add(f.slice("agent.".length));
          else if (f.startsWith("store.")) actorStore.add(f.slice("store.".length));
          else if (f.startsWith("deps.")) actorDeps.add(f.slice("deps.".length));
          else unresolved.push(`${file}:${call.line} unexpected ${fnName} op "${f}"`);
        }
        // Direct `rpc_k(a.key, "node.words", [jstr("..."), ...])`
        if (resolved.includes("node.words")) {
          const argsExpr = call.args[opIdx + 1] ?? "";
          const wLit = /jstr\("([^"]+)"\)/.exec(argsExpr);
          if (wLit) actorWords.add(wLit[1]!);
          // (`coded_words_k` asks `["coded", name, ...]`, and by `name` alone (`plain`) of a Node that does not code)
          else if (file === "sessions_actors/actor_run_turn.pion" && argsExpr.trim() === "coded") actorWords.add("coded");
          else if (
            !(file === "sessions_actors/actor_run_turn.pion" && (["full", "plain"].includes(argsExpr.trim()) || argsExpr.includes("jstr(how)")))
          ) {
            unresolved.push(`${file}:${call.line} unresolved node.words key in ${argsExpr}`);
          }
        }
      }
    }

    // `rpc_open_k` emits `("fn", sessions_core::jstr("node.open"))` directly.
    for (const m of clean.matchAll(/\("fn",\s*sessions_core::jstr\("(node\.[^"]+)"\)\)/g)) {
      actorNode.add(m[1]!);
    }

    // `tell(...)` calls (ignore `sessions_agents` internal `AgentsState::tell` which has 5 args).
    if (!file.startsWith("sessions_agents/")) {
      for (const call of findCalls(clean, "tell")) {
        // 3-arg form `tell(host, key, verb, args)` vs 2-arg form `tell(key, verb, args)`.
        const keyIdx = call.args.length >= 4 ? 1 : 0;
        const verbIdx = keyIdx + 1;
        const keyExpr = call.args[keyIdx] ?? "";
        const verbExpr = call.args[verbIdx];
        if (verbExpr === undefined) {
          unresolved.push(`${file}:${call.line} tell missing verb arg`);
          continue;
        }
        const resolved = resolveStringOpExpr(clean, call.index, verbExpr);
        if (resolved === null) {
          unresolved.push(`${file}:${call.line} unresolved non-literal tell verb: ${verbExpr}`);
          continue;
        }
        for (const verb of resolved) {
          if (keyExpr === "jobs_key") jobsTell.add(verb);
          else if (keyExpr === "live_key") liveTell.add(verb);
          else if (keyExpr === "remote_key") remoteTell.add(verb);
          else actorTell.add(verb);
        }
      }
    }

    // Actual `tell_trace(...)` call sites (not just definitions).
    const traceCalls = findCalls(clean, "tell_trace");
    if (traceCalls.length > 0) {
      if (file.startsWith("sessions_remote/")) remoteTell.add("trace");
      else if (file.startsWith("sessions_actors/")) actorTell.add("trace");
    }
  }

  // Outbound envelopes: verify all 9 actor envelopes and 8 agent stdout frames in Pion source.
  const actorEnvelopes = new Set<string>();
  const allNonAgent = Object.entries(cleanByFile)
    .filter(([f]) => !f.startsWith("sessions_agents/"))
    .map(([, t]) => t)
    .join("\n");
  if (allNonAgent.includes('app.host.say("{\\"ready\\":true}")')) actorEnvelopes.add("ready");
  for (const key of ["quiet", "changes", "after", "cancel", "mirror", "returned", "rpc", "tell"] as const) {
    if (new RegExp(`\\("${key}",`).test(allNonAgent)) actorEnvelopes.add(key);
  }

  const agentFrames = new Set<string>();
  const allAgent = Object.entries(cleanByFile)
    .filter(([f]) => f.startsWith("sessions_agents/"))
    .map(([, t]) => t)
    .join("\n");
  for (const m of allAgent.matchAll(/\("([a-zA-Z]+)",\s*js_json::JValue::Num\(/g)) {
    const k = m[1]!;
    if (["lines", "exit", "closed", "left", "ended", "frozen", "replayed", "ownReplayed"].includes(k)) {
      agentFrames.add(k);
    }
  }
  for (const m of allAgent.matchAll(/host\.say\("\{\\"([a-zA-Z]+)\\":/g)) {
    agentFrames.add(m[1]!);
  }
  if (allAgent.includes('"{\\"lines\\":')) agentFrames.add("lines");

  // Inbound Actors-routed post keys from `sessions_core::actors_line`.
  const hubGen = cleanByFile["sessions_core/hub_gen.pion"]!;
  const actorsLineStart = hubGen.indexOf("pub fn actors_line");
  assert.ok(actorsLineStart >= 0, "sessions_core/hub_gen.pion missing actors_line");
  const actorsLineEnd = hubGen.indexOf("\n}", actorsLineStart);
  const actorsLineBody = hubGen.slice(actorsLineStart, actorsLineEnd);
  const inboundActorsPosts = new Set(
    [...actorsLineBody.matchAll(/line\.starts_with\("\{\\"([^\\"]+)\\":/g)].map((m) => m[1]!),
  );

  // Inbound Agents-routed post keys from `sessions_agents/agents.pion` `Agents::told`
  // (dynamically scans top-level `match jval_num(said, "...")` branches + `ops` array, no hardcoded allowlist).
  const agentsSrc = cleanByFile["sessions_agents/agents.pion"]!;
  const toldStart = agentsSrc.indexOf("pub fn Agents::told");
  assert.ok(toldStart >= 0, "sessions_agents/agents.pion missing Agents::told");
  const opsPrefix = "let ops : Array[String] = [";
  const opsDeclIdx = agentsSrc.indexOf(opsPrefix, toldStart);
  assert.ok(opsDeclIdx > toldStart, "Agents::told missing ops array");
  const globalHeader = agentsSrc.slice(toldStart, opsDeclIdx);
  const inboundAgentsPosts = new Set<string>();
  for (const m of globalHeader.matchAll(/^ {2}match\s+(?:\(\s*)?jval_num\(\s*said\s*,\s*"([^"]+)"\)/gm)) {
    inboundAgentsPosts.add(m[1]!);
  }
  const opsBodyStart = opsDeclIdx + opsPrefix.length;
  const opsEnd = agentsSrc.indexOf("]", opsBodyStart);
  for (const m of agentsSrc.slice(opsBodyStart, opsEnd).matchAll(/"([^"]+)"/g)) {
    inboundAgentsPosts.add(m[1]!);
  }

  // Inbound `call` methods per subsystem.
  const actorCalls = extractMethodChecks(cleanByFile["sessions_actors/actor_run_lifecycle.pion"]!);
  const jobsCalls = extractMethodChecks(cleanByFile["sessions_jobs_live/jobs.pion"]!);
  const liveCalls = extractMethodChecks(cleanByFile["sessions_jobs_live/live.pion"]!);
  const remoteCalls = extractMethodChecks(cleanByFile["sessions_remote/remote.pion"]!);

  return {
    unresolved,
    outbound: {
      envelopes: { actors: actorEnvelopes, agents: agentFrames },
      actor: {
        store: actorStore,
        storeLocalSqlite: actorStoreLocal,
        deps: actorDeps,
        agent: actorAgent,
        node: actorNode,
        words: actorWords,
        tell: actorTell,
      },
      jobs: { node: jobsNode, store: jobsStore, tell: jobsTell },
      live: { node: liveNode, tell: liveTell },
      remote: { node: remoteNode, store: remoteStore, tell: remoteTell },
    },
    inbound: {
      posts: { actors: inboundActorsPosts, agents: inboundAgentsPosts },
      calls: { actor: actorCalls, jobs: jobsCalls, live: liveCalls, remote: remoteCalls },
    },
  };
}

function checkWhitelistAgainstPion(manifest: OpsManifest, pion: Sources): string[] {
  const scanned = scanPionOps(pion);
  return [
    ...scanned.unresolved,
    ...diffSets("outbound.envelopes.actors", scanned.outbound.envelopes.actors, manifest.outbound.envelopes.actors),
    ...diffSets("outbound.envelopes.agents", scanned.outbound.envelopes.agents, manifest.outbound.envelopes.agents),
    ...diffSets("outbound.actor.store", scanned.outbound.actor.store, manifest.outbound.actor.store),
    ...diffSets("outbound.actor.storeLocalSqlite", scanned.outbound.actor.storeLocalSqlite, manifest.outbound.actor.storeLocalSqlite),
    ...diffSets("outbound.actor.deps", scanned.outbound.actor.deps, manifest.outbound.actor.deps),
    ...diffSets("outbound.actor.agent", scanned.outbound.actor.agent, manifest.outbound.actor.agent),
    ...diffSets("outbound.actor.node", scanned.outbound.actor.node, manifest.outbound.actor.node),
    ...diffSets("outbound.actor.words", scanned.outbound.actor.words, manifest.outbound.actor.words),
    ...diffSets("outbound.actor.tell", scanned.outbound.actor.tell, manifest.outbound.actor.tell),
    ...diffSets("outbound.jobs.node", scanned.outbound.jobs.node, manifest.outbound.jobs.node),
    ...diffSets("outbound.jobs.store", scanned.outbound.jobs.store, manifest.outbound.jobs.store),
    ...diffSets("outbound.jobs.tell", scanned.outbound.jobs.tell, manifest.outbound.jobs.tell),
    ...diffSets("outbound.live.node", scanned.outbound.live.node, manifest.outbound.live.node),
    ...diffSets("outbound.live.tell", scanned.outbound.live.tell, manifest.outbound.live.tell),
    ...diffSets("outbound.remote.node", scanned.outbound.remote.node, manifest.outbound.remote.node),
    ...diffSets("outbound.remote.store", scanned.outbound.remote.store, manifest.outbound.remote.store),
    ...diffSets("outbound.remote.tell", scanned.outbound.remote.tell, manifest.outbound.remote.tell),
    ...diffSets("inbound.posts.actors", scanned.inbound.posts.actors, manifest.inbound.posts.actors),
    ...diffSets("inbound.posts.agents", scanned.inbound.posts.agents, manifest.inbound.posts.agents),
    ...diffSets("inbound.calls.actor", scanned.inbound.calls.actor, manifest.inbound.calls.actor),
    ...diffSets("inbound.calls.jobs", scanned.inbound.calls.jobs, manifest.inbound.calls.jobs),
    ...diffSets("inbound.calls.live", scanned.inbound.calls.live, manifest.inbound.calls.live),
    ...diffSets("inbound.calls.remote", scanned.inbound.calls.remote, manifest.inbound.calls.remote),
  ];
}

test("sessions-host-ops.json has 100% bidirectional set parity with Pion --sessions sources", () => {
  const manifest = loadManifest();
  const pion = loadPionSources(manifest.sourcePackages);
  const errors = checkWhitelistAgainstPion(manifest, pion);
  assert.deepEqual(errors, [], errors.join("\n"));

  // Guard exact frozen cardinalities so silent regex regressions cannot shrink the scan.
  const totalOutboundOps =
    manifest.outbound.actor.store.length +
    manifest.outbound.actor.deps.length +
    manifest.outbound.actor.agent.length +
    manifest.outbound.actor.node.length +
    manifest.outbound.actor.tell.length +
    manifest.outbound.jobs.node.length +
    manifest.outbound.jobs.store.length +
    manifest.outbound.jobs.tell.length +
    manifest.outbound.live.node.length +
    manifest.outbound.live.tell.length +
    manifest.outbound.remote.node.length +
    manifest.outbound.remote.store.length +
    manifest.outbound.remote.tell.length;
  assert.equal(totalOutboundOps, 178);
  assert.equal(manifest.outbound.envelopes.actors.length, 9);
  assert.equal(manifest.outbound.envelopes.agents.length, 9);
  assert.equal(manifest.outbound.actor.words.length, 31);
  assert.equal(manifest.inbound.posts.actors.length, 9);
  assert.equal(manifest.inbound.posts.agents.length, 24);
  assert.equal(manifest.inbound.calls.actor.length, 39);
  assert.equal(manifest.inbound.calls.jobs.length, 12);
  assert.equal(manifest.inbound.calls.live.length, 13);
  assert.equal(manifest.inbound.calls.remote.length, 18);
});

test("negative: bidirectional scanner catches unregistered ops, unresolved non-literal ops, and stale whitelist entries", () => {
  const manifest = loadManifest();
  const pion = loadPionSources(manifest.sourcePackages);

  // 1. Unregistered reflection op added in Pion source must fail.
  const withExtraOp: Sources = {
    ...pion,
    "sessions_actors/actor_run_turn.pion":
      `${pion["sessions_actors/actor_run_turn.pion"]!}\nself.deps_k(a, "unregisteredReflectionOp", [], k)\n`,
    "sessions_jobs_live/jobs.pion":
      `${pion["sessions_jobs_live/jobs.pion"]!}\nself.jnode_k("unregisteredJobOp", [], k)\n`,
  };
  const extraErrors = checkWhitelistAgainstPion(manifest, withExtraOp);
  assert.ok(extraErrors.some((e) => e.includes("unregisteredReflectionOp")), extraErrors.join("\n"));
  assert.ok(extraErrors.some((e) => e.includes("unregisteredJobOp")), extraErrors.join("\n"));

  // 2. Unresolved non-literal op argument must fail closed.
  const withDynamicOp: Sources = {
    ...pion,
    "sessions_actors/actor_run_lifecycle.pion":
      `${pion["sessions_actors/actor_run_lifecycle.pion"]!}\nself.words_k(a, dynamicUnknownKey, [], k)\n`,
  };
  const dynErrors = checkWhitelistAgainstPion(manifest, withDynamicOp);
  assert.ok(dynErrors.some((e) => e.includes("unresolved non-literal op") && e.includes("dynamicUnknownKey")), dynErrors.join("\n"));

  // 3. Stale entry in manifest not emitted by Pion source must fail.
  const staleManifest: OpsManifest = {
    ...manifest,
    outbound: {
      ...manifest.outbound,
      remote: {
        ...manifest.outbound.remote,
        node: [...manifest.outbound.remote.node, "staleRemovedRemoteOp"],
      },
    },
  };
  const staleErrors = checkWhitelistAgainstPion(staleManifest, pion);
  assert.ok(staleErrors.some((e) => e.includes("staleRemovedRemoteOp")), staleErrors.join("\n"));
});
