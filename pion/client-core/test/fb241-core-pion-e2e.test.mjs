// FB-241 R5 Real Core <-> Real Pion Station E2E test suite.
// Drives the compiled real ClientCore (`core_runtime_stdio` + `libstillfail_shell.so` + real SQLite + `core_secure_posix.c`)
// over real loopback HTTP against a compiled real Pion station bridge calling:
//   - `host_vault::with_vault`, `VaultDoor::member` (`GET /vault/boxes`, `PUT /vault/vaults`, `PUT /vault/boxes`, `PUT /vault/reset`, `GET /vault/resets`, etc.)
//   - `VaultDoor::save` (real save sealing after `A -> B -> B2` with zero 409)
//   - `VaultDoor::carry_handover` + `VaultDoor::finish_handover` (cold-start disk reload of `person-chains.json`)
//   - `station_cloud::{CloudStore::open, keep_entries, person_took_keeping, persist_person_chain_update}`
//   - `station_vault::VaultStore` + `host_vault::ensure_vault_use_index_schema` on real SQLite
//
// Scenarios:
//   (1)+(2) Outside reset + concurrent 409 loser recovery + explicit real HTTP 409 stale gen=1 & 200 idempotent winning gen=2
//           + interrupted `publish_cert` (400 vault_invalid) -> old device `vault.revertReset` -> reopen same SQLite & resume 409 clears WAL.
//   (3) `A -> B` reset -> 24-word recovery `B -> B2` -> real Pion `VaultDoor::save` (no 409, sealed to B2) + client `unlocked`.
//   (4) 2-station offline replay (two independent Pion bridge processes + independent SQLite DBs) -> `mode: "sync"` clears `resetPending` to 0.
//   (5) Cold-start `VaultDoor::finish_handover` (NO warm-up HTTP) loads `person-chains.json` from disk and seals a carried pending save to `B2`.
//   (6) `Sync` mode accepts retired `to` (`A -> A2`) when caller is active on descendant `A2`; safe-mode-off `safe_root` escape;
//       teammate `A -> B -> C` with omitted intermediate chain `B` keeps teammate's root `C` on a fresh ClientCore device.
//   (8) Workspace A's `create_vault` interrupted, workspace B set up on the same ClientCore, recovery words confirmed -> resume keeps
//       the one `plannedVaultId`.
//   (9) Workspace A's `PUT /vault/boxes` held while workspace B is set up -> each keeps a recovery slot of its own.
//   (10) Two stations, safe mode turned on and off between full Core restarts -> resume keeps `resetHash` and `plannedVaultId`.
//
// Run with:
//   PIONC=... PION_RT_DIR=... node --test pion/client-core/test/fb241-core-pion-e2e.test.mjs

import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as nodeSign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { canonical, entryHash, signedBytes as lockBytes } from "../../../shared/lock.ts";
import { TAG, boxPublic, signedBytes, vaultResetHash } from "../../../station/test/support/vault/crypto.ts";

const execFileAsync = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../..");
const pioncBin = process.env.PIONC || "pionc";
const pionRtDir = process.env.PION_RT_DIR || (() => {
  const base = path.join(os.homedir(), ".cache", "pion-ui-toolchain");
  if (fs.existsSync(base)) {
    for (const d of fs.readdirSync(base)) {
      const cand = path.join(base, d, "share", "pion", "runtime");
      if (fs.existsSync(path.join(cand, "pion_rt.c"))) return cand;
    }
  }
  return path.join(repoRoot, "pion-runtime");
})();

const BUILD = "0.1.99999";
const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WS_B = "01ARZ3NDEKTSV4RRFFQ69G5FBV";
const ST1 = "st-fb241-p1";
const ST2 = "st-fb241-p2";
const SUB = "u-alice";
const EMAIL = "alice@example.com";
const NAME = "Alice";
const SUB_BOB = "u-bob";
const EMAIL_BOB = "bob@example.com";

function findShellLib() {
  for (const lib of ["client/target/debug/libstillfail_shell.so", "client/target/debug/libstillfail_shell.dylib"]) {
    const p = path.join(repoRoot, lib);
    if (fs.existsSync(p)) return { lib: p, extra: [] };
  }
  const kind = process.platform === "darwin" ? "shell-apple" : "shell";
  const target = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  const name = process.platform === "darwin" ? "libstillfail_shell.a" : "libstillfail_shell.so";
  return { lib: path.join(dir, name), extra: [] };
}

function b64url(buf) {
  return buf.toString("base64url");
}

function jwtLike(kind) {
  return `${b64url(Buffer.from('{"alg":"EdDSA","typ":"JWT"}'))}.${b64url(Buffer.from(JSON.stringify({ kind, n: randomBytes(8).toString("hex") })))}.${b64url(randomBytes(24))}`;
}

function keepStorage(dataDir, key, value) {
  const name = [...Buffer.from(key)].map((b) => /[A-Za-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
  fs.writeFileSync(path.join(dataDir, name), JSON.stringify(value));
}

function seed32(tag) {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = (tag + i * 17) & 0xff;
  return b;
}

function ed(seed) {
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes) => nodeSign(null, bytes, key).toString("hex") };
}

function signPersonEntry(sub, seq, prev, at, kind, body, authKey) {
  const u = { v: 1, ws: `person:${sub}`, seq, prev, at, kind, body };
  const h = entryHash(u);
  const sig = { key: authKey.id, alg: "Ed25519", sig: authKey.sign(Buffer.from(lockBytes(h))) };
  return { ...u, sig };
}

function signWsEntry(ws, seq, prev, at, kind, body, authKey) {
  const u = { v: 1, ws, seq, prev, at, kind, body };
  const h = entryHash(u);
  const sig = { key: authKey.id, alg: "Ed25519", sig: authKey.sign(Buffer.from(lockBytes(h))) };
  return { ...u, sig };
}

function makePersonGenesis(sub, logSeed, signSeed, at = 1000) {
  const logK = ed(seed32(logSeed));
  const signK = ed(seed32(signSeed));
  const e = signPersonEntry(sub, 0, null, at, "genesis", {
    sub,
    device: { key: logK.id, id: logK.hex, label: `Dev-${logSeed}`, sign_key: signK.id },
  }, logK);
  const root = entryHash(e);
  return { logK, signK, dev: logK.hex, entry: e, chain: [e], root };
}

function signReset(ws, sub, gen, prev, from, to, device, at, signK) {
  const base = { v: 1, kind: "vault.reset", ws, sub, gen, prev, from, to, device, at };
  const rec = { ...base, sig: { key: signK.id, alg: "Ed25519", sig: signK.sign(signedBytes(base, TAG.reset)) } };
  return { rec, hash: vaultResetHash(rec) };
}

function makeRecoveryEntry(sub, ws, seq, prev, at, authLogK, authSignK, recK, succeedsRoot, genesisRoot) {
  const tag = createHash("sha256").update(`stillfail-person-recovery-ws/1:${sub}:${ws}`).digest("hex");
  const pubDig = createHash("sha256").update(canonical({ genesis: genesisRoot, pub: recK.id, sub, t: tag, v: 1 })).digest();
  const pubSig = recK.sign(Buffer.concat([Buffer.from("stillfail-person-recovery-pub/1\0"), pubDig]));
  const body = {
    key: authLogK.id,
    id: authLogK.hex,
    label: "Device",
    sign_key: authSignK.id,
    recovery_pub: { t: tag, pub: recK.id, sig: pubSig },
  };
  if (succeedsRoot) {
    const sucDig = createHash("sha256").update(canonical({ genesis: genesisRoot, root: succeedsRoot, sub, t: tag, v: 1 })).digest();
    const sucSig = recK.sign(Buffer.concat([Buffer.from("stillfail-person-succeed/1\0"), sucDig]));
    body.recovery_succeeds = { t: tag, roots: [{ root: succeedsRoot, sig: sucSig }] };
  }
  return signPersonEntry(sub, seq, prev, at, "device", body, authLogK);
}

function signBoxCert(ws, device, boxPub, at, signK) {
  const base = { v: 1, ws, device, box: boxPub, at };
  return { ...base, sig: { key: signK.id, alg: "Ed25519", sig: signK.sign(signedBytes(base, TAG.box)) } };
}

const BRIDGE_MAIN_PION = `
import "base_codec"
import "form"
import "host_native"
import "host_runtime"
import "host_vault"
import "lock"
import "sql_db"
import "station_cloud"
import "station_rules_bridge"
import "station_sys"
import "station_vault"

fn jtext(s : String) -> base_codec::Json { base_codec::json_str(s) }

fn jfield(j : base_codec::Json, k : String) -> String {
  match base_codec::json_get(j, k) { Some(Str(s)) => s; _ => "" }
}

fn jbool(j : base_codec::Json, k : String) -> Bool {
  match base_codec::json_get(j, k) { Some(Bool(b)) => b; _ => false }
}

fn jint(j : base_codec::Json, k : String) -> Int {
  match base_codec::json_get(j, k) { Some(Num(n, _)) => n.to_int(); _ => 0 }
}

fn reply(w : World, obj : Array[(String, base_codec::Json)]) -> Unit {
  io_println(w, base_codec::json_stringify(base_codec::json_obj(obj)))
}

fn find_person_chain(store : station_cloud::CloudStore, genesis : String) -> Option[Array[form::Json]] {
  for kv in store.person_chains {
    if kv.0 == genesis { return Some(kv.1) }
  }
  None
}

fn person_aside_for(aside_opt : Option[form::Json], genesis : String) -> Array[form::Json] {
  match aside_opt {
    Some(form::Json::Obj(fields)) => {
      for kv in fields {
        if kv.0 == genesis {
          match kv.1 {
            form::Json::Arr(xs) => return xs
            _ => ()
          }
        }
      }
      []
    }
    _ => []
  }
}

fn own_person_chains(store : station_cloud::CloudStore, sub : String) -> Array[(String, Array[form::Json])] {
  let out : Array[(String, Array[form::Json])] = []
  for kv in store.person_chains {
    let (g, entries) = kv
    if entries.length() == 0 { continue }
    let is_mine = match form::json_field(form::json_field(Some(entries[0]), "body"), "sub") {
      Some(form::Json::Str(s)) => s == sub
      _ => false
    }
    if is_mine { out.push((g, entries)) }
  }
  out
}

fn handle_lock_person_get(data : String, files : station_cloud::CloudFs, sub : String) -> (Int, String) {
  let store = station_cloud::CloudStore::open(data, files)
  let mine = own_person_chains(store, sub)
  let arr : Array[base_codec::Json] = []
  for mc in mine {
    let es : Array[base_codec::Json] = []
    for e in mc.1 { es.push(station_rules_bridge::form_to_base(e)) }
    arr.push(base_codec::json_obj([("genesis", jtext(mc.0)), ("entries", base_codec::json_arr(es))]))
  }
  let serves = base_codec::json_arr([
    jtext("logs"), jtext("builds"), jtext("carried"), jtext("bind"),
    jtext("rootout"), jtext("device-keys"), jtext("person-retire"),
  ])
  (200, base_codec::json_stringify(base_codec::json_obj([("chains", base_codec::json_arr(arr)), ("serves", serves)])))
}

fn handle_lock_person_post(data : String, files : station_cloud::CloudFs, sub : String, ws : String, raw : String, now_d : Double) -> (Int, String) {
  let store = station_cloud::CloudStore::open(data, files)
  let parsed = match base_codec::json_parse(if raw == "" { "{}" } else { raw }) {
    Ok(j) => station_rules_bridge::base_to_form(j)
    Err(_) => return (400, "{\\"error\\":\\"invalid JSON\\"}")
  }
  let incoming = match form::json_field(Some(parsed), "chain") {
    Some(form::Json::Arr(arr)) if arr.length() > 0 => arr
    _ => return (409, "{\\"error\\":\\"chain: expected non-empty entry array\\"}")
  }
  let valid : Array[form::Json] = []
  for r in incoming {
    match station_rules_bridge::as_entry(r) {
      Some(e) => valid.push(e)
      None => return (409, "{\\"error\\":\\"invalid personal chain entry\\"}")
    }
  }
  let pf = match station_rules_bridge::person_fold(valid, sub, verify_fn=store.verify_fn) {
    Ok(p) => p
    Err(e) => return (409, base_codec::json_stringify(base_codec::json_obj([("error", jtext(lock::error_msg(e)))])))
  }
  let genesis = pf.genesis
  if genesis.length() == 0 { return (409, "{\\"error\\":\\"invalid genesis entry\\"}") }
  let c = station_rules_bridge::lock_crypto()
  let had_active = find_person_chain(store, genesis).unwrap_or([])
  let had_aside = person_aside_for(store.person_chains_aside, genesis)
  let expected_ws = "person:" + sub
  let was = station_cloud::Kept::{ entries: had_active, aside: had_aside }
  let took = match station_cloud::keep_entries(
    was,
    valid,
    fn(all : Array[form::Json]) -> Result[lock::Chain, lock::LockError] { lock::person_chain(all, genesis, c) },
    pre_fn=Some(fn(e : form::Json) -> Option[String] {
      if station_cloud::entry_ws(e) != expected_ws { Some("an entry of another lock") } else { None }
    }),
  ) {
    Ok(t) => station_cloud::person_took_keeping(was, t)
    Err(e) => return (409, base_codec::json_stringify(base_codec::json_obj([("error", jtext(e))])))
  }
  let chosen = took.kept.entries
  if chosen.length() == 0 { return (409, "{\\"error\\":\\"empty kept chain\\"}") }
  let mut on_chosen = true
  for v in valid {
    let vh = match station_rules_bridge::entry_hash(v) { Ok(h) => h; Err(_) => "" }
    let mut found = false
    for ce in chosen {
      let ch = match station_rules_bridge::entry_hash(ce) { Ok(h) => h; Err(_) => "" }
      if ch == vh { found = true; break }
    }
    if !found { on_chosen = false; break }
  }
  match station_cloud::persist_person_chain_update(store, genesis, chosen, took.kept.aside, ws, took.changed, now_d) {
    Ok(_) => ()
    Err(e) => return (500, base_codec::json_stringify(base_codec::json_obj([("error", jtext(e))])))
  }
  if on_chosen {
    (200, base_codec::json_stringify(base_codec::json_obj([
      ("genesis", jtext(genesis)),
      ("length", base_codec::json_int(chosen.length())),
    ])))
  } else {
    let last_h = match station_rules_bridge::entry_hash(chosen[chosen.length() - 1]) { Ok(h) => h; Err(_) => "" }
    (409, base_codec::json_stringify(base_codec::json_obj([
      ("error", jtext("at odds with this station's chain")),
      ("code", jtext("station.refused.lock.atOdds")),
      ("head", base_codec::json_obj([("seq", base_codec::json_int(chosen.length() - 1)), ("hash", jtext(last_h))])),
    ])))
  }
}

fn ensure_db(path : String, ws : String, email : String) -> Result[Unit, String] {
  let db = match sql_db::Db::create(path) { Ok(d) => d; Err(e) => return Err(e.message) }
  match station_vault::VaultStore::new(db) { Ok(_) => (); Err(e) => { db.close(); return Err(e) } }
  match host_vault::ensure_vault_use_index_schema(db) { Ok(_) => (); Err(e) => { db.close(); return Err(e.message) } }
  match db.exec("CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, ws TEXT, token TEXT, created_by TEXT, archived_at INTEGER)") {
    Ok(_) => ()
    Err(e) => { db.close(); return Err(e.message) }
  }
  match db.run("INSERT OR REPLACE INTO sessions (key, ws, token, created_by, archived_at) VALUES ('s-1', ?, 'tok-s1', ?, NULL)", [jtext(ws), jtext(email)]) {
    Ok(_) => ()
    Err(e) => { db.close(); return Err(e.message) }
  }
  db.close()
  Ok(())
}

fn main(w : World) -> Unit {
  station_sys::set_world(w)
  let init_line = match io_read_line(w) { Some(l) => l; None => return }
  let init_req = match base_codec::json_parse(init_line) { Ok(j) => j; Err(e) => { io_eprintln(w, "bad init: " + e); return } }
  let init_id = jint(init_req, "id")
  let data_dir = jfield(init_req, "data")
  let db_path = data_dir + "/stillfail.db"
  let station_id = jfield(init_req, "station")
  let ws0 = jfield(init_req, "ws")
  let email0 = jfield(init_req, "email")
  match ensure_db(db_path, ws0, email0) {
    Ok(_) => ()
    Err(e) => { reply(w, [("id", base_codec::json_int(init_id)), ("error", jtext(e))]); return }
  }
  let res = host_vault::with_vault(w, db_path, fn(actor : host_vault::VaultActor) -> Unit {
    let door = host_vault::VaultDoor::{ actor, station: station_id, stop: host_runtime::CancelToken::new(), data: data_dir }
    reply(w, [("id", base_codec::json_int(init_id)), ("ok", base_codec::json_bool(true))])
    let files = host_native::cloud_files(w)
    while true {
      let line = match io_read_line(w) { Some(l) => l; None => break }
      if line == "" { continue }
      let req = match base_codec::json_parse(line) {
        Ok(j) => j
        Err(e) => { reply(w, [("id", base_codec::json_int(-1)), ("error", jtext("bad json: " + e))]); continue }
      }
      let id = jint(req, "id")
      let cmd = jfield(req, "cmd")
      if cmd == "quit" {
        reply(w, [("id", base_codec::json_int(id)), ("ok", base_codec::json_bool(true))])
        break
      }
      if cmd == "lock_person_get" {
        let (st, body) = handle_lock_person_get(data_dir, files, jfield(req, "sub"))
        reply(w, [("id", base_codec::json_int(id)), ("status", base_codec::json_int(st)), ("body", jtext(body))])
        continue
      }
      if cmd == "lock_person_post" {
        let now_d = (clock_now_ms(w) / 1000L).to_double()
        let (st, body) = handle_lock_person_post(data_dir, files, jfield(req, "sub"), jfield(req, "workspace"), jfield(req, "raw"), now_d)
        reply(w, [("id", base_codec::json_int(id)), ("status", base_codec::json_int(st)), ("body", jtext(body))])
        continue
      }
      if cmd == "member" {
        let m_obj = base_codec::json_get(req, "member").unwrap_or(base_codec::json_null())
        let m = host_vault::Member::{
          sub: jfield(m_obj, "sub"),
          email: jfield(m_obj, "email"),
          workspace: jfield(m_obj, "workspace"),
          role: jfield(m_obj, "role"),
          device: jfield(m_obj, "device"),
          lock_base: None,
          lock_proof: None,
        }
        let events : Array[base_codec::Json] = []
        let told_fn = fn(t : host_vault::VaultTold) -> Unit {
          events.push(base_codec::json_obj([
            ("name", jtext(t.name)),
            ("data", t.data),
            ("to", t.to),
            ("key", jtext(t.key)),
          ]))
        }
        let (st, body) = door.member(w, m, jfield(req, "method"), jfield(req, "rest"), jfield(req, "query"), jfield(req, "raw"), told=Some(told_fn))
        reply(w, [("id", base_codec::json_int(id)), ("status", base_codec::json_int(st)), ("body", jtext(body)), ("events", base_codec::json_arr(events))])
        continue
      }
      if cmd == "save" {
        let caller = host_vault::Caller::{ token: jfield(req, "token"), workspace: jfield(req, "workspace") }
        let args = base_codec::json_get(req, "args").unwrap_or(base_codec::json_null())
        match door.save(w, caller, jfield(req, "home"), args) {
          Ok(c) => reply(w, [("id", base_codec::json_int(id)), ("ok", base_codec::json_obj([("requestId", jtext(c.request_id)), ("card", jtext(c.card_json))]))])
          Err(e) => reply(w, [("id", base_codec::json_int(id)), ("error", jtext(e))])
        }
        continue
      }
      if cmd == "handover_finish" {
        let carried = base_codec::json_get(req, "carried").unwrap_or(base_codec::json_null())
        door.carry_handover(w, carried)
        // Clear cached chains so finish_handover MUST cold-reload mesh/person-chains.json from disk (P1-4).
        if jbool(req, "cold") { door.actor.handover.set_chains_json("") }
        door.finish_handover(w, boot=jfield(req, "boot"), carried=true)
        reply(w, [("id", base_codec::json_int(id)), ("ok", base_codec::json_bool(true))])
        continue
      }
      reply(w, [("id", base_codec::json_int(id)), ("error", jtext("unknown cmd: " + cmd))])
    }
  })
  match res {
    Ok(_) => ()
    Err(e) => io_eprintln(w, "with_vault failed: " + e)
  }
}
`;

let buildDir = null;
let driverBin = null;
let bridgeBin = null;
let shellLibDir = null;

async function buildCoreDriver() {
  const preBin = process.env.E2E_PION_CORE_BIN;
  const preLibDir = process.env.E2E_PION_SHELL_LIB_DIR;
  if (preBin && preLibDir && fs.existsSync(preBin) && fs.existsSync(preLibDir)) {
    driverBin = preBin;
    shellLibDir = preLibDir;
    return;
  }
  const { lib, extra } = findShellLib();
  shellLibDir = path.dirname(lib);
  const host = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const staticLib = path.join(buildDir, "libpion_core_runtime.a");
  const strict = ["-Wall", "-Wextra", "-Werror"];
  const hooksC = path.join(buildDir, "fb241_hooks.c");
  fs.writeFileSync(hooksC, [
    "#include <stdint.h>",
    "int32_t pion_core_e2e_device_mode(void) { return 0; }",
    "int32_t pion_core_e2e_handover_auto(void) { return 0; }",
    "int32_t pion_core_e2e_handover_by_tests(void) { return 0; }",
    "int32_t pion_core_e2e_trace_requests(void) { return 0; }",
    "int32_t pion_core_e2e_use_mesh(void) { return 0; }",
    "int32_t pion_core_e2e_hub_timeout_ms(int32_t which) { (void)which; return 0; }",
    "int32_t pion_core_e2e_trace_export_ms(void) { return 0; }",
    "void pion_core_e2e_emit_trace_line(const char *line, int64_t len) { (void)line; (void)len; }",
    "",
  ].join("\n"));
  const ccJobs = [
    ["pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", [...strict, ...host]],
    ["pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", [...strict, "-DPION_CORE_E2E_HOOKS", ...host]],
    [hooksC, strict],
    ["pion/client-core/packages/core_abi/native/core_pion.c", [...strict, ...host, `-I${pionRtDir}`]],
    ["pion/base/packages/shell/native/shell_pion.c", strict],
  ];
  let secureLibs = [];
  if (process.platform === "darwin") {
    ccJobs.push(["pion/client-core/packages/core_runtime/native/core_secure_apple.m", [...strict, "-fobjc-arc", ...host]]);
    secureLibs = ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication"];
  } else {
    ccJobs.push(["pion/client-core/packages/core_runtime/native/core_secure_posix.c", strict]);
  }
  ccJobs.push([path.join(pionRtDir, "pion_rt.c"), ["-DPION_RT_WITH_MATH", `-I${pionRtDir}`]]);
  const objs = ccJobs.map(([src]) => path.join(buildDir, `${path.basename(src)}.o`));
  await execFileAsync(pioncBin, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime_direct"], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
  await Promise.all(ccJobs.map(([src, flags], i) =>
    execFileAsync("cc", ["-O2", ...flags, "-c", path.join(src.startsWith("/") ? "" : repoRoot, src), "-o", objs[i]], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 })
  ));
  driverBin = path.join(buildDir, "core_runtime_stdio");
  await execFileAsync("cc", ["-O2", ...objs, staticLib, lib, ...extra, ...secureLibs, "-lpthread", "-lm", "-ldl", "-o", driverBin], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
}

function resolveShellLibDir() {
  if (process.env.E2E_PION_SHELL_LIB_DIR) return process.env.E2E_PION_SHELL_LIB_DIR;
  if (shellLibDir) return shellLibDir;
  return path.dirname(findShellLib().lib);
}

function writeBridgeProject(bridgeDir) {
  fs.mkdirSync(path.join(bridgeDir, "src"), { recursive: true });
  const p = (rel) => path.join(repoRoot, rel).replace(/\\/g, "/");
  const netRev = fs.readFileSync(path.join(repoRoot, "pion/station/TOOLCHAIN"), "utf8").trim();
  fs.writeFileSync(path.join(bridgeDir, "pion.toml"), `[package]
name = "fb241_pion_bridge"
version = "0.1.0"

[dependencies]
host_shim = { path = "${p("pion/station/packages/host_shim")}" }
host_vault = { path = "${p("pion/station-host/host_vault")}" }
host_native = { path = "${p("pion/station-host/host_native")}" }
host_runtime = { path = "${p("pion/station-host/host_runtime")}" }
sql_db = { path = "${p("pion/station/packages/sql_db")}" }
station_cloud = { path = "${p("pion/station-main/packages/station_cloud")}" }
station_rules_bridge = { path = "${p("pion/station-main/packages/station_rules_bridge")}" }
station_sys = { path = "${p("pion/station-main/packages/station_sys")}" }
station_vault = { path = "${p("pion/station-main/packages/station_vault")}" }
base_codec = { path = "${p("pion/base/packages/base_codec")}" }
form = { path = "${p("pion/rules/packages/form")}" }
lock = { path = "${p("pion/rules/packages/lock")}" }
http1 = { git = "https://github.com/AFK-surf/pion-packages.git", tag = "http1-v0.2.1", subdir = "packages/http1" }
net = { git = "https://github.com/AFK-surf/pion.git", rev = "${netRev}", subdir = "std/net" }

[link.linux]
libs = ["pthread", "sqlite3"]

[link.macos]
libs = ["pthread", "sqlite3"]

[native]
allow_deps = ["crypto_accel", "fs", "os", "proc", "rand"]
`);
  fs.copyFileSync(path.join(repoRoot, "pion/station-host/host_vault/tests/pion.lock"), path.join(bridgeDir, "pion.lock"));
  fs.writeFileSync(path.join(bridgeDir, "src/main.pion"), BRIDGE_MAIN_PION.trimStart());
}

async function buildPionBridge(outPath = null) {
  if (!outPath) {
    const preBridge = process.env.FB241_PION_BRIDGE_BIN;
    if (preBridge && fs.existsSync(preBridge)) {
      bridgeBin = preBridge;
      return;
    }
  }
  const ownDir = outPath ? fs.mkdtempSync(path.join(os.tmpdir(), "fb241-bridge-build-")) : buildDir;
  const bridgeDir = path.join(ownDir, "pion_bridge");
  try {
    writeBridgeProject(bridgeDir);
    const target = outPath ? path.resolve(outPath) : path.join(ownDir, "fb241_pion_bridge");
    const buildEnv = { ...process.env };
    buildEnv.LIBRARY_PATH = process.env.E2E_PION_SHELL_LIB_DIR || process.env.LIBRARY_PATH || resolveShellLibDir();
    await execFileAsync(pioncBin, ["build", "-o", target, bridgeDir], { cwd: repoRoot, env: buildEnv, maxBuffer: 16 * 1024 * 1024 });
    bridgeBin = target;
  } finally {
    if (outPath) fs.rmSync(ownDir, { recursive: true, force: true });
  }
}

class PionStation {
  constructor(stationId, workspaces, opts = {}) {
    this.id = stationId;
    this.workspaces = workspaces;
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), `fb241-pion-st-${stationId}-`));
    fs.mkdirSync(path.join(this.dir, "mesh"), { recursive: true });
    fs.mkdirSync(path.join(this.dir, "move"), { recursive: true });
    const ws0 = workspaces[0];
    const members = opts.members ?? [{ sub: SUB, email: EMAIL, role: "owner" }];
    fs.writeFileSync(path.join(this.dir, "mesh", "cloud.json"), JSON.stringify({
      workspace: ws0,
      station: stationId,
      name: `Station ${stationId}`,
      origin: "http://127.0.0.1:1",
      peers: [],
      joined: workspaces.slice(1).map((w) => ({ workspace: w, name: w, role: "owner", members })),
      revocations: [],
      members,
    }));
    fs.writeFileSync(path.join(this.dir, "mesh", "person-chains.json"), JSON.stringify({ chains: opts.chains ?? {} }));
    fs.writeFileSync(path.join(this.dir, "mesh", "seen-devices.json"), JSON.stringify(
      opts.seenDevices ?? members.map((m) => ({ workspace: ws0, sub: m.sub, email: m.email, role: m.role, last_seen: 2000 })),
    ));
    if (opts.lockOff) {
      fs.writeFileSync(path.join(this.dir, "mesh", "lock.json.off"), JSON.stringify(opts.lockOff));
    }
    this.sseClients = new Set();
    this.eventSeq = 0;
    this.seq = 1;
    this.buf = "";
    this.waiters = new Map();
    this.stderr = "";
    const libEnvKey = process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    const libDir = resolveShellLibDir();
    const childEnv = { ...process.env };
    if (libDir) childEnv[libEnvKey] = childEnv[libEnvKey] ? `${libDir}:${childEnv[libEnvKey]}` : libDir;
    this.proc = spawn(bridgeBin, [], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    this.proc.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      this.stderr += s;
      if (process.env.FB241_TRACE) process.stderr.write(`pion! ${s}`);
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w.resolve(msg); }
      }
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", (code, sig) => {
      const err = new Error(`pion bridge exited (${code ?? sig}): ${this.stderr.slice(-1500)}`);
      for (const [, w] of this.waiters) w.reject(err);
      this.waiters.clear();
      resolve();
    }));
  }
  ask(cmd, payload = {}, timeoutMs = 20_000) {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`pion bridge timeout ${cmd}#${id}: ${this.stderr.slice(-1000)}`));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
    });
  }
  emitEvents(events) {
    if (!Array.isArray(events)) return;
    for (const ev of events) {
      this.eventSeq += 1;
      const payload = `id: st.${this.eventSeq}\nevent: ${ev.name}\ndata: ${JSON.stringify(ev.data)}\n\n`;
      const targetWs = ev.to?.workspace;
      for (const c of this.sseClients) {
        if (!targetWs || c.ws === targetWs) c.res.write(payload);
      }
    }
  }
  async start() {
    const r = await this.ask("init", { data: this.dir, station: this.id, ws: this.workspaces[0], email: EMAIL });
    assert.equal(r.ok, true, `pion init failed: ${JSON.stringify(r)}`);
  }
  async member(m, method, rest, query = "", raw = "") {
    const ans = await this.ask("member", { member: m, method, rest, query, raw });
    this.emitEvents(ans.events);
    return { status: ans.status, body: ans.body, events: ans.events ?? [] };
  }
  resetsFromDb(ws = this.workspaces[0], sub = SUB) {
    return this.rowsFromDb("SELECT ws, sub, gen, hash, prev, from_root, to_root, device, at, body FROM vault_resets WHERE ws=? AND sub=? ORDER BY gen, hash", ws, sub);
  }
  vaultsFromDb(ws = this.workspaces[0]) {
    return this.rowsFromDb("SELECT id FROM vaults WHERE ws=? ORDER BY id", ws);
  }
  rowsFromDb(sql, ...args) {
    const dbPath = path.join(this.dir, "stillfail.db");
    for (let attempt = 0; attempt < 20; attempt++) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        return db.prepare(sql).all(...args);
      } catch (e) {
        if (e?.code === "ERR_SQLITE_ERROR" && String(e.message).includes("locked") && attempt < 19) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          continue;
        }
        throw e;
      } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
    return [];
  }
  async close() {
    for (const c of this.sseClients) { try { c.res.end(); } catch { /* ignore */ } }
    this.sseClients.clear();
    if (this.proc.exitCode === null) {
      try { await this.ask("quit", {}, 2000); } catch { /* ignore */ }
      try { this.proc.stdin.end(); } catch { /* ignore */ }
      let t;
      await Promise.race([this.exited, new Promise((r) => { t = setTimeout(r, 2000); })]).finally(() => clearTimeout(t));
      if (this.proc.exitCode === null) {
        this.proc.kill("SIGKILL");
        await this.exited;
      }
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

class Core {
  constructor(dataDir, origin, extraEnv = {}) {
    const libDirs = [path.join(repoRoot, "client/target/debug"), shellLibDir].join(":");
    const env = { ...process.env, DYLD_LIBRARY_PATH: libDirs, LD_LIBRARY_PATH: libDirs, STILLFAIL_KEYS_IN_FILES: "1", ...extraEnv };
    if (process.platform === "linux") {
      const socket = Buffer.from(path.join(buildDir, "no-session-bus")).toString("hex").replace(/../g, "%$&");
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${socket}`;
    }
    this.proc = spawn(driverBin, [dataDir, origin], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      this.stderr += s;
      if (process.env.FB241_TRACE) process.stderr.write(`core! ${s}`);
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (process.env.FB241_TRACE) console.error(`core< ${line.slice(0, 400)}`);
        this.messages.push(msg);
        this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
      }
    });
    this.exited = new Promise((resolve) => this.proc.once("exit", (code, signal) => {
      this.exitError = new Error(`core_runtime_stdio ended (${code ?? signal}): ${this.stderr.slice(-2000)}`);
      for (const w of this.waiters.splice(0)) w.reject(this.exitError);
      resolve();
    }));
  }
  send(obj) { this.proc.stdin.write(`${JSON.stringify(obj)}\n`); }
  waitFor(pred, label = "message", timeoutMs = 20_000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    if (this.exitError) return Promise.reject(this.exitError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`timed out waiting for ${label}; stderr=${this.stderr.slice(-1000)}; tail=${JSON.stringify(this.messages.slice(-6))}`));
      }, timeoutMs);
      const waiter = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); } };
      this.waiters.push(waiter);
    });
  }
  async call(id, call, params = {}, timeoutMs = 20_000) {
    this.send({ id, call, params });
    return await this.waitFor((m) => m.id === id && ("ok" in m || "error" in m), `${call}#${id}`, timeoutMs);
  }
  async stop() {
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    let t;
    await Promise.race([this.exited, new Promise((r) => { t = setTimeout(r, 3000); })]).finally(() => clearTimeout(t));
    if (this.proc.exitCode === null) {
      this.proc.kill("SIGKILL");
      await this.exited;
    }
  }
}

function seedCoreAccount(dataDir, access, refresh, wsList = [WS]) {
  fs.mkdirSync(dataDir, { recursive: true });
  const devFile = path.join(dataDir, "device");
  if (!fs.existsSync(devFile)) fs.writeFileSync(devFile, randomBytes(32), { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, "accounts"), JSON.stringify([{
    sub: SUB, email: EMAIL, name: NAME, picture: "", access, refresh, access_expires: 1900000000,
    session: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  }]));
  keepStorage(dataDir, "device/prefs", { device: { workspace: wsList[0] } });
  keepStorage(dataDir, "device/choice", { workspaceOwners: Object.fromEntries(wsList.map((w) => [w, SUB])) });
}

function createFakeCloudPersonalLock() {
  let activeEntries = [];
  const replaced = new Map();
  const headOf = (es) => {
    if (!es || es.length === 0) return null;
    const last = es[es.length - 1];
    return { genesis: entryHash(es[0]), seq: last.seq, hash: entryHash(last), at: last.at };
  };
  return {
    getActive: () => activeEntries,
    getState(root) {
      if (root) {
        const ah = headOf(activeEntries);
        if (ah && ah.genesis === root) return { head: ah, entries: activeEntries, serves: ["person-retire"] };
        const arch = replaced.get(root);
        if (arch) return { head: headOf(arch), entries: arch, serves: ["person-retire"] };
        return { head: null, entries: [], serves: ["person-retire"] };
      }
      return { head: headOf(activeEntries), entries: activeEntries, serves: ["person-retire"] };
    },
    post(body) {
      const entries = Array.isArray(body?.entries) ? body.entries : [];
      if (entries.length === 0) return { status: 400, body: { error: "empty" } };
      const ah = headOf(activeEntries);
      if (typeof body?.root === "string" && body.root.length > 0 && ah?.genesis !== body.root) {
        const prev = replaced.get(body.root) ?? [];
        const merged = [...prev];
        for (const e of entries) {
          const h = entryHash(e);
          if (!merged.some((x) => entryHash(x) === h)) merged.push(e);
        }
        replaced.set(body.root, merged);
        return { status: 200, body: { head: headOf(merged), entries: merged, changed: merged.length !== prev.length } };
      }
      // Allow concurrent `replace` of the prior 64-hex root (or empty/"outside") so two Cores can race at Station `PUT /vault/reset`.
      if (typeof body?.replace === "string" && body.replace.length > 0) {
        if (!ah || ah.genesis === body.replace || body.replace === "outside" || body.replace.length === 64) {
          if (ah && activeEntries.length > 0) replaced.set(ah.genesis, activeEntries);
          activeEntries = [...entries];
          return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
        }
        if (ah.genesis === entryHash(entries[0])) {
          return { status: 200, body: { head: ah, entries: activeEntries, changed: false } };
        }
        return { status: 409, body: { error: "lock_conflict", head: ah, entries: activeEntries } };
      }
      if (entries[0]?.seq === 0) {
        if (!ah) {
          activeEntries = [...entries];
          return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
        }
        if (ah.genesis === entryHash(entries[0])) {
          return { status: 200, body: { head: ah, entries: activeEntries, changed: false } };
        }
        return { status: 409, body: { error: "lock_conflict", head: ah, entries: activeEntries } };
      }
      if (ah && entries[0]?.seq === ah.seq + 1 && entries[0]?.prev === ah.hash) {
        activeEntries = [...activeEntries, ...entries];
        return { status: 200, body: { head: headOf(activeEntries), entries: activeEntries, changed: true } };
      }
      if (ah && entries.every((e) => activeEntries.some((x) => entryHash(x) === entryHash(e)))) {
        return { status: 200, body: { head: ah, entries: activeEntries, changed: false } };
      }
      return { status: 409, body: { error: "lock_conflict", head: ah, entries: activeEntries } };
    },
  };
}

function startProxyForDevice(station, cloudLock, workspaces, stationListForWs, opts = {}) {
  let boundDevice = opts.device ?? "";
  let listeningPort = 0;
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const buf = Buffer.concat(chunks);
      const raw = buf.toString("utf8");
      const url = new URL(req.url, `http://127.0.0.1:${listeningPort || server.address()?.port || 0}`);
      const p = url.pathname;
      const ws = opts.wsOverride ?? url.searchParams.get("workspace") ?? workspaces[0];
      const rec = { method: req.method, path: p, search: url.search, raw, status: 0, body: "" };
      seen.push(rec);
      const sendJson = (status, obj, extraHeaders = {}) => {
        const s = typeof obj === "string" ? obj : JSON.stringify(obj);
        rec.status = status;
        rec.body = s;
        if (process.env.FB241_TRACE) {
          console.error(`http ${req.method} ${p}${url.search} -> ${status}${p === "/vault/reset" || p === "/lock/person" ? ` req=${raw.slice(0, 220)} res=${s.slice(0, 220)}` : ""}`);
        }
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json", "stillfail-build": BUILD, ...extraHeaders });
        res.end(s);
      };
      try {
        if (opts.intercept) {
          const hit = await opts.intercept({ req, res, method: req.method, path: p, url, raw, buf, ws, sendJson, getDevice: () => boundDevice });
          if (hit) return;
        }
        if (p === "/v1/me" && req.method === "GET") {
          return sendJson(200, {
            user: { sub: SUB, email: EMAIL, name: NAME },
            workspaces: workspaces.map((id) => ({ id, name: `WS ${id}`, role: "owner", created_at: 1700000000, stations: stationListForWs(id).length, members: 1 })),
            relay_urls: [],
            invitations: [],
          });
        }
        const wsMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(p);
        if (wsMatch && req.method === "GET") {
          const wid = wsMatch[1];
          const sts = stationListForWs(wid);
          return sendJson(200, { id: wid, name: `WS ${wid}`, rev: 1, role: "owner", members: [{ sub: SUB, email: EMAIL, role: "owner" }], stations: sts });
        }
        if (p === "/v1/me/personal-lock" && req.method === "GET") {
          return sendJson(200, cloudLock.getState(url.searchParams.get("root") || undefined));
        }
        if (p === "/v1/me/personal-lock" && req.method === "POST") {
          const body = JSON.parse(raw || "{}");
          if (Array.isArray(body?.entries) && body.entries[0]?.body?.device?.id && !boundDevice) {
            boundDevice = body.entries[0].body.device.id;
          }
          const ans = cloudLock.post(body);
          return sendJson(ans.status, ans.body);
        }
        if (p === "/v1/auth/sessions" && req.method === "GET") {
          return sendJson(200, { sessions: [{ id: "01J0000000000000000000SESS", name: "Live", created_at: 1700000000, expires_at: 1900000000, refresh_expires_at: 1900000000, current: true }] });
        }
        if (p === "/v1/presence" && req.method === "POST") {
          res.writeHead(204);
          return res.end();
        }
        if (p === "/events" && req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "stillfail-build": BUILD });
          res.write(": connected\n\n");
          const client = { res, ws };
          station.sseClients.add(client);
          res.on("close", () => station.sseClients.delete(client));
          return;
        }
        if (p === "/station-marks" || p === "/sidebar-order" || p === "/ws-records") {
          return sendJson(200, p === "/ws-records" ? { rev: 0, viewer: "", rows: [] } : { marks: {}, orders: {} });
        }
        if (p === "/threads" && req.method === "GET") return sendJson(200, { threads: [] });
        if (p === "/lock/person") {
          if (req.method === "GET") {
            const ans = await station.ask("lock_person_get", { sub: SUB, workspace: ws });
            return sendJson(ans.status, ans.body);
          }
          if (req.method === "POST") {
            try {
              const parsed = JSON.parse(raw || "{}");
              if (Array.isArray(parsed?.chain) && parsed.chain[0]?.body?.device?.id && !boundDevice) {
                boundDevice = parsed.chain[0].body.device.id;
              }
            } catch { /* ignore */ }
            const ans = await station.ask("lock_person_post", { sub: SUB, workspace: ws, raw });
            return sendJson(ans.status, ans.body);
          }
          return sendJson(405, { error: "GET or POST" });
        }
        if (p === "/lock") {
          return sendJson(200, { entries: [], head: null, serves: ["person", "devices", "device-keys", "told", "forks", "bodies", "logs", "builds", "carried", "bind", "rootout", "heads", "person-retire", "moved-return", "vault-reset"] });
        }
        if (p.startsWith("/vault/")) {
          const rest = p.slice("/vault".length);
          const member = { sub: SUB, email: EMAIL, workspace: ws, role: "owner", device: boundDevice || "unregistered" };
          const ans = await station.member(member, req.method, rest, url.search ? url.search.slice(1) : "", raw);
          return sendJson(ans.status, ans.body);
        }
        return sendJson(404, { error: "not_found" });
      } catch (e) {
        return sendJson(500, { error: String(e?.stack || e) });
      }
    });
  });
  server.on("upgrade", (req, socket) => {
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
    const protocol = offered.find((s) => s === "stillfail-events") || "stillfail-events";
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
    socket.on("error", () => {});
  });
  const sockets = new Set();
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      listeningPort = server.address().port;
      resolve({
        origin: `http://127.0.0.1:${listeningPort}`,
        seen,
        getDevice: () => boundDevice,
        setDevice: (d) => { boundDevice = d; },
        close: () => new Promise((r) => {
          for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
          sockets.clear();
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

async function primeCoreWorkspaces(dataDir, wsList, stationListForWs) {
  const dbPath = path.join(dataDir, "databases", `account-${SUB}.db`);
  if (!fs.existsSync(dbPath)) {
    const tmp = new Core(dataDir, "");
    await tmp.waitFor((m) => m.id === 0 && m.auth, "prime core startup");
    tmp.proc.stdin.end();
    await tmp.exited;
  }
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    const stmt = db.prepare("INSERT OR REPLACE INTO workspace(id, json) VALUES (?, ?)");
    for (const w of wsList) {
      stmt.run(w, JSON.stringify({ id: w, name: `WS ${w}`, role: "owner", stations: stationListForWs(w) }));
    }
  } finally {
    db.close();
  }
}

async function waitUntil(pred, label, timeoutMs = 15_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await pred()) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ClientCore opens its account SQLite DB with PRAGMA locking_mode = EXCLUSIVE, so test code cannot readHeld()
// while Core is running. Waiting for GET /vault/cross-uses after a matching 200 GET /vault/boxes proves Core already
// ran vault_take_chains -> vault_take_reset_meta_inner (persisting resetSafeRootsByStation) in vault_took_station.
async function waitForBoxesSafeRoot(proxy, matchBody, startIdx, label, timeoutMs = 15_000) {
  await waitUntil(() => {
    const boxesIdx = proxy.seen.findIndex(
      (e, i) => i >= startIdx && e.method === "GET" && e.path === "/vault/boxes" && e.status === 200 && matchBody(e.body),
    );
    if (boxesIdx < 0) return false;
    return proxy.seen.slice(boxesIdx + 1).some((e) => e.method === "GET" && e.path === "/vault/cross-uses");
  }, label, timeoutMs, 50);
}

async function bootCore(dataDir, origin, stationId, ws = WS, prime = null, proxy = null, expectRoot = "") {
  if (prime) await primeCoreWorkspaces(dataDir, prime.workspaces, prime.stationListForWs);
  const seenBefore = proxy ? proxy.seen.length : 0;
  const core = new Core(dataDir, origin);
  try {
    await core.waitFor((m) => m.id === 0 && m.auth, "core startup");
    const devRes = await core.call(1, "client.device", { app: "desktop", build: BUILD });
    assert.ok(!devRes.error, JSON.stringify(devRes));
    const conn = await core.call(2, "station.connect", { station: stationId, workspace: ws });
    assert.ok(!conn.error, JSON.stringify(conn));
    let probeId = 500;
    if (proxy) {
      await waitUntil(() => {
        const fresh = proxy.seen.slice(seenBefore);
        const sawMe = fresh.some((e) => e.method === "GET" && e.path === "/v1/me" && e.status === 200);
        const sawWs = fresh.some((e) => e.method === "GET" && e.path === `/v1/workspaces/${ws}` && e.status === 200);
        const sawPerson = fresh.some((e) => e.method === "GET" && e.path === "/lock/person" && e.status === 200);
        const sawBoxes = fresh.some((e) => e.method === "GET" && e.path === "/vault/boxes" && e.status === 200);
        if ((prime && (!sawMe || !sawWs)) || !sawPerson || !sawBoxes) return false;
        if (expectRoot) {
          const boxesHit = fresh.some((e) => e.method === "GET" && e.path === "/vault/boxes" && e.status === 200 && e.body.includes(expectRoot));
          const personHit = fresh.some((e) => e.method === "GET" && e.path === "/lock/person" && e.status === 200 && e.body.includes(expectRoot));
          const lockHit = fresh.some((e) => e.method === "GET" && e.path === "/v1/me/personal-lock" && e.status === 200 && e.body.includes(expectRoot));
          return boxesHit || personHit || lockHit;
        }
        return true;
      }, `core startup HTTP sync (${stationId}${expectRoot ? `:${expectRoot.slice(0, 8)}` : ""})`, 15_000, 50);
    }
    // Subscribing to lockLive triggers read_personal_shown(ws) so own.checking actually settles (lock.state alone never triggers it).
    core.send({ id: 499, subscribe: { topic: "lockLive", workspace: ws } });
    try {
      await waitUntil(async () => {
        const ls = await core.call(probeId++, "lock.state", { workspace: ws });
        if (ls.error || !ls.ok) return false;
        return !ls.ok.own?.checking;
      }, `core startup sync (${stationId}${expectRoot ? `:${expectRoot.slice(0, 8)}` : ""})`, 15_000, 200);
    } finally {
      if (core.proc.exitCode === null) {
        try { core.send({ id: 499, unsubscribe: true }); } catch { /* ignore */ }
      }
    }
    return core;
  } catch (e) {
    await core.stop();
    throw e;
  }
}

function readHeld(dataDir, ws = WS) {
  const dbPath = path.join(dataDir, "databases", `account-${SUB}.db`);
  if (!fs.existsSync(dbPath)) return null;
  for (let attempt = 0; attempt < 20; attempt++) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
      const row = db.prepare("SELECT json FROM workspace_pref WHERE workspace = ? AND key = 'vault'").get(ws);
      return row ? JSON.parse(row.json) : null;
    } catch (e) {
      if (e?.code === "ERR_SQLITE_ERROR" && String(e.message).includes("locked") && attempt < 4) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      throw e;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  return null;
}

function ensurePionReader() {
  if (process.env.STILLFAIL_PION_READER && fs.existsSync(process.env.STILLFAIL_PION_READER)) return;
  const base = path.join(os.homedir(), ".cache", "stillfail-native", "pion-reader");
  if (fs.existsSync(base)) {
    const cands = fs.readdirSync(base)
      .map((d) => path.join(base, d, process.platform === "win32" ? "stillfail-pion.exe" : "stillfail-pion"))
      .filter((p) => fs.existsSync(p))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (cands.length > 0) process.env.STILLFAIL_PION_READER = cands[0];
  }
}

const writeBridgeDirArgIdx = process.argv.indexOf("--write-bridge-dir");
if (writeBridgeDirArgIdx >= 0) {
  const outDir = process.argv[writeBridgeDirArgIdx + 1];
  if (!outDir) throw new Error("--write-bridge-dir requires an output directory");
  writeBridgeProject(path.resolve(outDir));
  process.exit(0);
}

const buildBridgeArgIdx = process.argv.indexOf("--build-bridge-only");
if (buildBridgeArgIdx >= 0) {
  const outPath = process.argv[buildBridgeArgIdx + 1];
  if (!outPath) throw new Error("--build-bridge-only requires an output path");
  await buildPionBridge(outPath);
  process.exit(0);
}

before(async () => {
  ensurePionReader();
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-core-pion-"));
  await buildCoreDriver();
  await buildPionBridge();
});

after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

test("FB-241 R5 Core<->Pion E2E (1)+(2): real competing ClientCore 409, interrupted publish_cert -> revert -> resume 409 clears WAL, idempotent 200", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp-c-"));
  let holdBReset = false;
  let bResetHeld = false;
  const bResetWaiters = [];
  const releaseBReset = () => {
    holdBReset = false;
    for (const r of bResetWaiters.splice(0)) r();
  };
  let failBoxPut = false;
  let proxyA;
  let proxyB;
  let proxyC;
  let coreA;
  let coreB;
  let coreC;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList, {
      intercept: async ({ method, path: p, sendJson }) => {
        if (holdBReset && method === "PUT" && p === "/vault/reset") {
          bResetHeld = true;
          await new Promise((r) => { bResetWaiters.push(r); });
          return false;
        }
        if (failBoxPut && method === "PUT" && p === "/vault/boxes") {
          failBoxPut = false;
          sendJson(400, { error: "injected publish_cert refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"));
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"));
    seedCoreAccount(dirC, jwtLike("access"), jwtLike("refresh"));

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootA);
    holdBReset = true;
    const bRaceP = coreB.call(11, "vault.reset", { workspace: WS });
    bRaceP.catch(() => {});
    await waitUntil(() => bResetHeld, "coreB PUT /vault/reset held in proxy");
    const cReset = await coreC.call(11, "vault.reset", { workspace: WS });
    assert.ok(cReset.ok?.state === "unlocked" && cReset.ok?.gen === 1 && cReset.ok?.from === rootA, `coreC gen=1 reset failed: ${JSON.stringify(cReset)}`);
    releaseBReset();
    const bRace = await bRaceP;
    assert.equal(bRace.error?.code, "vault_reset_conflict", `expected competing coreB vault_reset_conflict: ${JSON.stringify(bRace)}`);
    assert.ok(proxyB.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.status === 409), "expected real HTTP 409 on competing coreB PUT /vault/reset");
    assert.ok(!proxyB.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.raw && JSON.parse(e.raw).mode === "sync"), "unconfirmed interactive put_reset must never replay via mode:sync");
    await coreB.stop();
    const heldBAfterRace = readHeld(dirB);
    assert.ok(!heldBAfterRace?.resetWal, `losing coreB WAL must be cleared: ${JSON.stringify(heldBAfterRace?.resetWal)}`);
    const mergedB = heldBAfterRace?.vaultResets?.[SUB] ?? [];
    assert.ok(mergedB.some((r) => r.gen === 1 && r.to === cReset.ok.to && r.from === rootA), `losing coreB must merge C's winning gen=1 reset (${cReset.ok.to}): ${JSON.stringify(mergedB)}`);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB, cReset.ok.to);
    let readyProbe = 700;
    await waitUntil(async () => {
      const vs = await coreB.call(readyProbe++, "vault.state", { workspace: WS });
      return Boolean(vs.ok && vs.ok.latestResetGen === 1 && !(vs.ok.legacyStations?.length));
    }, "restarted coreB vault.state reflects gen=1 and servesReset");
    failBoxPut = true;
    const resetInt = await coreB.call(12, "vault.reset", { workspace: WS });
    assert.ok(resetInt.error, `expected interrupted reset: ${JSON.stringify(resetInt)}`);
    assert.match(String(resetInt.error?.message ?? ""), /injected publish_cert refusal/, `expected injected publish_cert refusal: ${JSON.stringify(resetInt)}`);
    assert.equal(failBoxPut, false, "failBoxPut must have been consumed by PUT /vault/boxes");
    const resetsAfter2 = st1.resetsFromDb();
    assert.equal(resetsAfter2.length, 2, "gen=1 and gen=2 committed on real Pion station");
    const gen2Row = resetsAfter2.find((r) => r.gen === 2);
    assert.ok(gen2Row && /^[0-9a-f]{64}$/.test(gen2Row.from_root));
    const gen2Body = JSON.parse(gen2Row.body);

    await coreB.stop();
    const wal1 = readHeld(dirB)?.resetWal;
    assert.equal(wal1?.step, "publish_cert", `expected publish_cert WAL: ${JSON.stringify(wal1)}`);
    assert.equal(wal1?.gen, 2);

    let probeId = 850;
    await waitUntil(async () => {
      const st = await coreC.call(probeId++, "vault.state", { workspace: WS });
      return st.ok?.canRevertReset === true;
    }, "coreC observes live SSE vault-reset and enables canRevertReset");
    const revC = await coreC.call(13, "vault.revertReset", { workspace: WS });
    assert.ok(revC.ok && !revC.error && revC.ok.gen === 3, `revertReset failed: ${JSON.stringify(revC)}`);
    const resetsAfter3 = st1.resetsFromDb();
    assert.equal(resetsAfter3.length, 3, "gen=3 revert committed on real Pion station");
    const gen3Body = JSON.parse(resetsAfter3.find((r) => r.gen === 3).body);

    const r409 = await fetch(`${proxyB.origin}/vault/reset?workspace=${WS}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: gen2Body }),
    });
    assert.equal(r409.status, 409, "stale gen=2 replay must return 409");
    const b409 = await r409.json();
    assert.equal(b409.code, "vault_reset_conflict");
    assert.equal(b409.winner?.gen, 3);

    const rIdem = await fetch(`${proxyC.origin}/vault/reset?workspace=${WS}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: gen3Body }),
    });
    assert.equal(rIdem.status, 200, "winning gen=3 replay must return 200");
    const bIdem = await rIdem.json();
    assert.equal(bIdem.idempotent, true);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB vault.state ready in resetting state before resume");
    const resumeB = await coreB.call(14, "vault.reset", { workspace: WS });
    assert.ok(resumeB.error && /conflict|vault_reset_conflict|another/i.test(JSON.stringify(resumeB.error)), `expected conflict on resume: ${JSON.stringify(resumeB)}`);
    await coreB.stop();
    coreB = null;
    assert.ok(!readHeld(dirB)?.resetWal, "WAL cleared after 409 conflict on resume");
  } finally {
    releaseBReset?.();
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await st1.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test("FB-241 R4 Core<->Pion E2E (3): A->B reset -> 24-word recovery B->B2 -> real Pion VaultDoor::save (no 409) + unlocked", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp3-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp3-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp3-c-"));
  let proxyA;
  let proxyB;
  let proxyC;
  let coreA;
  let coreB;
  let coreC;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"));
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"));
    seedCoreAccount(dirC, jwtLike("access"), jwtLike("refresh"));

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked", `resetB: ${JSON.stringify(resetB)}`);
    const words = resetB.ok.words;
    await coreB.stop();
    coreB = null;

    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, resetB.ok.to);
    const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
    assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
    const stC = await coreC.call(13, "vault.state", { workspace: WS });
    assert.equal(stC.ok?.state, "unlocked", `recovering device vault.state must be unlocked: ${JSON.stringify(stC)}`);

    const saved = await st1.ask("save", {
      token: "tok-s1",
      workspace: WS,
      home: WS,
      args: { name: "API Token", about: "Token for E2E verification", kind: "token", reason: "FB-241 R4 Pion E2E check", value: "tok-pion-e2e-123", cwd: st1.dir },
    });
    assert.ok(saved.ok?.requestId, `VaultDoor::save failed after A->B->B2: ${JSON.stringify(saved)}`);
    const db = new DatabaseSync(path.join(st1.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = db.prepare("SELECT body FROM vault_requests WHERE ws=? AND id=?").get(WS, saved.ok.requestId);
      const body = JSON.parse(row.body);
      assert.ok(Array.isArray(body.sealed) && body.sealed.some((s) => s.device === proxyC.getDevice()), `expected sealed entry for B2 (${proxyC.getDevice()}): ${row.body}`);
    } finally {
      db.close();
    }
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await st1.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }
});

test("FB-241 R4 Core<->Pion E2E (4): 2-station offline replay clears resetPending to 0", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  const st2 = new PionStation(ST2, [WS]);
  await st1.start();
  await st2.start();
  const stList1First = () => [{ id: ST1, name: "Station One", online: true }, { id: ST2, name: "Station Two", online: false }];
  const stList2First = () => [{ id: ST2, name: "Station Two", online: true }, { id: ST1, name: "Station One", online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp4-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp4-b-"));
  let proxyA;
  let proxyB1;
  let proxyB2;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList1First);
    proxyB1 = await startProxyForDevice(st1, cloudLock, [WS], stList1First);
    proxyB2 = await startProxyForDevice(st2, cloudLock, [WS], stList2First);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"));
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"));

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB1.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyB1, rootA);
    const rPartial = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.equal(rPartial.ok?.state, "partial", `expected partial with st-2 offline: ${JSON.stringify(rPartial)}`);
    await coreB.stop();
    assert.ok(readHeld(dirB)?.resetPending?.[SUB], "resetPending recorded while st-2 offline");

    proxyB2.setDevice(proxyB1.getDevice());
    const accDb = new DatabaseSync(path.join(dirB, "databases", `account-${SUB}.db`), { timeout: 5000 });
    try {
      accDb.prepare("UPDATE workspace SET json = ? WHERE id = ?").run(JSON.stringify({ id: WS, name: `WS ${WS}`, role: "owner", stations: stList2First() }), WS);
    } finally {
      accDb.close();
    }
    coreB = await bootCore(dirB, proxyB2.origin, ST2, WS, null, proxyB2);
    await waitUntil(() => st2.resetsFromDb().length === 1, "Station 2 persisted replayed gen=1 reset in db2");
    const syncPut = proxyB2.seen.find((e) => e.method === "PUT" && e.path === "/vault/reset");
    assert.ok(syncPut && JSON.parse(syncPut.raw).mode === "sync", `expected mode:"sync" replay to Station 2: ${JSON.stringify(syncPut)}`);
    await waitUntil(() => proxyB2.seen.some((e) => e.method === "PUT" && e.path === "/vault/reset" && e.status === 200), "Station 2 replay HTTP 200");
    let stProbe = 900;
    await waitUntil(async () => {
      const vs = await coreB.call(stProbe++, "vault.state", { workspace: WS });
      return Boolean(vs.ok && !(vs.ok.blockedStations?.length) && !(vs.ok.legacyStations?.length));
    }, "vault.state reflects cleared resetPending after Station 2 replay", 15_000, 100);
    await coreB.stop();
    coreB = null;
    assert.ok(!readHeld(dirB)?.resetPending?.[SUB], `resetPending must clear to 0 after Station 2 replay: ${JSON.stringify(readHeld(dirB)?.resetPending)}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await proxyA?.close();
    await proxyB1?.close();
    await proxyB2?.close();
    await st1.close();
    await st2.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("FB-241 R4 Core<->Pion E2E (5)+(6): cold-start finish_handover, Sync retired to, safe_root escape, and teammate A->B->C with omitted B", { timeout: 90_000 }, async () => {
  const gA = makePersonGenesis(SUB, 11, 12, 1000);
  const gB = makePersonGenesis(SUB, 21, 22, 1100);
  const gB2 = makePersonGenesis(SUB, 31, 32, 1200);
  const gA2 = makePersonGenesis(SUB, 41, 42, 1300);
  const gSafe = makePersonGenesis(SUB, 51, 52, 900);
  const gX = makePersonGenesis(SUB, 61, 62, 950);
  const recA = ed(seed32(211));
  const recB = ed(seed32(221));
  const recSafe = ed(seed32(251));
  const eA1 = makeRecoveryEntry(SUB, WS, 1, gA.root, 1001, gA.logK, gA.signK, recA, "", gA.root);
  const chARet = [...gA.chain, eA1, signPersonEntry(SUB, 2, entryHash(eA1), 1005, "chain.retire", { by: "device" }, gA.logK)];
  const chA2 = [...gA2.chain, makeRecoveryEntry(SUB, WS, 1, gA2.root, 1301, gA2.logK, gA2.signK, recA, gA.root, gA2.root)];
  const chB = [...gB.chain, makeRecoveryEntry(SUB, WS, 1, gB.root, 1101, gB.logK, gB.signK, recB, "", gB.root)];
  const chB2 = [...gB2.chain, makeRecoveryEntry(SUB, WS, 1, gB2.root, 1201, gB2.logK, gB2.signK, recB, gB.root, gB2.root)];
  const chSafe = [...gSafe.chain, makeRecoveryEntry(SUB, WS, 1, gSafe.root, 901, gSafe.logK, gSafe.signK, recSafe, "", gSafe.root)];

  // --- (5) Cold-start finish_handover seals carried pending save to B2 with zero prior HTTP calls ---
  const stHo = new PionStation("st-ho", [WS], {
    chains: { [gA.root]: chARet, [gB.root]: chB, [gB2.root]: chB2 },
  });
  await stHo.start();
  try {
    const { rec: rHo, hash: rHoHash } = signReset(WS, SUB, 1, "", gA.root, gB.root, gB.dev, 2000, gB.signK);
    const b2Box = boxPublic(seed32(194));
    const b2Cert = signBoxCert(WS, gB2.dev, b2Box, 200, gB2.signK);
    const db = new DatabaseSync(path.join(stHo.dir, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO vault_resets (ws, sub, gen, hash, prev, from_root, to_root, device, at, body) VALUES (?, ?, 1, ?, '', ?, ?, ?, 2000, ?)").run(WS, SUB, rHoHash, gA.root, gB.root, gB.dev, JSON.stringify(rHo));
      db.prepare("INSERT INTO vault_box_signers(ws, device, signer, body) VALUES (?, ?, json_extract(?3, '$.sig.key'), ?3)").run(WS, gB2.dev, JSON.stringify(b2Cert));
      const saveBody = JSON.stringify({ id: "req_ho_save", ws: WS, session: "s-1", owner: EMAIL, vault: "v_new", status: "pending", save: { kind: "token" }, sealed: [] });
      db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, 'req_ho_save', 's-1', 'pending', ?)").run(WS, saveBody);
    } finally {
      db.close();
    }
    const hoRes = await stHo.ask("handover_finish", {
      cold: true,
      boot: "boot-r4-e2e",
      carried: { unsaved: [["req_ho_save", { token: "ho-secret" }, [{ ws: WS, owner: EMAIL }]]] },
    });
    assert.equal(hoRes.ok, true, JSON.stringify(hoRes));
    const db2 = new DatabaseSync(path.join(stHo.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const sealedBody = db2.prepare("SELECT body FROM vault_requests WHERE ws=? AND id='req_ho_save'").get(WS).body;
      assert.ok(sealedBody.includes(gB2.dev) && sealedBody.includes('"secret"'), `expected cold-start handover save sealed to B2: ${sealedBody}`);
    } finally {
      db2.close();
    }
  } finally {
    await stHo.close();
  }

  // --- (6a) Sync mode accepts retired `to` (A) when caller is active on descendant A2 ---
  const stSync = new PionStation("st-sync", [WS], { chains: { [gSafe.root]: chSafe } });
  await stSync.start();
  try {
    const { rec: rRet } = signReset(WS, SUB, 1, "", gSafe.root, gA.root, gA.dev, 2100, gA.signK);
    const ansRet = await stSync.member(
      { sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: gA2.dev },
      "PUT", "/reset", `workspace=${WS}`,
      JSON.stringify({ mode: "sync", reset: rRet, toChain: chARet, chains: { [gA2.root]: chA2 } }),
    );
    assert.equal(ansRet.status, 200, `Sync mode retired to with caller active on A2 must return 200: ${ansRet.body}`);
  } finally {
    await stSync.close();
  }

  // --- (6b) Safe-mode-off ancestor-only `safe_root` escape hatch ---
  const admK = ed(seed32(39));
  const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
    owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
    members: [{ sub: SUB, email: EMAIL, role: "owner" }],
    devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
    passkeys: [], stations: [], gateways: [],
  }, admK);
  const gWsH = entryHash(gWs);
  const bindE = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: gSafe.root }, admK);
  const stEsc = new PionStation("st-esc", [WS], {
    chains: { [gSafe.root]: gSafe.chain, [gB.root]: gB.chain, [gX.root]: gX.chain },
    lockOff: { genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindE], aside: [] } } },
  });
  await stEsc.start();
  try {
    const { rec: g1Off, hash: g1OffH } = signReset(WS, SUB, 1, "", gB.root, gX.root, gX.dev, 1900, gX.signK);
    const { rec: g2Esc, hash: g2EscH } = signReset(WS, SUB, 2, g1OffH, gSafe.root, gB.root, gB.dev, 1950, gB.signK);
    // R6 preflight rejects interactive gen=1 that does not cover `safeRoot` with 409;
    // seed it via `mode: "sync"` (historical record prior to safe-mode off) to verify the gen=2 escape hatch.
    const a1Rej = await stEsc.member({ sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: gX.dev }, "PUT", "/reset", `workspace=${WS}`, JSON.stringify({ reset: g1Off, toChain: gX.chain }));
    assert.equal(a1Rej.status, 409, a1Rej.body);
    assert.ok(a1Rej.body.includes("vault_reset_conflict"), a1Rej.body);
    const a1 = await stEsc.member({ sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: gX.dev }, "PUT", "/reset", `workspace=${WS}`, JSON.stringify({ reset: g1Off, toChain: gX.chain, mode: "sync" }));
    assert.equal(a1.status, 200, a1.body);
    const a2 = await stEsc.member({ sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: gB.dev }, "PUT", "/reset", `workspace=${WS}`, JSON.stringify({ reset: g2Esc, toChain: gB.chain }));
    assert.equal(a2.status, 200, a2.body);
    assert.ok(a2.body.includes(g2EscH), a2.body);
  } finally {
    await stEsc.close();
  }

  // --- (6c) Teammate A -> B -> C with intermediate chain B omitted keeps teammate's root C on fresh ClientCore ---
  const bobA = makePersonGenesis(SUB_BOB, 71, 72, 1000);
  const bobB = makePersonGenesis(SUB_BOB, 81, 82, 1100);
  const bobC = makePersonGenesis(SUB_BOB, 91, 92, 1200);
  const bobCBox = boxPublic(seed32(195));
  const bobCCert = signBoxCert(WS, bobC.dev, bobCBox, 2100, bobC.signK);
  const { rec: br1, hash: br1H } = signReset(WS, SUB_BOB, 1, "", bobA.root, bobB.root, bobB.dev, 2000, bobB.signK);
  const { rec: br2, hash: br2H } = signReset(WS, SUB_BOB, 2, br1H, bobB.root, bobC.root, bobC.dev, 2100, bobC.signK);
  const cloudLock = createFakeCloudPersonalLock();
  const stMate = new PionStation("st-mate", [WS], {
    members: [{ sub: SUB, email: EMAIL, role: "owner" }, { sub: SUB_BOB, email: EMAIL_BOB, role: "member" }],
    chains: { [bobA.root]: bobA.chain, [bobC.root]: bobC.chain }, // bobB intentionally omitted!
  });
  await stMate.start();
  const dirAlice = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp6-a-"));
  let proxyAlice;
  let coreAlice;
  try {
    const db = new DatabaseSync(path.join(stMate.dir, "stillfail.db"), { timeout: 5000 });
    try {
      const ins = db.prepare("INSERT INTO vault_resets (ws, sub, gen, hash, prev, from_root, to_root, device, at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      ins.run(WS, SUB_BOB, 1, br1H, "", bobA.root, bobB.root, bobB.dev, 2000, JSON.stringify(br1));
      ins.run(WS, SUB_BOB, 2, br2H, br1H, bobB.root, bobC.root, bobC.dev, 2100, JSON.stringify(br2));
      db.prepare("INSERT INTO vault_box_signers(ws, device, signer, body) VALUES (?, ?, json_extract(?3, '$.sig.key'), ?3)").run(WS, bobC.dev, JSON.stringify(bobCCert));
    } finally {
      db.close();
    }
    const stList = () => [{ id: "st-mate", name: "Station Mate", online: true }];
    proxyAlice = await startProxyForDevice(stMate, cloudLock, [WS], stList);
    seedCoreAccount(dirAlice, jwtLike("access"), jwtLike("refresh"));
    coreAlice = await bootCore(dirAlice, proxyAlice.origin, "st-mate", WS, { workspaces: [WS], stationListForWs: stList }, proxyAlice);
    const boxesHttp = await (await fetch(`${proxyAlice.origin}/vault/boxes?workspace=${WS}`)).json();
    const bobChain = boxesHttp.chains?.[SUB_BOB];
    assert.ok(Array.isArray(bobChain) && bobChain.length > 0 && entryHash(bobChain[0]) === bobC.root, `expected bobC served under chains[${SUB_BOB}]: ${JSON.stringify(boxesHttp.chains)}`);
    assert.ok(!JSON.stringify(boxesHttp.chains ?? {}).includes(bobB.root) && !JSON.stringify(boxesHttp.chainPaths ?? {}).includes(bobB.root), `expected bobB omitted from chains/chainPaths: ${JSON.stringify({ chains: Object.keys(boxesHttp.chains ?? {}), chainPaths: boxesHttp.chainPaths })}`);
    assert.ok(boxesHttp.boxes?.some((b) => b.device === bobC.dev), `expected bobC box cert served: ${JSON.stringify(boxesHttp.boxes)}`);
    const ls = await coreAlice.call(10, "lock.state", { workspace: WS });
    assert.ok(!ls.error, JSON.stringify(ls));
    const setupAlice = await coreAlice.call(11, "vault.setup", { workspace: WS });
    assert.ok(setupAlice.ok?.made, `Alice setup failed: ${JSON.stringify(setupAlice)}`);
    const boxesRes = await coreAlice.call(12, "vault.state", { workspace: WS });
    assert.ok(!boxesRes.error, JSON.stringify(boxesRes));
    await coreAlice.stop();
    coreAlice = null;
    const heldAlice = readHeld(dirAlice, WS);
    const aliceChainsStr = JSON.stringify(heldAlice?.chains ?? heldAlice?.otherChains ?? heldAlice ?? {});
    const bobOut = JSON.stringify(boxesRes.ok) + aliceChainsStr;
    assert.ok(bobOut.includes(bobC.root) || bobOut.includes(bobC.dev), `fresh ClientCore must keep Bob's root C (${bobC.root}/${bobC.dev}) when intermediate B is omitted: state=${JSON.stringify(boxesRes.ok).slice(0, 600)} held=${aliceChainsStr.slice(0, 600)}`);
  } finally {
    await coreAlice?.stop();
    await proxyAlice?.close();
    await stMate.close();
    fs.rmSync(dirAlice, { recursive: true, force: true });
  }

  // --- (6d) R5 Item 2: Real ClientCore safe-mode-off first reset (gen=1, from=X -> Y) ---
  const gO = makePersonGenesis(SUB, 101, 201, 880);
  const bindX = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: gX.root }, admK);
  const stSafeGen1 = new PionStation("st-safe-g1", [WS], {
    chains: { [gO.root]: gO.chain, [gX.root]: gX.chain },
    lockOff: { genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindX], aside: [] } } },
  });
  await stSafeGen1.start();
  const dirY = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp6-y-"));
  let proxyY;
  let coreY;
  try {
    const oldVBase = {
      v: 1, ws: WS, id: "v_01J0000000000000000000OLD2", seq: 0, owner: SUB, name: "Old O",
      members: [SUB], epoch: 0, keys: [], at: 1000,
    };
    const oldV = { ...oldVBase, sig: { key: gO.signK.id, alg: "Ed25519", sig: gO.signK.sign(signedBytes(oldVBase, TAG.vault)) } };
    const dbG1 = new DatabaseSync(path.join(stSafeGen1.dir, "stillfail.db"), { timeout: 5000 });
    try {
      dbG1.prepare("INSERT INTO vaults (ws, id, seq, body) VALUES (?, ?, 0, ?)").run(WS, oldV.id, JSON.stringify(oldV));
    } finally {
      dbG1.close();
    }
    const cloudY = createFakeCloudPersonalLock();
    const stListY = () => [{ id: "st-safe-g1", name: "Station Safe G1", online: true }];
    proxyY = await startProxyForDevice(stSafeGen1, cloudY, [WS], stListY);
    seedCoreAccount(dirY, jwtLike("access"), jwtLike("refresh"));
    coreY = await bootCore(dirY, proxyY.origin, "st-safe-g1", WS, { workspaces: [WS], stationListForWs: stListY }, proxyY, gX.root);
    await waitForBoxesSafeRoot(proxyY, (b) => b.includes(gX.root), 0, "coreY processed GET /vault/boxes safeRoots=X");
    const resetY = await coreY.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetY.ok?.state === "unlocked", `safe-mode-off gen=1 reset failed: ${JSON.stringify(resetY)}`);
    assert.equal(resetY.ok.gen, 1);
    assert.equal(resetY.ok.from, gX.root);
    assert.notEqual(resetY.ok.to, gX.root);
    assert.notEqual(resetY.ok.to, gO.root);
    const dbRows = stSafeGen1.resetsFromDb();
    assert.equal(dbRows.length, 1);
    assert.equal(dbRows[0].from_root, gX.root);
    assert.equal(dbRows[0].to_root, resetY.ok.to);
    const stY = await coreY.call(12, "vault.state", { workspace: WS });
    assert.equal(stY.ok?.state, "unlocked", `vault.state after safe-mode-off gen=1 reset must be unlocked: ${JSON.stringify(stY)}`);
  } finally {
    await coreY?.stop();
    await proxyY?.close();
    await stSafeGen1.close();
    fs.rmSync(dirY, { recursive: true, force: true });
  }
});

test("FB-241 R7 Core<->Pion E2E (7a): A->B(gen1)->recover B2->safe ON(B2)->OFF->D reset(gen2 from=B2)->B2 revert(gen3 to=B2)", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7a-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7a-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7a-c-"));
  const dirD = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7a-d-"));
  let proxyA;
  let proxyB;
  let proxyC;
  let proxyD;
  let coreA;
  let coreB;
  let coreC;
  let coreD;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyD = await startProxyForDevice(st1, cloudLock, [WS], stList);
    for (const d of [dirA, dirB, dirC, dirD]) seedCoreAccount(d, jwtLike("access"), jwtLike("refresh"));

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);
    await coreA.stop();
    coreA = null;

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked" && resetB.ok?.gen === 1, `resetB: ${JSON.stringify(resetB)}`);
    const rootB = resetB.ok.to;
    const words = resetB.ok.words;
    await coreB.stop();
    coreB = null;

    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootB);
    const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
    assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
    const rootB2 = cloudLock.getState().head?.genesis;
    assert.ok(rootB2 && rootB2 !== rootA && rootB2 !== rootB, `expected distinct B2 root, got ${rootB2}`);

    // Safe mode ON (binding B2) -> verify PUT /vault/reset returns 403 vault_safe_mode -> turn OFF.
    const admK = ed(seed32(191));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindB2 = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootB2 }, admK);
    const lockPath = path.join(st1.dir, "mesh", "lock.json");
    const offPath = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath, JSON.stringify({ entries: [gWs, bindB2], aside: [] }));
    const gDummy = makePersonGenesis(SUB, 192, 193, 1200);
    const rSafeBlocked = signReset(WS, SUB, 2, resetB.ok.hash, rootB2, gDummy.root, gDummy.dev, 2500, gDummy.signK);
    const blockedRes = await st1.member(
      { sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: gDummy.dev },
      "PUT", "/reset", `workspace=${WS}`,
      JSON.stringify({ reset: rSafeBlocked.rec, toChain: gDummy.chain }),
    );
    assert.equal(blockedRes.status, 403, `safe mode ON must block reset: ${blockedRes.body}`);
    assert.ok(blockedRes.body.includes("vault_safe_mode"), blockedRes.body);

    fs.unlinkSync(lockPath);
    fs.writeFileSync(offPath, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindB2], aside: [] } } }));

    // New device D resets -> gen=2, from=B2, D unlocked.
    coreD = await bootCore(dirD, proxyD.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyD, rootB2);
    await waitForBoxesSafeRoot(proxyD, (b) => {
      try { return JSON.parse(b).safeRoots?.[SUB] === rootB2; } catch { return false; }
    }, 0, "coreD processed GET /vault/boxes safeRoots[SUB]=B2");
    const resetD = await coreD.call(13, "vault.reset", { workspace: WS });
    assert.ok(resetD.ok?.state === "unlocked", `resetD failed: ${JSON.stringify(resetD)}`);
    assert.equal(resetD.ok.gen, 2, `resetD must be gen=2: ${JSON.stringify(resetD.ok)}`);
    assert.equal(resetD.ok.from, rootB2, `resetD must sign from=B2: ${JSON.stringify(resetD.ok)}`);
    const stD = await coreD.call(14, "vault.state", { workspace: WS });
    assert.equal(stD.ok?.state, "unlocked", `coreD must be unlocked: ${JSON.stringify(stD)}`);

    // B2 device C reverts to B2 -> gen=3, station 200, station selects B2.
    let probe = 900;
    await waitUntil(async () => {
      const s = await coreC.call(probe++, "vault.state", { workspace: WS });
      return Boolean(s.ok?.canRevertReset);
    }, "coreC (B2) sees canRevertReset after gen=2", 15_000, 150);
    const revC = await coreC.call(15, "vault.revertReset", { workspace: WS });
    assert.ok(revC.ok?.gen === 3 && revC.ok?.to === rootB2, `revC must revert to B2 at gen=3: ${JSON.stringify(revC)}`);
    const dbRows = st1.resetsFromDb();
    assert.equal(dbRows.length, 3, `expected 3 reset rows, got ${dbRows.length}`);
    assert.equal(dbRows.find((r) => r.gen === 3)?.to_root, rootB2);
    const boxesAfter = await (await fetch(`${proxyC.origin}/vault/boxes?workspace=${WS}`)).json();
    assert.equal(entryHash(boxesAfter.chains[SUB][0]), rootB2, `station must select B2 after gen=3 revert: ${JSON.stringify(boxesAfter.chains[SUB]?.[0])}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await coreD?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await proxyD?.close();
    await st1.close();
    for (const d of [dirA, dirB, dirC, dirD]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("FB-241 R7 Core<->Pion E2E (7b, Opus P1-1): A->B(gen1)->recover B2->safe ON(B2)->OFF->old device A reverts (from=B2, to=A, 200)", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7b-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7b-b-"));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp7b-c-"));
  let proxyA;
  let proxyB;
  let proxyC;
  let coreA;
  let coreB;
  let coreC;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS], stList);
    proxyC = await startProxyForDevice(st1, cloudLock, [WS], stList);
    for (const d of [dirA, dirB, dirC]) seedCoreAccount(d, jwtLike("access"), jwtLike("refresh"));

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyA);
    const setupA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(setupA.ok?.made, `setupA: ${JSON.stringify(setupA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyB, rootA);
    const resetB = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(resetB.ok?.words && resetB.ok?.state === "unlocked", `resetB: ${JSON.stringify(resetB)}`);
    const rootB = resetB.ok.to;
    const words = resetB.ok.words;
    await coreB.stop();
    coreB = null;

    coreC = await bootCore(dirC, proxyC.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList }, proxyC, rootB);
    const recC = await coreC.call(12, "vault.recover", { workspace: WS, words });
    assert.ok(recC.ok && !recC.error, `recover B->B2 failed: ${JSON.stringify(recC)}`);
    const rootB2 = cloudLock.getState().head?.genesis;
    assert.ok(rootB2 && rootB2 !== rootA && rootB2 !== rootB, `expected distinct B2 root, got ${rootB2}`);
    await coreC.stop();
    coreC = null;

    // Safe mode ON (binding B2) -> verify 403 -> OFF.
    const admK = ed(seed32(195));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindB2 = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootB2 }, admK);
    const lockPath = path.join(st1.dir, "mesh", "lock.json");
    const offPath = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath, JSON.stringify({ entries: [gWs, bindB2], aside: [] }));
    const blockedA = await st1.member(
      { sub: SUB, email: EMAIL, workspace: WS, role: "owner", device: proxyA.getDevice() },
      "PUT", "/reset", `workspace=${WS}`,
      JSON.stringify({ reset: signReset(WS, SUB, 2, resetB.ok.hash, rootB2, rootA, proxyA.getDevice(), 2500, ed(seed32(196))).rec, toChain: [] }),
    );
    assert.equal(blockedA.status, 403, blockedA.body);
    assert.ok(blockedA.body.includes("vault_safe_mode"), blockedA.body);

    fs.unlinkSync(lockPath);
    fs.writeFileSync(offPath, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindB2], aside: [] } } }));

    // Restart old device A so it performs a fresh GET /vault/boxes receiving safeRoots=[B2].
    await coreA.stop();
    const seenBefore = proxyA.seen.length;
    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, null, proxyA);
    await waitForBoxesSafeRoot(proxyA, (b) => {
      try { return JSON.parse(b).safeRoots?.[SUB] === rootB2; } catch { return false; }
    }, seenBefore, "old device A processed GET /vault/boxes safeRoots[SUB]=B2");
    let probe = 920;
    await waitUntil(async () => {
      const s = await coreA.call(probe++, "vault.state", { workspace: WS });
      return Boolean(s.ok?.canRevertReset);
    }, "old device A sees canRevertReset after safe mode OFF", 15_000, 150);

    const revA = await coreA.call(16, "vault.revertReset", { workspace: WS });
    assert.ok(revA.ok && !revA.error, `old device A revert must succeed: ${JSON.stringify(revA)}`);
    assert.equal(revA.ok.gen, 2, `revert must be gen=2: ${JSON.stringify(revA.ok)}`);
    assert.equal(revA.ok.from, rootB2, `Opus P1-1: revert MUST sign from=B2 (safe_root), got ${revA.ok.from}`);
    assert.equal(revA.ok.to, rootA, `revert MUST target old root A, got ${revA.ok.to}`);
    const row2 = st1.resetsFromDb().find((r) => r.gen === 2);
    assert.ok(row2 && row2.from_root === rootB2 && row2.to_root === rootA, `DB row gen=2 mismatch: ${JSON.stringify(row2)}`);
    const boxesAfter = await (await fetch(`${proxyA.origin}/vault/boxes?workspace=${WS}`)).json();
    assert.equal(entryHash(boxesAfter.chains[SUB][0]), rootA, `station must select A after revert: ${JSON.stringify(boxesAfter.chains[SUB]?.[0])}`);
  } finally {
    await coreA?.stop();
    await coreB?.stop();
    await coreC?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await proxyC?.close();
    await st1.close();
    for (const d of [dirA, dirB, dirC]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("FB-241 R4 Core<->Pion E2E (8): Workspace A create_vault interrupted -> Workspace B setup -> reopen same SQLite & resume keeps unique plannedVaultId", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS, WS_B]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp8-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp8-b-"));
  let failVaultPut = false;
  let proxyA;
  let proxyB;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList, {
      intercept: ({ method, path: p, sendJson }) => {
        if (failVaultPut && method === "PUT" && p === "/vault/vaults") {
          failVaultPut = false;
          sendJson(400, { error: "injected create_vault refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made);

    const rootA = cloudLock.getState().head?.genesis;
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyB, rootA);
    failVaultPut = true;
    const rInt = await coreB.call(11, "vault.reset", { workspace: WS });
    assert.ok(rInt.error, `expected create_vault interrupt: ${JSON.stringify(rInt)}`);

    // Init Workspace B on the exact same ClientCore before resuming Workspace A!
    const connB = await coreB.call(21, "station.connect", { station: ST1, workspace: WS_B });
    assert.ok(!connB.error, JSON.stringify(connB));
    let wsBProbe = 880;
    await waitUntil(async () => {
      const ls = await coreB.call(wsBProbe++, "lock.state", { workspace: WS_B });
      return Boolean(ls.ok && !ls.ok.own?.checking);
    }, "WS_B lock.state ready", 15_000, 200);
    const sWsB = await coreB.call(12, "vault.setup", { workspace: WS_B });
    assert.ok(sWsB.ok?.made, `WS_B setup failed: ${JSON.stringify(sWsB)}`);

    // R5 Astra P1-3: Reveal and confirm recovery words while `resetWal` still holds the unique slot!
    await coreB.stop();
    const walMid = readHeld(dirB, WS)?.resetWal;
    assert.equal(walMid?.step, "create_vault", JSON.stringify(walMid));
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    const revealRes = await coreB.call(14, "vault.revealPendingRecovery", { workspace: WS });
    assert.ok(!revealRes.error, `revealPendingRecovery failed: ${JSON.stringify(revealRes)}`);
    const confirmRes = await coreB.call(15, "vault.confirmRecovery", { workspace: WS, recoveryId: walMid.recoveryPub });
    assert.ok(!confirmRes.error, `confirmRecovery failed: ${JSON.stringify(confirmRes)}`);

    // Stop and inspect WAL checkpoint persisted across Workspace B setup + confirmRecovery, then reopen exact same SQLite DB and resume Workspace A.
    await coreB.stop();
    const walBefore = readHeld(dirB, WS)?.resetWal;
    assert.equal(walBefore?.step, "create_vault", JSON.stringify(walBefore));
    const plannedId = walBefore?.plannedVaultId;
    const slotA = walBefore?.recoverySlot;
    assert.ok(plannedId && slotA, `missing plannedVaultId/recoverySlot: ${JSON.stringify(walBefore)}`);
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe4 = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe4++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB vault.state ready in resetting state before resume");
    const rResumed = await coreB.call(13, "vault.reset", { workspace: WS });
    assert.ok(rResumed.ok?.state === "unlocked", `resume after confirmRecovery must succeed (no vault_recovery_lost): ${JSON.stringify(rResumed)}`);
    assert.equal(rResumed.ok.made, plannedId, "resumed vault must reuse exact plannedVaultId");
    const wsVaultRows = st1.vaultsFromDb();
    assert.ok(wsVaultRows.some((r) => r.id === plannedId), "plannedVaultId persisted on real Pion station");
    assert.equal(wsVaultRows.filter((r) => r.id !== sA.ok.made).length, 1, "no duplicate vault created on resume");
    // R6 Astra P2-1: Recovery words were already confirmed before resume; `plannedVault` replay must NOT re-stage a pending keep,
    // and async cleanup must delete the unique reset slot file from disk.
    const slotHexA = Buffer.from(slotA, "utf8").toString("hex");
    const slotFileA = path.join(dirB, "secure", slotHexA);
    const slotUserFileA = path.join(dirB, "secure", `${slotHexA}.user`);
    const keepFileB = path.join(dirB, `personal-tofu-rec-keep-${Buffer.from(SUB, "utf8").toString("hex")}`);
    await waitUntil(() => !fs.existsSync(slotFileA) && !fs.existsSync(slotUserFileA), `reset slot file ${slotA} removed after resume`, 15_000, 50);
    if (fs.existsSync(keepFileB)) {
      const keepRaw = fs.readFileSync(keepFileB, "utf8");
      assert.ok(!keepRaw.includes(walMid.recoveryPub), `keeps must not re-contain confirmed recoveryPub ${walMid.recoveryPub}: ${keepRaw}`);
    }
    const revAfter = await coreB.call(16, "vault.revealPendingRecovery", { workspace: WS });
    assert.ok(revAfter.error || !revAfter.ok?.recoveryId || revAfter.ok.recoveryId !== walMid.recoveryPub, `confirmed recovery words must not reappear as pending: ${JSON.stringify(revAfter)}`);
  } finally {
    if (process.env.FB241_TRACE) console.error("finally: stopping coreA/coreB");
    await coreA?.stop();
    await coreB?.stop();
    if (process.env.FB241_TRACE) console.error("finally: closing proxyA/proxyB");
    await proxyA?.close();
    await proxyB?.close();
    if (process.env.FB241_TRACE) console.error("finally: closing st1");
    await st1.close();
    if (process.env.FB241_TRACE) console.error("finally: rm dirs");
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    if (process.env.FB241_TRACE) console.error("finally: done");
  }
});

test("FB-241 R6 Core<->Pion E2E (9): concurrent stalled boxes PUT on WS_A + WS_B vault.setup keeps independent recovery slots", { timeout: 90_000 }, async () => {
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS, WS_B]);
  await st1.start();
  const stList = () => [{ id: ST1, name: `Station ${ST1}`, online: true }];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp9-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp9-b-"));
  let holdBoxPut = false;
  let boxPutHeld = false;
  let failVaultPutA = false;
  const boxWaiters = [];
  const releaseBoxPut = () => {
    holdBoxPut = false;
    for (const r of boxWaiters.splice(0)) r();
  };
  let proxyA;
  let proxyB;
  let coreA;
  let coreB;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList);
    proxyB = await startProxyForDevice(st1, cloudLock, [WS, WS_B], stList, {
      intercept: async ({ method, path: p, ws, sendJson }) => {
        if (holdBoxPut && method === "PUT" && p === "/vault/boxes" && ws === WS) {
          boxPutHeld = true;
          await new Promise((r) => { boxWaiters.push(r); });
          return false;
        }
        if (failVaultPutA && method === "PUT" && p === "/vault/vaults" && ws === WS) {
          failVaultPutA = false;
          sendJson(400, { error: "injected create_vault refusal", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS, WS_B]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made, `setupA failed: ${JSON.stringify(sA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);

    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, { workspaces: [WS, WS_B], stationListForWs: stList }, proxyB, rootA);
    const connB = await coreB.call(21, "station.connect", { station: ST1, workspace: WS_B });
    assert.ok(!connB.error, JSON.stringify(connB));
    let wsBProbe = 880;
    await waitUntil(async () => {
      const ls = await coreB.call(wsBProbe++, "lock.state", { workspace: WS_B });
      return Boolean(ls.ok && !ls.ok.own?.checking);
    }, "WS_B lock.state ready before concurrent boxes PUT", 15_000, 200);

    // Pause WS_A's PUT /vault/boxes (before WAL records recoverySlot), then run WS_B vault.setup to completion.
    holdBoxPut = true;
    failVaultPutA = true;
    const rResetAP = coreB.call(11, "vault.reset", { workspace: WS });
    rResetAP.catch(() => {});
    await waitUntil(() => boxPutHeld, "WS_A PUT /vault/boxes held in flight", 15_000, 25);
    const secureDir = path.join(dirB, "secure");
    const slotBaseNames = () => fs.existsSync(secureDir)
      ? [...new Set(fs.readdirSync(secureDir).filter((f) => !f.endsWith(".new")).map((f) => f.replace(/\.user$/, "")))]
      : [];
    const slotExists = (slotHex) => fs.existsSync(path.join(secureDir, slotHex)) || fs.existsSync(path.join(secureDir, `${slotHex}.user`));
    const slotsBeforeB = slotBaseNames();
    const sWsB = await coreB.call(12, "vault.setup", { workspace: WS_B });
    assert.ok(sWsB.ok?.made, `WS_B setup while WS_A boxes PUT stalled failed: ${JSON.stringify(sWsB)}`);
    const slotsAfterB = slotBaseNames();
    const slotHexesAddedByB = slotsAfterB.filter((f) => !slotsBeforeB.includes(f));

    // Verify WS_A's slot (if already written before boxes PUT) was not overwritten, then release boxes PUT and interrupt create_vault.
    releaseBoxPut();
    const rInt = await rResetAP;
    assert.ok(rInt.error, `expected WS_A create_vault interruption after releasing boxes PUT: ${JSON.stringify(rInt)}`);
    await coreB.stop();

    const walA = readHeld(dirB, WS)?.resetWal;
    assert.equal(walA?.step, "create_vault", JSON.stringify(walA));
    const slotA = walA?.recoverySlot;
    const plannedId = walA?.plannedVaultId;
    assert.ok(slotA && plannedId, `missing WS_A recoverySlot/plannedVaultId: ${JSON.stringify(walA)}`);
    const keepFile = path.join(dirB, `personal-tofu-rec-keep-${Buffer.from(SUB, "utf8").toString("hex")}`);
    assert.ok(fs.existsSync(keepFile), "recovery keeps file must exist");
    const keeps = JSON.parse(fs.readFileSync(keepFile, "utf8"));
    const keepA = keeps.find((k) => k.ws === WS);
    const keepB = keeps.find((k) => k.ws === WS_B);
    assert.ok(keepA && keepB, `expected independent keeps for WS_A and WS_B: ${JSON.stringify(keeps)}`);
    assert.notEqual(keepA.recoverySlot, keepB.recoverySlot, `WS_A and WS_B must use distinct recovery slots: ${JSON.stringify(keeps)}`);
    assert.equal(keepA.recoverySlot, slotA, "WS_A keep recoverySlot must match WAL recoverySlot");
    const slotHexA = Buffer.from(keepA.recoverySlot, "utf8").toString("hex");
    const slotHexB = Buffer.from(keepB.recoverySlot, "utf8").toString("hex");
    assert.ok(slotExists(slotHexA), `WS_A slot file missing: ${keepA.recoverySlot}`);
    assert.ok(slotExists(slotHexB), `WS_B slot file missing: ${keepB.recoverySlot}`);
    assert.ok(slotHexesAddedByB.includes(slotHexB) && !slotHexesAddedByB.includes(slotHexA), `unexpected slot overlap: before=${slotsBeforeB} added=${slotHexesAddedByB} A=${slotHexA} B=${slotHexB}`);

    // Reopen same SQLite DB and resume WS_A reset; both WS_A and WS_B remain unlocked and independent.
    coreB = await bootCore(dirB, proxyB.origin, ST1, WS, null, proxyB);
    let resumeProbe7 = 760;
    await waitUntil(async () => {
      const vs = await coreB.call(resumeProbe7++, "vault.state", { workspace: WS });
      return vs.ok?.state === "resetting";
    }, "restarted coreB WS_A vault.state ready in resetting state before resume");
    const rResumed = await coreB.call(13, "vault.reset", { workspace: WS });
    assert.ok(rResumed.ok?.state === "unlocked", `WS_A resume failed: ${JSON.stringify(rResumed)}`);
    assert.equal(rResumed.ok.made, plannedId, "WS_A resume must reuse plannedVaultId");
    const stA = await coreB.call(14, "vault.state", { workspace: WS });
    const stB = await coreB.call(15, "vault.state", { workspace: WS_B });
    assert.equal(stA.ok?.state, "unlocked", `WS_A vault.state must be unlocked: ${JSON.stringify(stA)}`);
    assert.equal(stB.ok?.state, "unlocked", `WS_B vault.state must be unlocked: ${JSON.stringify(stB)}`);
    assert.ok(slotExists(slotHexB), "WS_B slot must remain intact after WS_A resume");
    const revB = await coreB.call(16, "vault.revealPendingRecovery", { workspace: WS_B });
    assert.ok(!revB.error && revB.ok?.words, `WS_B pending recovery words must remain readable: ${JSON.stringify(revB)}`);
  } finally {
    releaseBoxPut();
    await coreA?.stop();
    await coreB?.stop();
    await proxyA?.close();
    await proxyB?.close();
    await st1.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("FB-241 R10 Core<->Pion E2E (10): dual-station safe mode pause -> full Core kill & reopen on same SQLite -> resume keeps resetHash & plannedVaultId", { timeout: 90_000 }, async () => {
  // The Pion station goes by a workspace lock only where the lock names it, and a lock names a station by its key.
  const ST1 = "f2".repeat(32);
  const cloudLock = createFakeCloudPersonalLock();
  const st1 = new PionStation(ST1, [WS]);
  await st1.start();
  const st2 = new PionStation(ST2, [WS]);
  await st2.start();
  const stList1Only = () => [{ id: ST1, name: "Station One", online: true }];
  const stList1First = () => [
    { id: ST1, name: "Station One", online: true },
    { id: ST2, name: "Station Two", online: false },
  ];
  const stList2First = () => [
    { id: ST2, name: "Station Two", online: true },
    { id: ST1, name: "Station One", online: true },
  ];
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp10-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "fb241-cp10-b-"));
  let failBoxesPutOnce = false;
  let failVaultPutOnce = false;
  let proxyA;
  let proxyB1;
  let proxyB2;
  let coreA;
  let core1;
  let core2;
  let core3;
  let core4;
  let core5;
  try {
    proxyA = await startProxyForDevice(st1, cloudLock, [WS], stList1Only);
    proxyB1 = await startProxyForDevice(st1, cloudLock, [WS], stList1First, {
      intercept: async ({ method, path: p, ws, sendJson }) => {
        if (failBoxesPutOnce && method === "PUT" && p === "/vault/boxes" && ws === WS) {
          failBoxesPutOnce = false;
          sendJson(400, { error: "injected publish_cert pause", code: "vault_invalid" });
          return true;
        }
        if (failVaultPutOnce && method === "PUT" && p === "/vault/vaults" && ws === WS) {
          failVaultPutOnce = false;
          sendJson(400, { error: "injected create_vault pause", code: "vault_invalid" });
          return true;
        }
        return false;
      },
    });
    proxyB2 = await startProxyForDevice(st2, cloudLock, [WS], stList2First);
    seedCoreAccount(dirA, jwtLike("access"), jwtLike("refresh"), [WS]);
    seedCoreAccount(dirB, jwtLike("access"), jwtLike("refresh"), [WS]);

    coreA = await bootCore(dirA, proxyA.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1Only }, proxyA);
    const sA = await coreA.call(10, "vault.setup", { workspace: WS });
    assert.ok(sA.ok?.made, `setupA failed: ${JSON.stringify(sA)}`);
    const rootA = cloudLock.getState().head?.genesis;
    assert.match(rootA, /^[0-9a-f]{64}$/);
    await coreA.stop();
    coreA = null;

    // Core1: S1 accepts PUT /vault/reset (200), then pause before publish_cert so WAL records ackedStations=[ST1].
    core1 = await bootCore(dirB, proxyB1.origin, ST1, WS, { workspaces: [WS], stationListForWs: stList1First }, proxyB1, rootA);
    failBoxesPutOnce = true;
    const r1 = await core1.call(11, "vault.reset", { workspace: WS });
    assert.ok(r1.error, `expected publish_cert interruption: ${JSON.stringify(r1)}`);
    assert.equal(st1.resetsFromDb().length, 1, "S1 must persist reset row");
    assert.equal(st2.resetsFromDb().length, 0, "S2 must not yet have reset row");
    await core1.stop();
    core1 = null;

    const wal1 = readHeld(dirB, WS)?.resetWal;
    assert.equal(wal1?.step, "publish_cert", `expected WAL at publish_cert: ${JSON.stringify(wal1)}`);
    const resetHash = wal1?.resetHash;
    assert.match(resetHash, /^[0-9a-f]{64}$/);
    assert.ok(wal1?.ackedStations?.includes(ST1), `expected ST1 acked in WAL: ${JSON.stringify(wal1)}`);

    // Enable real safe mode on S1 (binding rootA); Core2 reopens same SQLite -> hits 403 vault_safe_mode -> keeps WAL intact.
    const admK = ed(seed32(191));
    const gWs = signWsEntry(WS, 0, null, 800, "genesis", {
      owner: SUB, origins: [], rp_id: "", cloud_keys: { keys: [] },
      members: [{ sub: SUB, email: EMAIL, role: "owner" }],
      devices: [{ sub: SUB, kind: "app", label: "Admin", id: admK.hex, sign_key: admK.id }],
      passkeys: [], stations: [{ key: ST1, name: "S1" }], gateways: [],
    }, admK);
    const gWsH = entryHash(gWs);
    const bindA = signWsEntry(WS, 1, gWsH, 801, "person", { sub: SUB, person: rootA }, admK);
    const lockPath1 = path.join(st1.dir, "mesh", "lock.json");
    const offPath1 = path.join(st1.dir, "mesh", "lock.json.off");
    fs.writeFileSync(lockPath1, JSON.stringify({ entries: [gWs, bindA], aside: [] }));

    const core2SeenStart = proxyB1.seen.length;
    core2 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid1 = await core2.call(12, "vault.state", { workspace: WS });
    assert.equal(stMid1.ok?.state, "resetting", `Core2 must reopen in resetting state: ${JSON.stringify(stMid1)}`);
    await waitUntil(() => proxyB1.seen.slice(core2SeenStart).some((e) => e.path === "/vault/boxes" && e.status === 200), "Core2 must read safe-mode GET /vault/boxes from S1", 10_000, 50);
    const r2 = await core2.call(13, "vault.reset", { workspace: WS });
    assert.equal(r2.error?.code, "vault_safe_mode", `expected real 403 vault_safe_mode from S1: ${JSON.stringify(r2)}`);
    await core2.stop();
    core2 = null;

    const held2 = readHeld(dirB, WS);
    assert.equal(held2?.servesReset?.[ST1], true, `safe-mode GET /vault/boxes must keep servesReset[ST1]=true: ${JSON.stringify(held2?.servesReset)}`);
    const wal2 = held2?.resetWal;
    assert.equal(wal2?.resetHash, resetHash, "vault_safe_mode with prior ack must keep WAL resetHash intact");
    assert.ok(wal2?.ackedStations?.includes(ST1), "vault_safe_mode must keep ST1 ack intact");

    // Disable S1 safe mode; Core3 reopens same SQLite, pauses at create_vault to persist plannedVaultId.
    fs.unlinkSync(lockPath1);
    fs.writeFileSync(offPath1, JSON.stringify({ genesis: [gWsH], logs: { [gWsH]: { entries: [gWs, bindA], aside: [] } } }));

    core3 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid2 = await core3.call(14, "vault.state", { workspace: WS });
    assert.equal(stMid2.ok?.state, "resetting", `Core3 must reopen in resetting state: ${JSON.stringify(stMid2)}`);
    failVaultPutOnce = true;
    const r3 = await core3.call(15, "vault.reset", { workspace: WS });
    assert.equal(r3.error?.code, "vault_invalid", `expected injected create_vault pause: ${JSON.stringify(r3)}`);
    assert.match(String(r3.error?.message ?? ""), /injected create_vault pause/);
    await core3.stop();
    core3 = null;

    const wal3 = readHeld(dirB, WS)?.resetWal;
    assert.equal(wal3?.step, "create_vault", `expected WAL at create_vault: ${JSON.stringify(wal3)}`);
    assert.equal(wal3?.resetHash, resetHash, "Core3 must reuse exact resetHash");
    const plannedId = wal3?.plannedVaultId;
    assert.ok(plannedId, `expected plannedVaultId persisted in SQLite: ${JSON.stringify(wal3)}`);

    // Core4 reopens same SQLite and resumes -> same resetHash, same plannedVaultId, only 1 new vault on S1.
    core4 = await bootCore(dirB, proxyB1.origin, ST1, WS, null, proxyB1);
    const stMid3 = await core4.call(16, "vault.state", { workspace: WS });
    assert.equal(stMid3.ok?.state, "resetting", `Core4 must reopen in resetting state: ${JSON.stringify(stMid3)}`);
    const r4 = await core4.call(17, "vault.reset", { workspace: WS });
    assert.equal(r4.ok?.state, "partial", `expected partial before S2 replay: ${JSON.stringify(r4)}`);
    assert.equal(r4.ok.hash, resetHash, "Core4 resume must keep exact resetHash");
    assert.equal(r4.ok.made, plannedId, "Core4 resume must keep exact plannedVaultId");
    const newVaults = st1.vaultsFromDb().filter((v) => v.id !== sA.ok.made);
    assert.equal(newVaults.length, 1, `expected exactly 1 new vault, got ${JSON.stringify(newVaults)}`);
    assert.equal(newVaults[0].id, plannedId);
    await core4.stop();
    core4 = null;

    // Core5 reopens same SQLite pointed at real S2 -> mode:"sync" replay confirms S2 with same resetHash -> unlocked.
    proxyB2.setDevice(proxyB1.getDevice());
    const accDbPath = path.join(dirB, "databases", `account-${SUB}.db`);
    const accDb = new DatabaseSync(accDbPath, { timeout: 5000 });
    try {
      accDb.prepare("UPDATE workspace SET json = ? WHERE id = ?").run(JSON.stringify({ id: WS, name: `WS ${WS}`, role: "owner", stations: stList2First() }), WS);
    } finally {
      accDb.close();
    }
    core5 = await bootCore(dirB, proxyB2.origin, ST2, WS, null, proxyB2);
    await waitUntil(() => st2.resetsFromDb().length === 1, "S2 persisted replayed reset row");
    assert.equal(st1.resetsFromDb().length, 1);
    assert.equal(vaultResetHash(JSON.parse(st1.resetsFromDb()[0].body)), resetHash);
    assert.equal(vaultResetHash(JSON.parse(st2.resetsFromDb()[0].body)), resetHash);
    let probe = 940;
    await waitUntil(async () => {
      const vs = await core5.call(probe++, "vault.state", { workspace: WS });
      return vs.ok?.state === "unlocked" && !(vs.ok.blockedStations?.length) && !(vs.ok.legacyStations?.length);
    }, "Core5 vault.state reaches unlocked after S2 sync replay", 15_000, 100);
    await core5.stop();
    core5 = null;
    assert.ok(!readHeld(dirB, WS)?.resetPending?.[SUB], "resetPending must be cleared after both S1 and S2 confirm");
  } finally {
    await coreA?.stop();
    await core1?.stop();
    await core2?.stop();
    await core3?.stop();
    await core4?.stop();
    await core5?.stop();
    await proxyA?.close();
    await proxyB1?.close();
    await proxyB2?.close();
    await st1.close();
    await st2.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
