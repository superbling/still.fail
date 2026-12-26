# Working on monoid (for agents)

These rules apply to the whole repository. Each part has its own `AGENTS.md` beside its code, loaded when tools touch that directory.

## The parts

monoid (also built as still.fail, the same code under its other name: `client/i18n/brand.ts`) runs coding-agent sessions in team chats (Slack, Feishu, Comma, and its own chats) on user-owned **stations** driven by Claude Code, Codex, and other runtimes.

- `station/`: what a station runs with and is held by: its agents' scripts and skills (`station/assets`, shipped beside the Pion station by `scripts/station-bundle.sh`), prebuilt native parts (`station/native`), tests, their fakes and fixtures. The station itself is `pion/station-host/`, on `pion/station-main/`'s packages, with the reader/builder `stillfail-pion` (`pion/station`). It holds chats, sessions, agents, jobs, and accounts over the mesh.
- `cloud/`: Cloudflare Workers for accounts, workspaces, member credentials, and relays. People only.
- `pion/client-core/`: the client core (accounts, station links, SQLite cache, views), the one every app and the web run (the web in its tab worker, `web/src/core/pion-worker.ts`), behind `pion/client-core/packages/core_abi/native/core_api.h`. UIs only render it. `client/shell` (Rust) is native IO, `client/iroh-wasm` is browser iroh, `client/i18n/catalog` holds shared zh/en strings with matching keys.
- `pion/app/` + `pion/ui/`: the single app for Android, iOS, macOS, Windows, Linux, and web, hand-written pure Pion on `AFK-surf/invar` (`pion/ui` its component library). Every beta and stable ships it. Its sources are first-class: edited by hand, never generated from anything (`pion/app/AGENTS.md`).
- `pion/plugin_sdk/`, `pion/plugin_registry/`: pure-Pion plugins: the `monoid-plugin-v1` protocol, guest SDK and test host; a workspace's installed plugins (registry, owner approval, mesh sync), linked by clients and by `pion/station-host/host_plugins`. Their CI is `pion-plugin-sdk.yml` and `pion-plugin-registry.yml`.
- `web/`: web host for the app (`web/app.html`, `web/src/app`), Preact pages, and `web/ui`. `apps/extension` sends browser pages to a chat.
- `website/`: official site. `pion/rules/`: shared lock and vault rules, native in Pion and Wasm in the cloud and the tests. `scripts/`: checks, releases, CI plan. `vendor/`: patched upstream code (see its README).
- `docs/`: build, run, and operate guides (`docs/development.md`, `docs/operations.md`, station setup notes) and release notes. Design lives in code comments and `AGENTS.md`. A comment naming another `docs/` file refers to a design doc deleted in #4614 (`git show ec9da461f6^:docs/<name>.md`), which stays its format or protocol spec.
- References to the retired MoonBit rules sources in comments and proofs point to `git show 093ce4de50:rules/<path>`. Follow `pion/rules/AGENTS.md` for the current protocol.
- A comment or rule naming client/core-ts (a file of it, its tests, scripts, `rules-frozen.js` or AGENTS.md) means the TypeScript client core deleted once the web ran the Pion core too (`git show fc6fef1bae:client/core-ts/<path>`), which stays the reference for what the Pion core took over: its rules live on in `pion/client-core/AGENTS.md` and the packages' own.
- A comment naming station/mb (a `.mbt` file, its front, its reader) means the MoonBit station deleted with the MoonBit reader (`git show 3b36e2af87:station/mb/<path>`), which stays the reference for that format or protocol.
- A comment or rule naming station/src (a file of it, or an AGENTS.md there), or a test or helper of station/test or station/side that is not there, means the Node station deleted once every release ran the Pion one (`git show 25e05e6735:<path>`, tag `station-node-src-final`), which stays the reference for what the Pion station took over, the rules of its AGENTS.md files too. No code goes back there (`scripts/station-support-apart.ts`).
- A comment naming libs/base or libs/client-core (an `.mbt` file of theirs) means the MoonBit base and client-core slice retired for `pion/base` and `pion/client-core` (`git show a6dbea3939:<path>`), which stays the reference for what it describes.
- A comment naming client/hermes-host's android_core.c, linux_core.c, win_core.c or engine/ (engine.cpp, engine.h) means the Hermes core hosts deleted when the native apps other than iOS's took the Pion core alone (`git show 8c9c4621c3:client/hermes-host/<path>`); one naming its apple_core.mm, core/, or the switch between two cores an iOS app carried, means what was deleted when iOS took the Pion core alone too (`git show d2f80c6ace:<path>`). Both stay the reference for the files, keys and calls the Pion core took over.
- A comment naming apps/mbui, libs/ui, libs/comma-ui or pion/tools/mbt2pion-monoid (an `.mbt` file of theirs, a generator, script or e2e flow of theirs), the MoonBit app or UI, or a file of the app's packages or scripts without its prefix (core/client.mbt, sfbase/rows.mbt, host/core_api.h) means the MoonBit app, its UI framework and the transpiler retired when `pion/app` became the app (`git show af89872290:<path>`; `git ls-tree -r af89872290` finds its path), which stays the reference for what it describes. Invar is that framework ported to Pion: a name or file a comment gives as Invar's is in `AFK-surf/invar`. The `.pion` files the transpiler first wrote are edited by hand now.

## These files are kept true

- Update any `AGENTS.md` made untrue by a change in the same change. `scripts/check.sh` rejects missing paths.
- Put unchecked owner rules and non-obvious pitfalls in the narrowest directory's `AGENTS.md`, once, concisely. Do not repeat code or comments. State the rule and its reason without attribution or date annotations.
- An `AGENTS.md` holds rules only: never an inventory of files or functions, test counts, a build status, a list of gaps or a wave's progress (what a source does goes in its own head comment). Every rules file a session touches is handed to its agent, so each stays within 16 KB (`scripts/agents-paths.ts`; files from before may not exceed their recorded ceiling).
- Pair every new directory `AGENTS.md` with a one-line `CLAUDE.md` containing `@AGENTS.md`.

## Changes, checks and CI

### Pull requests and evidence

- Open one PR per request from `origin/main`. Split only when a maintainer asks. External contributors open one PR per issue.
- Squash each task into one commit before its first PR. Append commits after that without squashing.
- For requests from still.fail, use the requester's GitHub account when local `gh` has it. Otherwise use CommaBot and add `Co-authored-by: Name <requester-email>` to commits. For other sources, use the existing `gh` identity without CommaBot.
- End the PR description with the model(s) used and test frameworks run.
- Attach before-and-after images for UI changes, plus a short video for animation or timing changes. Upload evidence to GitHub and link it in the PR. Never commit PR-only assets.
- `main` deploys beta every half hour (`.github/workflows/pipeline.yml`, `scripts/plan.sh`), so keep `main` releasable. Bug fixes merge once latest checks pass. Product or visible changes need owner approval.

### Commit and pull request messages

- Follow `.agents/skills/ste-writing/SKILL.md` for commits and PR text. Write PR titles and descriptions in English. Use `{type}({scope}): {description}` for commit subjects (for example `feat(server): add mesh routes`).
- Omit specific file paths from commit and PR messages unless needed. State the overall change in plain, concise language.
- Add trailers only for user-visible changes (`scripts/changelog.ts`): `Changelog:` in Chinese (`修复：…`, `新增：…`, `改进：…`), `Changelog-parts:` (`station`, `web`, `android`, `desktop`, `cloud`), and `Fixes: FB-<n>`.
- For gated features (`shared/features.ts`), add `Changelog-channel: beta` for `beta` or `betaOnly` experimental features. For experimental features, name where to enable them (`新增：实验性功能「对话列表看板视图」中，…`). Write a stable line when opening to stable. Override prior lines in `docs/changelog-notes.json`.

### Checks and compatibility

- Run `sh scripts/check.sh full origin/main..HEAD` (narrow with `STILLFAIL_CHECK_PART`) for the part you changed before a PR. Git hooks run quick checks, and CI runs full checks.
- Add `Stable: yes` only for urgent fixes that cannot wait a day for stable (crash, data loss, lockout, broken updater). `.github/stable-plan.py` cherry-picks only those onto yesterday's `main`.
- Older stations and newer cores coexist. Drop compat shims 7 days after replacement ships, raising `OLDEST_CORE` (`pion/station-host/host_mesh/src/member_builds.pion`) and `OLDEST_STATION` (`pion/client-core/packages/sync/src/station_build.pion`). Migrate DBs forward only. Keep existing commands and shared links working.
- Update both `web/public/privacy.html` and `web/public/en/privacy.html` in the same PR for new data, third parties, or retention changes, and set their effective date to the day they go live. They go out with the cloud, to everyone, so they must be true for every version still released, the last stable as the beta: say from which version a change holds and what earlier ones do (`scripts/privacy-page.ts` refuses a silent rewording). Words for what the cloud newly collects go live before the collecting or with it.
- A generated file that several changes extend (a catalog, a word table) holds one entry a line in key order, and no line that sums the others (a count, a packed whole, a split by count): two changes that add entries in different gaps must merge into what the generator writes, or each costs a rebase and a CI round (two in one gap conflict: git cannot order them, and the merge stops rather than write what the generator would not). Its generator's test merges such changes with git.
- Keep tests deterministic with test clocks and simulated networks (`docs/development.md`). Never add sleeps, retries, or longer deadlines (the tests' waits on the wall only fall: `scripts/test-sleeps.ts`). Put non-deterministic checks in `scripts/side.sh`. Never rerun a flaky check green: find and remove the uncontrolled input.

## To people there is one safe mode

- A person's own lock is the root of trust for their devices. A workspace lock keeps the roster (members, stations) and follows each person's lock for their devices.
- Never ask people to tell the two locks apart. Keep 安全模式, 受信任设备, and 批准 as one flow. Never send people to 个人锁 to enter a workspace or name it where the workspace lock appeared.
- Only a person changes their own devices. Owners and admins remove a member, never someone else's single device.
- Safe-mode members get a personal lock automatically (`pion/client-core/packages/sync/src/cc_own_lock.pion`, `pion/client-core/packages/views/AGENTS.md`) with no re-approval. Do not widen that rule (never by device id, never the approver of a device already on the lock), and do not narrow it without owner approval.
- Every error, refusal, and wait tells the person what to do next. Leave no dead ends.

## No polling between still.fail's own parts

`pion/client-core/`, the station, and `cloud/` never poll each other on a timer. The owning part pushes changes over existing sockets (`cloud/src/types.ts` `/v1/events`, station presence socket) or event streams. Readers read on notification, on first show, and on reconnect. Never long-poll: serve a stream.

Allow a timer only for: heartbeats or pings, local machine sampling (CPU, memory, network), failure retries with backoff or timeouts/deadlines, burst debouncing, or external systems without push (registries, provider quotas, third-party feeds).

`scripts/check.sh` rejects new timers in `pion/station-main/packages/` and `cloud/` unless marked `timer:` with the reason (the core's own rule: `pion/client-core/AGENTS.md`). Drop old-part support rather than poll it.

## No way into a station from outside

still.fail has no public entrance. A station is reached only over the mesh (`pion/station-host/host_mesh/`), admitting workspace stations by key and members by cloud-signed credentials (and, for unlocked workspaces with optional Monoid Hub enabled, over the station's outbound ML-DSA-87 authenticated WebSocket to the trusted Hub; locked safe-mode workspaces stay strictly mesh-only). All other station listeners stay local (`127.0.0.1`, Unix socket, or launcher fd). Never add bind-address settings, tunnels (Tailcat, ngrok, cloudflared, Tailscale funnel), port forwards, or inbound webhooks. Stations connect outbound to cloud, Slack Socket Mode, Feishu, Telegram's Bot API, and Comma.

`cloud/` stores no chats and proxies no station requests, with one narrow exception for organization-managed `agent` stations (`org.managed && org.mode === "agent"`): the cloud may relay allowlisted, bounded, zero-persistence `org_rpc` (`accounts.*`) request-reply frames over the station's outbound presence socket for the organization console (`org.monoid.build`). It never stores credentials, chats, or sessions, and `org_audit` redacts all secret values. `scripts/check.sh` rejects non-local listeners and tunnel names in `pion/station-main/packages/`, `station/native/` or `cloud/`.

## The cloud is the account system and untrusted lock coordinator

Only accounts, sign-in, organizations and their audit logs, workspaces, members, roles, invitations, station lists, credentials, lock/safe-mode CAS coordination, and explicit workspace-level external integrations (`workspace_l4es`, `workspace_garden`; never a generic secret store) depend on `cloud/`. Chats and vaults flow over the mesh and work with the cloud down (already-pinned devices and stations keep reading and verifying offline; only lock mutations require `cloud/`). Relays carry only end-to-end encrypted packets. Push notifications (`cloud/src/push.ts`) are the sole exception.

Put no chat, vault, or moved-statement body data in `cloud/`, but an owner's `succeed` body (`{ws, kind, from, successor, prev, salt}`, naming no person) and their own person log committing to it (as the cloud keeps person logs anyway), carried with the linear chain that replaced a moved one. `cloud/` coordinates personal locks (`Account` DO `/v1/me/personal-lock`, linear CAS with explicit `replace`, `reconcile` for a same-root fork the rules' fork choice settles, and `409` `{ head, entries }`) and workspace locks (`Directory` DO `/v1/workspaces/:id/lock`, linear CAS and `409` `{ head, entries }`, `cloud/AGENTS.md`), pushing `personal_lock` and `workspace` `lock` events on `/v1/events`. Client cores (`pion/client-core/packages/views/AGENTS.md`) commit all lock mutations to `cloud/` CAS first (failing closed when `cloud/` is unreachable, re-verifying and re-signing on 409 conflicts, never queuing uncoordinated offline forks) and fast-path forward to reachable stations. Organization workspaces trust the cloud for membership and do not support workspace locks. A locked workspace cannot join an organization. Locks never trust the cloud: only device signatures decide, verified and pinned monotonically by devices and stations.

Lock threat model (`pion/rules/protocol/lock.spthy`): adversary is cloud and other stations; only device signatures decide. Cloud gives anti-fork coordination only, never trust. Hand unresolvable conflicts to the person with a way out.
