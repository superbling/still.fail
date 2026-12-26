# Working on still.fail cloud (for agents)

- The cloud keeps accounts, sign-in, plans, organizations, audit logs, workspaces, memberships, invitations, credentials and revocations.
  Count referral keys only on first station enrollment (`src/directory/referrals.ts`).
  Stations are full or tasks-only. List personal rigs with their owner. Only the owner's signature grants use. The machine checks
  it, regardless of the cloud listing (`station/AGENTS.md`). Keep organization station ownership separate from
  workspace bindings. Only manager GETs include workspace warnings.
  Scope provisioning keys to a workspace (`pk:<id>`) or organization (`opk:<id>`) until revoked, expired or
  their scope is deleted. Only the provisioning API accepts them. The cloud also keeps
  still.fail's relays: its own (`RELAY_URL`) and a list its operator keeps as it runs, never a deploy's config, a relay putting itself on it only with a token the operator
  made for it (`src/relay-registry.ts`), so deploying a relay puts it on no cloud's list. An enrolled IPv4 relay whose row
  has an operator-configured `move_to` allowlist may move its own URL to an allowed target IPv4 (or IPv4:port) via
  `x-stillfail-relay-now` on `POST /v1/relays/load` when the request comes from that IP and the previous URL has been quiet. A workspace's own relays and the ways it turned off are its stations'
  (`pion/station-host/host_mesh/src/ways_sync.pion`): what is kept of them here is for the stations and devices from before, and for a
  browser or a device that reaches no station yet (its relays only `/v1/me` names), told to stations once as their
  first. The stations say theirs on their presence sockets (`ways.put`), the newest record kept (`#waysPut`). A
  station's chats, sessions, runtime accounts and usage are the station's; the cloud never holds them nor passes a
  request on to a station (the root AGENTS.md, No way into a station from outside), except for the narrow zero-persistence
  `org_rpc` (`accounts.*`) pass-through on org-managed `agent` stations (`src/station.ts`; no zero-trust for enterprise orgs).
- The API Worker supplies the compiled rules module at startup. Keep Wasm instantiation and RNG calls out of module evaluation.
- Workers, each deployed on its own (`deploy.py` lists them, `wrangler*.jsonc` route them): the API
  (`src/index.ts`), the relay (`src/relay-worker.ts`: deploying it drops every relay connection, so it is deployed
  only when changed), the static web, admin, preview, status and site. Keep
  Worker, Durable Object, bucket and secret names unchanged to preserve data.
- `src/directory.ts` (one SQLite Durable Object, `primary`) is who belongs where, every change one transaction: the
  rows stay together, as splitting them would make most changes span objects. What grows with devices, stations or
  requests is kept off it: a device's `/v1/events` socket is on its account's object (`src/account.ts`, also its
  sessions and whether it is let into the test channel), a station's presence socket on the station's own
  (`src/station.ts`, also whether it is enrolled). After each change the Directory tells those objects from an outbox
  (in order, again until it gets there); whatever keeps someone's access is awaited before the answer. A hint to
  read again that a reconnect or the next one makes up for (a release out, the console's minute) is sent once,
  outside the outbox: each write delays Directory replies at the storage output gate.
  For the same gate what is only read by the day is held in memory and written together, at most every ten
  minutes by the cron's minute and at once by what reads it: the calls counted (`keepCounts`, `hits`) and the devices
  that asked for credentials (`src/directory/locks.ts` `flushDevices`, `devices`), so a credential writes nothing.
  `DIRECTORY_SOCKETS=primary` puts the sockets back on the Directory, the way back while nothing else depends on the
  objects. Whether a station is up is not the cloud's to say: devices find out over the mesh.
- A member's credential is a JWT the cloud signs (Ed25519, 30 days, bound to the device's key); stations check it
  offline with the key the presence socket's `state` frame gives, so a signed-in device works with the cloud down.
  A relay token (`src/grants.ts` `signRelayToken`, its own `typ`, bound to an endpoint id) rides with each credential
  and on each station's presence socket (`relay_token`): still.fail's relays check it offline (`docs/operations.md`).
  A station's membership token (`membershipFrame`, its own `typ`, `aud` the origin it is told on) names its whole
  workspaces whose lock lets it in (`lockAllowsStation`; never a rig's, never a moved lock's), so a station of another
  workspace checks it offline with the same keys. It lasts ten minutes, the most a station taken out and cut off can
  show an old one: given (`src/membership.ts`) for the state as it is now, as the socket opens, as that state changes
  and at half its life, a signing that finished after a newer one was asked never sent.
  Monoid Hub configuration (URL, `off` / `allowlist` / `all` rollout mode, per-workspace `hub_enabled`) and its
  dynamically generated ML-DSA-87 signing seed (with 24 h overlap key rotation) live in `Directory` SQLite
  (`src/directory/hub.ts`), never in Workers env vars; public keys live at `GET /.well-known/monoid-hub-keys`, changes push via `state.hub` and admin/member sockets, and stations/clients mint `monoid-hub+jwt` via `POST /v1/stations/hub/token` and `POST /v1/hub/token`.
  Hub pods send operational counters to `POST /v1/hub/load` and serverless wake requests to `POST /v1/hub/wake`.
  Hub's final wake reads sandbox diagnostics unless it looked up the ID (3 s of 15 s). Never expose token or target.
  Both routes authenticate Hub pods with zero static secrets: Hub signs short-lived, request-bound ML-DSA-87 JWTs
  (`monoid-hub-service+jwt`, bound to `aud`, `htm`, `htu`, `bsh`, and `jti`), and Directory fetches and caches Hub's
  ML-DSA-87 public keys from `<hub_config.url origin>/.well-known/monoid-hub-identity` behind a config-version fence
  (`src/hub-identity.ts`, `src/directory/hub.ts`), recording wake `jti`s in `hub_wake_jtis` to prevent replay.
  RelayLoad keeps two samples per pod and eight days of minute history. UTC-day totals are kept separately so a
  long gap within one day still counts toward that day without a rate. RelayLoad notifies connected admin consoles.
  RelayLoad also keeps eight days of client performance and network aggregates from accepted client trace batches.
  The network dimension uses only the Worker's country and carrier. Aggregate rows carry no trace or account IDs.
  Hub and client metrics each coalesce notifications for a minute, with independent due times on RelayLoad's shared alarm.
  Workspace L4ES (`src/l4es.ts`, `src/directory/l4es.ts`): OAuth 2.0 confidential client (`oauth4webapi`, `client_secret_basic`, PKCE S256, RFC 8414/7009), no IdP or pasted tokens. No exchange at `/v1/l4es/callback`. Core calls `/l4es/finish` (RFC 9700 §4.7), cloud seals tokens (`src/sealed.ts`). Only API Worker calls L4ES. Directory gives clients no tokens.
  L4ES keeps old tokens. On replacement, disconnect or workspace deletion, triggers queue them in `l4es_retired` for immediate and cron revocation.
  Serverless (Linux custom image `station/l4es`, macOS boot command): wake by stored `(station, provider, sandbox_id)`, never station claims. After enrollment recover missing IDs by name and verify workspace metadata. Other uncertain creates stay `failed` for manager retry. Cron fails unjoined stations (`settleStarting`). `force` removes unreachable stations locally without L4ES. `managedGuard` blocks disconnect and workspace/account deletion while managed stations remain.
  A workspace's Monoid Garden binding (`src/garden.ts`, `src/directory/garden.ts`, `workspace_garden`, `garden_grants`) uses device flow (`/garden/connect`, `/garden/finish`, `DELETE /garden`) with `requested_access` echo and required `granted_access` checks, conditionally consumes grants by sealed `device_code`, seals tokens/grants, exposes read-only metadata to members, mirrors only to full stations (never rigs, `oneway`, or lock-excluded), and best-effort revokes unstored or replaced tokens. Attachments upload only after a manager's yes (`PUT /garden/files`), per tenant.
  Organization workspaces trust cloud membership and do not aim for zero-trust; refuse locks and adopting locked workspaces.
  Personal locks (`src/personal-lock.ts`, `src/account.ts`, `/v1/me/personal-lock`) and workspace locks
  (`src/lock.ts`, `src/directory/locks.ts`, `/v1/workspaces/:id/lock`) are checked by `pion/rules` Wasm (`shared/lock.ts`)
  without trusting the cloud: devices and stations verify signatures locally and pin monotonically. Both locks always use linear CAS. For personal locks,
  conflicting writes return 409 with `{ head, entries }`, and replacing an active genesis requires explicit
  `replace: <currentGenesis>` (while a terminally retired active chain may be replaced by a fresh active `seq === 0`
  genesis, archiving the retired chain under `personal-lock-root:<root>`; `extendReplacedRevoke` accepts `device.remove`
  and `chain.retire`, `Account` keeps up to 32 non-evicting external retired tombstones in
  `personal-lock-external-retired` without ever evicting active or `personal-lock-root:*` entries,
  and `GET /v1/me/personal-lock` advertises `serves: ["person-retire"]`). A write with `reconcile: true` that does not extend the kept chain replaces it only with
  the chain `personChain` chooses among both, where that holds every entry written, hangs off the kept genesis or an
  entry kept, differs from it and brings back nothing the kept chain took off (`shared/revocations.ts`), sent in one write (`tryReconcile`): a fork from before the CAS settled by the rules, never by the cloud. `Account` DO pushes `personal_lock` on `/v1/events` and sends a stateless
  `person_lock` wakeup hint to member workspaces' stations (which read authoritative chains from `Account` DO via
  `person_lock.get`; when an Account DO stays unreachable past inline retries, Cloud replies with
  `{ type: "person_lock_retry", sub, root }` instead of closing the socket so stations back off per root). Workspace writes ignore `keep` and need no flag for CAS.
  Conflicts return 409 with `{ head, entries }`. A new root only restarts an
  already-persisted `disable` chain (never in the same unverified batch). A device's lock write (`appendLock`) that
  leaves the chain holding, by the rules' own state, a station it did not hold past `stationCap(workspace)` is refused
  with 429 `too_many_stations` before anything is written (a restart counts from nothing); past a lowered cap, writes
  that add no station still go on, so a plan going down never strands a lock. It is defense in depth: the hard cap is
  enrollment's and joining's; a station's presence `lock.put` is never refused by it (refused, a chain the stations
  took would part from the cloud's, put again on every state frame), and a moved lock is not held to it (stations pass each
  other nothing of a chain that did not move). A `moved` this cloud does not keep already is refused 403
  `handover_disabled` before anything is written, from a device or a station (no chain is handed over any more); a chain
  that moved before keeps its entries, their idempotent re-submission and its reset by receipts. Production `Env` has
  no moved-override var; only the test Worker (`test/worker.ts` `testMovedPolicy`) enables `allowMoved` for harness
  tests. `DELETE /v1/workspaces/:id/lock` (conditional or unconditional) on a moved lock (`kind === "moved"`), and on a
  linear one whenever the body carries `resets` (without it, clients from before receipts still clear a linear lock),
  acts as defense-in-depth against stale/buggy clients (not against a compromised owner account; receipts are signed
  once at `stillfail lock reset` time with no age expiry so staggered multi-station resets succeed): it requires 1..64
  Ed25519-verified station reset receipts (`stillfail-lock-reset-v1:<ws>:<station>:<genesis>:<at>`)
  from allowed workspace stations (`fullStationsIn` or pre-move lock stations — non-member or rig receipts fail 409)
  and atomically re-verifies head and station authorization inside SQLite `transactionSync`. Moved statement bodies stay
  out of `cloud/`, so it cannot derive the moved roster (but an owner's `replaceMoved` `succeed`
  and log, kept in `lock_moved_returns`, said as `movedReturn`, checked by stations and cores); full moved-roster completeness (`lackingOf === 0`, verified receipts from EVERY in-force
  `inForce.f.stations` member, post-DELETE re-check) and per-station fail-closed pinning are enforced by Client Core
  and stations. A linear lock on keeps the roster: a role (`setRole`), another member or added email out, a whole
  station it holds out are refused 409 (`lock_role_required`, `lock_member_required`, `lock_station_required`) until
  a device signs it there, lest the cloud's roster part from the stations'; leaving, and a managed station its provider
  deleted, go at once. Once a chain moved (`moved` its last entry) whether it is on is said in its root's log: its
  `locked` stays true, only an invitation raising a member's role refused by it (as by any lock).
- `src/pairing.ts` only passes on a station's pairing and how its install gets on, the stage alone logged. Never take or log its code's last four characters.
- Admin API keys (`sfa_`, `src/admin.ts`) default to `["read"]` on `POST /v1/admin/keys`, require explicit `scopes` on
  `POST /v1/admin/keys/scoped` (used by scoped consoles so older rolled-back servers fail 404 before writing), reject
  `/v1/admin/keys*` unconditionally for API keys, and fail closed (`403 insufficient_scope`) for any route not
  explicitly mapped in `adminRouteScope` — add every new `/v1/admin/*` route there in the same change. Single-sided Cloudflare Access config (`ACCESS_TEAM_DOMAIN` xor
  `ACCESS_AUD`) fails closed without falling back to `ADMIN_EMAIL`, and `apple_`/`pw-` accounts are never console admins.
  `POST /v1/admin/hub/rotate-key` refuses 409 `rotation_in_progress` while a previous key is still in its 24 h grace
  window unless `{ force: true }`, and `POST /v1/admin/move/export` requires `MOVING` (passed through from the process
  environment by `selfhost/config.ts` too, unset by default).
- Guest Workers forward under `FORWARD_SECRET` to `FORWARD_TO`. The host answers for origins in `GUESTS`
  (`src/guests.ts`). Cloud moves use `src/move.ts` and `.github/workflows/move-cloud.yml`.
- Configure `AFK_OIDC_*` only for the trusted first-party AFK issuer. Its verified email can link an existing account,
  including `ADMIN_EMAIL`; unlinked Apple accounts cannot shadow an admin. Bind by issuer and subject in
  `federated_identities`. A reassigned email cannot replace that issuer's binding.
- `selfhost/` runs the same Workers on workerd outside Cloudflare (its README.md). Its config is made from the
  wrangler files, so a Worker, Durable Object, var or route added there is self-hosted too; a binding of a kind it has
  no stand-in for (only R2 and send_email have one) needs one there. Whatever names the cloud stays a var, never a
  host written in code: a self-hosted cloud's names are only known as it runs. `pnpm side` (side/selfhost.test.ts,
  the side run's) runs it on workerd for real, signing in through an SMTP relay and an OpenID provider.
- The control plane's contract is shared with Comma (AFK-surf/Cue), but for
  `pion/station-main/packages/station_cloud/src/provider.pion`. A change to a station-facing route keeps both working.
- Tests run in Miniflare with everything outside mocked: `pnpm run types && pnpm run check && pnpm test`, one file
  `pnpm exec tsx --test test/<file>.test.ts` (or `pnpm test test/<file>.test.ts`). `pnpm test` is `test/run.ts`: it
  bundles the tests' Workers once for every file (`test/bundles.ts`) and, on Linux, gives them a temporary directory
  in memory, where the Durable Objects' SQLite syncs cost nothing. Wait for post-reply Directory effects with
  `h.settled()` (`test/harness.ts`); read sockets after `h.heard(ws)`, never a ping.
  `test/dev.ts` runs all Workers locally (`docs/development.md`); deploy only via main's pipeline.
