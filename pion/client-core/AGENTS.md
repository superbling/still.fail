# Working in `pion/client-core` (for agents)

Pure-Pion client core workspace on `pion/base` and `AFK-surf/pion-packages` tags, for two goals:

1. Strongly typed, immutable domain structures, zero-write cold chat open, and zero-serialization `FrameOutbox[T]` for the Invar render thread.
2. A removable thin JSON protocol adapter (`packages/protocol`) and C ABI bridge (`packages/core_abi/native/core_pion.c`) implementing `packages/core_abi/native/core_api.h`, every app's one core header.

See the root `AGENTS.md` for references to client/core-ts. Follow the local rules in `packages/store`, `sync`, `views`, `vault` and `core_runtime`.

## Packages

- `i18n`: the words people read, in their language (`tr`, `tr_branded`, `client/i18n/brand.ts`).
- `outbox`: `FrameOutbox[T]`, the typed core-to-frame batching queue.
- `session_state`: where a `RawSession` stands, never asked of a page's `ShownChatAgent`.
- `store`: the account's SQLite (schema, chat list, transcripts, `MdStore`, prefs).
- `protocol`: `CoreRequest` / `CoreEvent` / `Topic`, the JSON wire codec (`shared/topics.ts`, `shared/shapes/`), keyed deltas, topic policy and the local router.
- `views`: pure view projections, the safe-mode lock state machine and the rows each page reads.
- `present`: what `sync` shows from its inputs alone. It has no state, database, station or clock. It imports only `account_rules`, `base_codec`, `core_bus`, `crypto`, `i18n`, `mermaid`, `protocol`, `qrcode`, `regex`, `session_state`, `usage_summary`, `views` and `words`.
- `sync`: `ClientCore`, the sync engine, the optimistic outbox, station transports and every call and topic (`cc_*.pion`); the accounts kept apart and the writes shown at once: `packages/sync/AGENTS.md`.
- `core_runtime` (standalone, outside the workspace's tests): the real `core_api.h` engine, its natives and the device's storage.
- Standalone native C hosts build `core_runtime_direct` so they link `sql_native`. Keep `core_runtime` independent of that driver for the WebAssembly worker and tests with `sqlite_shell`.
- `core_abi`: Pion-side bridge types and `packages/core_abi/native/core_pion.c`.
- `core_bus`: frames handed to a native app's UI as `Send` values (`core_runtime`'s `bus_out.pion`), never changed after.
- `sql_native`: an app's own SQLite (`sql`'s driver on `sqlite_ffi`), installed by each host. Hot reads take columns where they stand (`Sql::query_each`).
- `vault` (package `vault_core`, `packages/vault/AGENTS.md`) and `passwords` (package `passwords_core`, `packages/passwords/AGENTS.md`): the vault's and a third-party password manager's cryptography as pure steps. No IO in either; every secret and derived key in hand is wiped.
- Test drivers only: `core_gate`, `live_shell_smoke`, `alloc_gate` (`--profile=alloc,rc`).

## Rules

### The core's design

- Pushed, never polled: what changes is told by cloud `/v1/events`, a station's `/events`, a link opening again or a page first showing it (root `AGENTS.md`). A timer is only for a backoff, a deadline, a debounce or a live on-screen sample (link speed, wait counters) while shown.
- Cache first: each signed-in account owns one SQLite database with one writer and forward-only migrations; topics read SQLite, never the network.
- One sync owns all traffic: a page and `client.focus` only raise priority; subscribing opens no request. A station's latest, unread and working chats come first, the rest idle (giving way to anything asked) and only for the workspace in view (others keep their first layer and live events; with `otherWorkspaces` off, none till seen or held bar a focused `station`). Read only while shown: usage, archived chats, what no event log keeps (screens, terminals, logins, transfers, rigs, devices), agents' transcripts and live events.
- Actions never wait for the network: applied at once (outbox, pending chat, kept rename/pin/archive overlays), tracked on `doing`, rolled back with an error on failure; an archive whose station is not reached is held and sent as its link comes up, across a restart. Local items match station items by exact `clientKey`, never by guessing.
- Workspaces are isolated from each other. File readers share kept bytes and in-flight ranges of the same version.
- Databases the TypeScript core wrote are opened in place (the web's, an old app's): keep `md_key`, `entry_min_rows` and every table, trigger and index (but `chat`'s) as it made them (`test/fixtures/ts-core-made.json`, `core_gate perf`), so none is made again. A table only this core keeps, derived from a shared one (`thread_digest` of `thread`), stands only where the source's triggers drop its stale rows.
- Lengths, slices and regular expressions are read in UTF-16 units as JavaScript reads them (a slice cutting a surrogate pair keeps U+FFFD for its half), each regular expression written out by hand as JavaScript's engine reads it (`\s`, `.`, `\d`, `\b`, `/i`); letters' case is folded in ASCII alone, doubles computed as JavaScript does: the web, the station and older apps read the same values.
- Generated sources are never edited by hand; rerun their generator and its `--check`: `packages/i18n/src/catalog_gen*.pion` and `station_codes_gen.pion` (`node scripts/gen-pion-i18n.mjs --client-core`), `shapes_gen.pion` (`gen-pion-shapes.mjs`, from `shared/shapes/schema.ts`), `hub_open_contract_gen_test.pion` (`gen-hub-open-contract.mjs`, from `test/fixtures/hub-open.json`, the Hub OPEN contract the station's `hub-streams.test.ts` sends too), `unreached_topics_gen_test.pion` (`gen-unreached-topics.mjs`) and `gen-tofu-vectors.mjs`'s (all in `pion/client-core/scripts/`). What the TypeScript core's generators wrote (`mermaid_widths_gen.pion`, `math_font_gen.pion`, the `*_parity*_test.pion` and `*_vectors_test.pion` data) is kept as the source now and changes only with what it says (a font, a table); `gen-math-font.mjs --check` holds every glyph to an outline the UIs hold.

### What a topic sends is bounded

- The app parses core messages on its frame thread: a value is up to 32 KB, a change 4 KB (`core_gate pc-scale`), but what `core_bus`'s `is_view_topic` names goes whole. A chat frame may carry 16,384 bytes of placed preview originals beside its JSON, counted too.
- List items carry only what their rows show; detail pages subscribe to per-item topics. Press-only data is read on press from SQLite and its panel opened whole once answered. A topic dropped (`keep`) and asked again (`have`) is answered `same` or a delta against what was kept, held to the delta bar.
- Values conform to their declared shapes (`shapes_gen.pion`), stripping fields only the core reads; topics with different fields get separate shapes. Picture bytes never go in a topic value: a token, the bytes fetched beside a call. A new station notice is coded and rendered by its code.
- Read work follows sent work: answering a query or applying a sync cause reads at most 2x what it sends or writes (or 8 KB) and stays constant as the workspace grows 3x (`test/pion-scale-gate.test.mjs`, `core_gate view-work`, `core_gate pc-scale`, `core_gate budgets`, whose known lists only fall).
- `sensitive` topics, kept values stripped of logins, `authGen` / `vaultGen` and a protected write's `CallAuth`: `packages/core_runtime/AGENTS.md` (Authorization and what is kept).
- An account keeps a gate for each of the cloud's rate limits (`cc_account_limited.pion`), closed until its `Retry-After`: that bucket's background reads wait behind it, each asked once as it opens; one gate never holds another's reads, and what a person asks is never held by one.
- `shared/shapes/schema.ts` is the contract the web's types are made of (`scripts/shapes.ts`): edit the source and run the script, never the output.

### What is kept

- A kept record that cannot be read, or is not of the shape written, is never taken as none: nothing is written over it, and what depends on it waits or refuses. A write reads again first, and a write that cannot be written down fails: it is never answered as done.
- Writes of one record go one at a time, each in a turn of its own, each answered before the next. A read begun before a write never puts what it read over it.
- Personal locks, moved state and ADB grants verify via `vault_verify_host.pion` (`device/verified`), never another cache or none (`check-structure.mjs` rule 12).
- A key or seed is made only where none is kept, never where one could not be read. The box key (`user: true`) is never read in the background. Every secret in hand is wiped as it is let go of, as the account goes and as the session stops.
- The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document (`scripts/check-structure.mjs` refuses `get_account_doc`/`put_account_doc` of it), `account.doc` answers `null` for it, and `vaultItems` lists only the encrypted vault's items. Tests plant such a document and check that none of it comes out.
- An account rebuild: sync the local action and preference rows into its flag (`db-damaged/<name>`) before deleting the database; a retry reads them there. Restore them and the import stamp in one transaction, checkpoint, clear the flag. It holds personal data: sign-out stays owed until both are gone. Where the old Rust database exists, keep a signed-out receipt: never import it again. A former-history import publishes its receipt only after its checkpoint.
- `secure.delete` leaves `<data>/secure/<hex>[.user].deleted`, so Electron's sealed file never brings a key back. A migration's write-back, a set and a delete run one at a time under `cs_keep_lock`, never held while the person is asked.

### What a call acts under

- After each wait, recheck the account and turn, workspace (held and not awaiting reconfirmation), `authGen` / `vaultGen`, station link, read or write permission and `PendingAuthConfirm`. On failure, stop, answer `auth_stale` (or the call's refusal) and drop late replies. Never dispatch a request whose capability changed while queued. A link change alone leaves sent project writes awaiting their transport result (see `packages/sync/AGENTS.md`).
- A station request that may have been sent but has no known answer is never taken as refused: it is held until the station says what happened.
- Every station write says a key of its own (`with_write_key`, `requests.ts` `#head`) unless it only reads: done once
  however often it comes, and one the Hub could not carry goes on the P2P link (`hub_can_fallback`).
- `chatWatch` follows at most three running agents of the watched chat even while the app is hidden, over the existing transcript stream; its watch is let go as the last subscription ends, the chat leaves the list or access is lost, and a chat is declared absent only after the workspace roster and the first chat list came.
- Last contact writes, where a page is (`client.focus`, `chat.place`), settings (`prefs.set`, `keys.set`: the device's record first; `notify.set`) and draft edits (`composer.*`, `draft.put`) use the delayed SQLite commit; what no draft keeps writes nothing. A station's cadence timer saves its latest observation. Link teardown, account switch and stop commit pending contact writes.
- The prefs are the device's one record (`prefs.ts`): mounting an account, or the signed-out database, puts the device's over that database's, but its own workspace in view.
- Routing a page to an account's slot (`slot_routing.pion`) answers as `cloudSync.workspaceError` does whatever the number of accounts running: once every account answered and none reaches the workspace, each page of it is told what `test/fixtures/unreached-topics.json` says (every scoped topic): refused `not_found` (`UNREACHED_NOT_FOUND`), a watched chat's `{ authorized: false }`, or the primary's own answer, and what was refused or waiting is said again after each authorization boundary (the app drops what a boundary covers). An account runs in one slot at a time, and a slot let go of says nothing more and never takes the device's station mesh.

### Pion

- A production source (`packages/*/src/*.pion`, not `*_test.pion`) is at most 1,500 lines: a new topic or call is a function of its own in its domain's file (`cc_topics_*.pion`, `cc_calls_*.pion`), and a domain that outgrows its file is split into files of the same package. `scripts/check-structure.mjs` (run in `pion-ui.yml`'s `pion-ui-check`) fails a file over it unless listed in its `OVER` with the most lines it may have, which may only fall.
- Pion counts references and collects no cycles: a loop of steps is a call of its own each, over a small private struct of what it carries, or handed its next step (`loop_int`, `loop_unit` in `sync`), never a closure kept in a cell it reads itself back from (`step[0] = fn(…) { … (step[0])(…) }`, `let mut f = fn(…) { … f(…) }`), which keeps it and all it captured until the process ends (`scripts/check-structure.mjs` refuses both in every `.pion` file under `packages/`). What a call holds while it runs is let go of as it ends.
- No package here or in `pion/rules` calls `debug_assert`, which `pionc test --release` leaves out (`scripts/check-structure.mjs` refuses it): tests check with a `panic` of their own, and `pion-ui.yml` runs this workspace's and `pion/rules`' tests as `--release` builds alone.
- A test needing real SQLite (triggers, constraints, an older core's rows) runs the core on `sqlite_shell`
  (`[dev-dependencies]` alone); `SimAccountDb` knows only the statements it was written for.
- Property and command-sequence tests use `prop` (`pion/base/packages/prop`) from a package's `[dev-dependencies]` alone. A command test's steps carry every choice they make (which pending call, socket or stream, the fault, the clock's step), never drawing from the runtime's `rng` as they replay, so a shrunk case still means what it said; a failure's `PROP-FAIL` steps are pasted as a fixed replay (`prop::replay_commands`).
- Use qualified `crypto::sha256_hex` / `crypto::sha256` (an unqualified `sha256_hex` is shadowed in `pionc 0.1.0`).
- `test/core-alloc-gate.test.mjs` holds hot-step counts to `test/core-alloc-budget.txt` (conflict: take main's, rewrite keys via `scripts/alloc-budget.mjs`). Counts only fall per corpus (a new corpus resets on one toolchain). Shared constants (`shapes_gen.pion`) are never written: threads read lock-free.

### Words

- Every user-visible word is `i18n::tr(lang, "<key>", …)` (or `tr_branded` where still.fail's name depends on the cloud) with the catalog's key for that output, and `lang` threaded from `ClientCore.lang`. Name every key whole (a table or a `match`), never `"prefix." + x`, and use no string interpolation (`\{…}`) in a scanned source: `scripts/gen-pion-i18n.mjs` refuses those, a literal key missing from the catalog, a plain `tr` of words naming still.fail (use `tr_branded`), and a test's key no production file names. Rerun the generator after adding a key.
- A Chinese, Japanese or Korean literal in a production source stands in `scripts/pion-core-words.allow` (which only falls) or carries `// non-ui: <reason>` (`node scripts/i18n-words.ts --target pion-core`).

## Verify

- `pionc fmt --check pion/client-core`, `pionc check --json pion/client-core`, `pionc test --json pion/client-core` (on a Mac behind `pion/client-core/test/mac-sqlite.sh`: Apple's SQLite fails some)
- `node scripts/gen-pion-i18n.mjs --check` and each `pion/client-core/scripts/gen-*.mjs --check` for what you touched, and `node pion/client-core/scripts/open-o1-guard.mjs --check` after a change to the store's schema
- `core_gate perf`, `core_gate budgets`, `core_gate view-work`, `core_gate pc-scale` (`pionc build --release pion/client-core/packages/core_gate`), `cd pion/client-core/test && node --test core-alloc-gate.test.mjs` (no `pnpm`), and from the root `node pion/client-core/scripts/core-perf-bench.mjs --self-test`
- `node --test pion/client-core/test/live-contract-cloud-station.test.mjs` (`pion-ui.yml`'s `pion-client-core-contract`): a new request the core sends the cloud or a station is added there
- `node --test pion/client-core/test/shell-contract-parity.test.mjs` (`pion-ui-check`) after changing what a shell network op is sent (`net_ops.pion`, any Pion caller) or reads (`client/shell/src`)
- `pionc build --target wasm32` of `pion/client-core/packages/sync`, `views`, `present`, `vault` and `passwords`
