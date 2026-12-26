#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source under `packages/*/src/` (any `.pion` file, at any depth, not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
// 3. No `.pion` file under `packages/`, nor under `pion/rules/packages/` (sources and `*_test.pion` alike), calls
//    `debug_assert`: `pionc test --release`
//    and `pionc build` leave it out whole, its condition and any call inside it too, so a check written with it passes
//    unseen in a release build. Check with a `panic` of the file's own (`<file>_must(cond, msg)`), kept in every build.
// 4. No `.pion` file under `packages/` (sources and `*_test.pion` alike: a test's loop keeps what it captured for the
//    rest of the test process just the same) keeps a closure in a cell it reads itself back from. Pion counts
//    references and collects no cycles, so such a closure keeps itself and all it captured until the process ends:
//    - a local function held in a `let mut` (`let mut f = fn(…) { … }`, `let mut f : (…) -> … = …`), which is there to
//      be given again, as a closure calling `f`;
//    - a closure written into a local (`cell[i] = …`, `cell.push(…)`), or into a slot of a local's field
//      (`run.next[0] = …`), that names that local itself, or names a local function let before it that does, by
//      itself or through another (`let step = fn(…) { … cell … }`, then `cell.push(step)`): each name read as the
//      one its `{ … }` blocks let it be where it is said (a `let` seen from the end of its value to the end of its
//      block, a parameter in its function's or closure's body). What a call answers is
//      not the closure it is handed (`timer[0] = after(ms, end)`), and a field's list of waiters
//      (`entry.waiters.push(…)`, `self`'s alike) is let go of as they are told.
//    A loop of steps is a call of its own each, over a small private struct of what it carries, or handed its next step.
//    Rule 4 is a light gate on the shapes such loops were written in (`let mut f = fn(…)`, a local cell's closure naming
//    it), read of the text: it reads no full semantics (a `match` arm's or a `for`'s bindings among what it leaves
//    out), which a `pionc lint` rule on the compiler's tree is to take over.
//
// 5. A bounded view's source (`packages/sync/src/cc_topics_profile_detail.pion`, `cc_topics_profiles_window.pion`, and
//    every `cc_topics_pc_*.pion`) reads what the core keeps of the workspace apart (`pc_*`) alone: it names none of the
//    ways to every station's overview, the workspace's accounts whole or one account's members whole
//    (`BOUNDED_VIEW_REFUSED`), so a read that grows with the workspace cannot be written there.
//
// 6. What a bounded read the scale gate holds is (`core_gate pc-scale`: an account's page `profileDetail`, where
//    it may be used `profilePlaces`, the accounts' list `profiles`) is what the app reads: each is asked in code of a
//    production source of a package the app ships (`pion/app/packages/stillfail`'s `[dependencies]`, by path, and
//    theirs: never a `*_test.pion` file, a fixture or a test driver), and the list's topic (`evaluate_profiles_topic`)
//    reads it of what is kept, whole (`pw_profiles_whole`) or a window (`pw_profiles_window`), before it makes it as
//    before: so no gate holds a read only its tests make while the app reads it otherwise.
//
// 7. Every operation a UI can name (`shared/ops.ts` `PARAMS`) and every call this core answers by name (its
//    `DISPATCHERS` and every function they hand the name to, and the names a function handed what is after a prefix
//    takes, `NAME_READ_OTHERWISE`'s `rest`) is classed once in `scripts/write-classes.json` by how it is
//    shown: `put` (shown at once over its station's overview or agents' memory, `cc_puts.pion`), `watermark` (a read
//    mark shown at once), `outbox` (a message kept and sent behind), `overlay` (a chat's row, a workspace's name, or a
//    station's software under way, `BEGUN_OPS`, changed at once over what was said), `carried` (a record kept here and
//    carried to the stations, or the operation that carries one), `server` (shown only as its station or the cloud
//    answers, each under the reason why), `todo` (could be shown at once and is not yet: at most `TODO_MOST`, which only falls),
//    `read` (asks, changes nothing), `local` (this device's alone) or `stream` (live input to an open view). An
//    operation in none, in two, or named nowhere fails, as does a `server` reason left empty and a `put` that
//    `cc_put_specs.pion`'s `PUT_OPS` does not name (or the other way), or a `BEGUN_OPS` no `overlay`: a write is never
//    left waiting on its station without having been decided so.
//    Each place a function handed the name says it is read: a `match` of it, an `==` or `!=`, a `let` of it as it is
//    (read as that one too), a call handing it on, a request's pattern binding it, a refusal's `message`; another
//    form fails unless `NAME_READ_OTHERWISE` lists that form for that function (`OTHERWISE_FORMS`) and says why no
//    name it answers is left out. Rule 7 reads the calls by how they are written: it holds the forms it lists, and
//    nothing of a way of answering by name it does not know.
// 8. The runtimes a station's page and an account's `uses` list (`present_profile.pion` `PP_RUNTIMES`) are the
//    clients' shapes' (`shared/shapes/common.ts` `RuntimeKind`), in its order.
//
// 9. The `doing` topic has one way in and out (`packages/sync/src/cc_call_doing.pion`): no production `.pion` file under
//    `packages/` but `doing.pion` (the tracker) and `cc_call_doing.pion` calls `doing.start(` or `doing.fail(`, so no
//    call puts a row of its own on it beside its policy, or leaves one there no answer settles.
//
// 10. What `cc_call_doing.pion` shows each write as (`call_doing_written`'s arms) is `write-classes.json` decided once
//    more, read of the two alone: every `put`, `overlay`, `carried`, `outbox` and `server` write named exactly once and
//    nothing else named; `OptimisticFailOnly` exactly the `put`s and the workspace rename, project and tag overlays (shown at once by their own
//    engines); and none of those named again among the calls that are no write yet shown under way
//    (`call_doing_asked`). A write added to `write-classes.json` fails until its policy is decided there.
//
// 11. No production source writes a table whose rows are counted in `log_bytes` (store's transcript_room.pion
//    `log_cursor_tables`, read from there and held to the tables store's sources make a `log_bytes_<table>_was`
//    trigger on: `log_tables` and each such trigger written out) with `INSERT OR IGNORE` or
//    `ON CONFLICT … DO NOTHING`: each has a BEFORE INSERT trigger (`log_bytes_<table>_was`) taking the row it replaces
//    off the count, and an insert ignored as its key is there still runs it while the AFTER INSERT trigger that adds
//    the new row back never does, so the count falls by the kept row's length for good. Keep a row that is there with
//    `INSERT … SELECT … WHERE NOT EXISTS (…)` (no row inserted, no trigger run). Such an insert into a table named by a
//    value carries `uncounted:` and why on its line or the one before. Every table with a BEFORE INSERT trigger is in
//    that list (sync's cc_maint_test.pion, on real SQLite).
//
// 12. A person's lock and a moved workspace's state are verified through the core's one strict cache of signatures
//    checked (`ClientCore::verified_person_crypto`, `vault_core::person_lock_crypto(cache=…)`): no production source
//    outside the test driver `packages/core_gate` calls `native_person_crypto`, `views_person_crypto` or an uncached
//    `person_lock_crypto()` / `person_lock_crypto(cache=None)` / `person_lock_crypto(cache=Option::None)`, except inside
//    the definitions of `native_person_crypto`, `views_person_crypto` and `person_lock_crypto` themselves, so each
//    signature is checked once a core, not again each time a chain is folded. The workspace's crypto made without that
//    cache (`native_lock_crypto()`, `views_lock_crypto()`, `lock_crypto()` / `lock_crypto(cache=None)`) may hash
//    (`entry_hash`, `body_hash`, `bind_digest`, `lock_entry_hash`, `lock_all_present`, …) and never verify: no such
//    source hands it, in an argument or as a local `let` of it in scope, to what checks a lock's signatures
//    (`LOCK_VERIFY_CALL`: `lock::genesis`, `lock::apply`, `lock::fold`, `lock::admit`, `lock::fold_person`,
//    `lock::admit_person`, `lock::lock_chain`, `lock::person_chain`, `lock::carried_of`, `lock::moved_of`,
//    `lock::moved_return_ok`, `lock::state4*`, `lock::roster*`, `lock::resolve_linear_persons`,
//    `verify_workspace_lock`, `verified_workspace_chain`, `own_standings_of`, `statement_listed`, `statement_plan`,
//    `personal_aside_holds`, `adopt_valid_entries`, `hand_over_may`); `lock::fold_person`, `lock::person_chain` and
//    `lock::admit_person` are handed no workspace crypto at all, the cached one neither; and each call of a function
//    whose crypto defaults to the uncached one (`LOCK_CRYPTO_DEFAULTED`) passes it, by name (`c=` / `lc=` / `vc=`) or
//    by position, so a call that leaves it out never checks every signature again.
//
// 13. Every place in `packages/store/src`, `packages/sync/src` and `packages/core_runtime/src` that writes a station's
//    overview, what is kept beside it (`station_part`, `station_part_profiles`) or whether it fits (`station_fit`), or
//    calls `sql_station_doc_put()` / `sql_station_doc_delete*()`, `sql_guarded_upsert(_parts)` of one of those tables
//    or `(upsert|delete)_station_doc` /
//    `delete_workspace_station_docs` with a kind that is not explicitly non-overview, is listed in
//    `STATION_ROW_WRITERS`, by its file and how many such writes it holds, each with what lets its station's overview go
//    as it is written (`invalidate_overview_cache`, by the `overview` it tells) or why it preserves `station_ov_gen`.
//    The stations' rows kept as last made (`cc_station_rows_memo.pion`) are made again by that alone. A write added,
//    moved or taken away fails until its file's entry says it; one no overview let go of follows still makes every row
//    again (`rows_accounted`), but a write that must is never left to that.
//
// 14. Every topic `packages/protocol/src/protocol.pion` addresses to a session (each `if` of `topic_spec_fields` naming
//    `("session", …)`) is one of `SESSION_TOPICS`, the topics a station routes by session, and each of those is: a
//    topic added or taken away there is decided here too.
//
// 15. No `.pion`, `.c` or `.h` file under `pion/client-core/` (`node_modules`, `.git` and `target` aside) writes a route
//    or parameter no station serves (`NEVER_SERVED`: a message's edit route, a card's answer route, `/events?after=`).
//
// 16. No production source under `packages/` but `packages/views/src/titles_view.pion` (generated catalogs aside) names
//    `"core-views.new_chat"` outside a `//` comment (a string holding `//` hides nothing after it): what a chat no one
//    named is called is said there alone (`chat_untitled`, `chat_row_title`, `chat_view_title`, …), so no page works out
//    a title of its own again, and nothing kept says it. No source of `packages/views/src` or `packages/present/src` but
//    `NAMED_READERS` reads a row's raw `"named"` (`json_get`, `cj_at`, `shared_field`; `NAMED_OTHER` names those whose
//    `"named"` is no chat's): a station's row is put in words once, as it comes (`normalize_station_chat_row`).
//
// 17. SQLite must serve the two outline reads from entry_person alone. Node's SQLite can cover
//     JSON expressions even on runners whose system SQLite predates that optimization.
//
// 18. A control the app ships (`R18_CONTROLS`: `sf::button_node`, `sf::link_row_node`, `sf::panel_row_node` and the
//    other buttons, rows, choosers and chips, in a production source of a package `stillfail` depends on) shows a write
//    of its own on its way: a press never answered by nothing. One whose `disabled=` names its write on its way (a name
//    with a word of `R18_INFLIGHT`'s, `busy`, `saving`, `row_busy`, or `is_doing(`) and one whose press names a `server`
//    write of `write-classes.json` (a station's or the cloud's alone, never shown at once; one named in a comment is
//    none), or hands on to a `let` or helper `fn` naming one (two hops, `r18Expand`), each say it: `busy=` (a button's
//    ring; one always false is none), a ring or a doing mark in it, or on the lines just before it under a condition
//    naming a write on its way (`R18_RING`), or its words while it is
//    (`if saving() { sf::t(…) }`); never a `disabled=` alone, which draws a still control. Its press is its `press=` or
//    the argument it stands at (`R18_PRESS_AT`), never its look or what it holds (`control=`, a control inside it
//    answering for itself). A write it hands on to, and one a row, choice or chooser asks itself (all but `R18_TURNS`),
//    may be shown where it acts instead (`r18MenuShown`), and one opening a form of its own (`R18_OPENS`) is shown by
//    that form's controls; a write `cc_call_doing.pion` keeps off `doing` (`Silent`: what it does shows at once) asks
//    nothing to show. A control beside the one that acts (Cancel, Close, Clear, Back: its words' key ends so,
//    `R18_COMPANION`), or a row or chooser whose press asks nothing, is kept still while the other turns. The few whose
//    feedback is elsewhere (the page shown at once, the row it acts on) are each in `R18_ELSEWHERE`, by their file and
//    words, with where; it only falls (`R18_ELSEWHERE_MOST`), and an entry no control has fails. A menu's item
//    (`sf::menu_item_of`) shuts the menu as it is pressed, so one whose call (or a `let … = fn` of its file it hands
//    on, a `confirm` in it too) names a `server` write shows that write where it acts instead: a page or row of the
//    app's shipped sources shows that write on its way (its name, or a `let` naming it, in a doing mark, ring or bar,
//    a `busy=`, the `going=` of a row leading to it, or words under `if`), else it opens what acts (`further=`) or says
//    at once (`toast_later(`). None shows it nowhere (`R18_MENU_OWED` is empty and `R18_MENU_OWED_MOST` 0, which only
//    fall).
//
// 19. Every event `ClientCore::station_memory_told` (`packages/sync/src/cc_station_reads.pion`) takes by its name
//    (`name == "…"`) is one `is_memory_event` (`packages/sync/src/station_events.pion`) hands it, but those the stream
//    makes itself and hands it otherwise (`MEMORY_MADE`): an event taken there and not let through is dropped on the
//    stream unseen. Each of `MEMORY_MADE` is one it takes, or its entry goes.
//
// 20. No production source under `packages/` (`*_test.pion` and the test driver `core_gate` aside) adds an
//    `INSERT OR REPLACE` (or a bare `REPLACE INTO`): SQLite deletes the row it meets and writes it whole again, every
//    page of its overflow chain and every index entry, where a write of what changed costs a page. Each is read of the
//    SQL a source joins (its string literals across `+`, `#|` raw lines one after another, a value in a name's place
//    read as `*`; never a comment's words), counted by file and table and held to `R20_REPLACE_MOST` exactly: a file
//    holding more fails, and so does one holding fewer (or none) until its entry falls to what it holds (or goes), so
//    what a change took out is never let back unseen. Write `INSERT INTO t(…) VALUES(…) ON CONFLICT(…) DO UPDATE SET … WHERE … IS NOT
//    excluded.…` instead.
//
// 21. No such source makes a new `WITHOUT ROWID` table (`CREATE TABLE … ( … ) WITHOUT ROWID`, or a kept table's
//    `KeptDecl` columns) holding a wide column beside its key (`R21_WIDE`: `json`, `body`, `raw`, … or a name ending in
//    `_json`; a column a value names counted as one): its key's b-tree carries the value on every leaf, so a read of its
//    keys reads the values' pages and a row past a quarter page spills. Tables of keys and counts pass; a table that
//    holds one is in `R21_WIDE_WITHOUT_ROWID`, which only falls: an entry no such table answers to (made a rowid table,
//    narrowed or gone) fails until it goes. Make it a rowid table, or keep the value apart.
//
// 22. Every topic `packages/protocol/src/protocol.pion`'s `topic_spec_fields` names (at least 20, or it was not read)
//    that `core_bus`'s `is_view_topic` does not name (made as a struct) is in `R22_UNTYPED_TOPICS`, which only falls: a topic added goes typed, never as
//    JSON the app parses on its frame thread. An entry made typed, or one `topic_spec_fields` no longer names, fails
//    until it goes, so a topic made typed cannot fall back to JSON unseen. The list holds `R22_UNTYPED_MOST` topics,
//    exactly, so a new topic cannot go as JSON by being listed. A topic's struct is made by the view, not read back out
//    of JSON the view built: the `typed_*_from_base` functions `packages/core_bus/src` still has are `R22_BRIDGE_MOST`,
//    exactly, which only falls too.
//
// 23. No production source under `packages/` (`*_test.pion` and the test driver `core_gate` aside) but
//    `packages/store/src/keyed_cache.pion` (the primitive itself) calls `.table_generation(` (read of its code alone:
//    never a comment's or a string's words) more often than `R23_TABLE_GEN_MOST` says for its file, held exactly: a
//    file calling it fewer times fails until its entry falls to that (or goes). A new read cache or generation kept by
//    key is `store::DbGuard`, `store::DbKeyedCache` or a `keyed_gen_*` table, never a hand-written generation check
//    that may miss `soon_rollback_count()`.
//
// 24. No production source under `packages/` (`*_test.pion` and the test driver `core_gate` aside) adds an unguarded
//    `ON CONFLICT … DO UPDATE SET …` (one without a top-level `WHERE` guard in its `DO UPDATE SET` clause; `WHERE`
//    inside a nested subquery's parens or in a later trigger statement after `;`/`END` does not count): an unguarded
//    upsert rewrites unchanged rows and dirties WAL pages. Each is read of `sqlChains` / `sqlCode` (never a comment's
//    or SQL string's words), attributed to `<file>#<table>` (`*` when the table is dynamic or the `INSERT INTO` is in
//    another chain), and held to `R24_UNGUARDED_UPSERT_MOST` exactly: more fails, and fewer (or none) fails until its
//    entry falls to what it holds (or goes). Add a top-level `WHERE … IS NOT excluded.…` guard or use
//    `store::sql_guarded_upsert`.
//
// 25. The SQLite the apps run is the one `R25_ENGINE` says: the packages `sql_native` depends on and the C it links
//    (tests' links aside), the bundled SQLite's version (`client/Cargo.lock` `libsqlite3-sys`) and every PRAGMA the
//    driver sets. Row-for-row equal answers say nothing of speed, so a change of any is shown beside the engine
//    before it (`packages/store/AGENTS.md`) before the list here is changed. A change of the list that also touches
//    a file of a gate's bounds fails `engine-bounds.mjs` (`scripts/check.sh`).
//
// 26. Every call the app's shipped sources (rule 6's) wait for by its name on `doing` is one the core puts there: not
//    `Silent` in `call_doing_written`, or in `call_doing_asked` (rule 10's tables). A name is read of the list handed
//    to `is_doing(`, `failed_of(`, `refused_of(`, `core_doing(`, `core_failed(` or `debug_doing(`, written there or in
//    a `let` it names, and of `.asker(`'s second argument; one another helper is handed as its parameter is not
//    followed. A ring bound to a call never put there never turns, and the page's own tests pass all the same: they say
//    its row themselves.
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {};

// Rule 7: the most operations that could be shown at once and are not yet (`write-classes.json` `todo`): only falls.
const TODO_MOST = 0;
const WRITE_CLASSES = ["put", "watermark", "outbox", "overlay", "carried", "server", "todo", "read", "local", "stream"];

// Rule 9: the files that may put a row on the `doing` topic, and the calls that do.
const DOING_OWNERS = new Set(["packages/sync/src/doing.pion", "packages/sync/src/cc_call_doing.pion"]);
const DOING_ROW_CALL = /(?<![A-Za-z0-9_])doing\.(start|fail)\s*\(/g;
// Rule 10: where each call's `doing` policy is decided, the classes of a write, and the policies there are.
const CALL_DOING = "packages/sync/src/cc_call_doing.pion";
const WRITE_KINDS = ["put", "overlay", "carried", "outbox", "server"];
const DOING_POLICIES = ["TrackInFlight", "OptimisticFailOnly", "Silent"];
// Rule 26: what of the app reads `doing` by calls' names (its second argument), and the fewest names it reads now
// (fewer: they were not read, as a reader's name moved).
const DOING_READERS = /(?<!\bfn )\b(?:is_doing|failed_of|refused_of|core_doing|core_failed|debug_doing)\(|\.asker\(/g;
const DOING_READ_LEAST = 150;

const ACCOUNT_DOC_CALL = /\b(get|put)_account_doc(?:_json)?\s*\(/g;
const DEBUG_ASSERT_CALL = /(?<![A-Za-z0-9_])debug_assert\s*\(/g;
/// The bounded views' sources (rule 5), by their path under `packages/`.
const BOUNDED_VIEW = /^packages\/sync\/src\/(cc_topics_profile_detail|cc_topics_profiles_window|cc_topics_pc_[a-z0-9_]+)\.pion$/;
/// What a bounded view may not name (rule 5): every station's overview, a station's whole, the workspace's accounts whole.
const BOUNDED_VIEW_REFUSED = [
  "profile_rows_cached", "profile_rows_listed", "profiles_stations", "profiles_overview_of", "profile_items", "workspace_profile_items",
  "workspace_profiles", "choose_overview", "overview_raw_cached", "overview_held", "station_overview_read", "get_station_doc",
  "station_view_part", "overview_part", "station_infos", "page_stations", "profile_station_parts",
  // (an account's members whole, a share's whole list, a station's or a share's profiles whole)
  "pc_all_members", "pc_allowed_of", "pc_profiles_of_station", "pc_profiles_of_share", "pc_profiles_hosted_by",
];

/// The bounded reads the scale gate holds (rule 6), each a topic the app must ask.
const GATED_TOPICS = ["profileDetail", "profilePlaces", "profiles"];
/// What the list's topic must read of what is kept before it makes the list as before (rule 6), by the source it is in.
const LIST_TOPIC = { file: "packages/sync/src/cc_topics_workspace.pion", fn: "evaluate_profiles_topic", reads: ["pw_profiles_whole", "pw_profiles_window"], before: "profile_rows_cached" };

/// Rule 13: what writes a station's overview, what is kept beside it, or whether it fits.
const STATION_ROW_WRITE = [
  /(?<![A-Za-z0-9_])(?<!fn\s+)sql_station_overview_upsert\s*\(\s*\)/g,
  /\b(INSERT(\s+OR\s+REPLACE)?\s+INTO|DELETE\s+FROM|UPDATE)\s+station(_fit|_part(_profiles)?)?(?![A-Za-z0-9_])/gi,
  /(?<![A-Za-z0-9_])(?<!fn\s+)sql_guarded_upsert(?:_parts)?\s*\(\s*"station(?:_fit|_part(?:_profiles)?)?"/g,
];
const STATION_DOC_SQL_CALL = /(?<![A-Za-z0-9_])(?<!fn\s+)sql_station_doc_(put|delete[a-z_]*)\s*\(\s*\)/g;
const STATION_DOC_HELPER_CALL = /(?<![A-Za-z0-9_])(?<!fn\s+)(upsert_station_doc_in_burst|upsert_station_doc|delete_station_doc|delete_workspace_station_docs)\s*\(/g;
const STATION_DOC_NON_OVERVIEW_KIND = /^("usage"|"memory\\n[^"]*"(\s*\+\s*[A-Za-z0-9_.]+)?|drive_doc\([^)]*\)|memory_doc_kind\([^)]*\))$/;
/// Rule 13: each file's writes of rule 13, and what lets the station's overview go (or preserves `station_ov_gen`).
const STATION_ROW_WRITERS = {
  // (store SQL definitions + helper calls for `station`: non-overview callers preserve `station_ov_gen` via `station_brief_cache_preserved`)
  "packages/store/src/chat_list.pion": 11,
  // (store `upsert_station_usage_with_tag` / `trim_held_usage_with_tag`: write only `kind = 'usage'` and preserve `station_ov_gen` via `station_brief_cache_preserved`)
  "packages/store/src/station_usage_store.pion": 2,
  // (store trigger definitions for `station_part` / `station_part_profiles` synced on overview writes)
  "packages/store/src/station_parts.pion": 2,
  // The station upsert, both projections and deletion of stale fit shapes share the SSE transaction and OverviewChanged.
  "packages/store/src/station_parts_project.pion": 6,
  // (store `prune_station_memory_kind`: deletes non-overview `memory\n*` rows and calls `station_brief_cache_preserved`)
  "packages/store/src/station_link_previews.pion": 1,
  // (store `put_profile_pace`: deletes legacy non-overview `memory\nprofilePace` row and calls `station_brief_cache_preserved`)
  "packages/store/src/profile_pace.pion": 1,
  // (an `overview` or `overview-patch` written: `OverviewChanged` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/station_events_sse.pion": 1,
  // (what that write says)
  "packages/sync/src/station_events.pion": 1,
  // (whether it fits, written with the overview above, or where none was kept: `station_rows_of` makes every row
  // again where that wrote)
  "packages/sync/src/overview_fit.pion": 2,
  // (a station's updates kept: `overview_changed` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/cc_calls_software.pion": 1,
  // (an overview a call answered with: `OverlayApplied(…, "overview", "overview")` told, its tally lets it go + `rows_account_step`)
  "packages/sync/src/cc_calls_choose.pion": 1,
  // (writes only `CONTACT_DOC` (`memory\nlastSeen`) via `run_soon` and calls `station_brief_cache_preserved`)
  "packages/sync/src/cc_station_contact.pion": 1,
  // (a workspace, or a station of it, let go of: `forget_stations` lets their overviews go)
  "packages/sync/src/membership_drop.pion": 2,
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Rule 14: the topics a station routes by session, in order.
const SESSION_TOPICS = ["chat", "chatFeedback", "chatGpus", "chatJobs", "chatPeek", "chatRow", "chatSubchats", "chatWatch", "imageNear", "pluginChats"];
const PROTOCOL_SRC = "packages/protocol/src/protocol.pion";
// Rule 15: routes and parameters no station serves, each with the word its finding is told by.
const NEVER_SERVED = [[/\/messages\/.*\/edit/, "edit-route"], [/\/cards\/.*\/answer/, "card-answer-route"], [/\/events\?after=/, "events-after-param"]];
// Rule 16: the one source that may say what a chat no one named is called.
const TITLES_SRC = "packages/views/src/titles_view.pion";
// Rule 19: the events the stream makes itself and hands `station_memory_told` past `is_memory_event`, each with where.
const MEMORY_MADE = {
  "ask-settled": "station_events_stream.pion: a live thread edit with a final system card outcome",
  "moves-current": "station_events_stream.pion: a burst that made a move current",
  "overview-pace": "overview_replay.pion: an overview whose pace moved",
  "chat-moved": "station_events_stream.pion: a move kept (`keep_moved_event`) as it commits",
  "session-came": "station_events_stream.pion: a session come from another station",
  "live-rates-opened": "station_events_stream.pion: a stream opened, its live rates asked again",
};
const MEMORY_TOLD = { file: "packages/sync/src/cc_station_reads.pion", fn: "ClientCore::station_memory_told" };
const MEMORY_GATE = { file: "packages/sync/src/station_events.pion", fn: "is_memory_event" };
// Rule 20: the most `INSERT OR REPLACE` writes of each table each file may hold (`<file>#<table>`, `*` a table a value
// names), which only fall.
const R20_REPLACE_MOST = {
  "packages/core_runtime/src/account_recovery.pion#*": 1,
  "packages/store/src/chat_find.pion#meta": 3,
  "packages/store/src/chat_held.pion#entry": 2,
  "packages/store/src/chat_held.pion#letter": 2,
  "packages/store/src/chat_tag.pion#chat_tag": 3,
  "packages/store/src/chat_tag.pion#meta": 3,
  "packages/store/src/chat_tag_backfill.pion#meta": 4,
  "packages/store/src/connect_active.pion#session_connect_active_row": 1,
  "packages/store/src/count_fill.pion#*": 1,
  "packages/store/src/detail_jobs.pion#session_job": 1,
  "packages/store/src/entry_media.pion#meta": 1,
  "packages/store/src/entry_span.pion#entry_span_fill": 1,
  "packages/store/src/entry_thing.pion#meta": 1,
  "packages/store/src/job_open_text.pion#job": 1,
  "packages/store/src/jobs_kept.pion#job": 2,
  "packages/store/src/kept_rows.pion#*": 1,
  "packages/store/src/md.pion#md_kept": 1,
  "packages/store/src/md_batch.pion#md_kept": 4,
  "packages/store/src/slack_said.pion#meta": 10,
  "packages/store/src/slack_said.pion#slack_said": 1,
  "packages/store/src/slack_said.pion#slack_who": 1,
  "packages/store/src/transcript.pion#transcript": 2,
  "packages/store/src/transcript_room.pion#meta": 1,
  "packages/store/src/transcript_room.pion#pc_log_count": 1,
  "packages/sync/src/cc_maint_opened.pion#meta": 2,
  "packages/sync/src/cc_station_file_whole.pion#file_kept": 1,
  "packages/sync/src/drive_kept.pion#download": 1,
  "packages/sync/src/drive_kept.pion#origin": 1,
  "packages/sync/src/drive_kept.pion#saved": 1,
  "packages/sync/src/drive_kept.pion#upload": 1,
  "packages/sync/src/drive_kept_wanted.pion#wanted": 1,
  "packages/sync/src/entry_preview.pion#entry_preview": 1,
  "packages/sync/src/local_outbox.pion#outbox": 1,
  "packages/sync/src/local_outbox.pion#pending": 1,
  "packages/sync/src/local_outbox_first.pion#first": 1,
  "packages/sync/src/local_outbox_writes.pion#changing": 1,
  "packages/sync/src/overview_fit.pion#station_fit": 2,
  "packages/sync/src/station_events.pion#thread": 1,
  "packages/sync/src/station_thread_list.pion#thread": 1,
  "packages/views/src/kept_profiles.pion#profile_row": 1,
};
// Rule 21: the `WITHOUT ROWID` tables that hold a wide column beside their key, which only fall.
const R21_WIDE_WITHOUT_ROWID = new Set([
  "chat_linked_meta", "chat_marks_row", "chat_marks_sum", "chat_opened_named", "chat_opened_pack",
  "entry", "entry_media", "entry_preview",
  "pc_station_head", "pc_view_gen", "session_detail_jobs", "session_job", "shared_meta", "station_overview_profiles",
  "station_profile", "transcript",
]);
// Rule 22: the topics that go on the core bus as untyped JSON, no `core_bus::TypedView` of theirs, which only fall.
const R22_UNTYPED_TOPICS = new Set([
  "accounts", "adbCard", "adbShare", "agentCard", "agentRates",
  "boardDrafts", "chatJobs", "chatPeek", "chatRow",
  "chatSubchats", "chatWatch", "composer",
  "connection", "devices", "draft", "driveBrowse", "drivePlace",
  "driveTransfers", "filePeek", "filesTabs", "folder", "folders", "fonts",
  "imageNear", "job", "jobs", "letters", "link", "linkPreview", "live", "lock", "lockDraft",
  "lockLive", "lockPrompts", "loginSessions", "longJobs", "machineLogin", "machineLoginScreen", "machineLogins",
  "memory", "messagePeek", "net", "newChat", "notify",
  "overview", "passwords", "pick", "plugin", "plugins", "prefs", "profile",
  "profileDetail", "profileModels", "profilePlaces", "profiles",
  "project", "projects", "releases", "resources", "rigs", "screenCard", "screens", "session", "sessions",
  "settings", "shareIn", "slackApp",
  "stationRates", "stationResources", "stationSearch",
  "stations", "status", "sttSession", "terminalCard", "terminals", "thread",
  "vaultGrants", "vaults", "way", "workspace", "workspaceMarks", "workspaceWays",
]);
// How many those are, held exactly: a topic added there fails, and one made typed lowers it.
const R22_UNTYPED_MOST = 82;
// How many functions of `core_bus` still read a view's struct back out of JSON (`typed_*_from_base`), held exactly.
const R22_BRIDGE_MOST = 0;
// Honest R3 drop-only ratchets (1:1 aligned with tools/r3-pr-gate.py's honest_r3_scoreboard()).
const R22_CB_JSON_FN_MOST = 47;
const R22_CB_PUB_BRIDGE_MOST = 1;
const R22_TV_DECODE_MOST = 8;
const R22_APP_ROUNDTRIP_MOST = 1;
const R22_CB_JSON_FN = /^\s*(?:pub )?fn [A-Za-z0-9_]+.*base_codec::Json/;
const R22_CB_PUB_RET = /-> (?:Typed|Option\[Typed|Rows\[Typed|Array\[Typed)/;
const R22_APP_RT_KEYS = ["to_string", "wire_text", "view_text", "strip_null"];
const BRIDGE_DIR = "packages/core_bus/src/";
const R22_BRIDGE = /\bfn\s+(typed_\w*_from_base)\b/g;
const BUS_OUT_SRC = "packages/core_runtime/src/bus_out.pion";
const VIEW_PIPE_SRC = "packages/core_bus/src/view_pipe.pion";
// Rule 23: how many times each production file calls `.table_generation(` by hand, which only falls.
const R23_TABLE_GEN_MOST = {
  "packages/core_runtime/src/call_refresh.pion": 18,
  "packages/core_runtime/src/dispatch.pion": 2,
  "packages/store/src/chat_held.pion": 1,
  "packages/store/src/chat_list.pion": 13,
  "packages/store/src/chat_marks.pion": 2,
  "packages/store/src/chat_named.pion": 10,
  "packages/store/src/chat_thread_id.pion": 3,
  "packages/store/src/detail_jobs.pion": 4,
  "packages/store/src/elsewhere_reads.pion": 4,
  "packages/store/src/event_cursor.pion": 1,
  "packages/store/src/history_reads.pion": 5,
  "packages/store/src/md.pion": 4,
  "packages/store/src/moved.pion": 3,
  "packages/store/src/open_reads.pion": 21,
  "packages/store/src/ops.pion": 13,
  "packages/store/src/prefs.pion": 5,
  "packages/store/src/profile_pace.pion": 2,
  "packages/store/src/row_cache.pion": 17,
  "packages/store/src/session_agent_reads.pion": 2,
  "packages/store/src/station_doc_vals.pion": 5,
  "packages/store/src/station_link_previews.pion": 1,
  "packages/store/src/station_parts.pion": 22,
  "packages/store/src/station_parts_project.pion": 4,
  "packages/store/src/station_parts_slim.pion": 3,
  "packages/store/src/station_usage_store.pion": 2,
  "packages/store/src/thread_writes.pion": 1,
  "packages/store/src/transcript.pion": 8,
  "packages/store/src/usage_days.pion": 1,
  "packages/sync/src/cc_attachment_revision.pion": 2,
  "packages/sync/src/cc_calls_choose.pion": 1,
  "packages/sync/src/cc_calls_device.pion": 2,
  "packages/sync/src/cc_calls_notice.pion": 1,
  "packages/sync/src/cc_calls_software.pion": 1,
  "packages/sync/src/cc_chat_moves.pion": 2,
  "packages/sync/src/cc_chat_open_at.pion": 2,
  "packages/sync/src/cc_chat_open_held.pion": 3,
  "packages/sync/src/cc_chat_opened.pion": 9,
  "packages/sync/src/cc_chat_opened_pack.pion": 8,
  "packages/sync/src/cc_chat_pages.pion": 2,
  "packages/sync/src/cc_chat_station.pion": 2,
  "packages/sync/src/cc_chat_things.pion": 3,
  "packages/sync/src/cc_elsewhere.pion": 2,
  "packages/sync/src/cc_entry_gap.pion": 3,
  "packages/sync/src/cc_focus_place.pion": 4,
  "packages/sync/src/cc_history.pion": 7,
  "packages/sync/src/cc_history_focus.pion": 5,
  "packages/sync/src/cc_history_holes.pion": 3,
  "packages/sync/src/cc_history_span.pion": 7,
  "packages/sync/src/cc_inbox_handled.pion": 1,
  "packages/sync/src/cc_inbox_marks.pion": 3,
  "packages/sync/src/cc_inbox_memo.pion": 3,
  "packages/sync/src/cc_job_chats.pion": 2,
  "packages/sync/src/cc_linked_meta.pion": 6,
  "packages/sync/src/cc_list_marks.pion": 8,
  "packages/sync/src/cc_overlay_refresh.pion": 1,
  "packages/sync/src/cc_pc_accounts.pion": 3,
  "packages/sync/src/cc_pc_settle.pion": 3,
  "packages/sync/src/cc_peek_readers.pion": 1,
  "packages/sync/src/cc_profile_pace.pion": 2,
  "packages/sync/src/cc_read_asked.pion": 3,
  "packages/sync/src/cc_said_mine.pion": 2,
  "packages/sync/src/cc_station_contact.pion": 1,
  "packages/sync/src/cc_station_file_whole.pion": 4,
  "packages/sync/src/cc_station_forget.pion": 1,
  "packages/sync/src/cc_station_hooks.pion": 1,
  "packages/sync/src/cc_station_rows_memo.pion": 5,
  "packages/sync/src/cc_station_screens.pion": 4,
  "packages/sync/src/cc_station_usage.pion": 2,
  "packages/sync/src/cc_thread_list.pion": 9,
  "packages/sync/src/cc_topics_chat.pion": 2,
  "packages/sync/src/cc_topics_projects.pion": 5,
  "packages/sync/src/cc_topics_usage.pion": 1,
  "packages/sync/src/cc_topics_workspace.pion": 3,
  "packages/sync/src/cc_touched_refresh.pion": 1,
  "packages/sync/src/cc_vault_asks.pion": 1,
  "packages/sync/src/cc_vault_held.pion": 2,
  "packages/sync/src/cc_vault_lock.pion": 2,
  "packages/sync/src/cc_workspace_doc.pion": 1,
  "packages/sync/src/drive_kept.pion": 4,
  "packages/sync/src/drive_kept_wanted.pion": 4,
  "packages/sync/src/local_outbox_pending.pion": 5,
  "packages/sync/src/local_outbox_writes.pion": 2,
  "packages/sync/src/outbox_kept.pion": 3,
  "packages/sync/src/overview_fit.pion": 1,
  "packages/sync/src/station_chat_hot.pion": 19,
  "packages/sync/src/station_chat_slice.pion": 2,
  "packages/sync/src/station_events_burst.pion": 7,
  "packages/sync/src/station_events_heard.pion": 4,
  "packages/sync/src/station_events_snapshot.pion": 16,
  "packages/sync/src/station_events_sse.pion": 2,
  "packages/sync/src/station_events_stream.pion": 2,
  "packages/sync/src/station_marks_whole.pion": 1,
  "packages/sync/src/station_opened_write.pion": 1,
  "packages/sync/src/station_session_hot.pion": 3,
  "packages/sync/src/station_shared_row.pion": 12,
  "packages/views/src/chat_list_overlays.pion": 1,
  "packages/views/src/chat_list_reuse.pion": 1,
  "packages/views/src/chat_view_params.pion": 2,
  "packages/views/src/chats_groups.pion": 2,
  "packages/views/src/chats_view.pion": 3,
  "packages/views/src/group_focus.pion": 3,
  "packages/views/src/kept_profiles.pion": 1,
  "packages/views/src/marks_changing.pion": 1,
  "packages/views/src/marks_cold.pion": 5,
  "packages/views/src/marks_outbox.pion": 2,
  "packages/views/src/marks_preload.pion": 2,
  "packages/views/src/marks_rows.pion": 3,
  "packages/views/src/project_reads.pion": 2,
};
// Rule 24: the most unguarded `ON CONFLICT … DO UPDATE SET` writes of each table each file may hold (`<file>#<table>`,
// `*` where a value names the table or the statement begins elsewhere), which only fall.
const R24_UNGUARDED_UPSERT_MOST = {
  "packages/store/src/chat_opened_pack.pion#meta": 1,
  "packages/store/src/chat_running_counts.pion#*": 1,
  "packages/store/src/chat_tag_counts.pion#chat_tag_counts": 1,
  "packages/store/src/connect_sessions.pion#session_connect_running": 2,
  "packages/store/src/count_fill.pion#chat_running_counts": 1,
  "packages/store/src/count_fill.pion#chat_tag_counts": 1,
  "packages/store/src/entry_span.pion#entry_span": 5,
  "packages/store/src/maint_gen.pion#chat_counts": 4,
  "packages/store/src/maint_gen.pion#md_kept_v2": 2,
  "packages/store/src/md_kept_bytes.pion#log_bytes": 4,
  "packages/store/src/schema.pion#*": 1,
  "packages/store/src/transcript.pion#session": 1,
  "packages/store/src/transcript_room.pion#log_bytes": 3,
  "packages/sync/src/cc_jobs_kept.pion#list": 1,
  "packages/sync/src/drive_kept_counts.pion#part_bytes": 5,
  "packages/sync/src/station_events.pion#thread": 1,
  "packages/sync/src/station_session_hot.pion#session": 1,
};
// Rule 18: the controls, what names a write on its way, the words of a control beside the one that acts, and the
// controls whose feedback is elsewhere (`<package>/src/<file>#<its words' key>`: where), which only fall.
const R18_CONTROLS = [
  "button_node", "action_box_node", "icon_button_node", "text_action_node", "link_row_node", "panel_row_node", "choice_row_node",
  "switch_row_node", "panel_switch_row_node", "row_end_button_node", "panel_button_node", "row_action_node", "way_in_button_node",
  "press_chip_node", "float_button_node", "float_pill_item_node", "card_link_node", "setting_link_node",
  "link_node", "link_opens_node",
  "note_link_node", "card_select_node", "card_choice_node", "panel_select_row_node", "seg_node", "chooser_button_node",
  "foot_chooser_node", "row_box_node", "fixed_row_node", "segmented_node", "switch_node", "select_node", "action_node", "check_row_node", "toggle_chip_node", "setting_switch_node", "card_switch_node", "setting_choice_node", "chip_node", "icon_action_node", "page_action_node", "send_button_node", "quiet_action_node", "panel_link_button_node", "words_button_node", "capsule_chooser_node", "chooser_node", "radio_rows_node", "check_node",
];
// Rule 18: where a control's press stands among its arguments not named, where it is not the last (-1: `press=` alone).
const R18_PRESS_AT = { action_box_node: 2, choice_row_node: -1, row_box_node: -1, fixed_row_node: -1, switch_node: 2, check_node: 2, radio_rows_node: 4 };
// Rule 18: the controls that turn themselves (a button's ring), whose own `server` write is shown on them alone.
const R18_TURNS = ["button_node", "action_box_node", "icon_button_node", "text_action_node"];
// Rule 18: what opens a form of its own (a panel, dialog or sheet, a screen), whose own controls show its write: a
// control or menu item handing on to one shows nothing more of it itself.
const R18_OPENS = /\b(?:sf::panel_nodes|open_dialog_nodes|sf::dialog_nodes|sf::sheet_nodes|hub_action_dialog)\s*\(|\(\s*core\.open_screen\s*\)\s*\(/;
const R18_INFLIGHT = /(?<![A-Za-z0-9_])(?:[a-z0-9]+_)*(?:busy|doing|saving|checking|testing|stopping|updating|sending|submitting|removing|deleting|installing|switching|working|retiring|restoring|joining|signing|verifying|connecting|uploading|approving|pending)(?:_[a-z0-9]+)*(?![A-Za-z0-9_])|\bis_doing\s*\(/g;
const R18_COMPANION = /"[a-zA-Z0-9-]+(?:\.[A-Za-z0-9]+)*\.(?:cancel|close|clear|back|notNow|later|skip|dismiss)"/;
const R18_ELSEWHERE = {
  "sfpages/src/publish.pion#web-pages.chat.publish.deselectAll": "chooses here alone; publishing turns on its own button",
  "sfpages/src/station_copies_node.pion#web-pages.stations.copies.s3Edit": "opens the target's form; its delete beside it and the form's save turn",
  "sfpages/src/news_node.pion#web-main.restartInterrupted.resumeAll": "shown at once: the card leaves as pressed (restart_interrupted_gone), back with why where refused",
  "sfpages/src/news_node.pion#web-main.restartInterrupted.dismissAll": "shown at once: the card leaves as pressed (restart_interrupted_gone), back with why where refused",
  "sfpages/src/connect.pion#web-pages.connect.moveDo": "goes back to the connects at once, where the connect is the other station's",
};
const R18_ELSEWHERE_MOST = 5;
// Rule 18: the menus' items naming a `server` write the app shows nowhere on its way (`<package>/src/<file>#<write>`:
// what it owes), which only fall.
const R18_MENU_OWED = {};
const R18_MENU_OWED_MOST = 0;
const NEW_CHAT_KEY = '"core-views.new_chat"';
// Rule 16: the sources that read a station row's `named` (what it is called) and put the row in words.
const NAMED_READERS = ["packages/views/src/titles_view.pion", "packages/views/src/station_row_norm.pion"];
// Rule 16: sources whose `"named"` is no chat row's, each with what it is.
const NAMED_OTHER = { "packages/present/src/present_profile.pion": "a profile's models it named" };
// The app's packages (rule 6): what it ships is read of them.
const appRoot = path.resolve(root, "..", "app", "packages");
// `pion/rules`, whose tests CI runs with `--release` alone (`pion-ui.yml`), so held to the same `debug_assert` rule.
const rulesRoot = path.resolve(root, "..", "rules");

// A reader of the files under `base` by their path under it, each read once: every rule reads the same unchanging
// sources, and the content-keyed caches below (`codeOnly`, `withStrings`) find one string again at once.
function cachedReader(base) {
  const kept = new Map();
  return (rel) => {
    let text = kept.get(rel);
    if (text === undefined) {
      text = fs.readFileSync(path.join(base, rel), "utf8");
      kept.set(rel, text);
    }
    return text;
  };
}

function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function productionSources(base = root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  const pkgs = path.join(base, "packages");
  for (const pkg of fs.readdirSync(pkgs).sort()) {
    const src = path.join(pkgs, pkg, "src");
    if (fs.existsSync(src)) walk(src, `packages/${pkg}/src`);
  }
  return out;
}

// Every `.pion` file under `packages/`, tests too, each named as `prefix` + its path under `base`.
function allSources(base = root, prefix = "") {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion")) out.push(`${rel}/${e.name}`);
    }
  };
  walk(path.join(base, "packages"), `${prefix}packages`);
  return out;
}

// The `.pion` files checked for `debug_assert`: this workspace's, then `pion/rules`' (named from this workspace).
function assertSources(base = root, rules = rulesRoot) {
  return [...allSources(base), ...allSources(rules, "../rules/")];
}

// The text with every literal's and comment's characters blanked out (newlines kept), so a pattern matched in it is
// code. It reads a `.pion` file as pionc's lexer does (`compiler/src/core/lexer.pion` `lex_impl`):
// - `//` to the line's end (`///|` among them); a `#!` line 1 that is not `#![`; no block comments;
// - `#|` to the line's end: a raw string line, words with no escape or interpolation;
// - `'...'` and `b'...'`, `"..."`: ended by their quote or the line's end (a `\` before the line's end too), a `\` taking
//   the character after it;
// - `"...\{` opens an interpolation: what follows is code (a string, a `{ }` and another interpolation among it, over
//   lines too) until the `}` that closes it at its own depth, and the string goes on after that `}`.
const CODE_ONLY = new Map();

function codeOnly(text) {
  // (several rules read the same file: each made once)
  let code = CODE_ONLY.get(text);
  if (code === undefined) {
    code = codeOnlyOf(text);
    CODE_ONLY.set(text, code);
  }
  return code;
}

/// `text` with its comments alone blanked, its strings kept as they stand (`codeOnlyOf`'s reading of where each begins
/// and ends): what a rule naming a string literal reads, so a `//` in a string (`"https://…"`) hides nothing after it.
/// `raw`: `#|` raw string lines kept too (a rule naming a literal reads them), else blanked as no code calls in them.
const WITH_STRINGS = new Map();
const WITH_STRINGS_NO_RAW = new Map();

function withStrings(text, raw = true) {
  const kept = raw ? WITH_STRINGS : WITH_STRINGS_NO_RAW;
  let code = kept.get(text);
  if (code === undefined) {
    code = codeOnlyOf(text, true, raw);
    kept.set(text, code);
  }
  return code;
}

// (`codeOnlyOf`'s scan: the characters that may begin a comment, a literal or an interpolation's bracket, and those
// that end or escape a string's words)
const CODE_SPECIAL = /[\/#'b"{}]/g;
const CODE_WORDS_STOP = /[\n"\\]/g;

function codeOnlyOf(text, keepStrings = false, keepRaw = true) {
  const n = text.length;
  // (the blanked spans come in order and never overlap: the text between them is kept as it stands)
  const parts = [];
  let kept = 0;
  const blankAny = (from, to) => {
    if (from >= to) return;
    const span = text.slice(from, to);
    parts.push(text.slice(kept, from), span.includes("\n") ? span.replace(/[^\n]/g, " ") : " ".repeat(to - from));
    kept = to;
  };
  // (a string's words: blanked unless they are kept)
  const blank = (from, to) => {
    if (!keepStrings) blankAny(from, to);
  };
  // A string's words from `p` (after its `"`, or after the `}` that closed an interpolation): where they end, and how.
  const words = (p) => {
    while (p < n) {
      // (nothing but a newline, a quote or a `\` ends the words or escapes: the rest is passed over at once)
      CODE_WORDS_STOP.lastIndex = p;
      if (CODE_WORDS_STOP.exec(text) === null) return [n, "open"];
      p = CODE_WORDS_STOP.lastIndex - 1;
      const c = text[p];
      if (c === "\n") return [p, "open"];
      if (c === '"') return [p + 1, "closed"];
      if (c === "\\" && p + 1 < n) {
        if (text[p + 1] === "\n") return [p + 1, "open"];
        if (text[p + 1] === "{") return [p + 2, "interp"];
        p += 2;
        continue;
      }
      p++;
    }
    return [p, "open"];
  };
  const depths = [];
  let i = 0;
  if (text.startsWith("#!") && text[2] !== "[") {
    while (i < n && text[i] !== "\n") i++;
    blankAny(0, i);
  }
  while (i < n) {
    const ch = text[i];
    if ((ch === "/" && text[i + 1] === "/") || (ch === "#" && text[i + 1] === "|")) {
      const from = i;
      const eol = text.indexOf("\n", i);
      i = eol < 0 ? n : eol;
      if (ch === "/" || !keepRaw) blankAny(from, i);
      else blank(from, i);
      continue;
    }
    if (ch === "'" || (ch === "b" && text[i + 1] === "'" && !/[A-Za-z0-9_]/.test(text[i - 1] ?? ""))) {
      const from = i;
      i += ch === "b" ? 2 : 1;
      while (i < n) {
        const c = text[i];
        if (c === "\n") break;
        if (c === "'") {
          i++;
          break;
        }
        if (c === "\\" && i + 1 < n) {
          if (text[i + 1] === "\n") {
            i++;
            break;
          }
          i += 2;
          continue;
        }
        i++;
      }
      blank(from, i);
      continue;
    }
    const resumes = ch === "}" && depths.length > 0 && depths[depths.length - 1] === 0;
    if (ch === '"' || resumes) {
      const [end, how] = words(i + 1);
      blank(i, end);
      if (!resumes && how === "interp") depths.push(0);
      if (resumes && how !== "interp") depths.pop();
      i = end;
      continue;
    }
    if (depths.length > 0) {
      if (ch === "{") depths[depths.length - 1]++;
      else if (ch === "}") depths[depths.length - 1]--;
    }
    // (a character none of the cases above reads is passed over as it is: on to the next one that may begin one)
    CODE_SPECIAL.lastIndex = i + 1;
    i = CODE_SPECIAL.exec(text) === null ? n : CODE_SPECIAL.lastIndex - 1;
  }
  parts.push(text.slice(kept));
  return parts.join("");
}

function debugAsserts(text) {
  const code = codeOnly(text);
  return [...code.matchAll(DEBUG_ASSERT_CALL)].map((m) => code.slice(0, m.index).split("\n").length);
}

// The top-level arguments of the call whose `(` is at `open`: brackets and commas counted in code alone (`code`, what
// `codeOnly` makes of `text`), each argument as `text` has it.
function callArgs(text, code, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i).trim());
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

function plainVaultReads(text) {
  const found = [];
  // (calls found in code alone; their arguments read of the text itself, whose string literals they are)
  const code = codeOnly(text);
  for (const m of code.matchAll(ACCOUNT_DOC_CALL)) {
    const args = callArgs(text, code, m.index + m[0].length - 1);
    if (args.some((a) => a === '"vault_secrets"')) found.push(text.slice(0, m.index).split("\n").length);
  }
  return found;
}

// The index of the bracket that closes the one at `open` in `code` (lines and commas between them alike).
function closeOf(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && --depth === 0) return i;
  }
  return code.length;
}

// From `from` in `code`: where the expression that starts there ends (at a newline, a `;` or a `,` outside any
// bracket it opened, or at a bracket it did not open).
function exprEnd(code, from) {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === "\n" || ch === ";" || ch === ",")) return i;
  }
  return code.length;
}

// The parts of a list written between brackets in `code`, from `from` to `to` (its brackets left out), split at its
// own commas, over lines, a trailing comma making no part: each as `[start, end]`, its spaces left out.
function listParts(code, from, to) {
  const parts = [];
  let depth = 0;
  let at = from;
  for (let i = from; i <= to; i++) {
    const ch = code[i];
    if (i < to && (ch === "(" || ch === "[" || ch === "{")) depth++;
    else if (i < to && (ch === ")" || ch === "]" || ch === "}")) depth--;
    else if (i === to || (depth === 0 && ch === ",")) {
      const part = trimmed(code, at, i);
      if (part[0] < part[1]) parts.push(part);
      at = i + 1;
    }
  }
  return parts;
}

// `[from, to]` of `code` with the white space at either end left out.
function trimmed(code, from, to) {
  while (from < to && /\s/.test(code[from])) from++;
  while (to > from && /\s/.test(code[to - 1])) to--;
  return [from, to];
}

// What a write keeps of the expression written at `[from, to]` of `code`: where each closure (`fn(…) …`) and each
// local name it is made of starts, through `Some(…)` and a tuple's parts, never what a call it makes is given (the
// cell keeps the call's answer).
function keptParts(code, from, to) {
  [from, to] = trimmed(code, from, to);
  const head = code.slice(from, to);
  const some = /^Some\s*\(/.exec(head);
  if (some && closeOf(code, from + some[0].length - 1) === to - 1) {
    return listParts(code, from + some[0].length, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (head.startsWith("(") && closeOf(code, from) === to - 1) {
    return listParts(code, from + 1, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (/^fn\s*\(/.test(head)) return [{ fn: from }];
  if (/^[a-z_][A-Za-z0-9_]*$/.test(head)) return [{ name: head, at: from }];
  return [];
}

// Where the value given after an `=` that ends at `at` starts: on its own line, or on the next where nothing but
// white space or a comment follows the `=` in `text` (a literal, blanked in `code`, is the value and ends there).
function valueStart(code, text, eq) {
  let at = eq;
  while (code[at] === " " || code[at] === "\t") at++;
  if (code[at] !== "\n" || !/^\s*(\/\/.*)?$/.test(text.slice(eq, at))) return at;
  while (/\s/.test(code[at] ?? "")) at++;
  return at;
}

// Whether a type, as written after `:`, is a function's (`(…) -> …`) at its top.
function isFnType(type) {
  const t = type.trim();
  if (!t.startsWith("(")) return false;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "(" || t[i] === "[") depth++;
    else if (t[i] === ")" || t[i] === "]") {
      if (--depth === 0) return t.slice(i + 1).trimStart().startsWith("->");
    }
  }
  return false;
}

// The closure or function whose `fn` is at `at` in `code`: where its parameters (inside their brackets) and its body
// (`{` to `}`) are.
function fnAt(code, at) {
  const open = code.indexOf("(", at);
  const shut = closeOf(code, open);
  let body = shut + 1;
  while (body < code.length && code[body] !== "{") body++;
  return { params: [open + 1, shut], body: [body, closeOf(code, body)] };
}

// The names of a file and where each is seen, as `{ … }` blocks scope them: a `let` from the end of what it is given
// to the end of its block (`fn` its closure where it is given one), a function's or closure's parameter in its body;
// `decl`: where its name is written.
function bindings(code, text) {
  // (each `{` with what `closeOf` makes its close, in one pass: an opening bracket of any kind closed by the first
  // closing one that brings its depth back, a `{` left open closed at the end; in the order they open)
  const blocks = [];
  const open = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") {
      open.push(ch === "{" ? blocks.length : -1);
      if (ch === "{") blocks.push([i, code.length]);
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const b = open.pop();
      if (b !== undefined && b >= 0) blocks[b][1] = i;
    }
  }
  const blockEnd = (at) => {
    let end = code.length;
    for (const [from, to] of blocks) {
      if (from >= at) break;
      if (at < to && to < end) end = to;
    }
    return end;
  };
  const out = [];
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]*)?=(?!=)/dg)) {
    const given = valueStart(code, text, m.index + m[0].length);
    out.push({ name: m[1], decl: m.indices[1][0], from: exprEnd(code, given), to: blockEnd(m.index), fn: /^fn\s*\(/.test(code.slice(given, given + 8)) ? given : undefined });
  }
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])fn(?:\s+[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)?)?\s*(?:\[[^\]\n]*\])?\s*\(/g)) {
    const f = fnAt(code, m.index);
    for (const [a, b] of listParts(code, f.params[0], f.params[1])) {
      const p = /^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:/d.exec(code.slice(a, b));
      if (p) out.push({ name: p[1], decl: a + p.indices[1][0], from: f.body[0], to: f.body[1] });
    }
  }
  return out;
}

// The lines of `text` (`.pion`) where a closure is kept in a cell it reads itself back from (rule 4), each with what.
function selfCells(text) {
  const code = codeOnly(text);
  const lineAt = (i) => code.slice(0, i).split("\n").length;
  const found = [];
  // A local function held in a `let mut`.
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+mut\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::([^=\n]*))?=(?!=)/g)) {
    const init = code.slice(valueStart(code, text, m.index + m[0].length));
    if (/^fn\s*\(/.test(init) || (m[2] !== undefined && isFnType(m[2]))) {
      found.push([lineAt(m.index), `\`let mut ${m[1]}\` holds a local function`]);
    }
  }
  // A closure written into a local that names it: `cell[…] = …` and `cell.push(…)`.
  const writes = [];
  // (a slot may be a local's field, `run.next[0] = …`: what holds it is that local, which the closure must not name;
  // never `self`'s. A list pushed to is a local alone: a field's, `entry.waiters.push(…)`, is let go of as it is told)
  const FIELDS = "(?:\\s*\\.\\s*[a-z_][A-Za-z0-9_]*)*";
  // (each search only where what it ends with is written at all)
  if (/\[[^\]\n]*\]\s*=(?!=)/.test(code)) for (const m of code.matchAll(new RegExp(`(?<!:\\s*)(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)${FIELDS}\\s*\\[[^\\]\\n]*\\]\\s*=(?!=)`, "g"))) {
    const at = valueStart(code, text, m.index + m[0].length);
    if (m[1] !== "self") writes.push([m.index, m[1], [[at, exprEnd(code, at)]]]);
  }
  if (/\.\s*push\s*\(/.test(code)) for (const m of code.matchAll(/(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)\s*\.\s*push\s*\(/g)) {
    const at = m.index + m[0].length;
    writes.push([m.index, m[1], listParts(code, at, closeOf(code, at - 1))]);
  }
  // (what each write keeps; the names are read only for one keeping a closure or a name: a file with none is done)
  for (const w of writes) w[2] = w[2].flatMap(([a, b]) => keptParts(code, a, b));
  if (!writes.some((w) => w[2].length > 0)) return found.sort((a, b) => a[0] - b[0]);
  const names = bindings(code, text);
  const decls = new Set(names.map((b) => b.decl));
  // What `name` said at `at` is: the binding seen there let last (none: a name of no local said here).
  const seenAt = (name, at) => {
    let best;
    for (const b of names) if (b.name === name && b.from <= at && at <= b.to && (best === undefined || b.from >= best.from)) best = b;
    return best;
  };
  for (const [at, cell, exprs] of writes) {
    const held = seenAt(cell, at);
    // Whether the closure whose `fn` is at `f` names the cell, itself or through the local functions it names, each
    // name read as the one seen where it is said.
    const reaches = (f, seen) => {
      const [from, to] = fnAt(code, f).body;
      for (const m of code.slice(from, to).matchAll(/(?<![A-Za-z0-9_.])[a-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])/g)) {
        if (decls.has(from + m.index)) continue;
        const b = seenAt(m[0], from + m.index);
        if (m[0] === cell && b === held) return true;
        if (b === undefined || b.fn === undefined || seen.has(b)) continue;
        seen.add(b);
        if (reaches(b.fn, seen)) return true;
      }
      return false;
    };
    for (const part of exprs) {
      if (part.fn !== undefined) {
        if (reaches(part.fn, new Set())) {
          found.push([lineAt(at), `a closure naming \`${cell}\` is written into it`]);
          break;
        }
      } else {
        const b = seenAt(part.name, part.at);
        if (b !== undefined && b.fn !== undefined && reaches(b.fn, new Set([b]))) {
          found.push([lineAt(at), `\`${part.name}\`, a local function naming \`${cell}\`, is written into it`]);
          break;
        }
      }
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

function checkSelfCells(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const [line, what] of selfCells(read(rel))) {
      errors.push(`${rel}:${line}: ${what}; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own`);
    }
  }
  return errors;
}

function check(files, read, over = OVER) {
  const errors = [];
  const seen = new Set();
  for (const rel of files) {
    const text = read(rel);
    const n = lineCount(text);
    const most = over[rel];
    if (most !== undefined) {
      seen.add(rel);
      if (n > most) errors.push(`${rel}: ${n} lines, more than the ${most} it may have until it is split (${MAX_LINES} is the limit)`);
      else if (n <= MAX_LINES) errors.push(`${rel}: ${n} lines fits in ${MAX_LINES}; delete its entry in OVER (scripts/check-structure.mjs)`);
    } else if (n > MAX_LINES) {
      errors.push(`${rel}: ${n} lines, over the ${MAX_LINES}-line limit; split it by domain into files of the same package`);
    }
    for (const line of plainVaultReads(text)) {
      errors.push(`${rel}:${line}: reads or writes a plain "vault_secrets" account document; the vault is always encrypted`);
    }
  }
  for (const rel of Object.keys(over)) {
    if (!seen.has(rel)) errors.push(`${rel}: listed in OVER but not there; delete its entry`);
  }
  return errors;
}

function checkAsserts(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const line of debugAsserts(read(rel))) {
      errors.push(`${rel}:${line}: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)`);
    }
  }
  return errors;
}

/// Count `(upsert|delete)_station_doc` / `delete_workspace_station_docs` calls whose `kind` arg is not explicitly non-overview.
function countStationDocHelperWrites(code) {
  let n = 0;
  for (const m of code.matchAll(STATION_DOC_HELPER_CALL)) {
    let i = m.index + m[0].length;
    let depth = 1;
    let inStr = false;
    let esc = false;
    let argIdx = 0;
    let argStart = i;
    let kindArg = null;
    for (; i < code.length && depth > 0; i++) {
      const ch = code[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
      if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        if (depth === 0) {
          if (argIdx === 2) kindArg = code.slice(argStart, i).trim();
          break;
        }
        continue;
      }
      if (ch === "," && depth === 1) {
        if (argIdx === 2) kindArg = code.slice(argStart, i).trim();
        argIdx++;
        argStart = i + 1;
      }
    }
    if (kindArg === null || !STATION_DOC_NON_OVERVIEW_KIND.test(kindArg)) n++;
  }
  return n;
}

/// Rule 13: where `files` (read by `read`) write a station's overview, what is kept beside it, or whether it fits, other
/// than `writers` says.
function checkStationRowWriters(files, read, writers = STATION_ROW_WRITERS) {
  const errors = [];
  const seen = {};
  for (const rel of files) {
    if (!/^packages\/(store|sync|core_runtime)\/src\//.test(rel)) continue;
    // (its comments left out: a `//` after a space or at a line's start, never one in an address)
    const code = read(rel).replace(/(^|\s)\/\/[^\n]*/g, "$1");
    let n = 0;
    for (const re of STATION_ROW_WRITE) n += [...code.matchAll(re)].length;
    n += [...code.matchAll(STATION_DOC_SQL_CALL)].length;
    n += countStationDocHelperWrites(code);
    if (n > 0 || writers[rel] !== undefined) seen[rel] = n;
  }
  for (const [rel, n] of Object.entries(seen)) {
    if (writers[rel] !== n) errors.push(`${rel}: ${n} writes of a station's overview, what is kept beside it or whether it fits, where STATION_ROW_WRITERS says ${writers[rel] ?? 0}: say in its entry what lets the station's overview go as each is written (invalidate_overview_cache)`);
  }
  for (const rel of Object.keys(writers)) {
    if (seen[rel] === undefined) errors.push(`${rel}: listed in STATION_ROW_WRITERS and not read`);
  }
  return errors;
}

/// Rule 5: what a bounded view's source names that it may not.
function checkBoundedViews(files, read) {
  const errors = [];
  for (const rel of files) {
    if (!BOUNDED_VIEW.test(rel)) continue;
    const lines = read(rel).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].replace(/\/\/.*$/, "");
      for (const name of BOUNDED_VIEW_REFUSED) {
        if (new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(code)) {
          errors.push(`${rel}:${i + 1}: a bounded view names \`${name}\`, a read that grows with the workspace; read what is kept apart (pc_*)`);
        }
      }
    }
  }
  return errors;
}

/// The packages the app ships (rule 6): `stillfail`'s `[dependencies]` of `appRoot`'s packages, by their `path`, and
/// theirs, each named by its directory; `readToml` gives a package's `pion.toml` (none where it has none).
function shippedPackages(readToml, top = "stillfail") {
  const seen = new Set();
  const go = (pkg) => {
    if (seen.has(pkg)) return;
    const toml = readToml(pkg);
    if (toml === null) throw new Error(`rule 6: pion/app/packages/${pkg}/pion.toml is not here`);
    seen.add(pkg);
    let section = "";
    for (const line of toml.split("\n")) {
      const head = /^\s*\[([^\]]+)\]\s*$/.exec(line);
      if (head) {
        section = head[1].trim();
        continue;
      }
      if (section !== "dependencies") continue;
      const dep = /^\s*[A-Za-z0-9_-]+\s*=\s*\{[^}]*\bpath\s*=\s*"\.\.\/([A-Za-z0-9_-]+)"/.exec(line);
      if (dep) go(dep[1]);
    }
  };
  go(top);
  return [...seen].sort();
}

/// The production sources of the packages the app ships (rule 6), named `<package>/src/<path>`.
function shippedSources(pkgs, base = appRoot) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  for (const pkg of pkgs) {
    const src = path.join(base, pkg, "src");
    if (fs.existsSync(src)) walk(src, `${pkg}/src`);
  }
  return out;
}

/// Rule 6, of the app's shipped production sources (`files`, read by `read`): each gated topic asked in code there
/// (`topic("<name>"`, `(core.topic)("<name>"`, or a page's list of what it asks, `[("<name>", …`), or what fails.
function checkReached(files, read) {
  const errors = [];
  const found = new Map(GATED_TOPICS.map((t) => [t, null]));
  for (const rel of files) {
    // (every one found: nothing more to read)
    if ([...found.values()].every((w) => w)) break;
    const text = read(rel);
    const code = codeOnly(text);
    for (const t of GATED_TOPICS) {
      if (found.get(t)) continue;
      const re = new RegExp(`(?:\\btopic\\)?\\(|\\[\\()\\s*"${t}"`, "g");
      for (let m; (m = re.exec(text)); ) {
        // (the call's or the list's bracket in code: a comment or a string naming it is not a read)
        if (code[m.index] === text[m.index] && code[m.index] !== " ") {
          found.set(t, rel);
          break;
        }
      }
    }
  }
  for (const [t, where] of found) {
    if (!where) errors.push(`rule 6: no production source the app ships (pion/app/packages, stillfail's [dependencies]) asks \`${t}\`: the scale gate would hold a read the app never makes`);
  }
  return errors;
}

/// Rule 6, of the list's topic (`text`, its source): its function reads what is kept, whole and a window, before it
/// makes the list as before.
function checkListTopic(text, spec = LIST_TOPIC) {
  const code = codeOnly(text);
  const at = code.indexOf(`fn ClientCore::${spec.fn}(`);
  if (at < 0) return [`rule 6: ${spec.file} has no \`${spec.fn}\``];
  const rest = code.slice(at + 1);
  const next = rest.search(/\n(?:pub\s+)?fn\s/);
  const body = code.slice(at, next < 0 ? code.length : at + 1 + next);
  const errors = [];
  const made = body.indexOf(spec.before);
  for (const r of spec.reads) {
    const i = body.search(new RegExp(`\\.${r}\\(`));
    if (i < 0) errors.push(`rule 6: \`${spec.fn}\` never reads the list of what is kept by \`${r}\`: the app's list would be made whole of every station's overview`);
    else if (made >= 0 && i > made) errors.push(`rule 6: \`${spec.fn}\` makes the list as before (\`${spec.before}\`) before it reads it of what is kept by \`${r}\``);
  }
  return errors;
}

// Rule 7's dispatchers: where a call reaches this core by its name (its file, its function). Every function one hands
// the name to is read too, and what it hands it to, so a dispatcher added under one is found with no list to keep.
const DISPATCHERS = [
  ["packages/sync/src/cc_calls.pion", "handle_call"],
  ["packages/protocol/src/router.pion", "handle"],
  ["packages/core_runtime/src/core_runtime.pion", "deliver_request"],
  ["packages/core_runtime/src/dispatch.pion", "dispatch_to_core"],
];
// Not read: `call_station_op` answers `ops.ts`' operations (its `PARAMS`, read whole), and the functions below it only
// class an operation's kind; the others only class a call's name for what it changes.
const NOT_DISPATCHERS = new Set(["call_station_op", "is_credential_changing_op", "affected_topic_for_call"]);
// The ways a function handed the name may say it beside those rule 7 follows, each read by the text around it
// (`before` and `after` the name): a guard on its prefix, the rest after it, a test of whether a list holds it or of a
// pattern, words or a label made with it, a struct carrying it on.
const OTHERWISE_FORMS = {
  prefix: (_b, a) => /^\s*\.starts_with\(/.test(a),
  rest: (_b, a) => /^\s*\.(?:slice|length)\(/.test(a),
  member: (b, _a) => /\.contains\(\s*$/.test(b),
  holds: (_b, a) => /^\s*\.contains\(/.test(a),
  pattern: (b, _a) => /\.is_match\(\s*$/.test(b),
  words: (b, a) => /\+\s*$/.test(b) || /^\s*\+/.test(a) || (/\(\s*(?:"[^"\n]*")?\s*,\s*$/.test(b) && /^\s*\)/.test(a)),
  carried: (b, a) => /[{,]\s*(?:\w+\s*:\s*)?$/.test(b) && /^\s*[,}]/.test(a),
};
// Functions handed the name that say it in those ways, which forms each, and why no name it answers is left out of
// what the arms rule 7 reads name whole: read by hand. A use of another form, or one not listed here, fails.
const NAME_READ_OTHERWISE = {
  handle_call: { forms: ["prefix"], why: "guards on `client.` and `composer.` before its arms, answering nothing by the prefix itself" },
  is_picker_call: { forms: ["prefix"], why: "classes a `chat.tabs.*` name for `call_picker`, which names each it answers in `call_chat_tabs`'s arms" },
  call_picker: { forms: ["rest"], rest: { prefix: "chat.tabs.", to: "call_chat_tabs" }, why: "hands what is after `chat.tabs.` to `call_chat_tabs`, whose list of the actions it takes names each `chat.tabs.*` (`pionRestNames`)" },
  call_choose: { forms: ["prefix"], why: "reads which params a `pick.*` call needs, answering nothing by the prefix itself" },
  call_lock: { forms: ["prefix"], why: "guards `lockPrompt.*` before handing the name on to `call_lock_prompt`, which names each" },
  is_device_prefs_write_call: { forms: ["prefix"], why: "classes a `composer.*` or `chat.tabs.*` call as a write of the device's, answering nothing by it" },
  call_station_read: { forms: ["prefix", "words"], why: "reads `move.*`, `connect.*` and `slack.*` again after an answer, each named whole by `ops.ts` `PARAMS`, and names the fiber it runs in" },
  call_put: { forms: ["member", "carried"], why: "takes only what `PUT_OPS` names, each classed `put` (rule 7 holds `PUT_OPS` to them), and carries it to its write" },
  call_ways_set: { forms: ["carried"], why: "carries the name to `ways_set_step`, which hands it to `call_station_op` (`ops.ts` `PARAMS`)" },
  ops_request: { forms: ["holds", "prefix"], why: "reads a station operation's name (`ops.ts` `PARAMS`, read whole) for its path" },
  choose_perform_k: { forms: ["words"], why: "names the fiber its station operation runs in" },
  call_passwords: { forms: ["rest"], why: "reads what is after `password.`, reached only from `handle_call`'s arms naming each `password.*` whole" },
  call_download: { forms: ["rest"], why: "reads what is after `download.`, reached only from `handle_call`'s arms naming each `download.*` whole" },
  plugin_ask_of: { forms: ["rest"], why: "reads what is after `plugin.`, reached only from `handle_call`'s arm naming each `plugin.*` whole" },
  is_vault_call_here: { forms: ["prefix"], why: "classes a `vault.*` name for where it is answered; each is named whole by `call_vault`'s arms" },
  comma_unsupported: { forms: ["words"], why: "says the name in the words of a refusal" },
  invalid_params: { forms: ["carried"], why: "says the name in the words of a refusal" },
  start: { forms: ["carried"], why: "keeps the name of a call being done for `doing`, answering nothing by it" },
  coalesce_key: { forms: ["words"], why: "keys an in-flight ask by its call name, station and profile id, answering nothing by it" },
};
// Test drivers, answering no app (`pion/client-core/AGENTS.md`).
const GATE_DRIVERS = ["packages/core_gate/", "packages/gate_session/", "packages/pc_alloc_gate/"];
const DRIVERS = [...GATE_DRIVERS, "packages/live_shell_smoke/", "packages/alloc_gate/"];
const CALL_NAME = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)*$/;

/// The top-level functions of `.pion` sources `files` (read by `read`): by bare name, each its file, the names of its
/// `String` parameters in order, and (made only as it is read: few are) its text with comment lines blanked and its
/// code alone (`codeOnly`).
function pionFunctions(files, read) {
  const fns = new Map();
  for (const rel of files) {
    if (DRIVERS.some((d) => rel.startsWith(d))) continue;
    const raw = read(rel);
    let made = null;
    const file = () => {
      if (made === null) {
        // (a line that is only a comment, blanked: its words name no call)
        const text = raw.split("\n").map((l) => (/^\s*\/\//.test(l) ? " ".repeat(l.length) : l)).join("\n");
        made = { text, code: codeOnly(text) };
      }
      return made;
    };
    const heads = [...raw.matchAll(/^(?:pub\s+)?fn\s+(?:\w+::)?(\w+)(?:\[[^\]]*\])?\(([^)]*)\)/gm)];
    for (let i = 0; i < heads.length; i++) {
      const m = heads[i];
      const names = m[2].split(",").map((p) => /^\s*(\w+)~?\s*:\s*(\S+?)\s*$/.exec(p)).filter((x) => x && x[1] !== "self").map((x) => (x[2] === "String" ? x[1] : ""));
      const from = m.index;
      const next = i + 1 < heads.length ? heads[i + 1].index : raw.length;
      let body = null;
      const of = () => {
        if (body === null) {
          const { text, code } = file();
          const top = code.slice(from + m[0].length, next).search(/\n(?:pub\s+|priv\s+)?(?:let|struct|enum|type|impl|trait|test)\s/);
          const end = top < 0 ? next : from + m[0].length + top;
          body = { body: text.slice(from, end), code: code.slice(from, end) };
        }
        return body;
      };
      const list = fns.get(m[1]) ?? [];
      list.push({ rel, names, of });
      fns.set(m[1], list);
    }
  }
  return fns;
}

/// Rule 7's Pion names: what the dispatchers (and every function they hand the name to) answer by name: the arms of a
/// `match <name> {` and each `<name> == "…"`. Each name with where it is answered.
function pionCallNames(fns, seeds = DISPATCHERS, skip = NOT_DISPATCHERS, otherwise = NAME_READ_OTHERWISE) {
  const names = new Map();
  // (a function handed the name that neither matches it, compares it, lets it under another name nor hands it on:
  // what it answers by that name is read nowhere here, so it is said, never passed over)
  names.unread = [];
  names.reached = new Set();
  const seen = new Set();
  const queue = seeds.map(([rel, fn]) => [fn, "call_name", rel]);
  while (queue.length > 0) {
    const [fn, v, only] = queue.shift();
    if (skip.has(fn) || seen.has(`${fn}/${v}/${only ?? ""}`)) continue;
    seen.add(`${fn}/${v}/${only ?? ""}`);
    for (const d of fns.get(fn) ?? []) {
      if (only && d.rel !== only) continue;
      names.reached.add(fn);
      const def = { rel: d.rel, ...d.of() };
      const where = `${def.rel} ${fn}`;
      const add = (n) => { if (CALL_NAME.test(n) && !names.has(n)) names.set(n, where); };
      // (each place the name is said, read one of the ways followed below; one said any other way is said)
      const code = def.code;
      // (a field of a struct written or a pattern of one, \`{ name: … }\`, is no use of it)
      const uses = [...code.matchAll(new RegExp(`(?<![.\\w])${v}(?![\\w])(?!\\s*:(?!:))`, "g"))].map((m) => m.index);
      const covered = new Set();
      // (its parameter, in the function's head)
      const head = code.indexOf("{");
      for (const at of uses) if (head < 0 || at < head) covered.add(at);
      // (bound again by the request's pattern, \`CoreRequest::Call(id, call_name, …)\`, as the dispatcher is handed it)
      for (const m of code.matchAll(/CoreRequest::Call\(([^()]*)\)/g)) {
        for (const u of uses) if (u > m.index && u < m.index + m[0].length) covered.add(u);
      }
      // (said in the words of a refusal: \`message: name\`, \`message: "…" + name\`)
      for (const m of code.matchAll(new RegExp(`\\bmessage\\s*:\\s*(?:(?:"[^"\\n]*")?\\s*\\+\\s*)?(${v})(?![\\w])`, "g"))) covered.add(m.index + m[0].lastIndexOf(v));
      // (where it is let, as another's alias: \`let name = call_name\`)
      for (const a of code.matchAll(new RegExp(`\\blet\\s+(${v})\\s*(?::\\s*String\\s*)?=`, "g"))) covered.add(a.index + a[0].indexOf(v, 3));
      // (the name let again under another, as it is: \`let name = call_name\`, read as that one too)
      for (const a of code.matchAll(new RegExp(`\\blet\\s+(\\w+)\\s*(?::\\s*String\\s*)?=\\s*(${v})\\s*(?:\\n|;)`, "g"))) {
        covered.add(a.index + a[0].lastIndexOf(v));
        queue.push([fn, a[1], d.rel]);
      }
      for (const m of code.matchAll(new RegExp(`\\bmatch\\s+${v}\\s*\\{`, "g"))) {
        covered.add(m.index + m[0].indexOf(v, 5));
        const open = m.index + m[0].length - 1;
        let depth = 0, k = open;
        for (; k < code.length; k++) {
          if (code[k] === "{") depth++;
          else if (code[k] === "}" && --depth === 0) break;
        }
        const block = def.body.slice(open + 1, k);
        for (const a of block.matchAll(/^\s*((?:\|?\s*"[^"\n]+"\s*)+)(?:if [^\n]*?)?=>/gm)) for (const n of a[1].matchAll(/"([^"]+)"/g)) add(n[1]);
      }
      for (const a of def.body.matchAll(new RegExp(`(?<![.\\w])${v}\\s*[!=]=\\s*"([^"]+)"`, "g"))) {
        covered.add(a.index);
        add(a[1]);
      }
      // (what it hands the name to, as which of that function's \`String\` parameters)
      for (const c of code.matchAll(new RegExp(`(?<![\\w])(\\w+)\\(`, "g"))) {
        if (!fns.has(c[1]) || c[1] === fn) continue;
        const open = c.index + c[0].length - 1;
        const args = callArgs(def.body, code, open).map((a) => a.replace(/^\w+\s*=\s*/, ""));
        const at = args.indexOf(v);
        if (at < 0) continue;
        // (the place it is said in the call: the uses between its parentheses that stand alone as an argument)
        let depth = 0, close = open;
        for (; close < code.length; close++) {
          if (code[close] === "(") depth++;
          else if (code[close] === ")" && --depth === 0) break;
        }
        for (const u of uses) {
          if (u <= open || u >= close) continue;
          const before = code.slice(open + 1, u).replace(/\w+\s*=\s*$/, "");
          const after = code.slice(u + v.length);
          if (/(^|,)\s*$/.test(before) && /^\s*[,)]/.test(after)) covered.add(u);
        }
        for (const d of fns.get(c[1])) if (d.names[at]) queue.push([c[1], d.names[at], d.rel]);
      }
      // (a name let again as another, not as it is: what is said after it in its block is that one, not the name)
      for (const m of code.matchAll(new RegExp(`\\blet\\s+${v}\\s*(?::[^=]*)?=(?!=)\\s*(?!${v}\\s*(?:\\n|;))`, "g"))) {
        let depth = 0, end = m.index;
        for (; end < code.length; end++) {
          if (code[end] === "{") depth++;
          else if (code[end] === "}" && --depth < 0) break;
        }
        for (const u of uses) if (u >= m.index && u < end) covered.add(u);
      }
      {
        const forms = otherwise[fn]?.forms ?? [];
        const left = uses.filter((u) => !covered.has(u) && !forms.some((f) => OTHERWISE_FORMS[f](code.slice(Math.max(0, u - 40), u), code.slice(u + v.length, u + v.length + 40))));
        if (left.length > 0) names.unread.push(`${where} (as \`${v}\`, line ${def.body.slice(0, left[0]).split("\n").length} of it: \`${code.slice(Math.max(0, left[0] - 24), left[0] + v.length + 12).replace(/\s+/g, " ").trim()}\`)`);
      }
    }
  }
  return names;
}

/// Rule 7's names a function handed what is after a prefix takes (`NAME_READ_OTHERWISE`'s `rest`: `{ prefix, to }`):
/// the handing function slices the prefix off (`.slice(<its length>`) and hands it to `to`, which refuses all but a list
/// it holds its first `String` parameter to (`if ![…].contains(<it>)`); each `prefix` + an item of that list, with
/// where. A handing or list not found so is said (`unread`), never passed over.
function pionRestNames(fns, otherwise = NAME_READ_OTHERWISE) {
  const names = new Map();
  names.unread = [];
  for (const [from, entry] of Object.entries(otherwise)) {
    if (entry.rest === undefined) continue;
    const { prefix, to } = entry.rest;
    const handing = (fns.get(from) ?? []).some((d) => new RegExp(`\\b${to}\\(\\s*\\w+\\.slice\\(\\s*${prefix.length}\\s*,`).test(d.of().code));
    if (!handing) {
      names.unread.push(`${from} (its \`rest\` hands no \`${to}(<name>.slice(${prefix.length}, …)\`)`);
      continue;
    }
    let found = false;
    for (const d of fns.get(to) ?? []) {
      const v = d.names.find((n) => n !== "");
      if (!v) continue;
      const m = new RegExp(`if\\s+!\\s*\\[([^\\]]*)\\]\\.contains\\(\\s*${v}\\s*\\)`).exec(d.of().code);
      if (m === null) continue;
      found = true;
      for (const a of d.of().body.slice(m.index, m.index + m[0].length).matchAll(/"([^"]+)"/g)) {
        const n = prefix + a[1];
        if (CALL_NAME.test(n) && !names.has(n)) names.set(n, `${d.rel} ${to}`);
      }
    }
    if (!found) names.unread.push(`${to} (handed what is after \`${prefix}\` by ${from}, holds it to no \`if ![…].contains(…)\` list)`);
  }
  return names;
}

// Rule 8: the runtimes a station's page and an account's `uses` list (`present_profile.pion` `PP_RUNTIMES`) are the
// clients' shapes' (`shared/shapes/common.ts` `RuntimeKind`), in its order: one left out lists no account of it and none
// of its models.
function runtimesOf(text, name) {
  const m = new RegExp(`${name}\\s*(?::[^=]*)?=\\s*\\[([^\\]]*)\\]`).exec(text);
  return m === null ? null : [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
}
function checkRuntimes(shapesText, pionText) {
  const m = /\bRuntimeKind:\s*words\(\s*\[([^\]]*)\]/.exec(shapesText);
  const kinds = m === null ? null : [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  const pion = runtimesOf(pionText, "let PP_RUNTIMES");
  if (kinds === null || pion === null) return ["rule 8: shared/shapes/common.ts `RuntimeKind` or present_profile.pion `PP_RUNTIMES` not found"];
  return kinds.join() === pion.join() ? [] : [`rule 8: present_profile.pion PP_RUNTIMES [${pion.join(", ")}] is not shared/shapes/common.ts RuntimeKind [${kinds.join(", ")}]`];
}

// Rule 11: the tables counted in `log_bytes` (store's transcript_room.pion `log_cursor_tables`, which are those store's
// sources make a BEFORE INSERT `log_bytes_<table>_was` trigger on: `triggeredTablesOf`), and the writes into one that skip a row whose key is there (its BEFORE INSERT trigger run, its
// AFTER INSERT one not). An insert that skips into a table it names by a value (`"INSERT OR IGNORE INTO " + t`) is
// refused too unless `uncounted:` on its line or the one before says why none of those tables is counted. Lines that
// are comments are not read.
function countedTablesOf(pionText) {
  const m = /fn log_cursor_tables\(\)[^{]*\{\s*\[([^\]]*)\]/.exec(pionText.replace(/\/\/.*$/gm, ""));
  return m === null ? null : [...m[1].matchAll(/\(\s*"([^"]+)"/g)].map((x) => x[1]);
}
/// The tables store's sources (`texts`) make a counting BEFORE INSERT trigger on: each of `log_tables()`' pairs (whose
/// triggers `log_triggers` makes) and each `CREATE TRIGGER log_bytes_<table>_was BEFORE INSERT ON <table>` written out;
/// null where `log_tables` is not found.
function triggeredTablesOf(texts) {
  let listed = null;
  const out = new Set();
  for (const raw of texts) {
    const text = raw.replace(/\/\/.*$/gm, "");
    const m = /fn log_tables\(\)[^{]*\{\s*\[([^\]]*)\]/.exec(text);
    if (m !== null) {
      listed = [...m[1].matchAll(/\(\s*"([^"]+)"/g)].map((x) => x[1]);
      for (const t of listed) out.add(t);
    }
    for (const t of text.matchAll(/CREATE TRIGGER (?:IF NOT EXISTS )?log_bytes_(\w+)_was BEFORE INSERT ON (\w+)\b/g)) if (t[1] === t[2]) out.add(t[2]);
  }
  return listed === null ? null : [...out];
}
const NAMED_BY_VALUE = /(?:["'`]\s*\+|\$\{)/.source;
function countedSkips(text, tables) {
  const lines = text.split("\n");
  // (a comment not read, whole lines' and what ends one)
  const code = lines.map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  const names = tables.join("|");
  const found = [];
  const at = (m) => code.slice(0, m.index).split("\n").length;
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s+(?:${names})\\b`, "gi"),
    new RegExp(`\\bINTO\\s+(?:${names})\\b[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) for (const m of code.matchAll(re)) found.push(at(m));
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s*${NAMED_BY_VALUE}`, "gi"),
    new RegExp(`\\bINTO\\s*${NAMED_BY_VALUE}[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) {
    for (const m of code.matchAll(re)) {
      const line = at(m);
      if (!/uncounted:/.test(lines[line - 1]) && !(line > 1 && /uncounted:/.test(lines[line - 2]))) found.push(line);
    }
  }
  return found.sort((a, b) => a - b);
}
function checkCountedWrites(files, read, pionTables, triggered) {
  if (pionTables === null || triggered === null) return ["rule 11: transcript_room.pion `log_cursor_tables` or `log_tables` not found"];
  const sorted = (a) => [...a].sort().join(", ");
  if (sorted(pionTables) !== sorted(triggered) || new Set(pionTables).size !== pionTables.length) return [`rule 11: transcript_room.pion log_cursor_tables [${pionTables.join(", ")}] is not the tables store makes a log_bytes_<table>_was trigger on [${sorted(triggered)}]`];
  const errors = [];
  for (const rel of files) {
    for (const line of countedSkips(read(rel), pionTables)) {
      errors.push(`${rel}:${line}: an insert that skips a row already there, into a table counted in log_bytes (${pionTables.join(", ")}) or one named by a value with no \`uncounted:\` reason, runs its BEFORE INSERT trigger alone, taking the kept row off the count; insert with WHERE NOT EXISTS instead`);
    }
  }
  return errors;
}

// Rule 12: what verifies a person's lock without the core's cache, and the narrow definitions where it may appear.
const PERSON_CRYPTO_CALL = /(?<![A-Za-z0-9_])(native_person_crypto|views_person_crypto|person_lock_crypto)\s*\(/g;
const PERSON_CRYPTO_HOME = new Map([
  ["packages/sync/src/lock_bridge.pion", "native_person_crypto"],
  ["packages/views/src/lock_view_crypto.pion", "views_person_crypto"],
]);
const NONE_CACHE_VALUE = /^(?:\(\s*)*(?:Option::)?None(?:\s*\))*$/;
function fnBodyRange(code, name) {
  const m = new RegExp(`\\bfn\\s+${name}\\s*\\(`).exec(code);
  if (!m) return null;
  const open = code.indexOf("{", m.index + m[0].length);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") {
      depth--;
      if (depth === 0) return [open, i];
    }
  }
  return null;
}
function uncachedPersonCrypto(text, allowedFn = null) {
  const found = [];
  const code = codeOnly(text);
  const allowed = allowedFn ? fnBodyRange(code, allowedFn) : null;
  for (const m of code.matchAll(PERSON_CRYPTO_CALL)) {
    if (/\bfn\s+$/.test(code.slice(Math.max(0, m.index - 8), m.index))) continue;
    if (allowed && m[1] === "person_lock_crypto" && m.index > allowed[0] && m.index < allowed[1]) continue;
    const args = callArgs(text, code, m.index + m[0].length - 1);
    if (m[1] === "person_lock_crypto") {
      const cached = args.some((a) => {
        const cm = /^cache\s*=\s*(.+)$/s.exec(a);
        return cm !== null && !NONE_CACHE_VALUE.test(cm[1].trim());
      });
      if (cached) continue;
    }
    found.push([text.slice(0, m.index).split("\n").length, m[1]]);
  }
  return found;
}
function checkPersonCrypto(files, read) {
  const errors = [];
  for (const rel of files) {
    if (GATE_DRIVERS.some((d) => rel.startsWith(d))) continue;
    const allowedFn = PERSON_CRYPTO_HOME.get(rel) ?? null;
    for (const [line, name] of uncachedPersonCrypto(read(rel), allowedFn)) {
      errors.push(`rule 12: ${rel}:${line}: \`${name}\` verifies a person's lock without the core's cache; use \`self.verified_person_crypto()\` or take the crypto as a parameter`);
    }
  }
  return errors;
}

// Rule 12: what checks a lock's signatures (a fold, a chain, a state, a roster, and the core's functions over them),
// each verifying whatever crypto it is handed; the workspace crypto made without the core's cache, which may hash
// (`entry_hash`, `body_hash`, `bind_digest`, …) and never verify; and the functions whose crypto parameter defaults
// to that crypto, each with the name of that parameter and how many arguments reach it by position.
const LOCK_VERIFY_CALL = /(?<![A-Za-z0-9_])(lock::(?:genesis|apply|fold|admit|fold_person|admit_person|lock_chain|person_chain|carried_of|moved_of|moved_return_ok|state4|state4_moved|state4_carried|roster|roster_moved|roster_without|roster_carried|resolve_linear_persons)|verify_workspace_lock|verified_workspace_chain|own_standings_of|statement_listed|statement_plan|personal_aside_holds|adopt_valid_entries|hand_over_may)\s*\(/g;
const WORKSPACE_CRYPTO_CALL = /(?<![A-Za-z0-9_])(native_lock_crypto|views_lock_crypto|lock_crypto)\s*\(/g;
const LOCK_CRYPTO_DEFAULTED = new Map([
  ["verify_workspace_lock", ["c", 5]],
  ["verified_workspace_chain", ["c", 4]],
  ["own_standings_of", ["c", 4]],
  ["statement_listed", ["lc", 7]],
  ["statement_plan", ["lc", 11]],
  ["adopt_valid_entries", ["vc", 6]],
  ["hand_over_may", ["c", 5]],
]);

// The top-level arguments of the call whose `(` is at `open` in `code`, each as `[start, end]`, its spaces left out.
function callArgSpans(code, open) {
  const close = closeOf(code, open);
  return listParts(code, open + 1, close);
}

// Whether `expr` (code alone) makes the workspace crypto without the core's cache anywhere in it (`any`: the
// workspace crypto at all, the core's cached one too, which a person's lock is never folded with).
function makesUncachedWorkspaceCrypto(expr, any = false) {
  if (any && /(?<![A-Za-z0-9_])verified_lock_crypto\s*\(/.test(expr)) return true;
  for (const m of expr.matchAll(WORKSPACE_CRYPTO_CALL)) {
    if (/\bfn\s+$/.test(expr.slice(Math.max(0, m.index - 8), m.index))) continue;
    if (m[1] === "lock_crypto" && !any) {
      const args = callArgs(expr, expr, m.index + m[0].length - 1);
      const cached = args.some((a) => {
        const cm = /^cache\s*=\s*(.+)$/s.exec(a);
        return cm !== null && !NONE_CACHE_VALUE.test(cm[1].trim());
      });
      if (cached) continue;
    }
    return true;
  }
  return false;
}

// The index of the `{` that opens the block `at` stands in (`-1` at a file's top level).
function blockOpenOf(code, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

// Whether the local `name` read at `at` in `code` is a `let` of the workspace crypto made without the core's cache:
// the last `let` of it before `at` whose block holds `at`, and no function or closure between them taking a parameter
// of that name (which `at` would read instead).
function localUncachedWorkspaceCrypto(code, name, at, any = false) {
  const letRe = new RegExp(`(?<![A-Za-z0-9_])let\\s+(?:mut\\s+)?${name}(?![A-Za-z0-9_])\\s*(?::[^=\\n]*)?=(?!=)`, "g");
  let bound = null;
  for (const m of code.matchAll(letRe)) {
    if (m.index >= at) break;
    const open = blockOpenOf(code, m.index);
    const end = open < 0 ? code.length : closeOf(code, open);
    if (at < end) bound = m;
  }
  if (bound === null) return false;
  const from = bound.index + bound[0].length;
  const fnRe = /(?<![A-Za-z0-9_])fn(?:\s+(?:[A-Za-z_][A-Za-z0-9_]*::)?[A-Za-z_][A-Za-z0-9_]*)?\s*(?:\[[^\]]*\])?\s*\(/g;
  fnRe.lastIndex = from;
  for (let m = fnRe.exec(code); m !== null && m.index < at; m = fnRe.exec(code)) {
    const pOpen = m.index + m[0].length - 1;
    const pClose = closeOf(code, pOpen);
    const bOpen = code.indexOf("{", pClose);
    if (bOpen < 0 || bOpen > at || closeOf(code, bOpen) < at) continue;
    const params = listParts(code, pOpen + 1, pClose).map(([s, e]) => code.slice(s, e));
    if (params.some((p) => new RegExp(`^(?:mut\\s+)?${name}(?![A-Za-z0-9_])`).test(p))) return false;
  }
  let rhs = from;
  while (rhs < code.length && /\s/.test(code[rhs])) rhs++;
  return makesUncachedWorkspaceCrypto(code.slice(rhs, exprEnd(code, rhs)), any);
}

/// Rule 12: each call in `text` that checks a lock's signatures with the workspace crypto made without the core's
/// cache (in an argument, or a local `let` of it handed on), and each call of a function whose crypto defaults to it
/// that leaves that crypto out: `[line, name, why]`.
function uncachedLockVerify(text) {
  const found = [];
  const code = codeOnly(text);
  for (const m of code.matchAll(LOCK_VERIFY_CALL)) {
    if (/\bfn\s+(?:[A-Za-z_][A-Za-z0-9_]*::)?$/.test(code.slice(Math.max(0, m.index - 48), m.index))) continue;
    const open = m.index + m[0].length - 1;
    const line = text.slice(0, m.index).split("\n").length;
    const spans = callArgSpans(code, open);
    const named = new Set();
    let positional = 0;
    let uncached = false;
    // (a person's lock is folded with a person's crypto alone: the workspace's, cached or not, is refused there)
    const any = m[1] === "lock::fold_person" || m[1] === "lock::person_chain" || m[1] === "lock::admit_person";
    for (const [s, e] of spans) {
      const arg = code.slice(s, e);
      const nm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*/.exec(arg);
      if (nm) named.add(nm[1]);
      else positional++;
      const value = nm ? arg.slice(nm[0].length) : arg;
      if (makesUncachedWorkspaceCrypto(value, any)) uncached = true;
      else if (/^[a-z_][A-Za-z0-9_]*$/.test(value.trim()) && localUncachedWorkspaceCrypto(code, value.trim(), s, any)) uncached = true;
    }
    if (uncached) found.push([line, m[1], any ? "is handed the workspace crypto, where a person's lock is folded with a person's crypto alone" : "is handed the workspace crypto made without the core's cache"]);
    const defaulted = LOCK_CRYPTO_DEFAULTED.get(m[1]);
    if (defaulted && !named.has(defaulted[0]) && positional < defaulted[1]) found.push([line, m[1], `leaves out \`${defaulted[0]}=\`, which defaults to the workspace crypto made without the core's cache`]);
  }
  return found;
}
function checkWorkspaceLockCrypto(files, read) {
  const errors = [];
  for (const rel of files) {
    if (GATE_DRIVERS.some((d) => rel.startsWith(d))) continue;
    for (const [line, name, why] of uncachedLockVerify(read(rel))) {
      errors.push(`rule 12: ${rel}:${line}: \`${name}\` ${why}, so each signature is checked again; hand it \`self.verified_lock_crypto()\` (a person's lock \`self.verified_person_crypto()\`) or a crypto its caller passes in`);
    }
  }
  return errors;
}

/// Rule 7's names: `shared/ops.ts`' `PARAMS` keys, and every name this core answers (`pionCallNames`, `pionRestNames`).
function operationNames(opsText, ...answered) {
  const names = new Set();
  const a = opsText.indexOf("export const PARAMS");
  const b = a < 0 ? -1 : opsText.indexOf("\n};", a);
  if (a >= 0 && b > a) for (const m of opsText.slice(a, b).matchAll(/^\s+"([^"]+)":/gm)) names.add(m[1]);
  for (const map of answered) for (const n of map.keys()) names.add(n);
  return names;
}

/// Rule 7: what `classes` (write-classes.json) gets wrong of `names`, and of `putOps` (`PUT_OPS`).
function checkWriteClasses(classes, names, putOps, todoMost = TODO_MOST, begunOps = new Set()) {
  const errors = [];
  const at = new Map();
  for (const [kind, v] of Object.entries(classes)) {
    if (kind === "about") continue;
    if (!WRITE_CLASSES.includes(kind)) {
      errors.push(`write-classes.json: \`${kind}\` is no class (${WRITE_CLASSES.join(", ")})`);
      continue;
    }
    const groups = kind === "server" ? Object.entries(v) : [["", v]];
    for (const [why, list] of groups) {
      if (kind === "server" && why.trim() === "") errors.push("write-classes.json: a `server` group says no reason why");
      for (const n of list) {
        if (at.has(n)) errors.push(`write-classes.json: \`${n}\` is in \`${at.get(n)}\` and \`${kind}\``);
        else at.set(n, kind);
      }
    }
  }
  for (const n of names) if (!at.has(n)) errors.push(`write-classes.json: \`${n}\` is in no class: decide how it is shown`);
  for (const n of at.keys()) if (!names.has(n)) errors.push(`write-classes.json: \`${n}\` names no operation or call`);
  const todo = (classes.todo ?? []).length;
  if (todo > todoMost) errors.push(`write-classes.json: ${todo} \`todo\`, more than TODO_MOST (${todoMost}): show it at once or decide it is the station's`);
  if (todo < todoMost) errors.push(`write-classes.json: ${todo} \`todo\`, fewer than TODO_MOST (${todoMost}): take TODO_MOST down to it`);
  const put = new Set(classes.put ?? []);
  for (const n of putOps) if (!put.has(n)) errors.push(`cc_put_specs.pion: PUT_OPS names \`${n}\`, not a \`put\` in write-classes.json`);
  for (const n of put) if (!putOps.has(n)) errors.push(`write-classes.json: \`${n}\` is a \`put\` PUT_OPS does not name`);
  const overlay = new Set(classes.overlay ?? []);
  for (const n of begunOps) if (!overlay.has(n)) errors.push(`cc_put_specs.pion: BEGUN_OPS names \`${n}\`, not an \`overlay\` in write-classes.json (shown under way at once, cc_puts_begun.pion)`);
  return errors;
}

/// Rule 9: each place a production source but the tracker and the policy's own puts a row on `doing`.
function checkDoingRows(files, read) {
  const errors = [];
  for (const rel of files) {
    if (DOING_OWNERS.has(rel)) continue;
    const code = codeOnly(read(rel));
    for (const m of code.matchAll(DOING_ROW_CALL)) {
      const line = code.slice(0, m.index).split("\n").length;
      errors.push(`${rel}:${line}: calls doing.${m[1]}( itself; a call's row on \`doing\` is begun and settled by cc_call_doing.pion alone (its policy, begin_call_doing / finish_call, doing_fail_brief)`);
    }
  }
  return errors;
}

/// The body of `fn <name>(` in `text` (to its closing `}` at the line's start), null where there is none.
function fnBodyOf(text, name) {
  const at = text.search(new RegExp(`\\bfn ${name}\\(`));
  if (at < 0) return null;
  const end = text.indexOf("\n}\n", at);
  return text.slice(at, end < 0 ? text.length : end);
}

/// A `match`'s arms in `body`: each string pattern (`"a" | "b"`, over lines) with what follows its `=>`.
function armsOf(body) {
  const out = [];
  for (const m of body.matchAll(/((?:"[^"\n]+"\s*\|\s*)*"[^"\n]+")\s*=>\s*([^\n]*)/g)) {
    for (const n of m[1].matchAll(/"([^"\n]+)"/g)) out.push([n[1], m[2].trim()]);
  }
  return out;
}

/// Rule 18: the writes `text` (cc_call_doing.pion) keeps off `doing` (`Silent`), each shown by what it does at once (a
/// message sent, a sheet gone, a prompt of the system's): nothing a page could show on its way.
function silentWrites(text) {
  const written = fnBodyOf(text ?? "", "call_doing_written") ?? "";
  return new Set(armsOf(written).filter(([, what]) => what === "Some(CallDoingPolicy::Silent)").map(([n]) => n));
}

/// Rule 10: what `text` (cc_call_doing.pion) gets wrong of `classes` (write-classes.json).
function checkCallDoing(classes, text) {
  const errors = [];
  const written = fnBodyOf(text ?? "", "call_doing_written");
  const asked = fnBodyOf(text ?? "", "call_doing_asked");
  if (written === null || asked === null) return [`${CALL_DOING}: \`call_doing_written\` or \`call_doing_asked\` not found`];
  const writes = new Map();
  for (const kind of WRITE_KINDS) {
    const groups = kind === "server" ? Object.values(classes.server ?? {}) : [classes[kind] ?? []];
    for (const list of groups) for (const n of list) writes.set(n, kind);
  }
  const optimistic = new Set([...(classes.put ?? []), ...(classes.overlay ?? []).filter((n) => n === "workspace.rename" || n.startsWith("project.") || n.startsWith("tag."))]);
  const seen = new Map();
  for (const [n, what] of armsOf(written)) {
    const m = /^Some\(CallDoingPolicy::(\w+)\)$/.exec(what);
    if (m === null || !DOING_POLICIES.includes(m[1])) {
      errors.push(`${CALL_DOING}: call_doing_written says \`${n}\` is \`${what}\`, no Some(CallDoingPolicy::…) of ${DOING_POLICIES.join(", ")}`);
      continue;
    }
    if (seen.has(n)) errors.push(`${CALL_DOING}: call_doing_written names \`${n}\` twice`);
    seen.set(n, m[1]);
    if (!writes.has(n)) errors.push(`${CALL_DOING}: call_doing_written names \`${n}\`, no write of write-classes.json (${WRITE_KINDS.join(", ")})`);
    else if (optimistic.has(n) !== (m[1] === "OptimisticFailOnly")) {
      errors.push(`${CALL_DOING}: \`${n}\` is \`${m[1]}\`; OptimisticFailOnly is the \`put\`s and workspace.rename, project and tag overlays, each shown at once by its own engine`);
    }
  }
  for (const [n, kind] of writes) {
    if (!seen.has(n)) errors.push(`${CALL_DOING}: \`${n}\` (\`${kind}\` in write-classes.json) has no doing policy: decide it in call_doing_written`);
  }
  for (const [n] of armsOf(asked)) {
    if (writes.has(n)) errors.push(`${CALL_DOING}: call_doing_asked names \`${n}\`, a write of write-classes.json whose policy is call_doing_written's`);
  }
  return errors;
}

/// Rule 26: each call the app's shipped production sources (`files`, read by `read`) wait for on `doing` by its name
/// that `text` (cc_call_doing.pion) never puts there; and that at least `least` names were read.
function checkDoingWaited(files, read, text, least = DOING_READ_LEAST) {
  const errors = [];
  const written = new Set(armsOf(fnBodyOf(text ?? "", "call_doing_written") ?? "").map(([n]) => n));
  const asked = new Set(armsOf(fnBodyOf(text ?? "", "call_doing_asked") ?? "").map(([n]) => n));
  const silent = silentWrites(text);
  const names = (s) => [...s.matchAll(/"([\w-]+(?:\.[\w-]+)+)"/g)].map((m) => m[1]);
  const seen = new Set();
  const env = r18BuildEnv(files, read);
  for (const f of env.parsed) {
    for (const m of f.code.matchAll(DOING_READERS)) {
      const open = m.index + m[0].length - 1;
      const calls = callArgs(f.str, f.code, open)[1] ?? "";
      const lets = [...(callArgs(f.code, f.code, open)[1] ?? "").matchAll(/(?<![\w.:])[a-z_]\w*(?![\w(:])/g)].map(([id]) => r18LookupLet(f, id, m.index, env)?.str ?? "");
      for (const n of new Set([calls, ...lets].flatMap(names))) {
        seen.add(n);
        if (written.has(n) ? !silent.has(n) : asked.has(n)) continue;
        errors.push(`rule 26: pion/app/packages/${f.rel}:${lineCount(f.code.slice(0, m.index + 1))}: waits for \`${n}\` on \`doing\`, where the core never puts it (${written.has(n) ? "`Silent` in call_doing_written" : "in neither call_doing_written nor call_doing_asked"}): its ring never turns, its failure is never said. Decide it in ${CALL_DOING}, or answer its press by what it does at once`);
      }
    }
  }
  if (seen.size < least) errors.push(`rule 26: ${seen.size} calls' names read of the app's waits on \`doing\`, fewer than DOING_READ_LEAST (${least}): one of DOING_READERS goes by another name now`);
  return errors;
}

/// Rule 14: the topics `text` (protocol.pion) addresses to a session, sorted, or none where `topic_spec_fields` is not found.
function sessionTopicsOf(text) {
  const fn = /fn topic_spec_fields\(name : String\)[\s\S]*?\n\}/.exec(text);
  if (fn === null) return null;
  const topics = new Set();
  for (const block of fn[0].split(/\n  if /)) {
    if (!block.includes('("session",')) continue;
    for (const m of block.matchAll(/name == "([^"]+)"/g)) topics.add(m[1]);
  }
  return [...topics].sort();
}

/// Rule 14: what `text` (protocol.pion) addresses to a session other than `SESSION_TOPICS`.
function checkSessionTopics(text) {
  const got = sessionTopicsOf(text);
  if (got === null) return [`${PROTOCOL_SRC}: \`topic_spec_fields\` not found`];
  if (JSON.stringify(got) === JSON.stringify(SESSION_TOPICS)) return [];
  return [`${PROTOCOL_SRC}: the topics addressed to a session are ${JSON.stringify(got)}, not ${JSON.stringify(SESSION_TOPICS)} (SESSION_TOPICS): decide a topic added or taken away there too`];
}

/// Rule 19: the names `name == "…"` (or `"…" == name`) compares in function `fn` of `text` (its comments aside, never
/// another value's `.name`), or null where none is.
function namesCompared(text, fn) {
  const body = fnBodyOf(withoutLineComments(text), fn);
  if (body === null) return null;
  return new Set([...body.matchAll(/(?<![.\w])name\s*==\s*"([^"]+)"|"([^"]+)"\s*==\s*name(?![.\w])/g)].map((m) => m[1] ?? m[2]));
}

/// Rule 19: each event `station_memory_told` (`toldText`) takes that `is_memory_event` (`gateText`) lets through to it
/// nowhere, and each of `made` it takes not.
function checkMemoryEvents(toldText, gateText, made = MEMORY_MADE) {
  const told = namesCompared(toldText, MEMORY_TOLD.fn);
  const gate = namesCompared(gateText, MEMORY_GATE.fn);
  if (told === null) return [`${MEMORY_TOLD.file}: \`${MEMORY_TOLD.fn}\` not found`];
  if (gate === null) return [`${MEMORY_GATE.file}: \`${MEMORY_GATE.fn}\` not found`];
  const errors = [];
  for (const n of told) {
    if (!gate.has(n) && !Object.hasOwn(made, n)) errors.push(`${MEMORY_GATE.file}: \`${MEMORY_GATE.fn}\` lets no "${n}" through, which \`${MEMORY_TOLD.fn}\` takes: the stream drops it unseen (add it there, or to MEMORY_MADE where the stream makes it itself)`);
  }
  for (const n of Object.keys(made)) {
    if (!told.has(n)) errors.push(`check-structure.mjs: MEMORY_MADE's "${n}" is taken by \`${MEMORY_TOLD.fn}\` nowhere: take it out`);
  }
  return errors;
}

/// Rule 15: every `.pion`, `.c` and `.h` file under `base`, by its path under it.
function routedSources(base = root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "target") continue;
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (/\.(pion|c|h)$/.test(e.name)) out.push(r);
    }
  };
  walk(base, "");
  return out;
}

/// Rule 15: each route or parameter no station serves written in `files` (read by `read`).
function checkNeverServed(files, read) {
  const errors = [];
  for (const rel of files) {
    const text = read(rel);
    for (const [re, what] of NEVER_SERVED) {
      if (re.test(text)) errors.push(`${rel}: ${what}: a route or parameter no station serves (${re})`);
    }
  }
  return errors;
}

/// Rule 16: each production source but `TITLES_SRC` and the generated catalogs naming `NEW_CHAT_KEY` in its code or
/// strings (never a comment's words: `withStrings`), and each view or present source but `NAMED_READERS` reading a row's
/// raw `"named"` (`namedReads`).
function checkChatTitles(files, read) {
  const errors = [];
  for (const rel of files) {
    if (rel === TITLES_SRC || /^packages\/i18n\/src\/catalog_gen[^/]*\.pion$/.test(rel)) continue;
    const code = withStrings(read(rel));
    if (code.includes(NEW_CHAT_KEY)) errors.push(`${rel}: names ${NEW_CHAT_KEY}: a chat's title comes of ${TITLES_SRC} alone (chat_untitled, chat_title_or_new, chat_row_title, chat_view_title)`);
    if (/^packages\/(views|present)\/src\//.test(rel) && !NAMED_READERS.includes(rel) && !(rel in NAMED_OTHER)) {
      for (const at of namedReads(withStrings(read(rel), false))) errors.push(`${rel}: ${at}: reads a station row's raw "named": a row is put in words by ${NAMED_READERS.join(" and ")} alone (normalize_station_chat_row, chat_row_title_opt)`);
    }
  }
  return errors;
}

/// Each `json_get(…, "named")`, `json_obj_get(…, "named")`, `cj_at(…, "named")` or `shared_field(…, "named")` of
/// `code` (comments and raw string lines blanked, strings and character literals skipped as the call's words), its last
/// argument read at the call's own depth (a trailing comma aside, its own parentheses taken off): where it stands, as
/// `line N`.
function namedReads(code) {
  const found = [];
  const re = /\b(json_get|json_obj_get|cj_at|shared_field)\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    let depth = 1;
    let k = re.lastIndex;
    const commas = [];
    for (; k < code.length && depth > 0; k++) {
      const c = code[k];
      if (c === '"' || c === "'") {
        // (a string or a character: what it holds is no bracket and no comma)
        for (k++; k < code.length && code[k] !== c && code[k] !== "\n"; k++) if (code[k] === "\\") k++;
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === "," && depth === 1) commas.push(k);
    }
    // (its arguments after the first, a trailing comma's empty one left out)
    const args = commas.map((at, j) => code.slice(at + 1, j + 1 < commas.length ? commas[j + 1] : k - 1).trim()).filter((a) => a !== "");
    let last = args.length > 0 ? args[args.length - 1] : "";
    while (/^\(.*\)$/s.test(last)) last = last.slice(1, -1).trim();
    if (last === '"named"') found.push(`line ${code.slice(0, m.index).split("\n").length}`);
  }
  return found;
}

/// Rule 18: the calls of `sf::<control>(` in `code` (`raw` with its strings and comments blanked, at the same places):
/// each control, its line, its text and its top-level arguments (`name` where it is `name=…`).
function controlCalls(raw, code) {
  const out = [];
  const re = new RegExp(`\\bsf::(${R18_CONTROLS.join("|")})\\(`, "g");
  for (const m of code.matchAll(re)) {
    const open = m.index + m[0].length;
    let depth = 1;
    let i = open;
    const cuts = [open];
    for (; i < code.length && depth > 0; i++) {
      const c = code[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === "," && depth === 1) cuts.push(i + 1);
    }
    cuts.push(i);
    const args = [];
    for (let k = 0; k + 1 < cuts.length; k++) {
      const c = code.slice(cuts[k], cuts[k + 1] - 1).trim();
      if (c === "") continue;
      const named = /^([a-z_]+)\s*=(?!=)/.exec(c);
      args.push({ name: named ? named[1] : null, code: c, raw: raw.slice(cuts[k], cuts[k + 1] - 1).trim(), from: cuts[k] - m.index, to: cuts[k + 1] - 1 - m.index });
    }
    out.push({ control: m[1], at: m.index, line: code.slice(0, m.index).split("\n").length, code: code.slice(m.index, i), raw: raw.slice(m.index, i), args });
  }
  return out;
}

/// Rule 18: what shows a write on its way: a ring, one where words or an icon were, a doing mark or a bar.
const R18_RING = String.raw`\b(?:spinner_node|words_spinner_node|words_at_work_node|icon_at_work_node|stop_mark_node|doing_mark_node|words_doing_node|icon_doing_node|progress_node)\s*\(`;

/// Rule 18: the names saying a write is on its way in `expr`.
function inflightOf(expr) {
  return [...new Set([...expr.matchAll(R18_INFLIGHT)].map((m) => m[0].replace(/\s*\($/, "")))];
}

/// Rule 18: whether call `c` (of `code`) shows its write on its way: `busy=` (one that is not always false),
/// `send_button_node`'s 4th positional `starting` argument (one that is not always false, turning its ring), a ring, a
/// doing mark or a bar in it, or on the three lines before it under a condition naming a write on its way
/// (`a.show(busy, fn(s) { sf::spinner_node(…) })`), or its words while one of `names` says it is
/// (`if saving() { sf::t(… }`).
function r18Shows(c, code, names) {
  const busy = c.args.find((a) => a.name === "busy");
  if (busy && !/^busy\s*=\s*fn\s*\(\s*\)\s*(?:->\s*Bool\s*)?\{\s*false\s*\}$/.test(busy.code)) return true;
  if (c.control === "send_button_node") {
    const placed = c.args.filter((a) => a.name === null);
    const starting = placed[3];
    if (starting && !/^fn\s*\(\s*\)\s*(?:->\s*Bool\s*)?\{\s*false\s*\}$/.test(starting.code.trim())) return true;
  }
  if (new RegExp(R18_RING).test(c.code)) return true;
  const before = code.slice(0, c.at).split("\n").slice(-4).join("\n");
  for (const m of before.matchAll(new RegExp(String.raw`\b([\w.]+)\.(?:show|pick)\(([^\n]*?)${R18_RING}`, "g"))) {
    const signals = inflightOf(m[2].split(/,\s*fn\b/)[0]);
    if (signals.length && (names.length ? signals.some((x) => names.includes(x)) : m[1] === c.args[0]?.code)) return true;
  }
  // (one ended on the lines just before it, over several: its condition its first argument, its ring in what it shows)
  const from = Math.max(0, code.lastIndexOf("\n", c.at) - 1);
  let start = from;
  for (let k = 0; k < 8 && start > 0; k++) start = code.lastIndexOf("\n", start - 1);
  for (const m of code.slice(Math.max(0, start), c.at).matchAll(/\b([\w.]+)\.(?:show|pick)\(/g)) {
    const open = Math.max(0, start) + m.index + m[0].length - 1;
    const close = closeOf(code, open);
    if (close > c.at) continue;
    const whole = code.slice(open, close + 1);
    if (!new RegExp(R18_RING).test(whole)) continue;
    const args = listParts(code, open + 1, close).map(([a, b]) => code.slice(a, b).trim()).filter((x) => !/^[a-z_]+\s*=(?!=)/.test(x));
    const signals = inflightOf(args[0] ?? "");
    if (signals.length && (names.length ? signals.some((x) => names.includes(x)) : m[1] === c.args[0]?.code)) return true;
  }
  return names.some((x) => new RegExp(`\\bif\\s+!?\\s*(?:\\w+::)?${x.replace(/[^\w]/g, "")}\\s*\\(\\s*\\)\\s*\\{\\s*(?:sf::t|i18n::tr|tr|"|\\w+\\()`).test(c.raw));
}

/// Rule 18: `text` with each line's `//` comment left out (a `//` inside a string kept).
function withoutLineComments(text) {
  return text.split("\n").map((line) => {
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "\\" && quoted) i++;
      else if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === "/" && line[i + 1] === "/") return line.slice(0, i);
    }
    return line;
  }).join("\n");
}

/// Rule 18: the words' key of call `c`'s label (its second argument), or of the `let` naming it in `raw`, else its text.
function r18Words(c, raw) {
  const label = c.args[1]?.raw ?? "";
  const key = /"([a-zA-Z0-9-]+(?:\.[A-Za-z0-9_]+)+)"/.exec(label);
  if (key) return key[1];
  const named = /^\w+$/.exec(label);
  if (named) {
    const def = new RegExp(`let\\s+${label}\\s*=\\s*fn\\(\\)\\s*\\{[^\\n]*?"([a-zA-Z0-9-]+(?:\\.[A-Za-z0-9_]+)+)"`).exec(raw);
    if (def) return def[1];
  }
  return label;
}

/// Rule 18, of the app's shipped production sources (`files`, read by `read`) and `classes` (write-classes.json): each
/// control naming a write on its way in its `disabled=`, or a `server` write in its call, shows it itself; one asking a
/// `server` write through a `let` or helper `fn` it hands on to (`r18Expand`, two hops; none opening a form of its own,
/// `R18_OPENS`) shows it itself or where it acts (`r18MenuShown`, a page or row of the app's).
function checkControlsShowWrites(files, read, classes, elsewhere = R18_ELSEWHERE, most = R18_ELSEWHERE_MOST, silent = new Set()) {
  const errors = [];
  const server = new Set(Object.values(classes.server ?? {}).flat());
  const used = new Set();
  const any = new RegExp(`\\bsf::(?:${R18_CONTROLS.join("|")})\\(`);
  const env = r18BuildEnv(files, read);
  let shown = null;
  for (const f of env.parsed) {
    const { rel, raw, code, str } = f;
    if (!any.test(raw)) continue;
    const calls = controlCalls(raw, code);
    for (const c of calls) {
      const off = c.args.find((a) => a.name === "disabled");
      let names = off ? inflightOf(off.code) : [];
      // (a control inside it, in what it holds, answers for its own press: its text left out of this one's)
      const end = c.at + c.code.length;
      const inner = calls.filter((d) => d !== c && d.at > c.at && d.at + d.code.length <= end);
      const own = (text) => {
        let out = text;
        for (const d of inner) out = out.slice(0, d.at - c.at) + " ".repeat(d.code.length) + out.slice(d.at - c.at + d.code.length);
        return out;
      };
      // (what its press hands on to: its `press=`, or its press where it stands among its arguments, never its look
      // or what it holds, `busy=`, `control=` and so)
      const placed = c.args.filter((a) => a.name === null);
      const at = R18_PRESS_AT[c.control] ?? placed.length - 1;
      const parts = [...(at > 0 && at < placed.length ? [placed[at]] : []), ...c.args.filter((a) => a.name === "press")];
      const keep = (text) => {
        const mine = own(text.slice(c.at, end));
        let out = " ".repeat(mine.length);
        for (const a of parts) out = out.slice(0, a.from) + mine.slice(a.from, a.to) + out.slice(a.to);
        return out;
      };
      // (what it hands a form of its own is that form's to show, never all its press asks beside it)
      const formed = parts.length === 0 ? null : r18FormBlank(f, keep(code), keep(str), c.at, env);
      const press = () => (formed === null ? null : r18Expand(f, formed.code, formed.str, c.at, env, 2, true));
      let writes = formed === null ? [] : [...new Set(r18Writes(formed.str, server))];
      let handed = [];
      // (a row, choice or chooser asking nothing itself, kept still while the write of one beside it is on its way,
      // is that one's companion, as a Cancel is)
      let namesCount = R18_TURNS.includes(c.control) || writes.length > 0;
      if (!R18_TURNS.includes(c.control) && writes.length > 0) {
        // (a row or choice acting on a thing the page shows, its write shown there on its way, shows it where it acts)
        shown ??= r18MenuShown(env, server);
        writes = writes.filter((w) => !shown.has(w) && !silent.has(w));
      }
      // (what it hands on to besides, whatever it asks itself)
      const expanded = press();
      if (expanded) {
        const direct = new Set(r18Writes(formed.str, server));
        const all = [...new Set(r18Writes(expanded.str, server))].filter((w) => !direct.has(w));
        namesCount ||= all.length > 0;
        shown ??= r18MenuShown(env, server);
        handed = all.filter((w) => !shown.has(w) && !silent.has(w));
      }
      if (!namesCount) names = [];
      if (names.length === 0 && writes.length === 0 && handed.length === 0) continue;
      if (r18Shows({ ...c, code: own(c.code), raw: own(c.raw) }, code, names)) continue;
      const words = r18Words(c, raw);
      if (writes.length === 0 && R18_COMPANION.test(`"${words}"`)) continue;
      const key = `${rel}#${words}`;
      if (Object.hasOwn(elsewhere, key)) {
        used.add(key);
        continue;
      }
      const what = names.length > 0
        ? `its \`disabled=\` says ${names.map((n) => `\`${n}\``).join(", ")} on its way`
        : writes.length > 0
          ? `it asks ${writes.map((n) => `\`${n}\``).join(", ")}, a station's or the cloud's alone`
          : `it asks ${handed.map((n) => `\`${n}\``).join(", ")} through what it hands on to, a station's or the cloud's alone, shown on its way nowhere else`;
      errors.push(`rule 18: pion/app/packages/${rel}:${c.line}: sf::${c.control} (${words}): ${what}, and shows nothing of it: give it \`busy=\`, a ring or a doing mark, or its words while it is (a still \`disabled=\` alone answers a press with nothing)`);
    }
  }
  for (const key of Object.keys(elsewhere)) if (!used.has(key)) errors.push(`rule 18: R18_ELSEWHERE's \`${key}\` is no control showing nothing of its write: take it out (and R18_ELSEWHERE_MOST down)`);
  const n = Object.keys(elsewhere).length;
  if (n > most) errors.push(`rule 18: ${n} controls in R18_ELSEWHERE, more than R18_ELSEWHERE_MOST (${most}): show the write on the control instead`);
  if (n < most) errors.push(`rule 18: ${n} controls in R18_ELSEWHERE, fewer than R18_ELSEWHERE_MOST (${most}): take R18_ELSEWHERE_MOST down to it`);
  return errors;
}

/// Rule 18: the `server` writes named in `str` (`withStrings(raw, false)` so comments are blanked).
function r18Writes(str, server) {
  return [...str.matchAll(/"([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)"/g)].map((m) => m[1]).filter((n) => server.has(n));
}

/// Rule 18: where the expression starting at `at` in `code` (`codeOnly(raw)`) ends: a `fn(...) { ... }` to its closing
/// `}`, a bracketed expression to its closing bracket, else to the first newline at bracket depth 0.
function r18ValueEnd(code, at) {
  let i = at;
  while (i < code.length && (code[i] === " " || code[i] === "\t")) i++;
  if (/^fn\s*\(/.test(code.slice(i))) {
    const openParen = code.indexOf("(", i);
    const closeParen = closeOf(code, openParen);
    let depth = 0;
    for (let j = closeParen + 1; j < code.length; j++) {
      const ch = code[j];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
      else if (ch === "{" && depth === 0) return Math.min(code.length, closeOf(code, j) + 1);
      else if (ch === "\n" && depth === 0 && j > closeParen + 1 && !/^\s*(?:->|\{)/.test(code.slice(j))) break;
    }
  }
  if (code[i] === "[" || code[i] === "{" || code[i] === "(") return Math.min(code.length, closeOf(code, i) + 1);
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    const ch = code[j];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return j;
      depth--;
    } else if (ch === "\n" && depth === 0) return j;
  }
  return code.length;
}

/// Rule 18: scan `raw` once on `codeOnly(raw)` for brace blocks (with `fn` parameter names for shadowing), scoped `let`
/// declarations (top-level vs local), and top-level `fn` definitions. All slices keep 1:1 indices against `code` and
/// `withStrings(raw, false)`.
function r18ParseFile(rel, raw) {
  const code = codeOnly(raw);
  const str = withStrings(raw, false);
  const pkg = rel.split("/")[0];
  const root = { start: 0, end: code.length, depth: 0, params: new Set() };
  const blocks = [root];
  const blockByStart = new Map();
  const stack = [root];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === "{") {
      const b = { start: i, end: code.length, depth: stack.length, params: new Set() };
      blocks.push(b);
      blockByStart.set(i, b);
      stack.push(b);
    } else if (ch === "}" && stack.length > 1) {
      stack.pop().end = i + 1;
    }
  }
  const blockAt = (pos) => {
    let best = root;
    for (let i = 1; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.start > pos) break;
      if (pos < b.end && b.depth >= best.depth) best = b;
    }
    return best;
  };
  // Attach parameter names of every `fn(...) { ... }` (top-level or closure) to its body block so parameters shadow
  // outer / top-level `let` bindings.
  for (const m of code.matchAll(/\bfn\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*::)?[A-Za-z_][A-Za-z0-9_]*)?\s*(?:\[[^\]]*\])?\s*\(/g)) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = closeOf(code, openParen);
    let openBrace = -1;
    let depth = 0;
    for (let j = closeParen + 1; j < code.length; j++) {
      const ch = code[j];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
      else if (ch === "{" && depth === 0) {
        openBrace = j;
        break;
      } else if (ch === "\n" && depth === 0 && j > closeParen + 1 && !/^\s*(?:->|\{)/.test(code.slice(j))) break;
    }
    if (openBrace < 0) continue;
    const bodyBlk = blockByStart.get(openBrace);
    if (!bodyBlk) continue;
    for (const [ps, pe] of listParts(code, openParen + 1, closeParen)) {
      const pm = /^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code.slice(ps, pe));
      if (pm && pm[1] !== "_") bodyBlk.params.add(pm[1]);
    }
  }
  const lets = new Map();
  const topLets = new Map();
  for (const m of code.matchAll(/(?:^|[^\w])(pub\s+)?let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]*)?=\s*/g)) {
    const kwAt = m.index + (m[0][0] === "p" || m[0][0] === "l" ? 0 : 1);
    const blk = blockAt(kwAt);
    const at = m.index + m[0].length;
    const end = r18ValueEnd(code, at);
    const entry = {
      file: null,
      pub: Boolean(m[1]),
      name: m[2],
      pos: kwAt,
      start: at,
      blockStart: blk.start,
      blockEnd: blk.end,
      depth: blk.depth,
      code: code.slice(at, end),
      str: str.slice(at, end),
    };
    let arr = lets.get(entry.name);
    if (!arr) {
      arr = [];
      lets.set(entry.name, arr);
    }
    arr.push(entry);
    if (blk.depth === 0 && !topLets.has(entry.name)) topLets.set(entry.name, entry);
  }
  const topFns = new Map();
  for (const m of code.matchAll(/(?:^|\n)[ \t]*(pub\s+)?fn\s+(?:[A-Za-z_][A-Za-z0-9_]*::)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\(/g)) {
    const fnAt = m.index + (m[0][0] === "\n" ? 1 : 0);
    if (blockAt(fnAt).depth !== 0) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = closeOf(code, openParen);
    let openBrace = -1;
    let depth = 0;
    for (let j = closeParen + 1; j < code.length; j++) {
      const ch = code[j];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
      else if (ch === "{" && depth === 0) {
        openBrace = j;
        break;
      }
    }
    if (openBrace < 0) continue;
    const end = Math.min(code.length, closeOf(code, openBrace) + 1);
    const entry = {
      file: null,
      pub: Boolean(m[1]),
      name: m[2],
      pos: openBrace,
      start: openBrace,
      code: code.slice(openBrace, end),
      str: str.slice(openBrace, end),
    };
    if (!topFns.has(entry.name)) topFns.set(entry.name, entry);
  }
  const parsed = { rel, pkg, raw, code, str, blocks, lets, topLets, topFns };
  for (const arr of lets.values()) for (const e of arr) e.file = parsed;
  for (const e of topFns.values()) e.file = parsed;
  return parsed;
}

/// Rule 18: package-level index of top-level `let`s and `fn`s (never function-local `let`s).
// (rules 18's two checks read the same files by the same reader: the index made once, for that list and reader)
const R18_ENVS = new WeakMap();

function r18BuildEnv(files, read) {
  let byRead = R18_ENVS.get(files);
  if (byRead === undefined) {
    byRead = new WeakMap();
    R18_ENVS.set(files, byRead);
  }
  let env = byRead.get(read);
  if (env === undefined) {
    env = r18BuildEnvOf(files, read);
    byRead.set(read, env);
  }
  return env;
}

function r18BuildEnvOf(files, read) {
  const parsed = files.map((rel) => r18ParseFile(rel, read(rel)));
  const pkgTopLets = new Map();
  const pubTopLets = new Map();
  const pkgTopFns = new Map();
  const pubTopFns = new Map();
  const add = (map, pkg, name, entry) => {
    let m = map.get(pkg);
    if (!m) {
      m = new Map();
      map.set(pkg, m);
    }
    if (!m.has(name)) m.set(name, entry);
  };
  for (const f of parsed) {
    for (const [k, v] of f.topLets) {
      add(pkgTopLets, f.pkg, k, v);
      if (v.pub) add(pubTopLets, f.pkg, k, v);
    }
    for (const [k, v] of f.topFns) {
      add(pkgTopFns, f.pkg, k, v);
      if (v.pub) add(pubTopFns, f.pkg, k, v);
    }
  }
  return { parsed, pkgTopLets, pubTopLets, pkgTopFns, pubTopFns };
}

/// Rule 18: resolve `name` in `file` at offset `pos` (innermost enclosing block's `let` before `pos`, blocked by any
/// closer enclosing `fn` parameter of the same name, then file/package top-level `let`).
function r18LookupLet(file, name, pos, env) {
  let shadowDepth = -1;
  for (let i = 1; i < file.blocks.length; i++) {
    const b = file.blocks[i];
    if (b.start > pos) break;
    if (pos < b.end && b.params.has(name) && b.depth > shadowDepth) shadowDepth = b.depth;
  }
  const arr = file.lets.get(name);
  if (arr) {
    let best = null;
    for (const d of arr) {
      if (d.blockStart <= pos && pos < d.blockEnd && (d.depth === 0 || d.pos < pos)) {
        if (!best || d.depth > best.depth || (d.depth === best.depth && d.pos > best.pos)) best = d;
      }
    }
    if (best) return best.depth >= shadowDepth ? best : null;
  }
  if (shadowDepth >= 0) return null;
  return env.pkgTopLets.get(file.pkg)?.get(name) ?? null;
}

/// Rule 18: expand `let` bindings (in lexical scope) and helper `fn` bodies (same file, same package, or `pkg::fn`) up
/// to `maxDepth` hops from `startCode`/`startStr` at `startPos` in `startFile`.
function r18Expand(startFile, startCode, startStr, startPos, env, maxDepth = 2, forms = false) {
  const visited = new Set();
  if (forms) ({ code: startCode, str: startStr } = r18FormBlank(startFile, startCode, startStr, startPos, env));
  const outCode = [startCode];
  const outStr = [startStr];
  const queue = [{ file: startFile, code: startCode, str: startStr, pos: startPos, start: startPos, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth >= maxDepth) continue;
    const pushTarget = (kind, target) => {
      if (!target) return;
      const key = `${kind}:${target.file.rel}:${target.pos}`;
      if (visited.has(key)) return;
      visited.add(key);
      const start = target.start ?? target.pos;
      const { code, str } = forms ? r18FormBlank(target.file, r18LetsBlank(target.code), r18LetsBlank(target.code, target.str), start, env) : target;
      outCode.push(code);
      outStr.push(str);
      queue.push({ file: target.file, code, str, pos: target.pos, start, depth: cur.depth + 1 });
    };
    for (const m of cur.code.matchAll(/\b([a-z_][a-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      pushTarget("pubFn", env.pubTopFns.get(m[1])?.get(m[2]));
      pushTarget("pubLet", env.pubTopLets.get(m[1])?.get(m[2]));
    }
    for (const m of cur.code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const prev = m.index > 0 ? cur.code[m.index - 1] : "";
      if (prev === "." || prev === ":") continue;
      const id = m[1];
      // (where it stands, so a `let` of the body it is in is found)
      const localLet = r18LookupLet(cur.file, id, forms ? cur.start + m.index : cur.pos, env);
      if (localLet) {
        pushTarget("let", localLet);
        continue;
      }
      const fnDef = cur.file.topFns.get(id) ?? env.pkgTopFns.get(cur.file.pkg)?.get(id) ?? null;
      if (fnDef) pushTarget("fn", fnDef);
    }
  }
  return { code: outCode.join("\n"), str: outStr.join("\n") };
}

/// Rule 18: the `let` or `fn` named `id` (or `pkg::id`) seen from `file` at `pos`, else null.
function r18Resolve(file, pkg, id, pos, env) {
  if (pkg) return env.pubTopFns.get(pkg)?.get(id) ?? env.pubTopLets.get(pkg)?.get(id) ?? null;
  return r18LookupLet(file, id, pos, env) ?? file.topFns.get(id) ?? env.pkgTopFns.get(file.pkg)?.get(id) ?? null;
}

/// Rule 18: whether `entry` (a `let` or `fn`) opens a form of its own (`R18_OPENS`), itself or through one it calls.
function r18OpensForm(entry, env, hops = 1) {
  if (R18_OPENS.test(entry.code)) return true;
  if (hops <= 0) return false;
  for (const m of entry.code.matchAll(/(?<![.\w])(?:([a-z_][a-z0-9_]*)::)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const next = r18Resolve(entry.file, m[1], m[2], (entry.start ?? entry.pos) + m.index, env);
    if (next && next !== entry && r18OpensForm(next, env, hops - 1)) return true;
  }
  return false;
}

/// Rule 18: `text` (or `str` beside it, at the same places) with what a helper's own `let`s declare blanked: a closure
/// (`let go = fn(…) { … }`) runs only as it is called, from a form's controls as often as not (a call of one beside the
/// form is followed by its name where it is in scope), so it is blanked whole; any other's value runs as it is
/// declared and is kept, its name alone blanked (a declaration is no call of itself).
function r18LetsBlank(code, str = code) {
  let out = str;
  for (const m of code.matchAll(/(?<![\w.])let[ \t]+(?:mut[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?::[^=\n]*)?=(?!=)[ \t]*/g)) {
    const at = m.index + m[0].length;
    if (/^fn\s*\(/.test(code.slice(at))) {
      const end = r18ValueEnd(code, at);
      if (end > at) out = out.slice(0, m.index) + " ".repeat(end - m.index) + out.slice(end);
    } else {
      out = out.slice(0, m.index) + " ".repeat(at - m.index) + out.slice(at);
    }
  }
  return out;
}

/// Rule 18: `code` and `str` (at the same places) with each call opening a form of its own (`R18_OPENS`) blanked, all
/// it is given with it: where each ends is read of `code` alone (a string's bracket is none).
function r18OpensBlank(code, str = code) {
  let outCode = code;
  let outStr = str;
  for (const m of code.matchAll(new RegExp(R18_OPENS.source, "g"))) {
    const to = Math.min(code.length, closeOf(code, m.index + m[0].lastIndexOf("(")) + 1);
    outCode = outCode.slice(0, m.index) + " ".repeat(to - m.index) + outCode.slice(to);
    outStr = outStr.slice(0, m.index) + " ".repeat(to - m.index) + outStr.slice(to);
  }
  return { code: outCode, str: outStr };
}

/// Rule 18: `code` and `str` (of `file`, at `pos`) with what a form of its own is handed blanked: each call opening one
/// (`R18_OPENS`), with all it is given, the writes its own controls show; and what is given to a `let` or `fn` that
/// only hands on to one (nothing else asked beside it: what it is given is the form's), its name kept so that what it
/// asks beside a form is still followed (the rest, a write asked beside it, kept).
function r18FormBlank(file, code, str, pos, env) {
  let { code: outCode, str: outStr } = r18OpensBlank(code, str);
  const blank = (from, to) => {
    outCode = outCode.slice(0, from) + " ".repeat(to - from) + outCode.slice(to);
    outStr = outStr.slice(0, from) + " ".repeat(to - from) + outStr.slice(to);
  };
  for (const m of outCode.matchAll(/(?<![.\w])(?:([a-z_][a-z0-9_]*)::)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const entry = r18Resolve(file, m[1], m[2], pos + m.index, env);
    if (!entry || !r18OpensForm(entry, env)) continue;
    const rest = r18OpensBlank(entry.code, entry.str).str;
    if (/\bact(?:_answer)?\s*\(|\(\s*[\w.]*call\s*\)\s*\(|"[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+"/.test(rest)) continue;
    const open = m.index + m[0].length - 1;
    blank(open + 1, Math.min(outCode.length, closeOf(outCode, open)));
  }
  return { code: outCode, str: outStr };
}

/// Rule 18: the `server` writes the app's shipped sources show on their way somewhere (named, or through a scoped `let`
/// or helper `fn` naming them, in a doing mark, ring or bar with what decides it on its line, a `busy=`, or the
/// condition of words).
// (what an index's pages and rows show, for one set of `server` writes: both of rule 18's checks ask it)
const R18_SHOWN = new WeakMap();

function r18MenuShown(env, server) {
  const key = JSON.stringify([...server]);
  let byServer = R18_SHOWN.get(env);
  if (byServer === undefined) {
    byServer = new Map();
    R18_SHOWN.set(env, byServer);
  }
  let shown = byServer.get(key);
  if (shown === undefined) {
    shown = r18MenuShownOf(env, server);
    byServer.set(key, shown);
  }
  return new Set(shown);
}

function r18MenuShownOf(env, server) {
  const shown = new Set();
  for (const f of env.parsed) {
    const { code, str } = f;
    const sites = [];
    for (const m of code.matchAll(new RegExp(R18_RING, "g"))) {
      const open = m.index + m[0].length - 1;
      const start = code.lastIndexOf("\n", m.index) + 1;
      const end = Math.min(code.length, closeOf(code, open) + 1);
      sites.push({ start, end, pos: m.index });
    }
    for (const m of code.matchAll(/\.(?:show|pick)\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const close = closeOf(code, open);
      if (new RegExp(R18_RING).test(code.slice(open, Math.min(code.length, close + 1)))) {
        // Only the first positional argument (the condition, which may itself be a `fn() { ... }` closure), never the
        // body closure argument (which may hold unrelated actions).
        const parts = listParts(code, open + 1, close);
        if (parts.length > 0) {
          const [as, ae] = parts[0];
          const arg = code.slice(as, ae);
          if (!/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(arg)) sites.push({ start: as, end: ae, pos: as });
        }
      }
    }
    for (const m of code.matchAll(/\b(?:busy|going)\s*=(?!=)/g)) {
      if (/\blet(?:\s+mut)?\s+$/.test(code.slice(Math.max(0, m.index - 16), m.index))) continue;
      let at = m.index + m[0].length;
      while (at < code.length && (code[at] === " " || code[at] === "\t")) at++;
      const end = /^fn\s*\(/.test(code.slice(at)) ? r18ValueEnd(code, at) : exprEnd(code, at);
      sites.push({ start: at, end, pos: m.index });
    }
    for (const m of code.matchAll(/\bif\s+([^{\n]*)\{\s*(?:sf::t|i18n::tr|settings::fill)\(/g)) {
      const start = m.index + 3;
      sites.push({ start, end: start + m[1].length, pos: m.index });
    }
    for (const site of sites) {
      const expanded = r18Expand(f, code.slice(site.start, site.end), str.slice(site.start, site.end), site.pos, env, 2);
      for (const w of r18Writes(expanded.str, server)) shown.add(w);
    }
  }
  return shown;
}

/// Rule 18: whether top-level named argument `further=` of the call whose `(` is at `open` in `code` is present and
/// not literal `false`.
function r18HasFurther(code, open) {
  for (const arg of callArgs(code, code, open)) {
    const m = /^further\s*=\s*([\s\S]+)$/.exec(arg);
    if (m) return m[1].trim() !== "false";
  }
  return false;
}

/// Rule 18, of the menus' items of the app's shipped production sources (`files`, read by `read`): each naming a
/// `server` write shows it on its way where it acts (`r18MenuShown`), opens what acts or says at once, else is owed.
function checkMenuItemsShowWrites(files, read, classes, owed = R18_MENU_OWED, most = R18_MENU_OWED_MOST) {
  const errors = [];
  const server = new Set(Object.values(classes.server ?? {}).flat());
  const env = r18BuildEnv(files, read);
  const shown = r18MenuShown(env, server);
  const used = new Set();
  for (const f of env.parsed) {
    const { rel, code, str } = f;
    if (!/\bsf::menu_item_of\s*\(/.test(code)) continue;
    for (const m of code.matchAll(/\bsf::menu_item_of\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      if (r18HasFurther(code, open)) continue;
      const end = Math.min(code.length, closeOf(code, open) + 1);
      const expanded = r18Expand(f, code.slice(m.index, end), str.slice(m.index, end), m.index, env, 2);
      if (/\b(?:toast_later|sf::panel_nodes|open_dialog_nodes|sf::dialog_nodes|sf::sheet_nodes|hub_action_dialog)\s*\(|\(\s*core\.open_screen\s*\)\s*\(/.test(expanded.code)) continue;
      const line = code.slice(0, m.index).split("\n").length;
      for (const w of new Set(r18Writes(expanded.str, server))) {
        if (shown.has(w)) continue;
        const key = `${rel}#${w}`;
        if (Object.hasOwn(owed, key)) {
          used.add(key);
          continue;
        }
        errors.push(`rule 18: pion/app/packages/${rel}:${line}: sf::menu_item_of asks \`${w}\`, a station's or the cloud's alone, and no page or row shows it on its way: the menu shuts as pressed, so show it where it acts (a doing mark or \`busy=\` naming it), open what acts (\`further=\`) or say it at once`);
      }
    }
  }
  for (const key of Object.keys(owed)) if (!used.has(key)) errors.push(`rule 18: R18_MENU_OWED's \`${key}\` is no menu item showing nothing of its write: take it out (and R18_MENU_OWED_MOST down)`);
  const n = Object.keys(owed).length;
  if (n > most) errors.push(`rule 18: ${n} menu items in R18_MENU_OWED, more than R18_MENU_OWED_MOST (${most}): show the write where it acts instead`);
  if (n < most) errors.push(`rule 18: ${n} menu items in R18_MENU_OWED, fewer than R18_MENU_OWED_MOST (${most}): take R18_MENU_OWED_MOST down to it`);
  return errors;
}

function putOpsOf(text, list = "PUT_OPS") {
  const m = new RegExp(`let ${list} : Array\\[String\\] = \\[([^\\]]*)\\]`).exec(text);
  return new Set(m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : []);
}

// Rule 17 reads the statements in use. Fail closed if a source stops using a single SQL literal.
function checkOutlinePlans(read) {
  const schema = read("packages/store/src/schema.pion");
  const table = schema.match(/"(CREATE TABLE IF NOT EXISTS entry \([^"]+?\) WITHOUT ROWID;)/)?.[1];
  const index = schema.match(/^pub fn sql_entry_person_index\(\) -> String \{\s*"([^"\n]+)"\s*\}/m)?.[1];
  const outline = read("packages/store/src/chat_held.pion").match(/^pub fn people_outline\([^\n]*\{\n(?:(?!^\}).)*?^  let q = "([^"\n]+)"$/ms)?.[1];
  const budget = read("packages/core_gate/src/budgets_schema.pion").match(/^fn ba_covering\([^\n]*\{\s*let q = "([^"\n]+)"$/m)?.[1];
  if (!table || !index || !outline || !budget) return ["rule 17: missing entry table, entry_person index, people_outline or ba_covering SQL"];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(table);
    db.exec(index);
    const errors = [];
    for (const [name, query] of [["people_outline", outline], ["ba_covering", budget]]) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + query).all().map((r) => r.detail).join("; ");
      if (!/\bUSING COVERING INDEX entry_person\b/.test(plan) || /TEMP B-TREE/i.test(plan)) {
        errors.push("rule 17: " + name + " must be covered by entry_person without sorting: " + plan);
      }
    }
    return errors;
  } finally {
    db.close();
  }
}

/// Rules 20, 21, 23 and 24: the sources they read, production `.pion` files of `packages/` but the test drivers.
function sqlSources(files) {
  return files.filter((rel) => !rel.endsWith("_test.pion") && !GATE_DRIVERS.some((d) => rel.startsWith(d)));
}

/// Rules 20 and 21: the SQL `text` (`.pion`) writes, each statement as it is joined: its string literals (`"…"`, a `\`
/// escape read as Pion reads it; `#|` raw lines, one after another joined by a newline) read of `withStrings` (its
/// comments blanked, so no comment's words count), one joined to the next across a `+` alone, and across `+ <value> +`
/// with `\u0001` in the value's place (a name made of a value, `"INSERT INTO " + t + " …"`); a literal after anything
/// else begins a statement of its own. Each as `{ sql, at }`: `at(i)` the line of `sql[i]`.
const SQL_VALUE = "\u0001";
function sqlChains(text) {
  const src = withStrings(text, true);
  const n = src.length;
  const lits = [];
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === "#" && src[i + 1] === "|") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") j++;
      lits.push({ start: i, end: j, value: src.slice(i + 2, j), raw: true });
      i = j;
      continue;
    }
    if (ch === "'" || (ch === "b" && src[i + 1] === "'" && !/[A-Za-z0-9_]/.test(src[i - 1] ?? ""))) {
      i += ch === "b" ? 2 : 1;
      while (i < n && src[i] !== "\n" && src[i] !== "'") i += src[i] === "\\" ? 2 : 1;
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let value = "";
      while (j < n && src[j] !== '"' && src[j] !== "\n") {
        if (src[j] === "\\" && j + 1 < n) {
          const e = src[j + 1];
          if (e === "{") {
            // (an interpolation: a value in the words' place, read to the `}` that closes it)
            let depth = 1;
            j += 2;
            while (j < n && depth > 0) {
              if (src[j] === "{") depth++;
              else if (src[j] === "}") depth--;
              j++;
            }
            value += SQL_VALUE;
            continue;
          }
          value += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e;
          j += 2;
          continue;
        }
        value += src[j];
        j++;
      }
      lits.push({ start: i, end: j + 1, value, raw: false });
      i = j + 1;
      continue;
    }
    i++;
  }
  const lineAt = (() => {
    const starts = [0];
    for (let k = 0; k < n; k++) if (text[k] === "\n") starts.push(k + 1);
    return (pos) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= pos) lo = mid;
        else hi = mid - 1;
      }
      return lo + 1;
    };
  })();
  const SQL_SKIP_GUARD = /\b(?:INSERT|REPLACE|CREATE\s+TABLE|ON\s+CONFLICT)\b/i;
  const chains = [];
  let cur = null;
  for (let k = 0; k < lits.length; k++) {
    const l = lits[k];
    const prev = k > 0 ? lits[k - 1] : null;
    const gap = prev ? src.slice(prev.end, l.start) : null;
    let join = null;
    if (prev && prev.raw && l.raw && /^\s*$/.test(gap)) join = "\n";
    else if (prev && /^\s*\+\s*$/.test(gap)) join = "";
    else if (prev && gap.length < 200 && /^\s*\+[^;{}"]*\+\s*$/.test(gap) && !/\n\s*\n|\blet\b|\breturn\b|=>/.test(gap)) join = SQL_VALUE;
    else if (prev && cur !== null) {
      // Allow a short `+ expr(…, "…", …) +` value expression (e.g. `sets.join(", ")`) to join its surrounding
      // literals as SQL_VALUE, skipping only string literals nested inside parens (`depth > 0`) that carry no SQL
      // statement keywords of their own.
      let p = prev.end;
      while (p < n && /\s/.test(src[p])) p++;
      if (p < n && src[p] === "+") {
        p++;
        const limit = Math.min(n, prev.end + 200);
        let depth = 0;
        let li = k;
        let sawTopPlus = false;
        let matchedLi = -1;
        while (p < limit) {
          if (li < lits.length && p === lits[li].start) {
            if (depth === 0) {
              if (sawTopPlus) {
                const span = src.slice(prev.end, lits[li].start);
                if (span.length < 200 && !/\n\s*\n|\blet\b|\breturn\b|=>/.test(span)) matchedLi = li;
              }
              break;
            }
            if (SQL_SKIP_GUARD.test(lits[li].value)) break;
            p = lits[li].end;
            li++;
            continue;
          }
          const ch = src[p];
          if (ch === "(") { depth++; if (depth === 1) sawTopPlus = false; p++; continue; }
          if (ch === ")") {
            if (depth === 0) break;
            depth--;
            p++;
            continue;
          }
          if (depth === 0) {
            if (ch === ";" || ch === "{" || ch === "}" || ch === ",") break;
            if (ch === "+") sawTopPlus = true;
            else if (!/\s/.test(ch)) sawTopPlus = false;
          }
          p++;
        }
        if (matchedLi >= 0) {
          join = SQL_VALUE;
          k = matchedLi;
        }
      }
    }
    const curLit = lits[k];
    if (join === null || cur === null) {
      cur = { sql: "", marks: [] };
      chains.push(cur);
    } else cur.sql += join;
    cur.marks.push([cur.sql.length, lineAt(curLit.start)]);
    cur.sql += curLit.value;
  }
  return chains.map((c) => ({
    sql: c.sql,
    at: (idx) => {
      let line = c.marks[0][1];
      for (const [off, ln] of c.marks) if (off <= idx) line = ln;
      return line;
    },
  }));
}

/// Rules 20 and 21: `sql` with what SQLite reads as no statement blanked, its length kept: its string literals'
/// words (`'…'`, `''` one quote in it) and its comments (`-- …` to the line's end, `/* … */`).
function sqlCode(sql) {
  let out = "";
  let k = 0;
  while (k < sql.length) {
    const c = sql[k];
    if (c === "'") {
      let j = k + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += "'" + sql.slice(k + 1, j).replace(/[^\n]/g, " ") + (j < sql.length ? "'" : "");
      k = j + 1;
    } else if (c === "-" && sql[k + 1] === "-") {
      let j = sql.indexOf("\n", k);
      if (j < 0) j = sql.length;
      out += " ".repeat(j - k);
      k = j;
    } else if (c === "/" && sql[k + 1] === "*") {
      let j = sql.indexOf("*/", k + 2);
      j = j < 0 ? sql.length : j + 2;
      out += sql.slice(k, j).replace(/[^\n]/g, " ");
      k = j;
    } else {
      out += c;
      k++;
    }
  }
  return out;
}

/// Rules 20 and 21: the name of a table as `sql` says it at `at` (`"t"`, `[t]`, `` `t` `` or bare, after a schema's
/// `main.` or `temp.`): in lower case, `*` where a value names it, null where none is.
const SQL_NAME = /^\s*(?:(?:"[^"]*"|\[[^\]]*\]|`[^`]*`|[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*)?(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*)|(\u0001))/;
function sqlTableName(sql, at) {
  const m = SQL_NAME.exec(sql.slice(at));
  if (!m) return null;
  if (m[5]) return { name: "*", end: at + m[0].length };
  return { name: (m[1] ?? m[2] ?? m[3] ?? m[4]).toLowerCase(), end: at + m[0].length };
}

/// Rule 20: each `INSERT OR REPLACE INTO <table>` (or a bare `REPLACE INTO <table>`, the same statement) `text` writes:
/// `{ table, line }`, its table in lower case, `*` where a value names it.
const REPLACE_WRITES = new Map();

function replaceWrites(text) {
  // (rule 20 and its self-test read the same file again and again: each made once, never changed by a reader)
  let out = REPLACE_WRITES.get(text);
  if (out === undefined) {
    out = replaceWritesOf(text);
    REPLACE_WRITES.set(text, out);
  }
  return out;
}

function replaceWritesOf(text) {
  const out = [];
  const re = /\b(?:INSERT\s+OR\s+REPLACE|(?<!\bOR\s+)(?<![A-Za-z0-9_.(])REPLACE)\s+INTO\b/gi;
  for (const c of sqlChains(text)) {
    const sql = sqlCode(c.sql);
    for (const m of sql.matchAll(re)) out.push({ table: sqlTableName(sql, m.index + m[0].length)?.name ?? "*", line: c.at(m.index) });
  }
  return out;
}

/// Rule 20: what `files` (read by `read`) write with `INSERT OR REPLACE` past `most` (`<file>#<table>`: the most it may
/// hold), each entry of `most` above what its file holds (none, or the file gone, among them), and a `most` that is no
/// count.
function checkInsertOrReplace(files, read, most = R20_REPLACE_MOST) {
  const errors = [];
  for (const [k, v] of Object.entries(most)) {
    if (!Number.isInteger(v) || v <= 0) errors.push(`rule 20: R20_REPLACE_MOST's \`${k}\` is ${v}, not a count above 0 (delete an entry at 0)`);
  }
  const held = new Map();
  for (const rel of sqlSources(files)) {
    const by = new Map();
    for (const w of replaceWrites(read(rel))) {
      if (!by.has(w.table)) by.set(w.table, []);
      by.get(w.table).push(w.line);
    }
    for (const [table, lines] of by) {
      held.set(`${rel}#${table}`, lines.length);
      const cap = Object.hasOwn(most, `${rel}#${table}`) ? most[`${rel}#${table}`] : 0;
      if (lines.length <= cap) continue;
      const name = table === "*" ? "a table a value names" : table;
      errors.push(`rule 20: ${rel}:${lines.join(",")}: ${lines.length} INSERT OR REPLACE into ${name}, ${!Number.isInteger(cap) || cap <= 0 ? "none" : `at most ${cap}`} allowed (R20_REPLACE_MOST, which only falls): a REPLACE deletes and writes the whole row again, every page of its overflow chain and every index; write INSERT INTO ${table === "*" ? "<table>" : table}(…) VALUES(…) ON CONFLICT(…) DO UPDATE SET … WHERE … IS NOT excluded.… instead`);
    }
  }
  // (held exactly: an entry above what its file holds would let a REPLACE taken out come back unseen)
  for (const [k, cap] of Object.entries(most)) {
    if (!Number.isInteger(cap) || cap <= 0) continue;
    const actual = held.get(k) ?? 0;
    if (actual >= cap) continue;
    errors.push(actual === 0
      ? `rule 20: R20_REPLACE_MOST's \`${k}\` allows ${cap} and its file holds none (or is gone): delete its entry, so none comes back`
      : `rule 20: R20_REPLACE_MOST's \`${k}\` allows ${cap} and its file holds ${actual}: lower it to ${actual}, so none comes back`);
  }
  return errors;
}

/// Rule 21: the column names whose values are wide or of any length: a `WITHOUT ROWID` table keeps them in its key's
/// b-tree, every leaf beside the key, so a scan of its keys reads their pages and a row past a quarter page spills.
const R21_WIDE = new Set(["json", "body", "raw", "content", "payload", "detail", "blob", "text", "logins", "base", "overview", "data", "media", "row", "jobs", "selves", "roster", "head"]);
const R21_CONSTRAINT = /^(?:PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/i;

/// Rule 21: the parts of a column list `body` (inside its brackets) split at its own commas.
function sqlParts(body) {
  const parts = [];
  let depth = 0;
  let from = 0;
  let quote = null;
  for (let k = 0; k < body.length; k++) {
    const c = body[k];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(body.slice(from, k).trim());
      from = k + 1;
    }
  }
  parts.push(body.slice(from).trim());
  return parts.filter((p) => p.length > 0);
}

/// Rule 21: the column a part of a column list names first (`"c"`, `[c]`, `` `c` `` or bare), in lower case.
function sqlColumnName(part) {
  const m = /^\s*(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))/.exec(part);
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4]).toLowerCase() : null;
}

/// Rule 21: a table's columns (`body`, inside its brackets) whose values are wide and are not its key, or `[SQL_VALUE]`
/// where a value is among its columns (what it holds is not read here).
function wideColumns(body) {
  if (body.includes(SQL_VALUE)) return [SQL_VALUE];
  const parts = sqlParts(body);
  const key = new Set();
  const cols = [];
  for (const p of parts) {
    const pk = /^PRIMARY\s+KEY\s*\(([^)]*)\)/i.exec(p);
    if (pk) for (const c of pk[1].split(",")) { const k = sqlColumnName(c); if (k) key.add(k); }
    if (R21_CONSTRAINT.test(p)) continue;
    const name = sqlColumnName(p);
    if (!name) continue;
    if (/\bPRIMARY\s+KEY\b/i.test(p)) key.add(name);
    cols.push(name);
  }
  return cols.filter((c) => !key.has(c) && (R21_WIDE.has(c) || c.endsWith("_json")));
}

/// Rule 21: each `WITHOUT ROWID` table `text` makes (`CREATE TABLE … ( … ) WITHOUT ROWID`, or a kept table's
/// `KeptDecl::{table: "<name>", columns: "(…) WITHOUT ROWID"`): `{ table, wide, line }`, `wide` its wide columns (not its
/// key), its name in lower case, `*` where a value names it.
const WITHOUT_ROWID_TABLES = new Map();

function withoutRowidTables(text) {
  // (rule 21 and its self-test read the same file again and again: each made once, never changed by a reader)
  let out = WITHOUT_ROWID_TABLES.get(text);
  if (out === undefined) {
    out = withoutRowidTablesOf(text);
    WITHOUT_ROWID_TABLES.set(text, out);
  }
  return out;
}

function withoutRowidTablesOf(text) {
  const out = [];
  const make = (name, body, after, line) => {
    if (!/^\s*WITHOUT\s+ROWID\b/i.test(after)) return;
    out.push({ table: name, wide: wideColumns(body), line });
  };
  // (from the `(` at `open` of `sql`: what is inside its brackets and what follows the one closing it)
  const bracket = (sql, open) => {
    let depth = 0;
    let quote = null;
    for (let k = open; k < sql.length; k++) {
      const c = sql[k];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"') quote = c;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return [sql.slice(open + 1, k), sql.slice(k + 1)];
    }
    return null;
  };
  const create = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/gi;
  for (const c of sqlChains(text)) {
    const sql = sqlCode(c.sql);
    for (const m of sql.matchAll(create)) {
      const name = sqlTableName(sql, m.index + m[0].length);
      if (name === null) continue;
      const open = /^\s*\(/.exec(sql.slice(name.end));
      if (!open) continue;
      const got = bracket(sql, name.end + open[0].length - 1);
      if (got) make(name.name, got[0], got[1], c.at(m.index));
    }
  }
  // (a kept table's columns: its literals joined across `+`)
  const code = withStrings(text, false);
  for (const m of code.matchAll(/KeptDecl::\{\s*table:\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*,\s*columns:\s*((?:"[^"\n]*"\s*\+\s*)*"[^"\n]*")/g)) {
    const columns = sqlCode([...m[2].matchAll(/"([^"\n]*)"/g)].map((l) => l[1]).join(""));
    const got = bracket(columns, columns.indexOf("("));
    if (got) make(m[1].toLowerCase(), got[0], got[1], code.slice(0, m.index).split("\n").length);
  }
  return out;
}

/// Rule 21: each `WITHOUT ROWID` table `files` (read by `read`) make holding a wide column apart from its key that
/// `allowed` does not name, and each `allowed` no such table answers to (made a rowid table, narrowed or gone: its
/// entry goes, so it only falls).
function checkWideWithoutRowid(files, read, allowed = R21_WIDE_WITHOUT_ROWID) {
  const errors = [];
  const wide = new Set();
  for (const rel of sqlSources(files)) {
    for (const t of withoutRowidTables(read(rel))) {
      if (t.wide.length > 0) wide.add(t.table);
      if (t.wide.length === 0 || allowed.has(t.table)) continue;
      const what = t.wide[0] === SQL_VALUE ? "columns a value names" : `wide column(s) ${t.wide.join(", ")}`;
      errors.push(`rule 21: ${rel}:${t.line}: WITHOUT ROWID table ${t.table === "*" ? "a value names" : t.table} holds ${what} beside its key, in its key's b-tree (R21_WIDE_WITHOUT_ROWID, which only falls): make it a rowid table, or keep the wide value in a table of its own`);
    }
  }
  for (const t of [...allowed].sort()) {
    if (!wide.has(t)) errors.push(`rule 21: R21_WIDE_WITHOUT_ROWID names \`${t}\` and no production source makes it a WITHOUT ROWID table holding a wide column (made a rowid table, narrowed or gone): delete its entry, so none comes back`);
  }
  return errors;
}

/// Rule 22: the names `<x>name == "…"` (or `"…" == <x>name`) compares in function `fn` of `text` (its `//` comments
/// aside) where they say yes: never one a negation stands before (`!(…`, `!=`) or whose condition opens a branch
/// answering `false` (`if topic.name == "x" { return false }`). Null where the function is not found.
function fnNames(text, fn) {
  const body = fnBodyRange(codeOnly(text), fn);
  if (body === null) return null;
  const words = withStrings(text, false).slice(body[0], body[1]);
  const out = new Set();
  const re = /(?<![A-Za-z0-9_.])(?:[A-Za-z_][A-Za-z0-9_]*\.)*name\s*==\s*"([^"]+)"|"([^"]+)"\s*==\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)*name(?![A-Za-z0-9_])/g;
  for (const m of words.matchAll(re)) {
    // (the condition it stands in, as far as the branch it opens: `{` of an `if`, or the end of the function)
    const before = words.slice(0, m.index);
    const cond = before.slice(Math.max(before.lastIndexOf("{"), before.lastIndexOf("}"), before.lastIndexOf(";")) + 1);
    if (/!\s*\(?\s*$/.test(cond) || /\bnot\s*$/.test(cond)) continue;
    const after = words.slice(m.index + m[0].length);
    const open = after.search(/\{/);
    if (/\bif\b/.test(cond) && open >= 0 && /^\{\s*(?:return\s+)?false\b/.test(after.slice(open))) continue;
    out.add(m[1] ?? m[2]);
  }
  // (a `match <x>name { … }` says yes for each string its own arms name, `"x" =>`, `"x" | "y" =>`, but an arm
  // answering `false`)
  const code = codeOnly(text).slice(body[0], body[1]);
  const arm = /"([^"]+)"\s*(\||=>)/y;
  for (const m of code.matchAll(/\bmatch\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)*name\s*\{/g)) {
    let depth = 0;
    let names = [];
    for (let i = m.index + m[0].length - 1; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) break;
      else if (depth === 1 && words[i] === '"') {
        arm.lastIndex = i;
        const a = arm.exec(words);
        if (a === null) continue;
        names.push(a[1]);
        i = arm.lastIndex - 1;
        if (a[2] === "|") continue;
        if (!/^\s*(?:\{\s*(?:return\s+)?)?false\b/.test(words.slice(arm.lastIndex))) for (const t of names) out.add(t);
        names = [];
      }
    }
  }
  return out;
}

/// Rule 22: each function saying a topic typed, the one making its view, and the topic that one's `else` makes (none
/// left once every typed topic lives in `core_bus::is_view_topic`).
const R22_TYPED_VIEWS = [];

/// Rule 22: each topic `protocolText` (`topic_spec_fields`) knows that `viewText` (`is_view_topic`) makes as no struct
/// (nor any legacy `typedViews` pair in `busText`) and `allowed` does not name (which only falls: a topic made typed passes).
function checkUntypedBusTopics(protocolText, busText, allowed = R22_UNTYPED_TOPICS, viewText = "fn is_view_topic() {}", typedViews = R22_TYPED_VIEWS) {
  const known = fnNames(protocolText, "topic_spec_fields");
  if (known === null) return [`rule 22: ${PROTOCOL_SRC}: \`topic_spec_fields\` not found`];
  if (known.size < 20) return [`rule 22: ${PROTOCOL_SRC}: \`topic_spec_fields\` names ${known.size} topics, fewer than 20: read it again`];
  // (a topic said typed is typed only where the function making its view names it too, or is the one its `else` makes)
  const typed = fnNames(viewText, "is_view_topic");
  if (typed === null) return [`rule 22: ${VIEW_PIPE_SRC}: \`is_view_topic\` not found`];
  for (const [fn, view, rest] of typedViews) {
    const names = fnNames(busText, fn);
    if (names === null) return [`rule 22: ${BUS_OUT_SRC}: \`${fn}\` not found`];
    const made = fnNames(busText, view);
    if (made === null) return [`rule 22: ${BUS_OUT_SRC}: \`${view}\` not found`];
    for (const t of names) if (made.has(t) || t === rest) typed.add(t);
  }
  return [
    ...[...known].filter((t) => !typed.has(t) && !allowed.has(t)).sort().map((t) => `rule 22: topic \`${t}\` (${PROTOCOL_SRC}) goes on the core bus as untyped JSON (R22_UNTYPED_TOPICS, which only falls): give it a core_bus::TypedView in ${VIEW_PIPE_SRC} (\`is_view_topic\`)`),
    // (held exactly: an entry made typed or gone would let it fall back to JSON unseen)
    ...[...allowed].filter((t) => typed.has(t)).sort().map((t) => `rule 22: R22_UNTYPED_TOPICS names \`${t}\`, which ${VIEW_PIPE_SRC} sends typed: delete its entry, so it cannot fall back to JSON unseen`),
    ...[...allowed].filter((t) => !typed.has(t) && !known.has(t)).sort().map((t) => `rule 22: R22_UNTYPED_TOPICS names \`${t}\`, which \`topic_spec_fields\` (${PROTOCOL_SRC}) no longer names: delete its entry`),
  ];
}

/// Rule 22: `untyped` holds `most` topics, no more (a topic listed to go as JSON) and no fewer (`most` then falls too).
function checkUntypedMost(untyped = R22_UNTYPED_TOPICS, most = R22_UNTYPED_MOST) {
  if (untyped.size > most) return [`rule 22: R22_UNTYPED_TOPICS names ${untyped.size} topics, more than the ${most} of R22_UNTYPED_MOST, which only falls: a new topic goes typed, by a core_bus::TypedView of its own`];
  if (untyped.size < most) return [`rule 22: R22_UNTYPED_TOPICS names ${untyped.size} topics, fewer than the ${most} of R22_UNTYPED_MOST: lower it to ${untyped.size}`];
  return [];
}

/// Rule 22: the functions of `core_bus` (its files of `files`, read by `read`; comments and strings aside) that read a
/// view's struct back out of JSON.
function typedBridges(files, read) {
  return files.filter((rel) => rel.startsWith(BRIDGE_DIR)).flatMap((rel) => [...codeOnly(read(rel)).matchAll(R22_BRIDGE)].map((m) => m[1]));
}

/// Rule 22: `core_bus` has `most` of those, no more (a view built as JSON to be read back) and no fewer (`most` falls).
function checkBridgeMost(files, read, most = R22_BRIDGE_MOST) {
  const n = typedBridges(files, read).length;
  if (n > most) return [`rule 22: ${BRIDGE_DIR} has ${n} typed_*_from_base functions, more than the ${most} of R22_BRIDGE_MOST, which only falls: the view makes its struct itself, not JSON to be read back into one`];
  if (n < most) return [`rule 22: ${BRIDGE_DIR} has ${n} typed_*_from_base functions, fewer than the ${most} of R22_BRIDGE_MOST: lower it to ${n}`];
  return [];
}

/// Rule 22 honest scoreboard (1:1 with tools/r3-pr-gate.py): core_bus functions naming `base_codec::Json` in their
/// signature line (parameter or return type), `pub fn` implicit typed bridges, and `tv_decode` calls outside defs.
function honestCoreCounts(files, read) {
  let cbJsonFn = 0;
  let cbPubBridge = 0;
  let tvDecode = 0;
  for (const rel of files) {
    if (!rel.endsWith(".pion") || rel.endsWith("_test.pion") || rel.endsWith("wbtest.pion")) continue;
    const lines = read(rel).split("\n");
    const inBus = rel.startsWith(BRIDGE_DIR) && !rel.slice(BRIDGE_DIR.length).includes("/");
    for (const line of lines) {
      if (inBus && R22_CB_JSON_FN.test(line)) {
        cbJsonFn++;
        if (line.includes("pub fn ") && R22_CB_PUB_RET.test(line)) cbPubBridge++;
      }
      if (line.includes("tv_decode") && !line.includes("fn tv_decode")) tvDecode++;
    }
  }
  return { cbJsonFn, cbPubBridge, tvDecode };
}

/// Rule 22 honest scoreboard (1:1 with tools/r3-pr-gate.py): production `pion/app/` roundtrips parsing serialized JSON.
function appRoundtripHits(appFiles, appRead) {
  const hits = [];
  for (const rel of appFiles) {
    if (!rel.endsWith(".pion") || rel.endsWith("_test.pion") || rel.endsWith("wbtest.pion") || rel.includes("sffixture") || rel.includes("sflink_native")) continue;
    const lines = appRead(rel).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trimStart().startsWith("//")) continue;
      if (line.includes("parse_json") && R22_APP_RT_KEYS.some((k) => line.includes(k))) hits.push(`${rel}:${i + 1}`);
    }
  }
  return hits;
}

function checkRatchet(label, n, most, why) {
  if (n > most) return [`rule 22: ${label} is ${n}, more than the ${most} ratchet, which only falls: ${why}`];
  if (n < most) return [`rule 22: ${label} is ${n}, fewer than the ${most} ratchet: lower it to ${n}`];
  return [];
}

function checkHonestRatchets(files, read, appFiles, appRead, caps = {
  cbJsonFn: R22_CB_JSON_FN_MOST,
  cbPubBridge: R22_CB_PUB_BRIDGE_MOST,
  tvDecode: R22_TV_DECODE_MOST,
  appRoundtrip: R22_APP_ROUNDTRIP_MOST,
}) {
  const c = honestCoreCounts(files, read);
  const rt = appRoundtripHits(appFiles, appRead);
  return [
    ...checkRatchet("core_bus base_codec::Json fn count", c.cbJsonFn, caps.cbJsonFn, "keep core_bus typed without JSON-taking functions"),
    ...checkRatchet("core_bus pub fn -> Typed* implicit bridges", c.cbPubBridge, caps.cbPubBridge, "construct Typed* directly in views/present/sync"),
    ...checkRatchet("client-core tv_decode calls", c.tvDecode, caps.tvDecode, "do not add tv_decode fallbacks"),
    ...checkRatchet("pion/app Typed->JSON->parse_json roundtrips", rt.length, caps.appRoundtrip, `read typed view structs directly (${rt.join(", ")})`),
  ];
}

function matchClose(text, openAt, openCh, closeCh) {
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

/// Rule 22: scan `pion/app/` prod files for `topic`/`held`/`peek_topic` on an `is_view_topic` topic whose `.value`
/// (with optional `.get()` / `.snapshot()` between call and `.value`) is directly matched against `Json::Object/Array`.
function checkViewTopicValueShape(viewText, appFiles, appRead) {
  const topics = fnNames(viewText, "is_view_topic");
  if (topics === null) return [`rule 22: ${VIEW_PIPE_SRC}: \`is_view_topic\` not found`];
  const errors = [];
  const callRe = /\b(?:topic|held|peek_topic)\s*\(/g;
  const firstStrRe = /^\s*"([A-Za-z0-9_]+)"/;
  const tailValRe = /^(?:\s*\.\s*(?:get|snapshot)\s*\(\s*\))?\s*\.value\b/;
  const jsonShapeRe = /(?:Json::|(?<![A-Za-z0-9_])\.)(?:Object|Array)\s*\(/;
  for (const rel of appFiles) {
    if (!rel.endsWith(".pion") || rel.endsWith("_test.pion") || rel.endsWith("wbtest.pion")) continue;
    const text = withStrings(appRead(rel), false);
    for (const m of text.matchAll(callRe)) {
      const openAt = m.index + m[0].length - 1;
      const closeAt = matchClose(text, openAt, "(", ")");
      if (closeAt < 0) continue;
      const first = firstStrRe.exec(text.slice(openAt + 1, closeAt));
      if (!first || !topics.has(first[1])) continue;
      const tail = tailValRe.exec(text.slice(closeAt + 1));
      if (!tail) continue;
      const valEnd = closeAt + 1 + tail[0].length;
      const line = text.slice(0, m.index).split("\n").length;
      const lineStart = text.lastIndexOf("\n", m.index) + 1;
      const lineEnd = (() => { const n = text.indexOf("\n", valEnd); return n < 0 ? text.length : n; })();
      const before = text.slice(lineStart, m.index);
      const after = text.slice(valEnd, lineEnd);
      // Direct inline `is ... Json::Object/Array` or `guard ... is ... .Object/.Array`
      if (/^\s*is\s+[^;{]*(?:Json::|(?<![A-Za-z0-9_])\.)(?:Object|Array)\s*\(/.test(after)) {
        errors.push(`rule 22: ${rel}:${line}: \`${first[1]}\` view_mark() .value checked directly against Json::Object/Array (use typed sfbase reader)`);
        continue;
      }
      // Direct `match <call>.value { ... Json::Object/Array ... }`
      if (/\bmatch\s+(?:\([^)]*\)|[^;\n]*)$/.test(before) && after.includes("{")) {
        const braceAt = valEnd + after.indexOf("{");
        const braceEnd = matchClose(text, braceAt, "{", "}");
        const body = braceEnd > braceAt ? text.slice(braceAt, braceEnd + 1) : after;
        if (jsonShapeRe.test(body)) {
          errors.push(`rule 22: ${rel}:${line}: \`${first[1]}\` view_mark() .value matched directly against Json::Object/Array (use typed sfbase reader)`);
          continue;
        }
      }
      // Bound `let x = <call>.value` followed in the same block by `match x { ... Json::Object/Array ... }`, `guard x is ...`, or `x is ...`
      const bind = /\blet\s+([A-Za-z_]\w*)(?:\s*:[^=]+)?\s*=\s*(?:[A-Za-z_]\w*\s*\.\s*)?$/.exec(before);
      if (bind) {
        const v = bind[1];
        const restLines = text.slice(lineEnd).split("\n").slice(0, 61);
        const rest = restLines.join("\n");
        const stop = rest.length;
        // Stop at the end of the enclosing block where brace depth drops below 0.
        let depth = 0;
        let scopeEnd = stop;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === "{") depth++;
          else if (rest[i] === "}") {
            if (depth === 0) { scopeEnd = i; break; }
            depth--;
          }
        }
        const scope = rest.slice(0, scopeEnd);
        const isRe = new RegExp(`\\b(?:guard\\s+)?${v}\\s+is\\s+[^;\\n{]*(?:Json::|(?<![A-Za-z0-9_])\\.)(?:Object|Array)\\s*\\(`);
        const matchVarRe = new RegExp(`\\bmatch\\s+${v}\\s*\\{`, "g");
        let bad = isRe.test(scope);
        if (!bad) {
          for (const mm of scope.matchAll(matchVarRe)) {
            const bAt = mm.index + mm[0].length - 1;
            const bEnd = matchClose(scope, bAt, "{", "}");
            const body = bEnd > bAt ? scope.slice(bAt, bEnd + 1) : "";
            if (jsonShapeRe.test(body)) { bad = true; break; }
          }
        }
        if (bad) {
          errors.push(`rule 22: ${rel}:${line}: \`${first[1]}\` view_mark() .value bound to \`${v}\` and checked against Json::Object/Array (use typed sfbase reader)`);
        }
      }
    }
  }
  return errors;
}

/// Rule 22: the topics `protocolText` knows and how many of them `R22_UNTYPED_TOPICS` leaves typed, for the summary.
function busTopicCounts(protocolText, untyped = R22_UNTYPED_TOPICS) {
  const known = fnNames(protocolText, "topic_spec_fields") ?? new Set();
  let typed = 0;
  for (const t of known) if (!untyped.has(t)) typed++;
  return { known: known.size, typed, untyped: known.size - typed };
}

/// Rule 23: the primitive the generation checks are written in once, which may call `table_generation` as it likes.
const R23_PRIMITIVE = "packages/store/src/keyed_cache.pion";
const R23_CALL = /(?:\.|::)\s*table_generation\s*\(/g;

/// Rule 23: the lines of `text` calling `.table_generation(` or `Sql::table_generation(` in its code (its comments and
/// strings aside).
function tableGenerationCalls(text) {
  const code = codeOnly(text);
  const out = [];
  for (const m of code.matchAll(R23_CALL)) out.push(code.slice(0, m.index).split("\n").length);
  return out;
}

/// Rule 23: each file of `files` (read by `read`) calling `.table_generation(` other than `most` says (more, or fewer:
/// it is held exactly, so it only falls), and a `most` that is no count.
function checkTableGeneration(files, read, most = R23_TABLE_GEN_MOST) {
  const errors = [];
  for (const [k, v] of Object.entries(most)) {
    if (!Number.isInteger(v) || v <= 0) errors.push(`rule 23: R23_TABLE_GEN_MOST's \`${k}\` is ${v}, not a count above 0 (delete an entry at 0)`);
  }
  const held = new Map();
  for (const rel of sqlSources(files)) {
    if (rel === R23_PRIMITIVE) continue;
    const lines = tableGenerationCalls(read(rel));
    if (lines.length === 0) continue;
    held.set(rel, lines.length);
    const cap = Object.hasOwn(most, rel) ? most[rel] : 0;
    if (lines.length > cap) errors.push(`rule 23: ${rel}:${lines.join(",")}: ${lines.length} calls of .table_generation(, ${!Number.isInteger(cap) || cap <= 0 ? "none" : `at most ${cap}`} allowed (R23_TABLE_GEN_MOST, which only falls): keep a read cache or a generation by key with store::DbGuard, store::DbKeyedCache or store::keyed_gen_* (${R23_PRIMITIVE}), never a generation check written by hand`);
  }
  for (const [k, cap] of Object.entries(most)) {
    if (!Number.isInteger(cap) || cap <= 0) continue;
    const actual = held.get(k) ?? 0;
    if (actual >= cap) continue;
    errors.push(actual === 0
      ? `rule 23: R23_TABLE_GEN_MOST's \`${k}\` allows ${cap} and it calls .table_generation( nowhere (or is gone): delete its entry, so none comes back`
      : `rule 23: R23_TABLE_GEN_MOST's \`${k}\` allows ${cap} and it calls .table_generation( ${actual} times: lower it to ${actual}, so none comes back`);
  }
  return errors;
}

/// Rule 24: each `ON CONFLICT … DO UPDATE SET …` in `text` without a top-level `WHERE` guard: `{ table, line }`, its
/// table in lower case, `*` where a value names it or its `INSERT INTO` is outside this chain.
const UNGUARDED_UPSERTS = new Map();

const R25_DRIVER = "packages/sql_native/src/sql_native.pion";
const R25_MANIFEST = "packages/sql_native/pion.toml";
const R25_ENGINE = {
  deps: ["base_codec", "shell", "shell_native", "sql", "sqlite_ffi", "wire"],
  links: [
    "-DSTQ_USE_SF_SQLITE3", "-I../../../base/packages/shell/native", "../../../station/packages/sqlite_ffi/native/station_sqlite.c",
    "native/sql_native_os.c", "native/sql_native_wal_worker.c",
  ],
  sqlite: "0.37.0",
  // (`…`: a value the driver works out)
  pragmas: [
    "auto_vacuum = INCREMENTAL", "busy_timeout = …", "cache_size = -16384", "journal_mode = WAL", "journal_size_limit = 33554432",
    "locking_mode = EXCLUSIVE", "locking_mode = NORMAL", "recursive_triggers = OFF", "synchronous = NORMAL", "temp_store = MEMORY",
    "wal_autocheckpoint = …",
  ],
};

/// The engine as the sources say it, in `R25_ENGINE`'s shape.
function engineOf(manifest, driver, lock) {
  const deps = [], links = new Set();
  let section = "";
  for (const line of manifest.split("\n").map((l) => l.trim())) {
    const head = /^\[(.+)\]$/.exec(line);
    if (head) section = head[1];
    else if (line === "" || line.startsWith("#")) continue;
    else if (section === "dependencies") deps.push(line.split("=")[0].trim());
    else if (/^link(\.|$)/.test(section) && !section.startsWith("link.test")) {
      for (const m of line.replace(/^\w+\s*=/, "").matchAll(/"([^"]*)"/g)) links.add(m[1]);
    }
  }
  const sqlite = /name = "libsqlite3-sys"\nversion = "([^"]+)"/.exec(lock)?.[1] ?? "none";
  const pragmas = new Set();
  for (const c of sqlChains(driver)) for (const m of c.sql.matchAll(/\bPRAGMA\s+(\w+\s*=[^;]*)/gi)) pragmas.add(m[1].replace(/\x01/g, "…").replace(/\s+/g, " ").trim());
  return { deps: deps.sort(), links: [...links].sort(), sqlite, pragmas: [...pragmas].sort() };
}

function checkEngine(manifest, driver, lock, known = R25_ENGINE) {
  const now = engineOf(manifest, driver, lock);
  return Object.keys(known).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(known[k])).map((k) =>
    `rule 25: the apps' SQLite is not the one R25_ENGINE says (\`${k}\`: ${JSON.stringify(now[k])}, not ${JSON.stringify(known[k])}): a change of engine, driver or pragma passes sql_native's real_size_test.pion with its bounds as they are, touches no file of a gate's bounds in the same pull request (engine-bounds.mjs), and shows there client-db-real-shapes' table of the two engines (packages/store/AGENTS.md); then say the new one in R25_ENGINE (alone, where the SQLite and how it runs are the same as before)`);
}

function sqlWordAt(s, i, word) {
  const len = word.length;
  if (i > 0 && /[A-Za-z0-9_]/.test(s[i - 1])) return false;
  if (i + len < s.length && /[A-Za-z0-9_]/.test(s[i + len])) return false;
  return s.slice(i, i + len).toUpperCase() === word;
}

function sqlSkipIdent(s, i) {
  const ch = s[i];
  if (ch === '"' || ch === "`") {
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === ch) {
        if (s[j + 1] === ch) j += 2;
        else return j + 1;
      } else j++;
    }
    return j;
  }
  if (ch === "[") {
    const j = s.indexOf("]", i + 1);
    return j < 0 ? s.length : j + 1;
  }
  return i;
}

function unguardedUpserts(text) {
  // (rule 24 and its self-test read the same file again and again: each made once, never changed by a reader)
  let out = UNGUARDED_UPSERTS.get(text);
  if (out === undefined) {
    out = unguardedUpsertsOf(text);
    UNGUARDED_UPSERTS.set(text, out);
  }
  return out;
}

function unguardedUpsertsOf(text) {
  const out = [];
  const onConflictRe = /\bON\s+CONFLICT\b/gi;
  const doUpdateRe = /^DO\s+UPDATE\s+SET\b/i;
  const insertRe = /\bINSERT(?:\s+OR\s+\w+)?\s+INTO\b/gi;
  for (const c of sqlChains(text)) {
    const sql = sqlCode(c.sql);
    for (const m of sql.matchAll(onConflictRe)) {
      let pos = m.index + m[0].length;
      let depth = 0;
      let setEnd = -1;
      while (pos < sql.length) {
        const next = sqlSkipIdent(sql, pos);
        if (next !== pos) { pos = next; continue; }
        const ch = sql[pos];
        if (ch === "(") { depth++; pos++; continue; }
        if (ch === ")") { if (depth > 0) depth--; pos++; continue; }
        if (depth === 0) {
          if (ch === ";") break;
          if (sqlWordAt(sql, pos, "END")) break;
          if (sqlWordAt(sql, pos, "DO")) {
            const dm = doUpdateRe.exec(sql.slice(pos));
            if (dm) setEnd = pos + dm[0].length;
            break;
          }
        }
        pos++;
      }
      if (setEnd < 0) continue;
      let k = setEnd;
      depth = 0;
      let caseDepth = 0;
      let hasTopWhere = false;
      while (k < sql.length) {
        const next = sqlSkipIdent(sql, k);
        if (next !== k) { k = next; continue; }
        const ch = sql[k];
        if (ch === "(") { depth++; k++; continue; }
        if (ch === ")") { if (depth > 0) depth--; k++; continue; }
        if (depth === 0) {
          if (ch === ";") break;
          if (sqlWordAt(sql, k, "CASE")) { caseDepth++; k += 4; continue; }
          if (sqlWordAt(sql, k, "END")) {
            if (caseDepth > 0) { caseDepth--; k += 3; continue; }
            break;
          }
          if (sqlWordAt(sql, k, "RETURNING")) break;
          if (sqlWordAt(sql, k, "ON") && /^ON\s+CONFLICT\b/i.test(sql.slice(k))) break;
          if (sqlWordAt(sql, k, "WHERE")) { hasTopWhere = true; break; }
        }
        k++;
      }
      if (hasTopWhere) continue;
      let stmtStart = 0;
      depth = 0;
      for (let j = 0; j < m.index;) {
        const next = sqlSkipIdent(sql, j);
        if (next !== j) { j = next; continue; }
        const ch = sql[j];
        if (ch === "(") { depth++; j++; continue; }
        if (ch === ")") { if (depth > 0) depth--; j++; continue; }
        if (depth === 0) {
          if (ch === ";") { stmtStart = j + 1; j++; continue; }
          if (sqlWordAt(sql, j, "BEGIN")) { stmtStart = j + 5; j += 5; continue; }
        }
        j++;
      }
      const head = sql.slice(stmtStart, m.index);
      let lastIns = null;
      for (const im of head.matchAll(insertRe)) lastIns = im;
      const table = lastIns ? (sqlTableName(head, lastIns.index + lastIns[0].length)?.name ?? "*") : "*";
      out.push({ table, line: c.at(m.index) });
    }
  }
  return out;
}

/// Rule 24: what `files` (read by `read`) write with unguarded `ON CONFLICT … DO UPDATE SET` past `most`
/// (`<file>#<table>`: the most it may hold), each entry of `most` above what its file holds (none, or the file gone,
/// among them), and a `most` that is no count.
function checkUnguardedUpserts(files, read, most = R24_UNGUARDED_UPSERT_MOST) {
  const errors = [];
  for (const [k, v] of Object.entries(most)) {
    if (!Number.isInteger(v) || v <= 0) errors.push(`rule 24: R24_UNGUARDED_UPSERT_MOST's \`${k}\` is ${v}, not a count above 0 (delete an entry at 0)`);
  }
  const held = new Map();
  for (const rel of sqlSources(files)) {
    const by = new Map();
    for (const w of unguardedUpserts(read(rel))) {
      if (!by.has(w.table)) by.set(w.table, []);
      by.get(w.table).push(w.line);
    }
    for (const [table, lines] of by) {
      const key = `${rel}#${table}`;
      held.set(key, lines.length);
      const cap = Object.hasOwn(most, key) ? most[key] : 0;
      if (lines.length <= cap) continue;
      const name = table === "*" ? "a table a value names" : table;
      errors.push(`rule 24: ${rel}:${lines.join(",")}: ${lines.length} unguarded ON CONFLICT DO UPDATE on ${name}, ${!Number.isInteger(cap) || cap <= 0 ? "none" : `at most ${cap}`} allowed (R24_UNGUARDED_UPSERT_MOST, which only falls): add a top-level WHERE ... IS NOT excluded.... no-op guard (or use store::sql_guarded_upsert) so unchanged writes do not dirty WAL pages`);
    }
  }
  // (held exactly: an entry above what its file holds would let an unguarded upsert taken out come back unseen)
  for (const [k, cap] of Object.entries(most)) {
    if (!Number.isInteger(cap) || cap <= 0) continue;
    const actual = held.get(k) ?? 0;
    if (actual >= cap) continue;
    errors.push(actual === 0
      ? `rule 24: R24_UNGUARDED_UPSERT_MOST's \`${k}\` allows ${cap} and its file holds none (or is gone): delete its entry, so none comes back`
      : `rule 24: R24_UNGUARDED_UPSERT_MOST's \`${k}\` allows ${cap} and its file holds ${actual}: lower it to ${actual}, so none comes back`);
  }
  return errors;
}

function selfTest() {
  const assert = (cond, what) => {
    if (!cond) {
      console.error(`check-structure self-test failed: ${what}`);
      process.exit(1);
    }
  };
  const lines = (n) => "x\n".repeat(n);
  // OVER as it stands, and a made-up one for the rules of a listed file (OVER may be empty).
  const run = (files, listed = OVER) => check(Object.keys(files), (rel) => files[rel], listed);
  const over = Object.fromEntries(Object.entries(OVER).map(([rel, most]) => [rel, lines(most)]));
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES) }).length === 0, "a file at the limit passes");
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES + 1) }).length === 1, "a file over the limit fails");
  const first = "packages/a/src/big.pion";
  const most = MAX_LINES + 100;
  const listed = { [first]: most };
  assert(run({ [first]: lines(most) }, listed).length === 0, "a listed file at its most passes");
  assert(run({ [first]: lines(most + 1) }, listed).length === 1, "a listed file that grew fails");
  assert(run({ [first]: lines(MAX_LINES) }, listed).length === 1, "a listed file that fits fails until unlisted");
  assert(run({}, listed).length === 1, "a listed file that is gone fails");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_secrets")').length === 1, "one-line read found");
  assert(plainVaultReads('let _ = store::put_account_doc(\n    db,\n    "vault_secrets",\n    "[]",\n  )').length === 1, "multi-line write found");
  assert(plainVaultReads('store::get_account_doc(self.db(), "vault_secrets")').length === 1, "a call as the first argument found");
  assert(plainVaultReads('get_account_doc(dbs[pick(a, b)], "vault_secrets")').length === 1, "nested brackets found");
  assert(plainVaultReads('put_account_doc(db, "vault_secrets", "[{\\"a\\":\\"(\\"}]")').length === 1, "a body with brackets in a string found");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
  assert(plainVaultReads('store::get_account_doc(db, name) // "vault_secrets"').length === 0, "a name outside the call passes");
  assert(plainVaultReads('store::get_account_doc_json(self.db, "vault_secrets")').length === 1, "json read of vault_secrets found");
  assert(plainVaultReads('store::get_account_doc_json(self.db, "me")').length === 0, "json read of other documents passes");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-structure-"));
  try {
    for (const f of ["packages/a/src/a.pion", "packages/a/src/a_test.pion", "packages/a/src/deep/b.pion", "packages/a/native/c.pion", "packages/a/README.md", "rules/packages/r/src/r.pion", "rules/packages/r/r_test.pion"]) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), "");
    }
    const found = productionSources(tmp).join(",");
    const ruled = assertSources(tmp, path.join(tmp, "rules")).join(",");
    assert(ruled === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion,../rules/packages/r/r_test.pion,../rules/packages/r/src/r.pion", `pion/rules walked for debug_assert too, tests at a package's top too: ${ruled}`);
    assert(found === "packages/a/src/a.pion,packages/a/src/deep/b.pion", `sources walked at any depth under src/, tests left out: ${found}`);
    const raw = "packages/a/src/a_test.pion";
    fs.writeFileSync(path.join(tmp, raw), 'test "t" {\n  let s =\n    #|a "quote\n  debug_assert(s == "", "x")\n}\n');
    const onDisk = checkAsserts([raw], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDisk.length === 1 && onDisk[0].startsWith(`${raw}:4:`), `a debug_assert after a #| quote found on disk: ${onDisk.join("; ")}`);
    const every = allSources(tmp).join(",");
    assert(every === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion", `every .pion walked for debug_assert, tests too: ${every}`);
    const interp = "packages/a/src/b_test.pion";
    fs.writeFileSync(path.join(tmp, interp), 'test "t" {\n  let s = "a \\{ if x {\n    debug_assert(false, "in")\n  } else { "" } } b \\{"c"} debug_assert("\n}\n');
    const inInterp = checkAsserts([interp], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(inInterp.length === 1 && inInterp[0].startsWith(`${interp}:3:`), `a debug_assert in an interpolation found on disk: ${inInterp.join("; ")}`);
    const loop = "packages/a/src/c_test.pion";
    fs.writeFileSync(path.join(tmp, loop), 'test "t" {\n  let s =\n    #|step[0] = fn() -> Unit { (step[0])() }\n  let step : Array[() -> Unit] = [fn() -> Unit { () }]\n  step[0] = fn() -> Unit {\n    (step[0])()\n  }\n}\n');
    const onDiskLoop = checkSelfCells(allSources(tmp), (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDiskLoop.length === 1 && onDiskLoop[0].startsWith(`${loop}:5:`), `a self-kept closure in a test file found on disk past a #| line: ${onDiskLoop.join("; ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert(plainVaultReads('if name == "vault_secrets" {').length === 0, "a refusal by name passes");
  assert(debugAsserts('  debug_assert(x == 1, "one")').length === 1, "a debug_assert statement found");
  assert(debugAsserts('    Some(v) => debug_assert(v > 0, "v")\n').length === 1, "a debug_assert in a match arm found");
  assert(debugAsserts('let a = 1\ndebug_assert (a == 1, "a")').join() === "2", "a debug_assert with a space found on its line");
  assert(debugAsserts('a()\n  debug_assert(\n    b,\n    "c",\n  )').join() === "2", "a multi-line debug_assert found by its first line");
  assert(debugAsserts('let s = "\\"debug_assert(x)"\nlet t = 1').length === 0, "one in a string with an escaped quote passes");
  assert(debugAsserts('let c = \'"\'\ndebug_assert(x, "y")').join() === "2", "a quote char literal does not hide the code after it");
  assert(debugAsserts('// never debug_assert(x)\nlet a = 1 // debug_assert(y)').length === 0, "comments pass");
  assert(debugAsserts('my_debug_assert(x, "y")\nfoo.debug_assert_ok(z)').length === 0, "other names pass");
  assert(debugAsserts('fn_must(x, "debug_assert(")').length === 0, "a message naming it passes");
  assert(checkAsserts(["packages/a/src/a_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').length === 1, "a test file is checked too");
  assert(debugAsserts('let s =\n  #|say "hi\n  #|and debug_assert(x) here\ndebug_assert(y, "z")').join() === "4", "a #| line's quote opens no string, its words are no code");
  assert(debugAsserts('let s = "open\ndebug_assert(y, "z")').join() === "2", "a string left open ends at its line");
  assert(debugAsserts("let c = 'open\ndebug_assert(y, \"z\")").join() === "2", "a char literal left open ends at its line");
  assert(debugAsserts('let s = "a\\\\"\ndebug_assert(y, "z")').join() === "2", "an escaped backslash ends no string early");
  assert(debugAsserts("let b = b'\"'\ndebug_assert(y, \"z\")").join() === "2", "a byte char literal of a quote passes");
  assert(plainVaultReads('let s =\n  #|"\nstore::get_account_doc(db, "vault_secrets")').join() === "3", "a vault read after a #| quote found");
  assert(plainVaultReads('// get_account_doc(db, "vault_secrets")\n  #|put_account_doc(db, "vault_secrets")').length === 0, "a call in a comment or #| line passes");
  assert(checkAsserts(["../rules/packages/r/r_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').join() === "../rules/packages/r/r_test.pion:2: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)", "a pion/rules test file is checked too");
  const real = assertSources();
  assert(real.some((f) => f.startsWith("../rules/packages/") && f.endsWith("_test.pion")), "the real pion/rules tests are walked");
  // Interpolations (`"...\{expr}..."`): their code is code, the string goes on after them.
  const r = String.raw;
  assert(debugAsserts(r`let s = "a\{debug_assert(false, "x")}b"`).join() === "1", "a debug_assert in an interpolation found");
  assert(debugAsserts(r`let s = "a\{foo("debug_assert(")}b"`).length === 0, "a string in an interpolation naming it passes");
  assert(debugAsserts(r`let s = "a\{if true { debug_assert(false, "x") } else { "" }}b"`).join() === "1", "one in braces inside an interpolation found");
  assert(debugAsserts(r`let s = "\{x} debug_assert(y) \{z} debug_assert(w)"`).length === 0, "the string's words after its interpolations pass");
  assert(debugAsserts(r`let s = "a\{"b\{debug_assert(c, "d")}e"}f"`).join() === "1", "one in an interpolation of a string in an interpolation found");
  assert(debugAsserts(r`let s = "a\{"b\{c}debug_assert(" + d}f debug_assert("`).length === 0, "words of nested strings after their interpolations pass");
  assert(debugAsserts(r`let s = "a\{
  debug_assert(x, "y")
}b debug_assert(" + "c"
debug_assert(z, "w")`).join() === "2,4", "an interpolation over lines is code until its own }, then the string goes on");
  assert(debugAsserts(r`let s = "a\\{debug_assert(x)}"`).length === 0, "an escaped backslash before { opens no interpolation");
  assert(debugAsserts(r`let s = "a\{m["k"]}" + 'x' + "\{ { 1 } }debug_assert(""`).length === 0, "brackets and a block in an interpolation keep its depth");
  assert(debugAsserts("#!/usr/bin/env pionc debug_assert(x)\ndebug_assert(y, \"z\")").join() === "2", "a #! first line passes, the code after it is read");
  assert(debugAsserts("#![verify] debug_assert(x)").join() === "1", "#![ is code");
  assert(plainVaultReads(r`let s = "\{store::get_account_doc(db, "vault_secrets")}"`).join() === "1", "a vault read in an interpolation found");
  assert(plainVaultReads(r`store::put_account_doc(db, "vault\{x}", "{\"a\":\"(\"}")`).length === 0, "a document named through an interpolation is not the plain one");
  // Rule 4: no closure kept in a cell it reads itself back from.
  const cells = (t) => selfCells(t).map(([line]) => line).join();
  assert(cells("let mut f = fn() -> Unit {\n  f()\n}") === "1", "let mut f = fn(…) found");
  assert(cells("let mut run_attempt : (Int) -> Unit = fn(_i : Int) -> Unit { () }\nrun_attempt = fn(i : Int) -> Unit { run_attempt(i + 1) }") === "1", "let mut of a function type found");
  assert(cells("let mut give_back : () -> Unit = noop") === "1", "let mut of a function type given a name found");
  assert(cells("let mut n : Int = 0\nlet mut t : (Int, Int) = (1, 2)\nlet mut w : Option[() -> Unit] = None\nlet mut s = fn_name(1)") === "", "let mut of a value, a tuple, an option or a call's answer passes");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { (step[0])() }") === "2", "a single slot naming itself found");
  assert(cells("let step : Array[(Int) -> Unit] = []\nstep.push(fn(i : Int) -> Unit {\n  if i < 3 {\n    (step[0])(i + 1)\n  }\n})") === "2", "a closure pushed naming its list found by the push's line");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(step)") === "3", "a local function let before naming the list found");
  assert(cells("let attempt_ref : Array[() -> Unit] = []\nlet again = fn() -> Unit { (attempt_ref[0])() }\nlet attempt = fn() -> Unit {\n  again()\n}\nattempt_ref.push(attempt)") === "6", "a local function naming one that names the list found");
  assert(cells("let whole_again : Array[() -> Unit] = [fn() -> Unit { () }]\nlet attempt = fn(again : Bool) -> Unit { if again { (whole_again[0])() } }\nwhole_again[0] = fn() -> Unit { attempt(true) }") === "3", "a closure calling a local function naming the slot found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(fn() -> Unit {\n  match next[0] {\n    Some(f) => f()\n    None => ()\n  }\n})") === "2", "a closure in Some(…) found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((1, fn() -> Unit { ks.clear() }))") === "2", "a closure in a tuple found");
  assert(cells("run.reopen[0] = Some(again)") === "", "a field's slot given a name not let here passes");
  assert(cells("let again = fn() -> Unit { run.go() }\nrun.reopen[0] = Some(again)") === "2", "a local's field slot given a function naming that local found");
  assert(cells("self.reopen[0] = Some(fn() -> Unit { self.go() })\nentry.waiters.push(fn() -> Unit { entry.done() })") === "", "self's slots and a field's list of waiters pass");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { log(\"\\{step.length()}\") }") === "2", "a slot named in an interpolation of its closure found");
  assert(cells("let s = \"step[0] = fn() -> Unit { (step[0])() }\"\n// step[0] = fn() -> Unit { (step[0])() }\nlet t =\n  #|step.push(fn() -> Unit { (step[0])() })") === "", "a string, a comment or a #| line passes");
  // (`file_ranges.pion`'s `detach`: its closure lets the range's listener go, naming no slot of its own)
  assert(cells("let detach : Array[() -> Unit] = [fn() -> Unit { () }]\nhandle.leave = fn() -> Unit {\n  (detach[0])()\n}\ndetach[0] = fn() -> Unit { range.listeners.remove(lid) }") === "", "detach's closure naming no slot passes");
  assert(cells("let rest : Array[() -> Unit] = []\nfor i in 0..<waiting.length() {\n  rest.push(waiting[i])\n}\nwaiting.clear()\nfor i in 0..<rest.length() {\n  (rest[i])()\n}") === "", "a list of waiters drained passes");
  assert(cells("let timer : Array[Option[Timer]] = [None]\nlet end = fn() -> Unit { cancel(timer[0]) }\ntimer[0] = Some(self.rt.after(10, end))") === "", "a slot given a call's answer passes, whatever it is handed");
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(fn() -> Unit { run.step.clear(); other_step() })") === "", "a field or a longer name of the same words is not the list");
  assert(cells("let x : Option[Int] = Some(1)\nif cell[0] == fn_of(cell) { () }") === "", "a type and a comparison are no write");
  assert(cells("let a = fn() -> Unit { cell.len() }\nlet cell : Array[() -> Unit] = []\nlet b = fn() -> Unit { () }\ncell.push(b)") === "", "a local function naming the list but not pushed passes");
  // As `pionc fmt` writes them over lines.
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(\n  fn() -> Unit { (step[0])() },\n)") === "2", "a push over lines with a trailing comma found");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(\n  step,\n)") === "3", "a local function pushed over lines found");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] =\n  fn() -> Unit { (step[0])() }") === "2", "a slot given a closure on the next line found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(\n  fn() -> Unit {\n    match next[0] {\n      Some(f) => f()\n      None => ()\n    }\n  },\n)") === "2", "Some(…) over lines with a trailing comma found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((\n  1,\n  fn() -> Unit { ks.clear() },\n))") === "2", "a tuple over lines found");
  // Each local is the one of where it is said.
  assert(cells("fn f1() -> Unit {\n  let step = fn() -> Unit { items.length() }\n  step()\n}\n\nfn f2(step : Int) -> Unit {\n  let items : Array[Int] = []\n  items.push(step)\n}") === "", "a function's local function is not another function's local");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = [1]\n  cell.length()\n})") === "", "a closure's own let of the name is not the cell");
  assert(cells("let cell : Array[(Int) -> Unit] = []\ncell.push(fn(cell : Int) -> Unit { log(cell) })") === "", "a closure's parameter of the name is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet go = fn() -> Unit { () }\nlet step = fn() -> Unit { go() }\ncell.push(step)") === "", "a local function names the last let of a name before it");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\ncell.push(step)") === "5", "a let after the local function that names it changes nothing of it");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  cell.clear()\n  let cell = 1\n})") === "2", "a name said before the closure's own let of it is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\nlet outer = fn() -> Unit { step() }\ncell.push(outer)") === "6", "each local function along the way names what was let before it");
  assert(cells("let cell : Array[(Int) -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\ncell.push(fn(go : Int) -> Unit { log(go) })") === "", "a closure's parameter is not the local function of its name");
  // Each name is the one its `{ … }` blocks let it be where it is said.
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n  }\n  cell.length()\n})") === "2", "a name said after a block that let it anew is the cell again");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = cell.length()\n  log(cell)\n})") === "2", "a let's own value naming the name is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n    log(cell)\n  }\n})") === "", "a block's own let of the name, read only in it, is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { () }\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  go()\n}\ncell.push(go)") === "", "a local function let in a block is not seen after it");
  assert(cells("let cell : Array[() -> Unit] = []\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  cell.push(go)\n}") === "4", "a local function let in a block is seen in it");
  assert(cells("let mut_cell : Array[() -> Unit] = []\nlet mut ut = 1\nmut_cell.push(fn() -> Unit { (mut_cell[0])() })") === "3", "a name next to mut is read whole");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  let next = fn() -> Int { callbacks.length() }; callbacks.push(next)\n}") === "3", "a let ended by a `;` is seen after it");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  callbacks.push(fn() -> Int {\n    let callbacks = \"local\"\n    callbacks.length()\n  })\n}") === "", "a let given a literal ends on its line");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = // again\n  fn() -> Unit { (step[0])() }") === "2", "a value on the line after an `=` and a comment found");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go =\n  fn() -> Unit { (cell[0])() }\ncell.push(go)") === "4", "a local function given on the line after its `=` found");
  assert(checkSelfCells(["packages/a/src/a.pion"], () => "let mut f = fn() -> Unit { f() }").join() === "packages/a/src/a.pion:1: `let mut f` holds a local function; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own", "rule 4's message");
  const view = "packages/sync/src/cc_topics_profile_detail.pion";
  assert(checkBoundedViews([view], () => "let x = self.profile_rows_cached(memo, ws, infos, false)").length === 1, "a bounded view reading the accounts whole fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_pc_usage.pion"], () => "match store::get_station_doc(self.db, a) {").length === 1, "a later bounded view reading an overview fails");
  assert(checkBoundedViews([view], () => "// (never profile_rows_cached: the accounts whole)\nlet a = store::pc_account_of(self.db, ws, k)").length === 0, "a comment naming it, a kept read: passes");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_profiles_window.pion"], () => "let members = match self.pc_all_members(ws, key) {").length === 1, "a window row reading its account's members whole fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_profiles_window.pion"], () => "let names = store::pc_allowed_of(self.db, a, p)").length === 1, "a window row reading a share's whole list fails");
  assert(checkBoundedViews(["packages/sync/src/cc_topics_workspace.pion"], () => "self.profile_rows_cached(m, ws, i, false)").length === 0, "another source is not a bounded view");
  // (rule 6: the packages the app ships, by path, their dependencies' too, never a dev-dependency)
  const tomls = {
    stillfail: '[package]\nname = "stillfail"\n\n[dependencies]\nsf = { workspace = true }\nsfapp = { path = "../sfapp" }\n\n[dev-dependencies]\nsffixture = { path = "../sffixture" }\n',
    sfapp: '[dependencies]\nsettings = { path = "../settings" }\n[dev-dependencies]\nsfkept = { path = "../sfkept" }\n',
    settings: "[package]\nname = \"settings\"\n",
  };
  assert(shippedPackages((p) => tomls[p] ?? null).join() === "settings,sfapp,stillfail", "rule 6: what the app ships, a dependency's dependency among it, no dev-dependency");
  let missing = "";
  try {
    shippedPackages((p) => (p === "sfapp" ? null : tomls[p] ?? null));
  } catch (e) {
    missing = String(e.message);
  }
  assert(/sfapp\/pion\.toml is not here/.test(missing), "rule 6: a shipped package not here fails, never taken as none");
  const asks = {
    "settings/src/a.pion": 'fn a() { (core.topic)("profileDetail", p).get() }\nfn b() { (core.topic)("profilePlaces", p).get() }',
    "sfapp/src/b.pion": 'let ts = src.topic("profiles", m).get()',
  };
  const readAsks = (over) => (rel) => ({ ...asks, ...over })[rel];
  assert(checkReached(Object.keys(asks), readAsks({})).length === 0, "rule 6: every gated topic asked passes");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": "let x = 1" })).join().includes("`profiles`"), "rule 6: the list's read taken away fails");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": '// src.topic("profiles", m)' })).length === 1, "rule 6: a comment naming the read is no read");
  assert(checkReached(Object.keys(asks), readAsks({ "sfapp/src/b.pion": 'let w = "src.topic(\\"profiles\\", m)"' })).length === 1, "rule 6: a string naming the read is no read");
  assert(checkReached(["settings/src/a.pion"], readAsks({})).length === 1, "rule 6: a read only in a source the app does not ship fails");
  assert(checkReached(["sfapp/src/b.pion", "settings/src/c.pion"], readAsks({ "settings/src/c.pion": '[("profileDetail", ({ m })), ("x", n)]\n(core.topic)("profilePlaces", p)' })).length === 0, "rule 6: a page's list of what it asks is a read");
  const listTopic = "fn ClientCore::evaluate_profiles_topic(self : ClientCore) -> Unit {\n  match self.pw_profiles_window(id, t, ws) {}\n  match self.pw_profiles_whole(id, ws) {}\n  let kept = self.profile_rows_cached(m, ws, i, false)\n}\n\nfn other() -> Unit { self.pw_profiles_whole(id, ws) }\n";
  assert(checkListTopic(listTopic).length === 0, "rule 6: the list's topic reading what is kept first passes");
  assert(checkListTopic(listTopic.replace("  match self.pw_profiles_whole(id, ws) {}\n", "").replace("fn other()", "pub fn other()")).join().includes("pw_profiles_whole"), "rule 6: a `pub fn` after the list's topic is not read as its body");
  assert(checkListTopic(listTopic.replace("self.pw_profiles_whole(id, ws) {}", "1 {}")).join().includes("pw_profiles_whole"), "rule 6: the list whole no more read of what is kept fails, whoever else calls it");
  assert(checkListTopic(listTopic.replace("self.pw_profiles_window(id, t, ws)", "// self.pw_profiles_window(id, t, ws)\n 1")).join().includes("pw_profiles_window"), "rule 6: a comment calling it is no call");
  assert(checkListTopic("fn ClientCore::evaluate_profiles_topic(self : ClientCore) -> Unit {\n  let kept = self.profile_rows_cached(m, ws, i, false)\n  self.pw_profiles_window(id, t, ws)\n  self.pw_profiles_whole(id, ws)\n}\n").length === 2, "rule 6: what is kept read after the list made as before fails");
  const pion = (files) => pionCallNames(pionFunctions(Object.keys(files), (rel) => files[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(["is_kind"]), { is_pick: { forms: ["prefix"], why: "classes a `p.*` name" } });
  const calls = {
    "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" | "b.go" => 1\n    "a.set" if ok => 2\n    _ => ()\n  }\n  // if call_name == "c.said" in words\n  if is_pick(call_name) { return self.call_pick(id, call_name) }\n  if is_kind(call_name) { return }\n}\npub fn other(call_name : String) -> Unit {\n  match call_name {\n    "c.no" => 3\n  }\n}\n',
    "packages/a/src/pick.pion": 'fn is_pick(name : String) -> Bool {\n  name == "p.one" || name.starts_with("p.")\n}\n\nfn ClientCore::call_pick(self : ClientCore, id : Int, name : String) -> Unit {\n  match name {\n    "p.two" => ()\n    _ => ()\n  }\n}\n\nfn is_kind(op : String) -> Bool {\n  op == "k.dead"\n}\n',
  };
  assert([...pion(calls).keys()].sort().join() === "a.set,b.do,b.go,p.one,p.two", "rule 7 reads the dispatchers' arms and what they hand the name to, never a comment, a function not reached or one only classing it");
  const restFns = { "packages/a/src/pick.pion": 'fn ClientCore::call_pick(self : ClientCore, id : Int, name : String) -> Unit {\n  match name {\n    "p.two" => ()\n    _ => self.call_tab(name.slice(4, name.length()), id)\n  }\n}\n\nfn ClientCore::call_tab(self : ClientCore, action : String, id : Int) -> Unit {\n  if !["open", "close"].contains(action) {\n    return\n  }\n}\n' };
  const rest = (files, entry) => pionRestNames(pionFunctions(Object.keys(files), (rel) => files[rel]), { call_pick: { forms: ["rest"], rest: entry, why: "x" } });
  assert([...rest(restFns, { prefix: "t.x.", to: "call_tab" }).keys()].sort().join() === "t.x.close,t.x.open", "rule 7 reads the actions a function handed what is after a prefix takes: " + [...rest(restFns, { prefix: "t.x.", to: "call_tab" }).keys()].join());
  assert(rest(restFns, { prefix: "t.xy.", to: "call_tab" }).unread.length === 1, "rule 7: a prefix the handing does not slice off is said");
  assert(rest({ "packages/a/src/pick.pion": restFns["packages/a/src/pick.pion"].replace("if ![", "if [") }, { prefix: "t.x.", to: "call_tab" }).unread.length === 1, "rule 7: a function handed the rest that holds it to no list is said");
  assert(rest(restFns, { prefix: "t.x.", to: "call_none" }).unread.length === 1, "rule 7: a rest handed to another function is said");
  assert(pion(calls).unread.length === 0, "rule 7: every function handed the name reads it: " + pion(calls).unread.join());
  const aliased = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  let name = call_name\n  match name {\n    "al.one" => 1\n    _ => ()\n  }\n}\n' };
  assert([...pion(aliased).keys()].join() === "al.one" && pion(aliased).unread.length === 0, "rule 7 reads a name let again under another (`let name = call_name`, then `match name`): " + [...pion(aliased).keys()].join());
  const blind = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => 1\n    _ => self.call_blind(id, call_name)\n  }\n}\nfn ClientCore::call_blind(self : ClientCore, id : Int, op : String) -> Unit {\n  let n = op.to_lower()\n  match n {\n    "bl.hid" => 1\n    _ => ()\n  }\n}\n' };
  assert(pion(blind).unread.join().includes("call_blind") && !pion(blind).has("bl.hid"), "rule 7: a function handed the name that reads it in no way rule 7 follows is said: " + pion(blind).unread.join());
  const mixed = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => 1\n    _ => ()\n  }\n  if ["mx.one", "mx.two"].contains(call_name) { return self.answer_any(id) }\n}\nfn ClientCore::answer_any(self : ClientCore, id : Int) -> Unit {\n  ()\n}\n' };
  assert(pion(mixed).unread.join().includes("handle_call") && !pion(mixed).has("mx.one"), "rule 7: a dispatcher that also says the name another way (a list holding it) fails for that use, its arms read or not: " + pion(mixed).unread.join());
  const listedForm = pionCallNames(pionFunctions(Object.keys(mixed), (rel) => mixed[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(), { handle_call: { forms: ["prefix"], why: "guards on a prefix" } });
  assert(listedForm.unread.join().includes("handle_call"), "rule 7: a use of a form its entry does not list fails");
  const held = pionCallNames(pionFunctions(Object.keys(mixed), (rel) => mixed[rel]), [["packages/a/src/calls.pion", "handle_call"]], new Set(), { handle_call: { forms: ["member"], why: "a list's" } });
  assert(held.unread.length === 0, "rule 7: a use of a form its entry lists, saying why, passes");
  const unused = { "packages/a/src/calls.pion": 'fn ClientCore::handle_call(self : ClientCore, id : Int, call_name : String) -> Unit {\n  match call_name {\n    "b.do" => self.call_do(id, call_name)\n    _ => ()\n  }\n  if call_name != "ne.one" { return }\n}\nfn ClientCore::call_do(self : ClientCore, id : Int, op : String) -> Unit {\n  ()\n}\n' };
  assert(pion(unused).unread.length === 0 && pion(unused).has("ne.one"), "rule 7: a function handed the name and never saying it reads nothing by it, and a `!=` names one: " + pion(unused).unread.join());
  const names = operationNames('export const PARAMS: Record<string, string> = {\n  "a.set": "on:boolean",\n  "a.get": "",\n};', pion({ "packages/a/src/calls.pion": calls["packages/a/src/calls.pion"].replace(/  if is_pick[^\n]*\n/, "") }));
  assert([...names].sort().join() === "a.get,a.set,b.do,b.go", "rule 7 reads PARAMS and what the cores answer by name");
  // (a name another dispatcher answers left out of write-classes.json fails)
  const withPick = operationNames("", pion(calls));
  assert(checkWriteClasses({ put: ["a.set"], local: ["b.do", "b.go"], read: ["p.one"], todo: [] }, withPick, new Set(["a.set"]), 0).join().includes("`p.two` is in no class"), "rule 7: a name only another dispatcher answers, classed nowhere, fails");
  const good = { put: ["a.set"], read: ["a.get"], local: ["b.do"], server: { "the station's": ["b.go"] }, todo: [] };
  assert(checkWriteClasses(good, names, new Set(["a.set"]), 0).length === 0, "every name classed once passes");
  assert(checkWriteClasses({ ...good, local: [] }, names, new Set(["a.set"]), 0).length === 1, "a name in no class fails");
  assert(checkWriteClasses({ ...good, read: ["a.get", "b.do"] }, names, new Set(["a.set"]), 0).length === 1, "a name in two classes fails");
  assert(checkWriteClasses({ ...good, server: { " ": ["b.go"] } }, names, new Set(["a.set"]), 0).length === 1, "a reason left empty fails");
  assert(checkWriteClasses({ ...good, todo: ["x.y"] }, names, new Set(["a.set"]), 1).length === 1, "a todo naming nothing fails");
  assert(checkWriteClasses({ ...good, put: [], todo: ["a.set"] }, names, new Set(), 0).length === 1, "a todo over TODO_MOST fails");
  assert(checkWriteClasses({ ...good, put: [], todo: ["a.set"] }, names, new Set(), 2).length === 1, "TODO_MOST above the todo fails");
  assert(checkWriteClasses(good, names, new Set(), 0).length === 1, "a put PUT_OPS leaves out fails");
  assert(checkWriteClasses({ ...good, put: [], todo: [], read: ["a.get", "a.set"] }, names, new Set(["a.set"]), 0).length === 1, "PUT_OPS naming one not a put fails");
  assert([...putOpsOf('let PUT_OPS : Array[String] = [\n  "a.set", "b.go",\n]')].join() === "a.set,b.go", "PUT_OPS read");
  assert([...putOpsOf('let BEGUN_OPS : Array[String] = ["a.run"]', "BEGUN_OPS")].join() === "a.run", "BEGUN_OPS read");
  assert(checkWriteClasses(good, names, new Set(["a.set"]), 0, new Set(["a.set"])).length === 1, "a BEGUN_OPS write no overlay fails");
  {
    // (rule 18: a control answering its press with a still `disabled=` alone, and what shows its write on its way)
    const cls = { server: { "the station's": ["x.remove"] } };
    const r18 = (src, elsewhere = {}, most = 0) => checkControlsShowWrites(["sfpages/src/a.pion"], () => src, cls, elsewhere, most);
    const go = 'sf::button_node(v, fn() { sf::t("web-pages.a.go") }, go, ';
    assert(r18(go + 'disabled=busy, loc="")').length === 1, "rule 18: a button swallowing busy into disabled= fails");
    assert(r18(go + 'disabled=fn() { saving.get() || !ok() })').length === 1, "rule 18: a save swallowed into disabled= fails");
    assert(r18(go + 'busy=busy, disabled=fn() { !ok() })').length === 0, "rule 18: busy= passes");
    const action = (look) => `sf::action_box_node(e, label, disabled=busy, fn(_) { press() }, fn(k) {\n  ${look}\n  sf::words_node(k, label, fn() { if sf::lit_node(k) && !busy() { lit } else { words } }) |> ignore\n})`;
    assert(r18(action("")).length === 1, "rule 18: software_action_node's action_box_node(…, disabled=busy) with no ring or words of its own fails");
    assert(r18(action('k.show(doing, fn(s) { sf::spinner_node(s) |> ignore })')).length === 0, "rule 18: a ring in its look passes");
    assert(r18(action("sf::words_at_work_node(k, words, doing, style)")).length === 0, "rule 18: a spinner where its words were passes");
    assert(r18(action("sfpages::words_doing_node(k, words, style, doing, failed)")).length === 0, "rule 18: a spinner, then its failure's mark, where its words were passes");
    assert(r18(action('icon_doing_node(k, "trash", side, ink, doing, failed)')).length === 0, "rule 18: the same where its icon was passes");
    assert(r18('a.show(busy, fn(s) { sf::words_spinner_node(s, size, ink) })\nsf::text_action_node(a, fn() { sf::t("a.auto") }, go, disabled=busy)').length === 0, "rule 18: a spinner of words' size just before it passes");
    assert(r18('sf::action_box_node(w, fn() { sf::t("a.check") }, disabled=checking, fn(_) { go() }, fn(k) {\n  sf::words_node(k, fn() {\n    if checking() {\n      sf::t("a.checking")\n    } else {\n      sf::t("a.check")\n    }\n  })\n})').length === 0, "rule 18: its words while it is pass");
    assert(r18('a.show(busy, fn(s) { sf::spinner_node(s) })\nsf::text_action_node(a, fn() { sf::t("a.auto") }, go, disabled=busy)').length === 0, "rule 18: a ring just before it passes");
    assert(r18('sf::button_node(v, fn() { sf::t("common.cancel") }, shut, disabled=fn() { busy.get() })').length === 0, "rule 18: Cancel kept still beside the one that turns passes");
    assert(r18('let clear = fn() { sf::t("web-pages.a.clear") }\nsf::icon_button_node(w, "close", clear, go, disabled=fn() { batch.busy.get() })').length === 0, "rule 18: a Clear named by a let passes");
    assert(r18('sf::button_node(v, fn() { sf::t("a.remove") }, fn() { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a server write showing nothing fails");
    assert(r18('sf::button_node(v, fn() { sf::t("common.cancel") }, fn() { act(core, "w", "x.remove", obj) }, disabled=fn() { is_doing(core, ["x.remove"], []) })').length === 1, "rule 18: a server write still while it goes fails, Cancel or not");
    assert(r18('sf::button_node(v, fn() { sf::t("a.remove") }, fn() { act(core, "w", "x.remove", obj) }, busy=fn() { is_doing(core, ["x.remove"], []) })').length === 0, "rule 18: a server write turning passes");
    assert(r18(go + 'disabled=busy)', { "sfpages/src/a.pion#web-pages.a.go": "elsewhere" }, 1).length === 0, "rule 18: one in R18_ELSEWHERE passes");
    assert(r18(go + 'busy=busy)', { "sfpages/src/a.pion#web-pages.a.go": "elsewhere" }, 1).length === 1, "rule 18: an R18_ELSEWHERE entry no control needs fails");
    assert(r18(go + 'disabled=busy)', { "sfpages/src/a.pion#web-pages.a.go": "elsewhere" }, 2).length === 1, "rule 18: R18_ELSEWHERE_MOST above its entries fails");
    assert(r18(go + 'disabled=pending)').length === 1, "rule 18: a write pending swallowed into disabled= fails");
    assert(r18(go + 'busy=fn() { false }, disabled=busy)').length === 1, "rule 18: a busy= that is always false fails");
    assert(r18('sf::send_button_node(v, fn() { sf::t("a.go") }, ready, fn() { false }, fn() { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: send_button_node with starting always false fails");
    assert(r18('sf::send_button_node(v, fn() { sf::t("a.go") }, ready, btn_starting, fn() { act(core, "w", "x.remove", obj) })').length === 0, "rule 18: send_button_node with starting passes");
    assert(r18('sf::button_node(v, fn() { sf::t("a.go") }, fn() {\n  // (not "x.remove": this asks nothing)\n  go()\n})').length === 0, "rule 18: a write named in a comment alone passes");
    assert(r18('a.show(deleting, fn(s) { sf::spinner_node(s) })\nsf::button_node(a, label, go, disabled=saving)').length === 1, "rule 18: the same container showing another write fails");
    assert(r18('other.show(deleting, fn(s) { sf::spinner_node(s) })\nsf::button_node(a, label, go, disabled=saving)').length === 1, "rule 18: a different container showing another write fails");
    assert(r18('other.show(saving, fn(s) { sf::spinner_node(s) })\nsf::button_node(a, label, go, disabled=saving)').length === 0, "rule 18: the same write shown beside the control passes");
    assert(r18('a.show(open, fn(s) { sf::spinner_node(s) })\nsf::text_action_node(a, fn() { sf::t("a.auto") }, go, disabled=busy)').length === 1, "rule 18: a ring before it under no write on its way fails");
    assert(r18('sf::spinner_node(top)\nsf::text_action_node(a, fn() { sf::t("a.auto") }, go, disabled=busy)').length === 1, "rule 18: a ring before it shown always fails");
    // (rule 18 of what a control's press hands on to, of every kind of control, and of where it is shown)
    const cls2 = { server: { "the station's": ["x.remove", "x.send"] } };
    const r18in = (a, b = "", silent = new Set()) => checkControlsShowWrites(["sfpages/src/a.pion", "sfpages/src/b.pion"], (rel) => (rel.endsWith("a.pion") ? a : b), cls2, {}, 0, silent);
    const asks = 'let go = fn() { act(core, "w", "x.remove", obj) }\n';
    assert(r18in(asks + 'sf::button_node(v, fn() { sf::t("a.go") }, fn() { go() })').length === 1, "rule 18: a write handed on to a let, shown nowhere, fails");
    assert(r18in('fn gone(core : Core) -> Unit {\n  act(core, "w", "x.remove", obj)\n}\nfn page(v : View) -> Unit {\n  sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { gone(core) })\n}\n').length === 1, "rule 18: a write handed on to a helper fn, shown nowhere, fails");
    assert(r18in('fn gone(core : Core) -> Unit {\n  act(core, "w", "x.remove", obj)\n}\n', 'fn page(v : View) -> Unit {\n  sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { gone(core) })\n}\n').length === 1, "rule 18: a helper fn of another file of the package is followed");
    assert(r18in(asks + 'sf::button_node(v, fn() { sf::t("a.go") }, fn() { go() }, busy=fn() { is_doing(core, ["x.remove"], []) })').length === 0, "rule 18: a write handed on to, turning on the button, passes");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a link_row_node asking a write shown nowhere fails");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { act(core, "w", "x.remove", obj) }, busy=fn() { is_doing(core, ["x.remove"], []) })').length === 0, "rule 18: a link_row_node with busy= passes");
    assert(r18in('sf::panel_row_node(v, fn() { sf::t("a.gone") }, fn() { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a panel_row_node asking a write shown nowhere fails");
    assert(r18in(asks + 'sf::icon_button_node(v, "close", fn() { sf::t("a.go") }, fn() { go() })').length === 1, "rule 18: an icon_button_node handing on a write shown nowhere fails");
    assert(r18in(asks + 'let doing = fn() { is_doing(core, ["x.remove"], []) }\nk.show(doing, fn(s) { sf::spinner_node(s) |> ignore })\nsf::icon_button_node(k, "close", fn() { sf::t("a.go") }, fn() { go() }, disabled=doing)').length === 0, "rule 18: a ring in its place, it still meanwhile, passes");
    assert(r18in('let doing = fn() { is_doing(core, ["x.remove"], []) }\nk.show(doing, fn(s) {\n  s.padding(p) |> ignore\n  sf::spinner_node(s) |> ignore\n})\nsf::icon_button_node(k, "close", fn() { sf::t("a.go") }, go, disabled=doing)').length === 0, "rule 18: a ring shown over lines just before it passes");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { act(core, "w", "x.remove", obj) })', 'doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 0, "rule 18: a row's write shown where it acts (a doing mark of another file) passes");
    assert(r18in('sf::button_node(v, fn() { sf::t("a.go") }, fn() { act(core, "w", "x.remove", obj) })', 'doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 1, "rule 18: a button's own write shown only elsewhere still fails");
    assert(r18in(asks + 'sf::link_row_node(v, fn() { sf::t("a.go") }, fn() { go() })', 'doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 0, "rule 18: a write handed on to, shown where it acts, passes");
    assert(r18in('let ask = fn() { sf::panel_nodes(t, fn(v, close) { body(v) }, from=f) }\nsf::link_row_node(v, fn() { sf::t("a.go") }, fn() { ask(); act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a write asked beside a form it opens, shown nowhere, fails");
    assert(r18in('let ask = fn() { sf::panel_nodes(t, fn(v, close) { act(core, "w", "x.remove", obj) }, from=f) }\nsf::link_row_node(v, fn() { sf::t("a.go") }, fn() { ask() })').length === 0, "rule 18: a row opening a form whose own controls ask the write passes");
    assert(r18in('fn start(op : String) -> Unit {\n  hub_action_dialog(core, t, "", op, params)\n}\nfn page(v : View) -> Unit {\n  sf::link_row_node(v, fn() { sf::t("a.go") }, fn() { start("x.remove") })\n}\n').length === 0, "rule 18: a write handed to a helper opening a form is that form's");
    assert(r18in('sf::button_node(v, fn() { sf::t("a.go") }, fn() { sf::panel_nodes(t, fn(v, close) { body(v) }, from=f); act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a write beside a form opened in place still fails");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { act(core, "w", "x.remove", obj) }, control=fn(c) {\n  sf::button_node(c, fn() { sf::t("a.other") }, fn() { }, busy=fn() { busy() }, look=fn(k) { sf::spinner_node(k) })\n})').length === 1, "rule 18: a ring of a control inside a row is not the row's");
    assert(r18in('let vouch = fn(close : () -> Unit) {\n  close()\n  act(core, "w", "x.remove", obj)\n}\nsf::panel_nodes(t, fn(v, close) { body(v) }, from=f, foot=fn(v, close) {\n  sf::button_node(v, fn() { sf::t("a.confirm") }, fn() { vouch(close) }, disabled=fn() { code() == "" })\n})').length === 1, "rule 18: a form's own confirm handing on a write shown nowhere fails");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.send") }, fn() { act(core, "w", "x.send", obj) })', "", new Set(["x.send"])).length === 0, "rule 18: a write kept off doing (Silent) asks nothing to show");
    assert(r18in('sf::link_row_node(v, fn() { sf::t("a.gone") }, fn() { }, control=fn(c) {\n  sf::button_node(c, fn() { sf::t("a.go") }, fn() { act(core, "w", "x.remove", obj) }, busy=fn() { is_doing(core, ["x.remove"], []) })\n})').length === 0, "rule 18: a control inside a row answers for its own press");
    assert(r18in('sf::foot_chooser_node(v, words, choices, chosen, fn(k) { keep.set(k) }, disabled=busy_end)').length === 0, "rule 18: a chooser asking nothing, still while another turns, passes");
    assert(r18in('let busy = fn() { is_doing(core, ["x.remove"], []) }\nsf::card_select_node(v, title, value, options, fn(k) { act(core, "w", "x.remove", obj) }, disabled=busy)').length === 1, "rule 18: a select still alone while its own write goes fails");
    assert(r18in('sf::action_box_node(v, label, fn(_) { open() }, fn(b) { b.on_menu(fn(e) { act(core, "w", "x.remove", obj) }) |> ignore })').length === 0, "rule 18: an action box's look is not its press");
    assert(r18in('sf::segmented_node(k, labels, chosen, fn(i) { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a segmented choice asking a write shown nowhere fails");
    assert(r18in('sf::switch_node(k, on, fn(to) { act(core, "w", "x.remove", obj) }, label)').length === 1, "rule 18: a switch's turn is its press, though not its last argument");
    assert(r18in('let go = fn() {\n  sf::panel_nodes(t, fn(v, close) { body(v) }, from=f)\n  act(core, "w", "x.remove", obj)\n}\nsf::link_row_node(v, fn() { sf::t("a.go") }, fn() { go() })').length === 1, "rule 18: a let opening a form and asking a write beside it is followed");
    assert(r18in('fn go(core : Core) -> Unit {\n  sf::panel_nodes(t, fn(v, close) { body(v) }, from=f)\n  act(core, "w", "x.remove", obj)\n}\nfn page(v : View) -> Unit {\n  sf::link_row_node(v, fn() { sf::t("a.go") }, fn() { go(core) })\n}\n').length === 1, "rule 18: a fn opening a form and asking a write beside it is followed");
    assert(r18in('let quiet = fn() { act(core, "w", "x.remove", obj) }\nsf::link_row_node(v, fn() { sf::t("a.go") }, fn() {\n  act(core, "w", "x.send", obj)\n  quiet()\n})', "", new Set(["x.send"])).length === 1, "rule 18: a write handed on to is followed beside one it asks itself");
    assert(r18in('fn go(core : Core) -> Unit {\n  let what = "Remove"\n  act(core, what, "x.remove", obj)\n}\nfn page(v : View) -> Unit {\n  sf::button_node(v, fn() { sf::t("a.go") }, fn() { go(core) })\n}\n').length === 1, "rule 18: a let's value is no closure: what follows it is asked");
    assert(r18in('fn go(core : Core) -> Unit {\n  let unused = fn() { act(core, "w", "x.remove", obj) }\n  ()\n}\nfn page(v : View) -> Unit {\n  sf::button_node(v, fn() { sf::t("a.go") }, fn() { go(core) })\n}\n').length === 0, "rule 18: a closure a helper never calls asks nothing");
    assert(r18in('sf::button_node(v, fn() { sf::t("a.go") }, fn() { sf::panel_nodes("(", fn(v, close) { body(v) }, from=f); act(core, "w", "x.remove", obj) })').length === 1, "rule 18: a bracket in a form's words ends nothing");
    assert(Object.keys(R18_MENU_OWED).length === 0 && R18_MENU_OWED_MOST === 0, "rule 18: no menu item owes its write any more");
    assert(silentWrites('fn call_doing_written(name : String) -> Option[CallDoingPolicy] {\n  match name {\n    "a.b" => Some(CallDoingPolicy::TrackInFlight)\n    "c.send" | "s.read" => Some(CallDoingPolicy::Silent)\n    _ => None\n  }\n}\n').size === 2, "rule 18: the Silent writes read of cc_call_doing.pion");
    // (rule 18 of a menu's items: the write shown where it acts, anywhere the app ships)
    const menu = (src, more = "", owed = {}, most = 0) => checkMenuItemsShowWrites(["sfpages/src/a.pion", "sfpages/src/b.pion"], (rel) => (rel.endsWith("a.pion") ? src : more), cls, owed, most);
    const item = 'sf::menu(\n  [Some(sf::menu_item_of(sf::t("a.remove"), fn() { act(core, "w", "x.remove", obj) }))],\n)';
    assert(menu(item).length === 1, "rule 18: a menu's item asking a server write shown nowhere fails");
    assert(menu(item, 'doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 0, "rule 18: a doing mark of its write in another file passes");
    assert(menu(item, 'sf::button_node(v, label, go, busy=fn() { is_doing(core, ["x.remove"], on()) })').length === 0, "rule 18: a busy= of its write passes");
    assert(menu(item, 'sf::link_row_node(v, label, go, going=fn() { is_doing(core, ["x.remove"], on()) })').length === 0, "rule 18: the going= of a row leading to its write passes");
    assert(menu(item, 'sf::link_row_node(v, label, go, going=fn() { is_doing(core, ["x.other"], on()) })').length === 1, "rule 18: the going= of a row leading to another write fails");
    assert(menu(item, 'let calls : Array[String] = ["x.remove"]\nlet busy = fn() { core_doing(src, calls, on) }\nsf::spinner_node(a) |> ignore\nk.show(busy, fn(s) { sf::spinner_node(s) })').length === 0, "rule 18: its write shown through lets naming it passes");
    assert(menu(item, 'doing_mark_node(row, fn() { is_doing(core, ["x.other"], on()) }, failed)').length === 1, "rule 18: a doing mark of another write fails");
    assert(menu(item, '// doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 1, "rule 18: a doing mark in a comment alone fails");
    assert(menu('let remove = fn() {\n  sf::confirm(t, b, d, fn() { act(core, "w", "x.remove", obj) })\n}\nsf::menu([Some(sf::menu_item_of(sf::t("a.remove"), remove))])').length === 1, "rule 18: its write in a let it hands on, asked first, fails");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.open"), further=true, fn() { act(core, "w", "x.remove", obj) }))])').length === 0, "rule 18: one opening what acts passes");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.go"), fn() { toast_later(t); act(core, "w", "x.remove", obj) }))])').length === 0, "rule 18: one saying at once passes");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.go"), fn() { act(core, "w", "x.put", obj) }))])').length === 0, "rule 18: a write shown at once (not server) passes");
    assert(menu(item, "", { "sfpages/src/a.pion#x.remove": "owed" }, 1).length === 0, "rule 18: one in R18_MENU_OWED passes");
    assert(menu(item, 'doing_mark_node(row, fn() { is_doing(core, ["x.remove"], on()) }, failed)', { "sfpages/src/a.pion#x.remove": "owed" }, 1).length === 1, "rule 18: an R18_MENU_OWED entry shown now fails");
    assert(menu(item, "", { "sfpages/src/a.pion#x.remove": "owed" }, 2).length === 1, "rule 18: R18_MENU_OWED_MOST above its entries fails");
    // (1) bracket matching on codeOnly: parens/braces inside string literals never truncate menu_item_of or doing_mark_node
    assert(menu('sf::menu([Some(sf::menu_item_of("Remove (now) }", fn() { act(core, "w", "x.remove", obj) }))])').length === 1, "rule 18: parens/braces in menu label string do not truncate call");
    assert(menu('sf::menu([Some(sf::menu_item_of("Remove (now)", fn() { act(core, "w", "x.remove", obj) }))])', 'doing_mark_node(row, "label ) }", fn() { is_doing(core, ["x.remove"], on()) }, failed)').length === 0, "rule 18: parens/braces in doing_mark_node string do not truncate match");
    // (2) further= explicit top-level named arg parsing: `further = false` must NOT skip; nested `further=true` must NOT skip
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), further = false, fn() { act(core, "w", "x.remove", obj) }))])').length === 1, "rule 18: further = false with spaces is not skipped");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), further=false, fn() { act(core, "w", "x.remove", obj) }))])').length === 1, "rule 18: further=false is not skipped");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), fn() { helper(further=true); act(core, "w", "x.remove", obj) }))])').length === 1, "rule 18: nested further=true inside action does not skip");
    assert(menu('sf::menu([Some(sf::menu_item_of(sf::t("a.open"), further = true, fn() { act(core, "w", "x.remove", obj) }))])').length === 0, "rule 18: further = true with spaces passes");
    // (3) global lets: only top-level (depth 0) lets are visible across files; function-local `let busy` never leaks
    assert(menu(item + '\nfn other(busy : () -> Bool) {\n  k.show(busy, fn(s) { sf::spinner_node(s) })\n}', 'fn unrelated() {\n  let busy = fn() { is_doing(core, ["x.remove"], on()) }\n  ignore(busy)\n}').length === 1, "rule 18: function-local let busy in another file does not leak to global");
    assert(menu(item, 'let REMOVE_OPS : Array[String] = ["x.remove"]\nfn show() {\n  doing_mark_node(row, fn() { is_doing(core, REMOVE_OPS, on()) }, failed)\n}').length === 0, "rule 18: top-level let in same package is visible to doing_mark_node");
    // (4) same-file local lets: scoped to enclosing fn/block, never concatenated across sibling functions
    assert(menu('fn first() {\n  let remove = fn() { act(core, "w", "x.remove", obj) }\n  remove()\n}\nfn second() {\n  let remove = fn() { noop() }\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), remove))])\n}').length === 0, "rule 18: sibling fn local let remove does not pollute menu item");
    assert(menu('fn same() {\n  let remove = fn() { act(core, "w", "x.remove", obj) }\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), remove))])\n}').length === 1, "rule 18: same-fn local let remove is caught");
    // (5) helper fn tracking (1-2 hops, same file, same package, and cross-package pub fn)
    assert(menu('fn do_remove() {\n  act(core, "w", "x.remove", obj)\n}\nfn ui() {\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), fn() { do_remove() }))])\n}').length === 1, "rule 18: 1-hop same-file helper fn write is caught");
    assert(menu('fn inner() {\n  act(core, "w", "x.remove", obj)\n}\nfn outer() {\n  inner()\n}\nfn ui() {\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), fn() { outer() }))])\n}').length === 1, "rule 18: 2-hop same-file helper fn write is caught");
    assert(menu('fn ui() {\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), fn() { shared_remove() }))])\n}', 'fn shared_remove() {\n  act(core, "w", "x.remove", obj)\n}').length === 1, "rule 18: cross-file same-package helper fn write is caught");
    const xpkg = (a, b) => checkMenuItemsShowWrites(["sfpages/src/a.pion", "settings/src/b.pion"], (rel) => (rel.endsWith("a.pion") ? a : b), cls, {}, 0);
    assert(xpkg('fn ui() {\n  sf::menu([Some(sf::menu_item_of(sf::t("a.remove"), fn() { settings::do_remove() }))])\n}', 'pub fn do_remove() {\n  act(core, "w", "x.remove", obj)\n}').length === 1, "rule 18: cross-package pub fn helper write is caught");
    assert(xpkg('fn ui() {\n  sf::menu([Some(sf::menu_item_of(sf::t("a.open"), fn() { settings::open_form() }))])\n}', 'pub fn open_form() {\n  sf::panel_nodes("t", fn(v, _) { act(core, "w", "x.remove", obj) })\n}').length === 0, "rule 18: helper fn opening interactive panel passes");
    // (6) `.show`/`.pick` condition-only extraction: action inside closure does not mark write as shown
    assert(menu(item, 'fn row() {\n  k.show(open, fn(s) {\n    sf::spinner_node(s)\n    sf::button_node(s, lbl, fn() { act(core, "w", "x.remove", obj) })\n  })\n}').length === 1, "rule 18: server write inside .show closure body does not count as showing it");
    assert(menu(item, 'fn row() {\n  let busy = fn() { is_doing(core, ["x.remove"], on()) }\n  k.pick(busy, fn(s, on) {\n    if on { sf::spinner_node(s) }\n  })\n}').length === 0, "rule 18: .pick condition naming server write passes");
    assert(menu(item, 'fn row() {\n  v.show(fn() { is_doing(core, ["x.remove"], on) }, fn(s) {\n    sf::spinner_node(s)\n  })\n}').length === 0, "rule 18: .show with inline fn() condition closure naming server write passes");
    // (7) parameter shadowing: fn/closure parameter `busy` shadows top-level `let busy`
    assert(menu(item, 'let busy = fn() { is_doing(core, ["x.remove"], on()) }\nfn row(busy : () -> Bool) {\n  k.show(busy, fn(s) { sf::spinner_node(s) })\n}').length === 1, "rule 18: fn parameter shadows top-level let busy");
    assert(menu(item, 'let busy = fn() { is_doing(core, ["x.remove"], on()) }\nfn row() {\n  let _ = fn(busy : () -> Bool) {\n    k.show(busy, fn(s) { sf::spinner_node(s) })\n  }\n}').length === 1, "rule 18: closure parameter shadows top-level let busy");
    assert(menu(item, 'let busy = fn() { is_doing(core, ["x.remove"], on()) }\nfn row(other : () -> Bool) {\n  k.show(busy, fn(s) { sf::spinner_node(s) })\n}').length === 0, "rule 18: unrelated parameter does not shadow top-level let busy");
    // (8) `busy=` stops at `,` / `)` so following action argument is not pulled into `busy=`
    assert(menu(item, 'sf::button_node(v, lbl, busy=saving, fn() { act(core, "w", "x.remove", obj) })').length === 1, "rule 18: busy= stops at comma before action closure");
    assert(menu(item, 'let saving = fn() { is_doing(core, ["x.remove"], on()) }\nsf::button_node(v, lbl, busy=saving, fn() { noop() })').length === 0, "rule 18: busy= identifier naming server write passes");
    // (9) whitespace before `(` in `sf::menu_item_of (`
    assert(menu('sf::menu([Some(sf::menu_item_of (sf::t("a.remove"), fn() { act(core, "w", "x.remove", obj) }))])').length === 1, "rule 18: space before paren in sf::menu_item_of is caught");
  }
  const kinds = '  RuntimeKind: words(["a","b"], { doc: "x", open: true }),';
  assert(checkRuntimes(kinds, 'let PP_RUNTIMES : Array[String] = ["a", "b"]').length === 0, "rule 8: the same runtimes pass");
  assert(checkRuntimes(kinds, 'let PP_RUNTIMES : Array[String] = ["b", "a"]').length === 1, "rule 8: another order fails");
  {
    const files = ["packages/sync/src/doing.pion", "packages/sync/src/cc_call_doing.pion", "packages/sync/src/cc_x.pion"];
    const src = {
      "packages/sync/src/doing.pion": "fn f() { self.doing.start(a) }",
      "packages/sync/src/cc_call_doing.pion": "fn g() { self.doing.fail(e, w) }",
      "packages/sync/src/cc_x.pion": '// doing.start( in a comment\nfn h() { let s = "doing.fail(" }\nfn k() { self.doing.end(e) }',
    };
    assert(checkDoingRows(files, (r) => src[r]).length === 0, "rule 9: the tracker, the policy's own, a comment, a string and an end pass");
    src["packages/sync/src/cc_x.pion"] = "fn h() {\n  let e = self.doing.start(n, p, t)\n  core.doing.fail (e, w)\n}";
    assert(checkDoingRows(files, (r) => src[r]).length === 2, "rule 9: a row begun or failed elsewhere fails");
  }
  {
    const classes = { put: ["a.put"], overlay: ["workspace.rename", "c.pin"], carried: [], outbox: ["c.send"], server: { why: ["s.go", "s.read"] }, read: ["r.get"] };
    const pion = (written, asked) => `fn call_doing_written(name : String) -> Option[CallDoingPolicy] {\n  match name {\n${written}\n    _ => None\n  }\n}\n\nfn call_doing_asked(name : String, params : base_codec::Json) -> Bool {\n  match name {\n${asked}\n    _ => false\n  }\n}\n`;
    const good = pion(
      '    "c.pin" |\n    "s.go" => Some(CallDoingPolicy::TrackInFlight)\n    "a.put" | "workspace.rename" => Some(CallDoingPolicy::OptimisticFailOnly)\n    "c.send" | "s.read" => Some(CallDoingPolicy::Silent)',
      '    "r.get" | "x.y" => true',
    );
    for (const op of ["project.updateInfo", "project.merge", "project.rename", "tag.rename", "tag.delete"]) {
      const projects = { ...classes, overlay: [...classes.overlay, op] };
      assert(checkCallDoing(projects, good.replace('"c.pin"', JSON.stringify(op) + ' | "c.pin"')).length === 1, "rule 10: tracking a project or tag overlay in flight fails");
      assert(checkCallDoing(projects, good.replace('"a.put"', JSON.stringify(op) + ' | "a.put"')).length === 0, "rule 10: a project or tag overlay shows only failures");
    }
    assert(checkCallDoing(classes, good).length === 0, "rule 10: every write decided once passes");
    assert(checkCallDoing({ ...classes, outbox: ["c.send", "c.new"] }, good).length === 1, "rule 10: a write left undecided fails");
    assert(checkCallDoing(classes, good.replace('"s.go" =>', '"s.go" | "z.z" =>')).length === 1, "rule 10: a name no write fails");
    assert(checkCallDoing(classes, good.replace('"c.pin" |\n    "s.go"', '"c.pin" | "a.put" |\n    "s.go"')).length === 2, "rule 10: a put tracked and named twice fails");
    assert(checkCallDoing(classes, good.replace('"c.send" | "s.read"', '"c.send" | "s.read" | "c.pin"').replace('"c.pin" |\n    "s.go"', '"s.go"')).length === 0, "rule 10: a write said silent passes");
    assert(checkCallDoing(classes, good.replace('"r.get" | "x.y"', '"r.get" | "s.go"')).length === 1, "rule 10: a write named among the asked fails");
    assert(checkCallDoing(classes, good.replace("Some(CallDoingPolicy::Silent)", "Some(CallDoingPolicy::Quiet)")).length === 4, "rule 10: no such policy fails, and leaves its writes undecided");
    assert(checkCallDoing(classes, "fn other() {}").length === 1, "rule 10: no table fails");
    const waited = (src, least = 0, other = "") => checkDoingWaited(["sfpages/src/a.pion", "sfpages/src/b.pion"], (rel) => (rel.endsWith("a.pion") ? src : other), good, least);
    for (const n of ["s.go", "a.put", "r.get"]) assert(waited(`fn a() { settings::is_doing(core, ["${n}"], on()) }`, 1).length === 0, "rule 26: a call tracked, one shown at once and one asked pass");
    for (const n of ["c.send", "z.z"]) {
      for (const reads of [`settings::is_doing(core, ["s.go", "${n}"], on())`, `failed_of(core, ["${n}"], [])`, `refused_of(core, ["${n}"], [])`, `sfbase::core_doing(src, [if yes { "s.go" } else { "${n}" }], on)`, `core_failed(src, ["${n}"], on)`, `debug_doing(s, ["${n}"])`, `core.asker(by, "${n}", fn() { on })`]) {
        assert(waited(`fn a() {\n  ${reads}\n}`).length === 1, `rule 26: ${n} waited for by ${reads} fails`);
      }
      assert(waited(`fn a() {\n  let calls = ["${n}"]\n  let busy = fn() { is_doing(core, calls, on) }\n}`).length === 1, "rule 26: a list its let names fails");
      assert(waited("fn a() { core_failed(src, row_calls, on) }", 0, `let row_calls : Array[String] = ["${n}"]\n`).length === 1, "rule 26: a list the package's let names fails");
      assert(waited(`fn a() {\n  // is_doing(core, ["${n}"], on)\n  let s = "is_doing(core, [x], on)"\n  act(core, "w", "${n}", obj)\n}`).length === 0, "rule 26: a comment, a string and the ask itself wait for nothing");
      assert(waited(`fn a(call : String) { is_doing(core, [call], [("id", "${n}")]) }\n`).length === 0, "rule 26: a helper's parameter, and what a call is on, name no call");
    }
    assert(waited('pub fn is_doing(core : Core, calls : Array[String]) -> Bool { core.any(["c.send"]) }').length === 0, "rule 26: the reader itself waits for nothing");
    assert(waited('fn a() { is_doing(core, ["s.go"], on) }', 2).length === 1, "rule 26: fewer names than known of fails");
  }
  assert(checkRuntimes(kinds, 'let PP_RUNTIMES : Array[String] = ["a"]').length === 1, "rule 8: one left out fails");
  assert(checkRuntimes(kinds, 'let X = 1').length === 1, "rule 8: no list fails");
  assert(checkRuntimes("export const X = 1;", 'let PP_RUNTIMES : Array[String] = ["a"]').length === 1, "rule 8: no RuntimeKind fails");
  const LT = ["entry", "transcript", "md_kept"];
  assert(countedSkips('  "INSERT OR IGNORE INTO entry(station,thread,n,json) VALUES (?,?,?,?)"', LT).join() === "1", "rule 11: an ignored insert into entry found");
  assert(countedSkips('x\n"insert or ignore into transcript (station, session, i, json)"', LT).join() === "2", "rule 11: any case found");
  assert(countedSkips('"INSERT INTO entry (station, n) VALUES (?, ?)\n ON CONFLICT (station, n) DO NOTHING"', LT).length === 1, "rule 11: DO NOTHING over lines found");
  assert(countedSkips('"INSERT INTO md_kept (station, key) VALUES (?, ?) ON CONFLICT (station, key) DO NOTHING"', LT).length === 1, "rule 11: md_kept DO NOTHING found");
  assert(countedSkips('"INSERT OR IGNORE INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, ?, ?, ?, ?)"', LT).length === 1, "rule 11: md_kept INSERT OR IGNORE found");
  assert(countedSkips('"INSERT INTO entry (station, thread, n, json) SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM entry WHERE station = ?1)"', LT).length === 0, "rule 11: WHERE NOT EXISTS passes");
  assert(countedSkips('"INSERT OR IGNORE INTO entry_seen (a) VALUES (?)"; "INSERT OR IGNORE INTO thread (a) VALUES (?)"', LT).length === 0, "rule 11: other tables pass");
  assert(countedSkips('"INSERT OR IGNORE INTO thread (a) VALUES (?)"', [...LT, "thread"]).length === 1, "rule 11: a table counted later is held as soon as the list names it");
  assert(countedSkips('"INSERT INTO entry (a) VALUES (?) ON CONFLICT (a) DO UPDATE SET b = 1"', LT).length === 0, "rule 11: DO UPDATE passes");
  assert(countedSkips('  // INSERT OR IGNORE INTO entry was what it did', LT).length === 0, "rule 11: a comment passes");
  assert(countedSkips('copy("INSERT OR IGNORE INTO " + t + "(a) VALUES (?)")', LT).join() === "1", "rule 11: a table named by a value found");
  assert(countedSkips('const q = `INSERT OR IGNORE INTO ${t} (a) VALUES (?)`;', LT).join() === "1", "rule 11: an interpolated table found");
  assert(countedSkips('copy("INSERT OR IGNORE INTO " + t + "(a) VALUES (?)") // uncounted: none of them is counted', LT).length === 0, "rule 11: a reason on its line passes");
  assert(countedSkips('// uncounted: none of them is counted\ncopy("INSERT OR IGNORE INTO " + t + "(a)")', LT).length === 0, "rule 11: a reason on the line before passes");
  assert(countedSkips("copy('INSERT OR IGNORE INTO ' + t + '(a)')", LT).join() === "1", "rule 11: a table named by a value in single quotes found");
  assert(countedSkips("copy(`INSERT OR IGNORE INTO ` + t + `(a)`)", LT).join() === "1", "rule 11: a table named by a value in backquotes found");
  assert(countedSkips('copy(a) // was INSERT OR IGNORE INTO entry', LT).length === 0, "rule 11: a comment ending a line passes");
  assert(countedTablesOf('pub fn log_cursor_tables() -> Array[(String, String, String)] {\n  // note: x\n  [("entry", "thread", "n")]\n}').join() === "entry", "rule 11: a comment in store's list not read");
  assert(countedTablesOf('pub fn log_cursor_tables() -> Array[(String, String, String)] {\n  [("entry", "thread", "n"), ("transcript", "session", "i"), ("md_kept", "of", "key")]\n}').join() === "entry,transcript,md_kept", "rule 11: store's list read");
  assert(checkCountedWrites([], () => "", ["entry"], ["entry", "transcript"]).length === 1, "rule 11: lists that differ fail");
  assert(checkCountedWrites([], () => "", ["transcript", "entry"], ["entry", "transcript"]).length === 0, "rule 11: the same tables in another order pass");
  assert(checkCountedWrites([], () => "", ["entry", "entry"], ["entry"]).length === 1, "rule 11: a table counted twice fails");
  assert(checkCountedWrites([], () => "", null, ["entry"]).length === 1, "rule 11: no list fails");
  assert(checkCountedWrites([], () => "", ["entry"], null).length === 1, "rule 11: no log_tables fails");
  const storeSrc = ['fn log_tables() -> Array[(String, String)] {\n  // ("x", "k")\n  [("entry", "thread"), ("transcript", "session")]\n}', '"CREATE TRIGGER log_bytes_md_kept_was BEFORE INSERT ON md_kept\\n BEGIN"', '"CREATE TRIGGER log_bytes_a_put AFTER INSERT ON a"'];
  assert(triggeredTablesOf(storeSrc).sort().join() === "entry,md_kept,transcript", "rule 11: the tables with a counting BEFORE INSERT trigger read: " + triggeredTablesOf(storeSrc).join());
  assert(triggeredTablesOf(storeSrc.slice(1)) === null, "rule 11: no log_tables read as none");
  assert(uncachedPersonCrypto("let c = native_person_crypto()").length === 1, "rule 12: an uncached person crypto found");
  assert(uncachedPersonCrypto("pub fn native_person_crypto() -> lock::Crypto {").length === 0, "rule 12: its definition passes");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=Some(v))").length === 0, "rule 12: a cached one passes");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto()").length === 1, "rule 12: an uncached vault one found");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=None)").length === 1, "rule 12: cache=None rejected");
  assert(uncachedPersonCrypto("vault_core::person_lock_crypto(cache=Option::None)").length === 1, "rule 12: cache=Option::None rejected");
  assert(uncachedPersonCrypto("// native_person_crypto()\nlet s = \"views_person_crypto()\"").length === 0, "rule 12: comments and strings pass");
  assert(checkPersonCrypto(["packages/core_gate/src/a.pion", "packages/sync/src/b.pion"], (r) => r.includes("core_gate") ? "native_person_crypto()" : "f(self.verified_person_crypto())").length === 0, "rule 12: the test driver and the cache pass");
  assert(checkPersonCrypto(["packages/views/src/lock_view_crypto.pion"], () => "pub fn views_person_crypto() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}").length === 0, "rule 12: a home's definition passes");
  assert(checkPersonCrypto(["packages/views/src/lock_view_crypto.pion"], () => "pub fn views_person_crypto() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}\npub fn other() -> lock::Crypto {\n  vault_core::person_lock_crypto()\n}").length === 1, "rule 12: another function in the home file calling person_lock_crypto() fails");
  assert(checkPersonCrypto(["packages/vault/src/sig.pion"], () => "pub fn person_lock_crypto(cache : Option[VerifiedCache] = None) -> lock::Crypto {\n  lock::Crypto::{}\n}").length === 0, "rule 12: person_lock_crypto definition in vault passes");
  assert(checkPersonCrypto(["packages/vault/src/other.pion"], () => "pub fn bad() -> lock::Crypto {\n  person_lock_crypto()\n}").length === 1, "rule 12: vault package is not exempt from calling person_lock_crypto()");
  assert(checkPersonCrypto(["packages/views/src/lock_view.pion"], () => "keep(x, views_person_crypto())").length === 1, "rule 12: a view calling it fails");
  // Rule 12: what checks a lock's signatures is never handed the workspace crypto made without the core's cache.
  {
    const v = (body) => uncachedLockVerify(`fn ClientCore::f(self : ClientCore, es : Array[form::Json], now : Double) -> Unit {\n${body}\n}\n`).length;
    assert(v("  let _ = lock::fold(es, None, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::fold found");
    assert(v("  let _ = lock::fold(es, None, views_lock_crypto())") === 1, "rule 12: views_lock_crypto() handed to lock::fold found");
    assert(v("  let _ = lock::fold(es, None, vault_core::lock_crypto())") === 1, "rule 12: an uncached vault_core::lock_crypto() handed to lock::fold found");
    assert(v("  let _ = lock::fold(es, None, vault_core::lock_crypto(cache=None))") === 1, "rule 12: lock_crypto(cache=None) handed to lock::fold found");
    assert(v("  let _ = verify_workspace_lock(es, root, votes=lock::Votes::Roles, now=None, c=native_lock_crypto())") === 1, "rule 12: c=native_lock_crypto() handed to verify_workspace_lock found");
    assert(v("  let _ = verify_workspace_lock(es, root, lock::Votes::Roles, None, vault_core::lock_crypto(cache=Option::None))") === 1, "rule 12: an uncached crypto by position to verify_workspace_lock found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::fold(es, None, c)") === 1, "rule 12: a local let of the uncached crypto handed to lock::fold found");
    assert(v("  let mut c : lock::Crypto = views_lock_crypto()\n  let _ = lock::state4_moved(ws, m, chains, bodies, now, c)") === 1, "rule 12: a typed local let handed to lock::state4_moved found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::entry_hash(e, c)\n  let _ = lock_entry_hash(e, c)\n  let _ = lock::body_hash(b, native_lock_crypto())") === 0, "rule 12: the uncached crypto may hash");
    assert(v("  let _ = lock::fold(es, None, vault_core::lock_crypto(cache=Some(v)))\n  let _ = lock::fold(es, None, self.verified_lock_crypto())") === 0, "rule 12: a cached crypto and the core's verified one pass");
    assert(v("  let c = self.verified_lock_crypto()\n  let _ = lock::fold(es, None, c)\n  let _ = verify_workspace_lock(es, root, c=c)") === 0, "rule 12: a local of the core's verified crypto passes");
    assert(v("  if x {\n    let c = native_lock_crypto()\n    let _ = lock::entry_hash(e, c)\n  }\n  let _ = lock::fold(es, None, c)") === 0, "rule 12: a let in a block that ended is not the name read after it");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::entry_hash(e, c)\n  let c = self.verified_lock_crypto()\n  let _ = lock::fold(es, None, c)") === 0, "rule 12: a let shadowed by a cached one passes");
    assert(v("  let c = native_lock_crypto()\n  let g = fn(c : lock::Crypto) { lock::fold(es, None, c) }") === 0, "rule 12: a closure's own parameter of that name passes");
    assert(uncachedLockVerify("fn a() -> Unit {\n  let c = native_lock_crypto()\n  let _ = lock::entry_hash(e, c)\n}\nfn b(c : lock::Crypto) -> Unit {\n  let _ = lock::fold(es, None, c)\n}\n").length === 0, "rule 12: another function's let is not its parameter");
    assert(v("  // lock::fold(es, None, native_lock_crypto())\n  let s = \"lock::fold(es, None, native_lock_crypto())\"") === 0, "rule 12: comments and strings pass");
    assert(v("  let _ = lock::fold_person(es, sub, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::fold_person found");
    assert(v("  let _ = lock::fold_person(es, sub, self.verified_lock_crypto())") === 1, "rule 12: the workspace's cached crypto handed to lock::fold_person found");
    assert(v("  let pc = vault_core::lock_crypto(cache=Some(v))\n  let _ = lock::fold_person(es, sub, pc)") === 1, "rule 12: a cached workspace crypto let and handed to lock::fold_person found");
    assert(v("  let _ = lock::fold_person(es, sub, self.verified_person_crypto())") === 0, "rule 12: a person's verified crypto handed to lock::fold_person passes");
    assert(v("  let _ = verified_workspace_chain(ws, es, now)") === 1, "rule 12: verified_workspace_chain leaving out c= found");
    assert(v("  let _ = verified_workspace_chain(ws, es, now, c=self.verified_lock_crypto())") === 0, "rule 12: verified_workspace_chain with c= passes");
    assert(v("  let _ = verified_workspace_chain(ws, es, now, self.verified_lock_crypto())") === 0, "rule 12: verified_workspace_chain with its crypto by position passes");
    assert(v("  let _ = verify_workspace_lock(es, root, votes=lock::Votes::Roles, now=None)") === 1, "rule 12: verify_workspace_lock leaving out c= found");
    assert(v("  let _ = own_standings_of(es, sub, at)") === 1, "rule 12: own_standings_of leaving out c= found");
    assert(v("  let _ = statement_listed(ws, root, all, bodies, c, moved)") === 1, "rule 12: statement_listed leaving out lc= found");
    assert(v("  let _ = statement_listed(ws, root, all, bodies, c, moved, lc=self.verified_lock_crypto())") === 0, "rule 12: statement_listed with lc= passes");
    assert(v("  let _ = statement_plan(ws, root, chains, bodies, own, meant, now, moved, root_out, self.verified_person_crypto())") === 1, "rule 12: statement_plan leaving out lc= found");
    assert(v("  let _ = statement_plan(ws, root, chains, bodies, own, meant, now, moved, root_out, self.verified_person_crypto(), lc=self.verified_lock_crypto())") === 0, "rule 12: statement_plan with lc= passes");
    assert(v("  let _ = adopt_valid_entries(ws, kept, incoming, root, now)") === 1, "rule 12: adopt_valid_entries leaving out vc= found");
    assert(v("  let _ = adopt_valid_entries(ws, kept, incoming, root, now, vc=self.verified_lock_crypto())") === 0, "rule 12: adopt_valid_entries with vc= passes");
    assert(v("  let _ = hand_over_may(es, root, sub, now)") === 1, "rule 12: hand_over_may leaving out c= found");
    assert(v("  let _ = hand_over_may(es, root, sub, now, c=self.verified_lock_crypto())") === 0, "rule 12: hand_over_may with c= passes");
    assert(uncachedLockVerify("let c = native_lock_crypto()\nfn ClientCore::foo(self : ClientCore, c : lock::Crypto) -> Unit {\n  let _ = lock::fold(es, None, c)\n}\n").length === 0, "rule 12: a method's own parameter shadows a top-level uncached let");
    assert(v("  let c =\n    native_lock_crypto()\n  let _ = lock::fold(es, None, c)") === 1, "rule 12: a multiline local let of the uncached crypto handed to lock::fold found");
    assert(v("  let _ = lock::person_chain(es, sub, self.verified_lock_crypto())") === 1, "rule 12: workspace crypto handed to lock::person_chain found");
    assert(v("  let _ = lock::person_chain(es, sub, self.verified_person_crypto())") === 0, "rule 12: person crypto handed to lock::person_chain passes");
    assert(v("  let _ = lock::apply(st, e, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::apply found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::moved_return_ok(ws, old, cur, logs, bodies, now, c)") === 1, "rule 12: local native_lock_crypto() handed to lock::moved_return_ok found");
    assert(v("  let _ = lock::moved_return_ok(ws, old, cur, logs, bodies, now, self.verified_lock_crypto())") === 0, "rule 12: verified_lock_crypto() handed to lock::moved_return_ok passes");
    assert(v("  let _ = lock::admit_person(st, e, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::admit_person found");
    assert(v("  let _ = lock::admit_person(st, e, self.verified_lock_crypto())") === 1, "rule 12: workspace crypto handed to lock::admit_person found");
    assert(v("  let _ = lock::admit_person(st, e, self.verified_person_crypto())") === 0, "rule 12: person crypto handed to lock::admit_person passes");
    assert(v("  let _ = lock::admit(st, e, now, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::admit found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::admit(st, e, now, c)") === 1, "rule 12: local native_lock_crypto() handed to lock::admit found");
    assert(v("  let _ = lock::admit(st, e, now, self.verified_lock_crypto())") === 0, "rule 12: verified_lock_crypto() handed to lock::admit passes");
    assert(v("  let _ = lock::carried_of(es, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::carried_of found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::carried_of(es, c)") === 1, "rule 12: local native_lock_crypto() handed to lock::carried_of found");
    assert(v("  let _ = lock::carried_of(es, self.verified_lock_crypto())") === 0, "rule 12: verified_lock_crypto() handed to lock::carried_of passes");
    assert(v("  let _ = lock::moved_of(es, native_lock_crypto())") === 1, "rule 12: native_lock_crypto() handed to lock::moved_of found");
    assert(v("  let c = native_lock_crypto()\n  let _ = lock::moved_of(es, c)") === 1, "rule 12: local native_lock_crypto() handed to lock::moved_of found");
    assert(v("  let _ = lock::moved_of(es, self.verified_lock_crypto())") === 0, "rule 12: verified_lock_crypto() handed to lock::moved_of passes");
    assert(v("  let _ = lock::moved_of(es, self.verified_person_crypto())") === 0, "rule 12: verified_person_crypto() handed to lock::moved_of passes");
    assert(v("  let _ = lock::ws_tag(ws, g, native_lock_crypto())\n  let _ = lock::tie_of(p, k, native_lock_crypto())\n  let _ = lock::body_refusal(ws, b, cs, native_lock_crypto())") === 0, "rule 12: pure hash helpers ws_tag/tie_of/body_refusal with native_lock_crypto() pass");
    assert(uncachedLockVerify("fn ClientCore::verified_workspace_chain(\n  self : ClientCore,\n  ws : String,\n) -> Option[String] {\n  None\n}\n").length === 0, "rule 12: a method's definition passes");
    assert(uncachedLockVerify("fn verified_workspace_chain(\n  ws : String,\n  entries : Array[form::Json],\n  now : Double,\n  c : lock::Crypto = native_lock_crypto(),\n) -> Option[String] {\n  None\n}\n").length === 0, "rule 12: a defaulted function's definition passes");
    assert(checkWorkspaceLockCrypto(["packages/core_gate/src/a.pion", "packages/sync/src/b.pion"], (r) => r.includes("core_gate") ? "fn t() -> Unit {\n  let _ = lock::fold(es, None, native_lock_crypto())\n}\n" : "fn t() -> Unit {\n  let _ = lock::fold(es, None, self.verified_lock_crypto())\n}\n").length === 0, "rule 12: the test driver and the cache pass");
    assert(checkWorkspaceLockCrypto(["packages/sync/src/b.pion"], () => "fn t() -> Unit {\n  let _ = verified_workspace_chain(ws, es, now)\n}\n").length === 1, "rule 12: a production call leaving its crypto out fails");
  }
  // Rule 13: a guarded upsert of a station's table counts as its write; one of another table never does.
  {
    const src = {
      "packages/store/src/g.pion": 'let A : String = sql_guarded_upsert("station", ["address", "kind"], ["json"])\nlet B : (String, String) = sql_guarded_upsert_parts("station_part", ["address"], ["json"])\n',
      "packages/store/src/h.pion": 'let P : String = sql_guarded_upsert("station_profile", ["address", "ord"], ["json"])\n// sql_guarded_upsert("station", [], [])\npub fn sql_guarded_upsert(table : String) -> String {\n  table\n}\n',
    };
    const r = (rel) => src[rel];
    assert(checkStationRowWriters(["packages/store/src/g.pion"], r, { "packages/store/src/g.pion": 2 }).length === 0, "rule 13: sql_guarded_upsert(\"station\") and sql_guarded_upsert_parts(\"station_part\") counted");
    assert(checkStationRowWriters(["packages/store/src/g.pion"], r, {}).length === 1, "rule 13: a guarded upsert of station not listed fails");
    assert(checkStationRowWriters(["packages/store/src/h.pion"], r, {}).length === 0, "rule 13: station_profile, a comment and the definition are no station write");
  }
  // Rule 13: a write of a station's overview no entry says fails, as does an entry no longer true.
  {
    const src = {
      "packages/sync/src/a.pion": 'fn f() {\n  db.run("INSERT OR REPLACE INTO station_fit(address) VALUES (?)")\n}\n',
      "packages/sync/src/b.pion": 'fn g() {\n  // sql_station_overview_upsert()\n  store::upsert_station_doc(db, st, "usage", "{}")\n  store::upsert_station_doc(db, st, "memory\\nfoo", "{}")\n}\n',
      "packages/sync/src/c.pion": "fn h(kindVar : String) {\n  store::upsert_station_doc(db, st, kindVar, \"{}\")\n}\n",
      "packages/sync/src/d.pion": "fn k() {\n  db.run_soon(store::sql_station_doc_put(), [])\n}\n",
      "packages/store/src/x.pion": "fn m(kindVar : String) {\n  upsert_station_doc(db, st, kindVar, \"{}\")\n}\n",
      "packages/sync/src/e.pion": "fn q(kindVar : String) {\n  store::upsert_station_doc_in_burst(b, st, kindVar, \"{}\")\n}\n",
    };
    const r = (rel) => src[rel];
    assert(checkStationRowWriters(["packages/sync/src/a.pion", "packages/sync/src/b.pion"], r, { "packages/sync/src/a.pion": 1 }).length === 0, "rule 13: a listed write passes, comments and explicit non-overview kinds do not count");
    assert(checkStationRowWriters(["packages/sync/src/a.pion"], r, {}).length === 1, "rule 13: a write not listed fails");
    assert(checkStationRowWriters(["packages/sync/src/a.pion", "packages/sync/src/b.pion"], r, { "packages/sync/src/a.pion": 1, "packages/sync/src/b.pion": 1 }).length === 1, "rule 13: an entry no longer true fails");
    assert(checkStationRowWriters(["packages/sync/src/c.pion"], r, {}).length === 1, "rule 13: upsert_station_doc with variable kindVar fails unless listed");
    assert(checkStationRowWriters(["packages/sync/src/d.pion"], r, {}).length === 1, "rule 13: run_soon(store::sql_station_doc_put(), ...) fails unless listed");
    assert(checkStationRowWriters(["packages/store/src/x.pion"], r, {}).length === 1, "rule 13: store upsert_station_doc with variable kindVar fails unless listed");
    assert(checkStationRowWriters(["packages/sync/src/e.pion"], r, {}).length === 1, "rule 13: upsert_station_doc_in_burst with variable kindVar fails unless listed");
  }
  // Rule 14: the topics addressed to a session are SESSION_TOPICS exactly.
  {
    const spec = (topics) => `fn topic_spec_fields(name : String) -> Array[(String, Bool)] {\n  if name == "chats" {\n    return [("station", true)]\n  }\n  if ${topics.map((t) => `name == "${t}"`).join(" || ")} {\n    return [("station", true), ("session", true)]\n  }\n  []\n}\n`;
    assert(checkSessionTopics(spec(SESSION_TOPICS)).length === 0, "rule 14: the session topics as listed pass");
    assert(checkSessionTopics(spec([...SESSION_TOPICS].reverse())).length === 0, "rule 14: in any order");
    assert(checkSessionTopics(spec([...SESSION_TOPICS, "chatMore"])).length === 1, "rule 14: a session topic added fails");
    assert(checkSessionTopics(spec(SESSION_TOPICS.slice(1))).length === 1, "rule 14: a session topic taken away fails");
    assert(checkSessionTopics("fn other() {}\n").length === 1, "rule 14: topic_spec_fields not found fails");
  }
  // Rule 15: a route or parameter no station serves fails wherever written, a comment too.
  {
    const src = {
      "a.pion": 'let p = "/threads/" + id + "/entries"\n',
      "b.c": 'const char *p = "/messages/42/edit";\n',
      "c.h": "// POST /cards/7/answer\n",
      "d.pion": 'let q = "/events?after=" + n\n',
      "e.pion": 'let q = "/events?since=" + n\n',
    };
    const r = (rel) => src[rel];
    assert(checkNeverServed(["a.pion", "e.pion"], r).length === 0, "rule 15: routes stations serve pass");
    assert(checkNeverServed(["b.c"], r).length === 1, "rule 15: a message's edit route fails");
    assert(checkNeverServed(["c.h"], r).length === 1, "rule 15: a card's answer route fails, in a comment too");
    assert(checkNeverServed(["d.pion"], r).length === 1, "rule 15: /events?after= fails");
    assert(checkNeverServed(Object.keys(src), r).length === 3, "rule 15: each finding told");
  }
  // Rule 16: only titles_view.pion names what an unnamed chat is called.
  {
    const src = {
      [TITLES_SRC]: 'pub fn chat_untitled(lang : String) -> String {\n  i18n::tr(lang, "core-views.new_chat")\n}\n',
      "packages/i18n/src/catalog_gen_zh.pion": '"core-views.new_chat" => Some("新对话")\n',
      "packages/views/src/chat_view.pion": '// (a title nothing says: titles_view\'s "core-views.new_chat")\nlet t = chat_view_title(doc, None, None, lang)\n',
      "packages/views/src/chats_view.pion": 'let t = views::chat_row_title(raw, lang)\n',
      "packages/sync/src/cc_x.pion": 'let t = i18n::tr(lang, "core-views.new_chat")\n',
    };
    const r = (rel) => src[rel];
    assert(checkChatTitles([TITLES_SRC, "packages/i18n/src/catalog_gen_zh.pion", "packages/views/src/chats_view.pion"], r).length === 0, "rule 16: titles_view.pion, the catalogs and its callers pass");
    assert(checkChatTitles(["packages/sync/src/cc_x.pion"], r).length === 1, "rule 16: another source naming the new chat's key fails");
    assert(checkChatTitles(["packages/views/src/chat_view.pion"], r).length === 0, "rule 16: a comment naming it passes");
    assert(checkChatTitles(["packages/views/src/other.pion"], () => src["packages/i18n/src/catalog_gen_zh.pion"]).length === 1, "rule 16: what a catalog says fails anywhere but a catalog");
    const one = (text, rel = "packages/sync/src/cc_y.pion") => checkChatTitles([rel], () => text).length;
    assert(one('let u = "https://x.test/" + i18n::tr(lang, "core-views.new_chat")\n') === 1, "rule 16: a string holding // hides nothing after it");
    assert(one('let u = "a // b" // "core-views.new_chat"\n') === 0, "rule 16: a comment after a string holding // passes");
    assert(one('#| raw "core-views.new_chat"\n') === 1, "rule 16: a raw string line naming it fails");
    assert(one('let c = \'"\' + "core-views.new_chat"\n') === 1, "rule 16: a quote in a char literal opens no string");
    // (a row's raw `named`, read outside the sources that put it in words)
    const v = "packages/views/src/chat_list_x.pion";
    assert(one('let n = base_codec::json_get(row, "named")\n', v) === 1, "rule 16: views reading json_get(row, \"named\") fails");
    assert(one('let n = cj_at(j_of(row, "x"), "named")\n', "packages/present/src/p_x.pion") === 1, "rule 16: present reading cj_at(…, \"named\") fails, its first argument a call");
    assert(one('let n = shared_field(\n  row,\n  "named",\n)\n', v) === 1 && one('let n = shared_field(\n  row,\n  "named"\n)\n', v) === 1, "rule 16: over lines, with a trailing comma or none");
    assert(one('let n = json_get(named_of(row), "title")\nlet s = s == "named"\n', v) === 0, "rule 16: another field, or the word compared, passes");
    assert(one('// json_get(row, "named")\n', v) === 0, "rule 16: a comment passes");
    assert(one('let n = json_get(row, "named")\n', "packages/sync/src/cc_z.pion") === 0, "rule 16: sync is not held to views' reads");
    assert(one('let n = json_get(row, "named")\n', "packages/views/src/station_row_norm.pion") === 0 && one('let n = json_get(row, "named")\n', TITLES_SRC) === 0, "rule 16: the readers that word a row pass");
    assert(one('let n = cj_at(o, "named")\n', "packages/present/src/present_profile.pion") === 0, "rule 16: NAMED_OTHER passes");
    assert(one("let n = json_get(pick(row, ')'), \"named\")\n", v) === 1, "rule 16: a character literal's bracket leaves the depth as it is");
    assert(one("let n = json_get(pick(row, '('), \"title\")\nlet m = json_get(row, \"named\")\n", v) === 1, "rule 16: a character literal's bracket hides no read after it");
    assert(one('let n = json_get(row, ("named"))\n', v) === 1 && one('let n = json_get(row, (("named")))\n', v) === 1, "rule 16: its own parentheses taken off");
    assert(one('let n = base_codec::json_obj_get(fields, "named")\n', v) === 1, "rule 16: json_obj_get reads it too");
    assert(one('let doc = \n#|json_get(row, "named")\n', v) === 0, "rule 16: a raw string line holds no call");
    assert(one('let u = "#|" + json_get(row, "named")\n', v) === 1, "rule 16: #| in a string opens no raw line");
  }
  {
    const read = cachedReader(root);
    assert(checkOutlinePlans(read).length === 0, "rule 17: both outline reads are covered");
    const missingAuthor = (rel) => rel.endsWith("/schema.pion")
      ? read(rel).replace(", json_extract(json, '$.author'), json_extract(json, '$.fromBot')", ", json_extract(json, '$.fromBot')")
      : read(rel);
    const errors = checkOutlinePlans(missingAuthor);
    assert(errors.length === 2 && errors.every((e) => e.includes("must be covered")), "rule 17: removing author breaks both reads");
    assert(checkOutlinePlans(() => "").length === 1, "rule 17: missing SQL fails");
  }
  {
    const told = (...names) => `pub fn ClientCore::station_memory_told(self : ClientCore, st : String, name : String, data : Json) -> Unit {\n${names.map((n, i) => `  ${i ? "} else if" : "if"} name == "${n}" {\n    f()\n`).join("")}  }\n}\n`;
    const gate = (...names) => `fn is_memory_event(name : String) -> Bool {\n  ${names.map((n) => `name == "${n}"`).join(" ||\n  ")} ||\n  is_vault_event(name)\n}\n`;
    const made = { "chat-moved": "made" };
    assert(checkMemoryEvents(told("stars", "inboxState", "chat-moved"), gate("stars", "inboxState"), made).length === 0, "rule 19: every event taken let through, or made by the stream, passes");
    const missing = checkMemoryEvents(told("stars", "inboxState", "chat-moved"), gate("stars"), made);
    assert(missing.length === 1 && missing[0].includes('"inboxState"'), "rule 19: an event taken and not let through fails");
    assert(checkMemoryEvents(told("stars", "inboxState", "chat-moved"), gate("stars") + '// name == "inboxState"\n', made).length === 1, "rule 19: a comment lets nothing through");
    const spread = 'pub fn ClientCore::station_memory_told(self : ClientCore, st : String, name : String, data : Json) -> Unit {\n  if name == "stars" {\n    f()\n  } else if\n    // (moved: name == "presets")\n    name ==\n    "chat-moved" {\n    g()\n  }\n}\n';
    assert(checkMemoryEvents(spread, gate("stars"), made).length === 0, "rule 19: over lines, a comment's name taken as none");
    assert(checkMemoryEvents(told("stars").replace('name == "stars"', 'row.name == "bogus" || name == "stars"'), gate("stars"), {}).length === 0, "rule 19: another value's .name is not the event's");
    const reversed = told("stars").replace('name == "stars"', '"inboxState" == name');
    assert(checkMemoryEvents(reversed, gate("stars"), {}).some((e) => e.includes('"inboxState"')), "rule 19: \"x\" == name is compared too");
    assert(checkMemoryEvents(reversed, gate("inboxState"), {}).length === 0, "rule 19: \"x\" == name let through passes");
    assert(checkMemoryEvents(told("constructor"), gate("stars"), {}).length === 1, "rule 19: a name MEMORY_MADE inherits is not made");
    const dead = checkMemoryEvents(told("stars"), gate("stars"), made);
    assert(dead.length === 1 && dead[0].includes("MEMORY_MADE's \"chat-moved\""), "rule 19: a made event taken nowhere fails");
    assert(checkMemoryEvents("", gate("stars"), made).length === 1 && checkMemoryEvents(told("stars"), "", {}).length === 1, "rule 19: a function not found fails");
    const read = cachedReader(root);
    assert(checkMemoryEvents(read(MEMORY_TOLD.file), read(MEMORY_GATE.file)).length === 0, "rule 19: the sources as they stand pass");
    const without = read(MEMORY_GATE.file).replace(/(?<![.\w])name\s*==\s*"inboxState"\s*\|\|/, "");
    assert(without !== read(MEMORY_GATE.file), "rule 19: inboxState taken out of is_memory_event");
    assert(checkMemoryEvents(read(MEMORY_TOLD.file), without).some((e) => e.includes('"inboxState"')), "rule 19: inboxState left out of is_memory_event fails");
  }
  // Rule 20: INSERT OR REPLACE held to R20_REPLACE_MOST by file and table, read of the SQL a source joins.
  {
    const rel = "packages/store/src/x.pion";
    const one = (text, most = {}) => checkInsertOrReplace([rel], () => text, most);
    const tables = (text) => replaceWrites(text).map((w) => `${w.table}@${w.line}`).join(",");
    assert(tables('let q = "INSERT OR REPLACE INTO Meta (key, value) VALUES (?, ?)"\n') === "meta@1", "rule 20: a write found, its table in lower case");
    assert(tables('let q = "insert or replace into draft (a) values (?)"\n') === "draft@1", "rule 20: in any case");
    assert(tables('// INSERT OR REPLACE INTO meta\n/// INSERT OR REPLACE INTO draft\nlet q = "SELECT 1" // INSERT OR REPLACE INTO x\n') === "", "rule 20: comments are no SQL");
    assert(tables('let q = "INSERT OR " +\n  "REPLACE INTO chat_tag (" + chat_tag_columns() + ")"\n') === "chat_tag@1", "rule 20: a statement joined across lines");
    assert(tables('let q = "INSERT OR REPLACE " + "INTO " +\n  "pc_profile (address) VALUES (?)"\n') === "pc_profile@1", "rule 20: its table in the third literal");
    assert(tables('let q =\n  #|INSERT OR\n  #|REPLACE INTO md_kept (station)\n  #|VALUES (?)\n') === "md_kept@2", "rule 20: raw lines joined");
    assert(tables('let q = "INSERT OR REPLACE INTO " + table.name + " (" + table.columns + ")"\n') === "*@1", "rule 20: a table a value names is *");
    assert(tables('let q = "INSERT OR REPLACE INTO \\{t} VALUES (?)"\n') === "*@1", "rule 20: an interpolated table is *");
    assert(tables('let q = "REPLACE INTO meta (key) VALUES (?)"\nlet r = "SELECT replace(a, b) INTO x"\n') === "meta@1", "rule 20: a bare REPLACE INTO counts, replace() does not");
    assert(tables('let a = "INSERT OR REPLACE"\nlet b = " INTO meta"\n') === "", "rule 20: literals apart are statements apart");
    assert(tables('let q = "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value"\n') === "", "rule 20: an upsert passes");
    assert(tables('let s = "INSERT OR REPLACE INTO \\"meta\\" (k) VALUES (\\"x\\")"\n') === "meta@1", "rule 20: escaped quotes read as Pion does");
    assert(tables("let c = '\"'\nlet q = \"INSERT OR REPLACE INTO meta\"\n") === "meta@2", "rule 20: a quote in a char literal opens no string");
    const two = 'let a = "INSERT OR REPLACE INTO meta (k) VALUES (?)"\nlet b = "INSERT OR REPLACE INTO meta (k) VALUES (?)"\n';
    assert(one(two, { [`${rel}#meta`]: 2 }).length === 0, "rule 20: at its cap passes");
    const slack = one(two, { [`${rel}#meta`]: 3 });
    assert(slack.length === 1 && slack[0].includes(`${rel}#meta\` allows 3`) && slack[0].includes("lower it to 2"), "rule 20: a cap above what its file holds fails, with the count to lower it to");
    const cleared = one("", { [`${rel}#meta`]: 3 });
    assert(cleared.length === 1 && cleared[0].includes("delete its entry"), "rule 20: an entry whose file holds none fails, to be deleted");
    assert(checkInsertOrReplace([], () => two, { [`${rel}#meta`]: 2 }).some((e) => e.includes("delete its entry")), "rule 20: an entry whose file is gone fails, to be deleted");
    assert(one(two, { [`${rel}#meta`]: 2, [`${rel}#draft`]: 0 }).some((e) => e.includes(`${rel}#draft`) && e.includes("not a count above 0")), "rule 20: an entry at 0 fails, to be deleted");
    const zeroHeld = one(two, { [`${rel}#meta`]: 0 });
    assert(zeroHeld.length === 2 && zeroHeld.some((e) => e.includes("not a count above 0")) && zeroHeld.some((e) => e.includes(`${rel}:1,2`) && e.includes("none allowed")) && !zeroHeld.some((e) => e.includes("lower it to")), "rule 20: an entry at 0 its file still writes fails as none allowed, never lowered");
    const negHeld = one(two, { [`${rel}#meta`]: -1 });
    assert(negHeld.length === 2 && negHeld.some((e) => e.includes("none allowed")) && !negHeld.some((e) => e.includes("at most -1") || e.includes("lower it to")), "rule 20: a negative entry its file writes says none allowed");
    assert(one(two + 'let c = "INSERT OR REPLACE INTO draft (k) VALUES (?)"\n', { [`${rel}#meta`]: 2, [`${rel}#draft`]: 1 }).length === 0, "rule 20: every table at its cap exactly passes");
    const over = one(two, { [`${rel}#meta`]: 1 });
    assert(over.length === 1 && over[0].includes(`${rel}:1,2`) && over[0].includes("ON CONFLICT"), "rule 20: past its cap fails, with where and what to write");
    assert(one(two).length === 1 && one(two)[0].includes("none allowed"), "rule 20: a table not listed fails");
    const otherTable = one(two, { [`${rel}#draft`]: 2 });
    assert(otherTable.length === 2 && otherTable.some((e) => e.includes(`${rel}:1,2`)) && otherTable.some((e) => e.includes("#draft") && e.includes("delete its entry")), "rule 20: another table's cap allows none, and is itself stale");
    const other = one(two, { [`packages/store/src/y.pion#meta`]: 2 });
    assert(other.length === 2 && other.some((e) => e.includes(`${rel}:1,2`)) && other.some((e) => e.includes("y.pion#meta") && e.includes("delete its entry")), "rule 20: another file's cap allows none, and is itself stale");
    assert(checkInsertOrReplace(["packages/store/src/x_test.pion", "packages/core_gate/src/g.pion"], () => two, {}).length === 0, "rule 20: tests and core_gate are not read");
    assert(one("", { a: -1 }).length === 1 && one("", { a: 1.5 }).length === 1 && one("", { a: "2" }).length === 1, "rule 20: a cap that is no count fails");
    assert(tables('let q = "INSERT OR REPLACE INTO [Note] (k) VALUES (?)"\nlet r = "INSERT OR REPLACE INTO `note` (k) VALUES (?)"\nlet s = "REPLACE INTO \\"note\\" (k) VALUES (?)"\n') === "note@1,note@2,note@3", "rule 20: a quoted or bracketed name is its bare name");
    assert(tables('let q = "INSERT OR REPLACE INTO main.note (k) VALUES (?)"\nlet r = "REPLACE INTO temp . [note] (k) VALUES (?)"\n') === "note@1,note@2", "rule 20: a schema before the name is not the table");
    assert(tables("let q = \"SELECT 'REPLACE INTO note' AS words, 'it''s INSERT OR REPLACE INTO meta'\"\n") === "", "rule 20: SQL's own string literals are no statement");
    assert(tables('let q = "SELECT 1 -- REPLACE INTO note\\n"\nlet r = "SELECT /* INSERT OR REPLACE INTO meta */ 2"\n') === "", "rule 20: SQL comments are no statement");
    assert(tables('let q = "SELECT 1; /* a */ INSERT OR REPLACE INTO meta (k) VALUES (?)"\n') === "meta@1", "rule 20: a write after a comment counts");
    assert(one(two, { ["__proto__"]: 9, toString: 9 }).filter((e) => e.includes(`${rel}:1,2`)).length === 1 && checkInsertOrReplace([rel], () => 'let q = "INSERT OR REPLACE INTO constructor (k) VALUES (?)"\n', {}).length === 1, "rule 20: no name of an object's prototype is a cap");
  }
  // Rule 21: a WITHOUT ROWID table holding a wide column beside its key is a listed one.
  {
    const rel = "packages/store/src/x.pion";
    const found = (text) => withoutRowidTables(text).map((t) => `${t.table}[${t.wide.join("|")}]@${t.line}`).join(",");
    const one = (text, allowed = new Set()) => checkWideWithoutRowid([rel], () => text, allowed);
    assert(found('let t = "CREATE TABLE IF NOT EXISTS pc_dirty (address TEXT PRIMARY KEY) WITHOUT ROWID"\n') === "pc_dirty[]@1", "rule 21: a key's table read, none wide");
    assert(found('let t = "CREATE TABLE IF NOT EXISTS chat_counts (station TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (station)) WITHOUT ROWID"\n') === "chat_counts[]@1", "rule 21: counts are narrow");
    assert(found('let t = "CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID"\n') === "note[body]@1", "rule 21: a wide column found");
    assert(found('let t = "CREATE TABLE note (id TEXT, items_json TEXT, PRIMARY KEY (id)) WITHOUT ROWID"\n') === "note[items_json]@1", "rule 21: a _json column is wide");
    assert(found('let t = "CREATE TABLE note (json TEXT NOT NULL, n INTEGER, PRIMARY KEY (json, n)) WITHOUT ROWID"\n') === "note[]@1", "rule 21: a wide name in the key is the key");
    assert(found('let t = "CREATE TABLE json (id TEXT PRIMARY KEY, n INTEGER, CHECK (n > 0)) WITHOUT ROWID"\n') === "json[]@1", "rule 21: the table's name and constraints are no column");
    assert(found('let t = "CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT)"\n') === "", "rule 21: a rowid table passes");
    assert(found('// "CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID"\n') === "", "rule 21: a comment makes no table");
    assert(found('let t = "CREATE TABLE IF NOT EXISTS note (\\n" +\n  "  id TEXT NOT NULL,\\n" +\n  "  raw TEXT,\\n" +\n  "  PRIMARY KEY (id)\\n" +\n  ") WITHOUT ROWID;\\n"\n') === "note[raw]@1", "rule 21: a table joined across lines");
    assert(found('let t =\n  #|CREATE TABLE note (\n  #|  id TEXT PRIMARY KEY,\n  #|  payload BLOB\n  #|) WITHOUT ROWID\n') === "note[payload]@2", "rule 21: raw lines joined");
    assert(found('let t = "CREATE TABLE note (id TEXT PRIMARY KEY, " + cols + ") WITHOUT ROWID"\n') === `note[${SQL_VALUE}]@1`, "rule 21: columns a value names count as wide");
    assert(found('KeptDecl::{table: "kept_x", columns: "(address TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY (address)) WITHOUT ROWID", source: "s"}\n') === "kept_x[row]@1", "rule 21: a kept table read");
    assert(found('KeptDecl::{table: "kept_y", columns: "(address TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY (address))", source: "s"}\n') === "", "rule 21: a kept rowid table passes");
    assert(found('KeptDecl::{table: "kept_z", columns: "(address TEXT NOT NULL, " +\n  "row TEXT NOT NULL, PRIMARY KEY (address)) " + "WITHOUT ROWID", source: "s"}\n') === "kept_z[row]@1", "rule 21: a kept table's columns joined across lines");
    assert(found('let t = "CREATE TABLE IF NOT EXISTS main.[Note] (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID"\n') === "note[body]@1", "rule 21: a schema and brackets read as SQLite does");
    assert(found('let t = "CREATE TABLE `note` (id TEXT PRIMARY KEY, -- body TEXT,\\n n INTEGER /* , raw TEXT */) WITHOUT ROWID"\n') === "note[]@1", "rule 21: a column in an SQL comment is none");
    assert(found('let t = "CREATE TABLE main.[Note] ([id] TEXT PRIMARY KEY, [body] TEXT, `raw` TEXT, \\"data\\" TEXT) WITHOUT ROWID"\n') === "note[body|raw|data]@1", "rule 21: quoted and bracketed column names read bare");
    assert(found('let t = "CREATE TABLE note ([json] TEXT, `n` INTEGER, PRIMARY KEY ([json], `n`)) WITHOUT ROWID"\n') === "note[]@1", "rule 21: a bracketed key is the key");
    assert(found("let t = \"SELECT 'CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID'\"\n") === "", "rule 21: SQL's own string literal makes no table");
    const wide = 'let t = "CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID"\n';
    assert(one(wide).length === 1 && one(wide)[0].includes(`${rel}:1`) && one(wide)[0].includes("body"), "rule 21: a new wide table fails, with where");
    assert(one(wide, new Set(["note"])).length === 0, "rule 21: a listed one passes");
    const gone = one("", new Set(["note"]));
    assert(gone.length === 1 && gone[0].includes("`note`") && gone[0].includes("delete its entry"), "rule 21: a listed one gone fails, to be deleted");
    const rowid = one(wide.replace(" WITHOUT ROWID", ""), new Set(["note"]));
    assert(rowid.length === 1 && rowid[0].includes("`note`") && rowid[0].includes("delete its entry"), "rule 21: a listed one made a rowid table fails, to be deleted");
    assert(one(wide.replace(", body TEXT", ", n INTEGER"), new Set(["note"])).length === 1, "rule 21: a listed one narrowed fails, to be deleted");
    assert(checkWideWithoutRowid(["packages/store/src/x_test.pion"], () => wide, new Set(["note"])).length === 1, "rule 21: a listed one only a test makes fails, to be deleted");
    assert(one(wide + 'let u = "CREATE TABLE memo (id TEXT PRIMARY KEY, json TEXT) WITHOUT ROWID"\n', new Set(["note", "memo"])).length === 0, "rule 21: every listed one there exactly passes");
    assert(one('let t = "CREATE TABLE pc_unread (address TEXT PRIMARY KEY, ws TEXT NOT NULL, ord INTEGER NOT NULL) WITHOUT ROWID"\n').length === 0, "rule 21: a narrow table needs no entry");
    assert(checkWideWithoutRowid(["packages/store/src/x_test.pion", "packages/core_gate/src/g.pion"], () => wide, new Set()).length === 0, "rule 21: tests and core_gate are not read");
  }
  // Rule 22: a topic the protocol knows goes typed on the bus or is listed.
  {
    const known = Array.from({ length: 22 }, (_, k) => `t${k}`);
    const proto = (names) => `fn topic_spec_fields(name : String) -> Option[Array[(String, ParamKind, ParamHow)]] {\n  if ${names.map((t) => `name == "${t}"`).join(" ||\n  ")} {\n    return Some([])\n  }\n  // name == "inComment"\n  None\n}\n`;
    const views = (routed, subs) => `\nfn bus_router_sub_said(topic : protocol::Topic) -> Bool {\n  let view = ${routed.map((t) => `if topic.name == "${t}" {\n    V(1)\n  } else `).join("")}{\n    V(0)\n  }\n  true\n}\n\nfn emit_typed(sub : RuntimeSub) -> Bool {\n  let view = ${subs.map((t) => `if sub.topic.name == "${t}" {\n    V(1)\n  } else `).join("")}{\n    V(0)\n  }\n  true\n}\n`;
    const bus = (routed, subs, made = routed, emitted = subs) => `fn router_typed_topic(topic : protocol::Topic) -> Bool {\n  ${routed.map((t) => `topic.name == "${t}"`).join(" || ")}\n}\n\nfn typed_sub(sub : RuntimeSub) -> Bool {\n  (${subs.map((t) => `sub.topic.name == "${t}"`).join(" || ")}) && bus_id(sub.id)\n}\n` + views(made, emitted);
    const allowed = new Set(known.slice(4));
    const sampleViews = [["router_typed_topic", "bus_router_sub_said", ""], ["typed_sub", "emit_typed", "chat"]];
    const checkSample = (p, b, a = allowed) => checkUntypedBusTopics(p, b, a, "fn is_view_topic() {}", sampleViews);
    assert(checkSample(proto(known), bus(["t0", "t1"], ["t2", "t3"]), allowed).length === 0, "rule 22: typed or listed passes");
    const counts = busTopicCounts(proto(known), allowed);
    assert(counts.known === 22 && counts.typed === 4 && counts.untyped === 18, "rule 22: the summary counts the known topics typed and untyped");
    assert(checkUntypedMost(allowed, 18).length === 0, "rule 22: a list of as many topics as said passes");
    assert(checkUntypedMost(new Set([...allowed, "fresh"]), 18)[0]?.includes("only falls"), "rule 22: a topic added to the list fails");
    assert(checkUntypedMost(new Set(known.slice(5)), 18)[0]?.includes("lower it to 17"), "rule 22: a list shorter than said fails until the count falls");
    const bridgeFile = `${BRIDGE_DIR}typed_a.pion`;
    const bridges = (text, most, rel = bridgeFile) => checkBridgeMost([rel], () => text, most);
    const twoBridges = "pub fn typed_a_from_base(j : Json) -> A {\n  a(j)\n}\n\nfn typed_b_c_from_base(\n  j : Json,\n) -> B {\n  b(j)\n}\n";
    assert(bridges(twoBridges, 2).length === 0, "rule 22: as many bridges as said pass, public or not");
    assert(bridges(twoBridges, 1)[0]?.includes("only falls"), "rule 22: a bridge added fails");
    assert(bridges(twoBridges, 3)[0]?.includes("lower it to 2"), "rule 22: fewer bridges than said fail until the count falls");
    assert(bridges('// fn typed_a_from_base(j)\nfn from_base(j : Json) -> J {\n  typed_a_from_base(j, "fn typed_b_from_base(")\n}\n', 0).length === 0, "rule 22: a comment, a string, a call and from_base are no bridge");
    assert(bridges(twoBridges, 0, "packages/views/src/a.pion").length === 0, "rule 22: only core_bus's bridges are counted");
    const added = checkSample(proto([...known, "fresh"]), bus(["t0", "t1"], ["t2", "t3"]), allowed);
    assert(added.length === 1 && added[0].includes("`fresh`") && added[0].includes("TypedView"), "rule 22: a topic added untyped fails");
    assert(checkSample(proto([...known, "fresh"]), bus(["t0", "t1", "fresh"], ["t2", "t3"]), allowed).length === 0, "rule 22: a topic added typed passes");
    const madeTyped = checkSample(proto(known), bus(["t0", "t1", "t4"], ["t2", "t3", "t5"]), allowed);
    assert(madeTyped.length === 2 && madeTyped[0].includes("`t4`") && madeTyped[1].includes("`t5`") && madeTyped.every((e) => e.includes("sends typed: delete its entry")), "rule 22: listed topics made typed (routed or subscribed) fail, to be deleted");
    const goneTopic = checkSample(proto(known.slice(0, 21)), bus(["t0", "t1"], ["t2", "t3"]), allowed);
    assert(goneTopic.length === 1 && goneTopic[0].includes("`t21`") && goneTopic[0].includes("no longer names"), "rule 22: a listed topic gone fails, to be deleted");
    assert(checkSample(proto(known.slice(0, 21)), bus(["t0", "t1"], ["t2", "t3"]), new Set(known.slice(4, 21))).length === 0, "rule 22: a topic gone with its entry passes");
    assert(checkSample(proto(known), bus(["t0", "t1"], ["t2"]), allowed).length === 1, "rule 22: a typed topic made untyped fails");
    const commented = bus(["t0"], ["t2", "t3"]).replace('topic.name == "t0"', 'topic.name == "t0"\n  // || topic.name == "t1"');
    assert(checkSample(proto(known), commented, allowed).some((e) => e.includes("`t1`")), "rule 22: a name in a comment is not typed");
    assert(checkSample("fn other() {}\n", bus(["t0"], ["t2"]), allowed)[0].includes("topic_spec_fields` not found"), "rule 22: no topic_spec_fields fails");
    assert(checkSample(proto(known.slice(0, 5)), bus(["t0"], ["t2"]), allowed)[0].includes("fewer than 20"), "rule 22: fewer than 20 topics read fails");
    assert(checkSample(proto(known), bus(["t0"], ["t2"]).replace("fn typed_sub", "fn typed_sub_old"), allowed)[0].includes("`typed_sub` not found"), "rule 22: no typed_sub fails");
    assert(checkSample(proto(known), bus(["t0"], ["t2"]).replace("fn router_typed_topic", "fn router_topic"), allowed)[0].includes("`router_typed_topic` not found"), "rule 22: no router_typed_topic fails");
    const flipped = bus(["t0", "t1"], ["t2", "t3"]).replace('topic.name == "t1"', '"t1" == topic.name');
    assert(checkSample(proto(known), flipped, allowed).length === 0, "rule 22: a name compared from the left is read too");
    const matched = bus(["t0", "t1"], ["t2", "t3"], []).replace("let view = {\n    V(0)\n  }", 'let view = match topic.name {\n    "t0" | "t1" => V(1)\n    "t9" => f("t4")\n    _ => {\n      V(0)\n    }\n  }');
    assert(checkSample(proto(known), matched, allowed).length === 0, "rule 22: names a match's arms say are read too");
    assert(checkSample(proto(known), matched, new Set(known.slice(5))).some((e) => e.includes("`t4`")), "rule 22: a string an arm's body says is no arm");
    const armRefused = matched.replace('"t0" | "t1" => V(1)', '"t0" => V(1)\n    "t5" | "t1" => false\n    "t6" => {\n      return false\n    }');
    assert(checkSample(proto(known), armRefused, new Set(known.slice(7))).map((e) => e.match(/`(t\d)`/)?.[1]).join() === "t1,t4,t5,t6", "rule 22: an arm answering false says no");
    const refused = (pre) => `fn router_typed_topic(topic : protocol::Topic) -> Bool {\n  ${pre}\n  topic.name == "t0" || topic.name == "t1"\n}\n\nfn typed_sub(sub : RuntimeSub) -> Bool {\n  sub.topic.name == "t2" || sub.topic.name == "t3"\n}\n` + views(["t0", "t1", "fresh"], ["t2", "t3"]);
    const proto23 = proto([...known, "fresh"]);
    assert(checkSample(proto23, refused('if topic.name == "fresh" { return false }'), allowed).some((e) => e.includes("`fresh`")), "rule 22: a topic refused by an if is not typed");
    assert(checkSample(proto23, refused('if "fresh" == topic.name {\n    false\n  } else'), allowed).some((e) => e.includes("`fresh`")), "rule 22: a branch answering false is no yes");
    assert(checkSample(proto23, refused('guard !(topic.name == "fresh") else { return false }'), allowed).some((e) => e.includes("`fresh`")), "rule 22: a negated name is not typed");
    assert(checkSample(proto23, refused('if topic.name == "fresh" { return true }'), allowed).length === 0, "rule 22: a branch answering true is typed");
    assert(checkSample(proto23, bus(["t0", "t1", "fresh"], ["t2", "t3"], ["t0", "t1"]), allowed).some((e) => e.includes("`fresh`")), "rule 22: a topic said typed whose view no branch makes fails");
    assert(checkSample(proto23, bus(["t0", "t1", "fresh", "jobLog"], ["t2", "t3"], ["t0", "t1", "fresh"]), allowed).length === 0, "rule 22: the view the else makes is typed");
    assert(checkSample(proto(known), bus(["t0", "t1"], ["t2", "t3"], ["t0", "t1"], ["t2"]), allowed).some((e) => e.includes("`t3`")), "rule 22: a subscription said typed whose view emit_typed makes not fails");
    assert(checkSample(proto(known), bus(["t0"], ["t2"]).replace("fn bus_router_sub_said", "fn router_said"), allowed)[0].includes("`bus_router_sub_said` not found"), "rule 22: no bus_router_sub_said fails");
    assert(checkSample(proto(known), bus(["t0"], ["t2"]).replace("fn emit_typed", "fn emit_old"), allowed)[0].includes("`emit_typed` not found"), "rule 22: no emit_typed fails");
    assert(checkSample(proto23, refused('if topic.name == "t9" ||\n    topic.name == "fresh" {\n    return false\n  }'), allowed).some((e) => e.includes("`fresh`")), "rule 22: a refusing if across lines is no yes");
  }
  // Rule 23: `.table_generation(` called by hand held to R23_TABLE_GEN_MOST by file, exactly.
  {
    const rel = "packages/sync/src/x.pion";
    const one = (text, most = {}, files = [rel]) => checkTableGeneration(files, () => text, most);
    const two = "fn a(db : Sql) -> Int {\n  db.table_generation(\"chat\")\n}\nfn b(db : Sql) -> Int {\n  db . table_generation (\"meta\") + 0\n}\n";
    assert(tableGenerationCalls(two).join() === "2,5", "rule 23: calls found with their lines, spaces between too");
    assert(tableGenerationCalls('// db.table_generation("x")\n/// self.db.table_generation(t)\nlet s = "db.table_generation(t)"\nlet r =\n  #|db.table_generation(t)\nfn table_generation(t : String) -> Int { 0 }\n').length === 0, "rule 23: comments, strings, raw lines and a definition are no call");
    assert(tableGenerationCalls('let s = "a\\{db.table_generation(t)}b"\n').join() === "1", "rule 23: a call in an interpolation is code");
    assert(tableGenerationCalls('let n = Sql::table_generation(db, "chat")\nlet m = sql :: table_generation (db, "meta")\n').join() === "1,2", "rule 23: a static call counts too");
    assert(one('let n = Sql::table_generation(db, "chat")\n').some((e) => e.includes(`${rel}:1`) && e.includes("none allowed")), "rule 23: a static call in a file not listed fails");
    const unlisted = one(two);
    assert(unlisted.length === 1 && unlisted[0].includes(`${rel}:2,5`) && unlisted[0].includes("none allowed") && unlisted[0].includes("store::DbKeyedCache"), "rule 23: a file not listed calling it fails, with where and what to use");
    const over = one(two, { [rel]: 1 });
    assert(over.length === 1 && over[0].includes("at most 1"), "rule 23: past its cap fails");
    assert(one(two, { [rel]: 2 }).length === 0, "rule 23: at its cap exactly passes");
    const slack = one(two, { [rel]: 3 });
    assert(slack.length === 1 && slack[0].includes("lower it to 2"), "rule 23: a cap above what it calls fails, with the count to lower it to");
    const cleared = one("fn a() -> Int { 0 }\n", { [rel]: 2 });
    assert(cleared.length === 1 && cleared[0].includes("delete its entry"), "rule 23: an entry whose file calls it nowhere fails, to be deleted");
    assert(one(two, { [rel]: 2 }, []).some((e) => e.includes("delete its entry")), "rule 23: an entry whose file is gone fails, to be deleted");
    assert(one(two, { [rel]: 2, a: 0 }).length === 1 && one(two, { [rel]: 2, a: -1 }).length === 1 && one(two, { [rel]: 2, a: 1.5 }).length === 1, "rule 23: a cap that is no count above 0 fails");
    assert(one(two, {}, [R23_PRIMITIVE]).length === 0, "rule 23: keyed_cache.pion, the primitive, is not counted");
    assert(one(two, {}, ["packages/sync/src/x_test.pion", "packages/core_gate/src/g.pion"]).length === 0, "rule 23: tests and core_gate are not read");
    assert(one(two, { ["__proto__"]: 9 }).filter((e) => e.includes(`${rel}:2,5`)).length === 1, "rule 23: no name of an object's prototype is a cap");
    const ctor = checkTableGeneration(["constructor"], () => two, {});
    assert(ctor.length === 1 && ctor[0].includes("constructor:2,5") && ctor[0].includes("none allowed"), "rule 23: a file named as a prototype's key has no cap");
  }
  // Rule 24: unguarded ON CONFLICT … DO UPDATE SET held to R24_UNGUARDED_UPSERT_MOST by file and table.
  {
    const rel = "packages/store/src/x.pion";
    const one = (text, most = {}) => checkUnguardedUpserts([rel], () => text, most);
    const found = (text) => unguardedUpserts(text).map((w) => `${w.table}@${w.line}`).join(",");
    // 1. Guarded with top-level WHERE passes (0 error)
    assert(one('let q = "INSERT INTO meta (k, a) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET a = excluded.a WHERE a IS NOT excluded.a"\n').length === 0, "rule 24: top-level WHERE guard passes");
    // 2. ON CONFLICT DO NOTHING passes (0 error)
    assert(one('let q = "INSERT INTO meta (k) VALUES (?) ON CONFLICT(k) DO NOTHING"\nlet r = "INSERT INTO meta (k) VALUES (?) ON CONFLICT DO NOTHING"\n').length === 0, "rule 24: ON CONFLICT DO NOTHING passes");
    // 3. Bare ON CONFLICT(k) DO UPDATE SET without WHERE fails (1 error)
    const bare = one('let q = "INSERT INTO Meta (k, a) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET a = excluded.a"\n');
    assert(bare.length === 1 && bare[0].includes(`${rel}:1`) && bare[0].includes("on meta, none allowed") && bare[0].includes("sql_guarded_upsert"), "rule 24: bare ON CONFLICT(k) DO UPDATE SET fails");
    // 4. Columnless ON CONFLICT DO UPDATE SET without WHERE fails (1 error)
    const colless = one('let q = "INSERT INTO counts (k, n) VALUES (?, 1) ON CONFLICT DO UPDATE SET n = n + 1"\n');
    assert(colless.length === 1 && colless[0].includes("on counts, none allowed"), "rule 24: columnless ON CONFLICT DO UPDATE SET fails");
    // 5. Subquery WHERE inside SET is not a top-level WHERE guard (must fail)
    const subq = one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = (SELECT x FROM u WHERE id = 1)"\n');
    assert(subq.length === 1 && subq[0].includes("on t, none allowed"), "rule 24: subquery WHERE inside SET does not guard");
    // 6. Trigger multi-statement trap: WHERE in next statement after `;` must not guard the upsert
    const trig = one('let q = "CREATE TRIGGER tr AFTER INSERT ON a BEGIN INSERT INTO t(k,v) VALUES(1,2) ON CONFLICT(k) DO UPDATE SET v = excluded.v; DELETE FROM b WHERE id = 1; END"\n');
    assert(trig.length === 1 && trig[0].includes("on t, none allowed"), "rule 24: trigger next-statement WHERE does not guard");
    // 7. CASE ... END inside SET followed by top-level WHERE passes; CASE ... END without WHERE fails
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = CASE WHEN excluded.v IS NOT NULL THEN excluded.v ELSE t.v END WHERE t.v IS NOT excluded.v"\n').length === 0, "rule 24: CASE ... END before top-level WHERE passes");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = CASE WHEN excluded.v IS NOT NULL THEN excluded.v ELSE t.v END"\n').length === 1, "rule 24: CASE ... END without top-level WHERE fails");
    // 8. Partial-index conflict target WHERE before DO UPDATE SET does not guard the update
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) WHERE k > 0 DO UPDATE SET v = excluded.v"\n').length === 1, "rule 24: conflict-target WHERE before DO UPDATE does not guard");
    // 9. Multi-line + concatenation, + sets.join(", ") + call-arg splicing, and #| raw strings
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) " +\n  "ON CONFLICT(k) DO UPDATE SET v = excluded.v " +\n  "WHERE t.v IS NOT excluded.v"\n').length === 0, "rule 24: multi-line + with WHERE passes");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) " +\n  "ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n').length === 1, "rule 24: multi-line + without WHERE fails");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET " + sets.join(", ") + " WHERE " + changed.join(" OR ")\n').length === 0, "rule 24: + sets.join(\", \") + followed by top-level WHERE passes");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET " + sets.join(", ")\n').length === 1, "rule 24: + sets.join(\", \") without WHERE fails");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(a) DO UPDATE SET v=excluded.v ON CONFLICT(b) DO UPDATE SET v=excluded.v WHERE v IS NOT excluded.v"\n').length === 1, "rule 24: multi-upsert second WHERE does not guard first unguarded clause");
    assert(one('let q = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(a) DO UPDATE SET v=excluded.v RETURNING id"\n').length === 1, "rule 24: RETURNING terminates DO UPDATE SET without guarding it");
    assert(one('let q =\n  #|INSERT INTO t(k,v) VALUES(?,?)\n  #|ON CONFLICT(k) DO UPDATE SET v = excluded.v\n  #|WHERE t.v IS NOT excluded.v\n').length === 0, "rule 24: raw #| with WHERE passes");
    assert(one('let q =\n  #|INSERT INTO t(k,v) VALUES(?,?)\n  #|ON CONFLICT(k) DO UPDATE SET v = excluded.v\n').length === 1, "rule 24: raw #| without WHERE fails");
    // 10. Comments and SQL string literals are ignored (0 error)
    assert(one('// INSERT INTO t(k,v) VALUES(1,2) ON CONFLICT(k) DO UPDATE SET v = excluded.v\nlet s = "SELECT \'ON CONFLICT(k) DO UPDATE SET v = 1\' -- ON CONFLICT DO UPDATE SET v = 1"\n').length === 0, "rule 24: comments and SQL strings are not SQL");
    // 11. Dynamic table name and detached tail are attributed to `*`
    assert(found('let q = "INSERT INTO " + tbl + " (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n') === "*@1", "rule 24: dynamic table name counted as *");
    assert(found('let bump = " ON CONFLICT DO UPDATE SET n = n + 1; END"\n') === "*@1", "rule 24: detached ON CONFLICT tail counted as *");
    const dynErr = one('let q = "INSERT INTO " + tbl + " (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n');
    assert(dynErr.length === 1 && dynErr[0].includes("on a table a value names, none allowed"), "rule 24: dynamic table name error wording");
    // 12. Bidirectional ratchet checks + non-positive cap + prototype keys + tests/core_gate exclusion
    const two = 'let a = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\nlet b = "INSERT INTO t(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n';
    assert(one(two, { [`${rel}#t`]: 2 }).length === 0, "rule 24: at its cap exactly passes");
    const slack = one(two, { [`${rel}#t`]: 3 });
    assert(slack.length === 1 && slack[0].includes("lower it to 2"), "rule 24: cap above actual fails with lower it to");
    const over = one(two, { [`${rel}#t`]: 1 });
    assert(over.length === 1 && over[0].includes("at most 1"), "rule 24: cap below actual fails");
    const stale = one("", { [`${rel}#t`]: 1 });
    assert(stale.length === 1 && stale[0].includes("delete its entry"), "rule 24: stale entry fails with delete its entry");
    assert(checkUnguardedUpserts([], () => two, { [`${rel}#t`]: 2 }).some((e) => e.includes("delete its entry")), "rule 24: gone file entry fails with delete its entry");
    assert(one(two, { [`${rel}#t`]: 2, [`${rel}#u`]: 0 }).some((e) => e.includes("not a count above 0")), "rule 24: cap 0 fails");
    assert(one("", { a: -1 }).length === 1 && one("", { a: 1.5 }).length === 1, "rule 24: negative or non-integer cap fails");
    assert(checkUnguardedUpserts(["packages/store/src/x_test.pion", "packages/core_gate/src/g.pion"], () => two, {}).length === 0, "rule 24: tests and core_gate are not read");
    assert(one(two, { ["__proto__"]: 9, toString: 9 }).filter((e) => e.includes(`${rel}:1,2`)).length === 1 && checkUnguardedUpserts([rel], () => 'let q = "INSERT INTO constructor(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n', {}).length === 1, "rule 24: no name of an object's prototype is a cap");
  }
  // Rules 20, 21, 22, 23 and 24 of the sources as they stand, and each of them caught as a write is added.
  {
    const read = cachedReader(root);
    const files = productionSources();
    assert(checkInsertOrReplace(files, read).length === 0 && checkWideWithoutRowid(files, read).length === 0 && checkUntypedBusTopics(read(PROTOCOL_SRC), read(BUS_OUT_SRC), undefined, read(VIEW_PIPE_SRC)).length === 0, "rules 20-22: the sources as they stand pass");
    const ops = "packages/store/src/ops.pion";
    // (a table no file may write so: whatever ops.pion holds today, and however much of it is cleaned up later)
    const more = (rel) => rel === ops ? read(rel) + '\nlet EXTRA : String = "INSERT OR REPLACE INTO __probe_table__ (k) VALUES (?)"\n' : read(rel);
    const probed = checkInsertOrReplace(files, more);
    assert(probed.length === 1 && probed[0].includes("__probe_table__"), "rule 20: one more INSERT OR REPLACE in ops.pion fails");
    const fewer = Object.fromEntries(Object.entries(R20_REPLACE_MOST).map(([k, v]) => [k, v + 1]));
    assert(checkInsertOrReplace(files, read, fewer).filter((e) => e.includes(`lower it to`)).length === Object.keys(R20_REPLACE_MOST).length, "rule 20: every entry above what its file holds fails");
    const firstR20 = Object.keys(R20_REPLACE_MOST).find((k) => R20_REPLACE_MOST[k] >= 2);
    assert(checkInsertOrReplace(files, read, { ...R20_REPLACE_MOST, [firstR20]: R20_REPLACE_MOST[firstR20] - 1 }).length === 1, "rule 20: one entry below what its file holds fails");
    assert(checkWideWithoutRowid(files, read, new Set([...R21_WIDE_WITHOUT_ROWID, "__probe_table__"])).length === 1, "rule 21: an entry no table answers to fails");
    const widened = (rel) => rel === ops ? read(rel) + '\nlet NOTE : String = "CREATE TABLE IF NOT EXISTS note (id TEXT PRIMARY KEY, json TEXT NOT NULL) WITHOUT ROWID"\n' : read(rel);
    assert(checkWideWithoutRowid(files, widened).length === 1, "rule 21: a new wide WITHOUT ROWID table fails");
    // (every typed topic in turn taken out of is_view_topic: each one fails)
    const bus = read(BUS_OUT_SRC);
    const viewPipe = read(VIEW_PIPE_SRC);
    const typedNow = [...(fnNames(viewPipe, "is_view_topic") ?? [])].filter((t) => !R22_UNTYPED_TOPICS.has(t));
    assert(typedNow.length >= 2 && typedNow.includes("chat") && typedNow.includes("chatLetters"), "rule 22: the bus's typed topics read");
    for (const t of typedNow) {
      const untyped = viewPipe.replace(`"${t}"`, '"__gone__"');
      assert(untyped !== viewPipe && checkUntypedBusTopics(read(PROTOCOL_SRC), bus, undefined, untyped).some((e) => e.includes(`\`${t}\``)), `rule 22: ${t} taken out of is_view_topic fails`);
    }
    const stale = checkUntypedBusTopics(read(PROTOCOL_SRC), bus, new Set([...R22_UNTYPED_TOPICS, typedNow[0], "__gone__"]), viewPipe);
    assert(checkUntypedBusTopics(read(PROTOCOL_SRC), bus).join().includes("`usageWorkload`"), "rule 22: a topic made as a struct taken out of is_view_topic fails");
    assert(checkUntypedBusTopics(read(PROTOCOL_SRC), bus, undefined, "fn other() {}")[0].includes("`is_view_topic` not found"), "rule 22: no is_view_topic fails");
    assert(stale.length === 2 && stale.some((e) => e.includes(`\`${typedNow[0]}\``) && e.includes("sends typed")) && stale.some((e) => e.includes("`__gone__`") && e.includes("no longer names")), "rule 22: a typed or gone topic listed fails");
    assert(checkBridgeMost(files, read).length === 0, "rule 22: core_bus's bridges as they stand pass");
    const bridgeHome = files.find((rel) => rel.startsWith(BRIDGE_DIR));
    const bridged = (rel) => rel === bridgeHome ? read(rel) + "\npub fn typed_probe_from_base(j : base_codec::Json) -> Int {\n  0\n}\n" : read(rel);
    assert(checkBridgeMost(files, bridged)[0]?.includes("only falls"), "rule 22: one more bridge in core_bus fails");
    const appBase = path.resolve(root, "..", "app");
    const appFiles = productionSources(appBase);
    const appRead = cachedReader(appBase);
    const hNow = honestCoreCounts(files, read);
    assert(checkHonestRatchets(files, read, appFiles, appRead, { cbJsonFn: R22_CB_JSON_FN_MOST, cbPubBridge: R22_CB_PUB_BRIDGE_MOST, tvDecode: R22_TV_DECODE_MOST, appRoundtrip: appRoundtripHits(appFiles, appRead).length }).length === 0, `rule 22 honest: core counts match (${JSON.stringify(hNow)})`);
    const cbMore = (rel) => rel === "packages/core_bus/src/typed_chat.pion" ? read(rel) + "\npub fn __probe_cb__(j : base_codec::Json) -> TypedChatView { todo }\n" : read(rel);
    assert(checkHonestRatchets(files, cbMore, [], () => "", { cbJsonFn: R22_CB_JSON_FN_MOST, cbPubBridge: R22_CB_PUB_BRIDGE_MOST, tvDecode: R22_TV_DECODE_MOST, appRoundtrip: 0 }).length === 2, "rule 22 honest: extra core_bus pub fn -> Typed* fails both cbJsonFn and cbPubBridge");
    const tvMore = (rel) => rel === ops ? read(rel) + "\nlet _ = tv_decode(x)\n" : read(rel);
    assert(checkHonestRatchets(files, tvMore, [], () => "", { cbJsonFn: R22_CB_JSON_FN_MOST, cbPubBridge: R22_CB_PUB_BRIDGE_MOST, tvDecode: R22_TV_DECODE_MOST, appRoundtrip: 0 }).length === 1, "rule 22 honest: extra tv_decode call fails");
    const rtSample = (rel) => rel === "packages/sfbase/src/probe.pion" ? "codec::parse_json(core_bus::chat_head_wire_text(h))\n" : "";
    assert(checkHonestRatchets([], () => "", ["packages/sfbase/src/probe.pion"], rtSample, { cbJsonFn: 0, cbPubBridge: 0, tvDecode: 0, appRoundtrip: 0 }).length === 1, "rule 22 honest: app roundtrip fails");
    assert(checkHonestRatchets([], () => "", ["packages/sffixture/src/probe.pion"], rtSample, { cbJsonFn: 0, cbPubBridge: 0, tvDecode: 0, appRoundtrip: 0 }).length === 0, "rule 22 honest: sffixture excluded");
    const rtComment = (rel) => rel === "packages/sfbase/src/probe.pion" ? "  // codec::parse_json(core_bus::chat_head_wire_text(h))\n" : "";
    assert(checkHonestRatchets([], () => "", ["packages/sfbase/src/probe.pion"], rtComment, { cbJsonFn: 0, cbPubBridge: 0, tvDecode: 0, appRoundtrip: 0 }).length === 0, "rule 22 honest: comment line excluded");
    assert(checkViewTopicValueShape(viewPipe, appFiles, appRead).length === 0, "rule 22 view_mark: origin/main app has 0 false positives");
    const vmBad = {
      "a.pion": 'fn f() {\n  match src.topic("chats", collections::ordered_map_new()).get().value {\n    Some(codec::Json::Object(o)) => ()\n    _ => ()\n  }\n}\n',
      "b.pion": 'fn f() {\n  let v = src.topic("chat", p).snapshot().value\n  guard v is Some(codec::Json::Array(_)) else { return }\n}\n',
      "c.pion": 'fn f() {\n  guard held("history", p).value is Some(codec::Json::Object(_)) else { return }\n}\n',
      "d.pion": 'fn f() {\n  let v = src.topic("chat", p).get().value\n  match v {\n    Some(codec::Json::Object(o)) => ()\n    _ => ()\n  }\n}\n',
      "e.pion": 'fn f() {\n  match src.topic("chat", p).get().value {\n    Some(.Object(_)) => ()\n    _ => ()\n  }\n}\n',
    };
    const vmBadErrs = checkViewTopicValueShape(viewPipe, Object.keys(vmBad), (k) => vmBad[k]);
    assert(vmBadErrs.length === 5, `rule 22 view_mark: expected 5 hits, got ${vmBadErrs.length}: ${vmBadErrs.join("; ")}`);
    const vmOk = {
      "ok1.pion": 'fn f() {\n  match src.topic("prefs", collections::ordered_map_new()).get().value {\n    Some(codec::Json::Object(o)) => ()\n    _ => ()\n  }\n}\n',
      "ok2.pion": 'fn f() {\n  let v = src.topic("chats", p).get().value\n  sfbase::chats_read(v)\n}\n',
      "ok3.pion": 'fn f() {\n  // match src.topic("chats", p).get().value { Some(codec::Json::Object(o)) => () }\n}\n',
    };
    assert(checkViewTopicValueShape(viewPipe, Object.keys(vmOk), (k) => vmOk[k]).length === 0, "rule 22 view_mark: non-view/typed/comment pass");
    assert(checkTableGeneration(files, read).length === 0, "rule 23: the sources as they stand pass");
    const genMore = (rel) => rel === ops ? read(rel) + '\nfn __probe_gen__(db : Sql) -> Int { db.table_generation("meta") }\n' : read(rel);
    const genProbed = checkTableGeneration(files, genMore);
    assert(genProbed.length === 1 && genProbed[0].includes(ops), "rule 23: one more .table_generation( in ops.pion fails");
    const [firstR23] = Object.keys(R23_TABLE_GEN_MOST);
    assert(checkTableGeneration(files, read, { ...R23_TABLE_GEN_MOST, [firstR23]: R23_TABLE_GEN_MOST[firstR23] + 1 }).length === 1, "rule 23: an entry above what its file calls fails");
    assert(checkTableGeneration(files, (rel) => rel === R23_PRIMITIVE ? read(rel) + '\nfn __probe_gen__(db : Sql) -> Int { db.table_generation("meta") }\n' : read(rel)).length === 0, "rule 23: keyed_cache.pion as it stands is not counted");
    assert(checkUnguardedUpserts(files, read).length === 0, "rule 24: the sources as they stand pass");
    // Verifies the StringBuilder-assembled primitive in upsert.pion produces no false positive (static scan does not execute StringBuilder assembly).
    assert(unguardedUpserts(read("packages/store/src/upsert.pion")).length === 0, "rule 24: StringBuilder-assembled upsert.pion primitive has no false positive");
    const r24More = (rel) => rel === ops ? read(rel) + '\nlet EXTRA_U : String = "INSERT INTO __probe_table__ (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"\n' : read(rel);
    const r24Probed = checkUnguardedUpserts(files, r24More);
    assert(r24Probed.length === 1 && r24Probed[0].includes("__probe_table__"), "rule 24: one more unguarded upsert in ops.pion fails");
    const [firstR24] = Object.keys(R24_UNGUARDED_UPSERT_MOST);
    assert(checkUnguardedUpserts(files, read, { ...R24_UNGUARDED_UPSERT_MOST, [firstR24]: R24_UNGUARDED_UPSERT_MOST[firstR24] + 1 }).some((e) => e.includes("lower it to")), "rule 24: an entry above what its file holds fails with lower it to");
    const firstR24Ge2 = Object.keys(R24_UNGUARDED_UPSERT_MOST).find((k) => R24_UNGUARDED_UPSERT_MOST[k] >= 2);
    assert(checkUnguardedUpserts(files, read, { ...R24_UNGUARDED_UPSERT_MOST, [firstR24Ge2]: R24_UNGUARDED_UPSERT_MOST[firstR24Ge2] - 1 }).length === 1, "rule 24: an entry below what its file holds fails");
    assert(checkUnguardedUpserts(files, read, { ...R24_UNGUARDED_UPSERT_MOST, "packages/store/src/nonexistent.pion#t": 1 }).some((e) => e.includes("delete its entry")), "rule 24: a bogus entry fails with delete its entry");
    assert(checkUnguardedUpserts(files, read, { ...R24_UNGUARDED_UPSERT_MOST, "packages/store/src/nonexistent.pion#t": 0 }).some((e) => e.includes("not a count above 0")), "rule 24: a zero entry fails as non-positive");
    const lock = `[[package]]\nname = "libsqlite3-sys"\nversion = "${R25_ENGINE.sqlite}"\n`;
    const [toml, driver] = [read(R25_MANIFEST), read(R25_DRIVER)];
    const engine = (t, d, l) => checkEngine(t, d, l).map((e) => /\(`(\w+)`/.exec(e)[1]).join();
    assert(engine(toml, driver, lock) === "", "rule 25: the engine as it stands passes");
    assert(engine(toml.replace("sqlite_ffi =", "sqlite ="), driver, lock) === "deps", "rule 25: another SQLite package fails");
    assert(engine(toml.replace("-DSTQ_USE_SF_SQLITE3", "-DOTHER").replaceAll("-DSTQ_USE_SF_SQLITE3", "-DOTHER"), driver, lock) === "links", "rule 25: other C linked fails");
    assert(engine(toml.replace(/\[link\.test\.linux\][^[]*\[/, "["), driver, lock) === "", "rule 25: a test's link is not the apps'");
    assert(engine(toml, driver.replace("cache_size = -16384", "cache_size = -2000"), lock) === "pragmas", "rule 25: another PRAGMA value fails");
    assert(engine(toml, driver + "\n// PRAGMA mmap_size = 1;\n", lock) === "", "rule 25: a comment sets no PRAGMA");
    assert(engine(toml, driver, lock.replace(/version = .*/, 'version = "9.9.9"')) === "sqlite", "rule 25: another SQLite version fails");
  }
  console.log("check-structure self-test: ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = productionSources();
  const read = cachedReader(root);
  const appRead = cachedReader(appRoot);
  const every = assertSources();
  const cells = allSources();
  if (!fs.existsSync(appRoot)) {
    console.error("check-structure: rule 6 reads the app's sources and pion/app/packages is not here (check it out)");
    process.exit(1);
  }
  const appBase = path.resolve(root, "..", "app");
  const appProdFiles = productionSources(appBase);
  const appProdRead = cachedReader(appBase);
  const shipped = shippedSources(shippedPackages((p) => {
    const f = path.join(appRoot, p, "pion.toml");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
  }));
  const repo = (rel) => path.resolve(root, "..", "..", rel);
  // (rules 7, 8, 11 and 25 read files beside this core's: one not here would leave names unclassed or lists unchecked, so stop)
  const need = (rel, rule) => {
    if (!fs.existsSync(repo(rel))) {
      console.error(`check-structure: rule ${rule} reads ${rel} and it is not here (check it out)`);
      process.exit(1);
    }
    return fs.readFileSync(repo(rel), "utf8");
  };
  const routed = routedSources();
  const fns = pionFunctions(files, read);
  const pionNames = pionCallNames(fns);
  const restNames = pionRestNames(fns);
  const names = operationNames(need("shared/ops.ts", 7), pionNames, restNames);
  const classes = JSON.parse(read("scripts/write-classes.json"));
  const specs = read("packages/sync/src/cc_put_specs.pion");
  const writes = checkWriteClasses(classes, names, putOpsOf(specs), TODO_MOST, putOpsOf(specs, "BEGUN_OPS"));
  const errors = [
    ...writes,
    ...[...pionNames.unread, ...restNames.unread].map((w) => `write-classes.json: ${w} is handed the name a call is answered by and reads it in no way rule 7 follows (a \`match\`, an \`==\`, a \`let\` of it as it is, or a call handing it on): read it so, or say in NAME_READ_OTHERWISE why no name it answers is left out`),
    ...Object.keys(NAME_READ_OTHERWISE).filter((f) => !pionNames.reached.has(f)).map((f) => `check-structure.mjs: NAME_READ_OTHERWISE's \`${f}\` is handed no call's name: take it out`),
    ...check(files, read), ...checkAsserts(every, read), ...checkSelfCells(cells, read), ...checkBoundedViews(files, read),
    ...checkReached(shipped, appRead), ...checkListTopic(read(LIST_TOPIC.file)),
    ...checkPersonCrypto(files, read),
    ...checkWorkspaceLockCrypto(files, read),
    ...checkRuntimes(need("shared/shapes/common.ts", 8), read("packages/present/src/present_profile.pion")),
    ...checkDoingRows(files, read), ...checkCallDoing(classes, read(CALL_DOING)), ...checkDoingWaited(shipped, appRead, read(CALL_DOING)),
    ...checkCountedWrites(files, read, countedTablesOf(read("packages/store/src/transcript_room.pion")), triggeredTablesOf(files.filter((f) => f.startsWith("packages/store/src/")).map(read))),
    ...checkStationRowWriters(files, read),
    ...checkSessionTopics(read(PROTOCOL_SRC)),
    ...checkNeverServed(routed, read),
    ...checkChatTitles(files, read),
    ...checkOutlinePlans(read),
    ...checkControlsShowWrites(shipped, appRead, classes, R18_ELSEWHERE, R18_ELSEWHERE_MOST, silentWrites(read(CALL_DOING))),
    ...checkMenuItemsShowWrites(shipped, appRead, classes),
    ...checkMemoryEvents(read(MEMORY_TOLD.file), read(MEMORY_GATE.file)),
    ...checkInsertOrReplace(files, read),
    ...checkWideWithoutRowid(files, read),
    ...checkUntypedBusTopics(read(PROTOCOL_SRC), read(BUS_OUT_SRC), undefined, read(VIEW_PIPE_SRC)),
    ...checkUntypedMost(),
    ...checkBridgeMost(files, read),
    ...checkHonestRatchets(files, read, appProdFiles, appProdRead),
    ...checkViewTopicValueShape(read(VIEW_PIPE_SRC), appProdFiles, appProdRead),
    ...checkTableGeneration(files, read),
    ...checkUnguardedUpserts(files, read),
    ...checkEngine(read(R25_MANIFEST), read(R25_DRIVER), need("client/Cargo.lock", 25)),
  ];
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const listed = Object.keys(OVER).length;
  const bus = busTopicCounts(read(PROTOCOL_SRC));
  const honest = honestCoreCounts(files, read);
  const appRt = appRoundtripHits(appProdFiles, appProdRead).length;
  console.log(`check-structure: ${files.length} production .pion files within ${MAX_LINES} lines (${listed} listed in OVER), no plain vault_secrets reads, no debug_assert in ${every.length} .pion files (pion/rules' among them), no closure kept in a cell naming itself in ${cells.length} .pion files, bounded views reading what is kept alone, every gated read asked by the app (${shipped.length} shipped sources) and the list read of what is kept, ${names.size} operations and calls each classed once (${(classes.todo ?? []).length} todo), rows on doing put by cc_call_doing.pion alone, its policy of every write decided and every call the app waits for there put there, no counted row kept by an ignored insert, a person's lock verified through the core's cache and no lock's signatures checked with the workspace crypto made without it, ${SESSION_TOPICS.length} topics addressed to a session, no route no station serves in ${routed.length} .pion, .c and .h files, a chat's title said by ${TITLES_SRC} alone and a row's named read by ${NAMED_READERS.length} sources, every shipped control showing a write of its own on its way, every event the stream's memory takes let through to it, no INSERT OR REPLACE past R20_REPLACE_MOST (${Object.keys(R20_REPLACE_MOST).length} file tables), no wide WITHOUT ROWID table past R21_WIDE_WITHOUT_ROWID (${R21_WIDE_WITHOUT_ROWID.size}), no untyped bus topic past R22_UNTYPED_TOPICS (${bus.typed} typed, ${bus.untyped} untyped of ${bus.known}), ${R22_BRIDGE_MOST} typed_*_from_base bridges in core_bus (honest: cb_json_fn ${honest.cbJsonFn}/${R22_CB_JSON_FN_MOST}, cb_pub_bridge ${honest.cbPubBridge}/${R22_CB_PUB_BRIDGE_MOST}, tv_decode ${honest.tvDecode}/${R22_TV_DECODE_MOST}, app_roundtrip ${appRt}/${R22_APP_ROUNDTRIP_MOST}), no hand-written .table_generation( past R23_TABLE_GEN_MOST (${Object.keys(R23_TABLE_GEN_MOST).length} files, ${Object.values(R23_TABLE_GEN_MOST).reduce((a, b) => a + b, 0)} calls), no unguarded ON CONFLICT DO UPDATE past R24_UNGUARDED_UPSERT_MOST (${Object.keys(R24_UNGUARDED_UPSERT_MOST).length} file tables, ${Object.values(R24_UNGUARDED_UPSERT_MOST).reduce((a, b) => a + b, 0)} writes), the apps' SQLite the one R25_ENGINE says (${R25_ENGINE.sqlite})`);
}
