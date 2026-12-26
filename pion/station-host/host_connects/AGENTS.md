# host_connects

Flat vertical Actor package for station connects (Slack, Feishu, group IM, Comma),
Browser / `sign_in` MCP tools + Farview process lifecycle, Drive chunked transfers
and directory watching, Screens enumeration, and member PTY Terminals.

## Rules

- Keep protocol wire types split across `proto/*/src/schema.pion` with
  `// @json(...)` annotations so every generated `schema_codec_gen.pion` stays
  `<= 800` lines and passes `pion/tools/codecgen` `check`.
- Never depend on `pion/station-main/`.
- Fatal auth errors (`invalid_auth`, `token_revoked`, `account_inactive`,
  `not_authed`, Feishu auth codes) stop reconnect immediately (`StoppedAuth`)
  and fire the stop-reconnect callback rather than looping.
- Telegram's bot token is in the URL path of every call, so no log line, error or status text carries a URL or the token
  (`telegram_api.pion` scrubs it). Calls go only to `api.telegram.org` (`STILLFAIL_TELEGRAM_API_URL` moves it for tests, and only to a loopback address: `127.0.0.1`, `localhost` or `[::1]`, no userinfo; any other value is ignored).
  A 409 (another reader, or a webhook) or a 401 or 404 of a Bot API method (never a file's download, whose 404 is also a path gone), from the poll or from any call the connect makes, is a fatal auth stop with no retry (`AuthFailed`; a call's refusal only cancels its token's halt in `telegram_halts.pion` and the worker stops itself, so the status has one writer and the connect's run stop is untouched; the requests that make a connect or check a token pass `report=false`). A 429's wait is `parameters.retry_after`, else its `Retry-After` seconds. An offset is kept
  only after its update was durably taken, or passed by the sessions actor after repeated failures (`host_sessions`), in the file Node's station writes byte for byte (`telegram_state.pion`). The reader never counts failures or skips an update itself. A card a button answered and one that ended another way share one answered set (`telegram_answered.pion`), so neither changes or accepts the other's.
  A multi-select card's state is its own keyboard; the overlay beside the answered set (`telegram_answered.pion`) only lets presses quicker than Telegram's edits build on each other, so a restart or the other station reads the keyboard alone.
  A working thread's 👀 is one wanted state for each connect, channel and thread, set on the caller's thread before any job is queued (`telegram_react.pion`); one run at a time brings Telegram to it, so a clear that comes while a request is out still takes it off. Nothing is timed or retried, and a reaction Telegram refused (4xx) is not asked for again or taken off.
  A reply's quoted message is only what its own update carries (the Bot API cannot fetch a message), so the worker keeps it in a bounded process-wide table before delivery (`telegram_replied.pion`) and the sessions actor takes it once as it brings the reply in.
  An album's items (`media_group_id`) are taken as one message, in order, at most ten. A batch that ends in an album that is not full holds it: nothing of it is taken and no offset is kept past its first item, so Telegram keeps it, and the worker asks again after a short quiet time (`telegram_batch.pion`); a stop or a refused token meanwhile takes nothing.
  A post's photos go out as an album and its short words as the first photo's caption, but a question's words only as `sendMessage` (`editMessageText` cannot change a photo's caption, and a card ends by editing its message).
  A call to Telegram that an existing connect makes outside its worker (a post, a download, "typing", a reaction, a card's end; not the requests that make a connect or check a token) takes its stop from `connect_call_stop(data, id, stop)` before it reads the connect's config. `run_connects` writes the connect's current run stop there, so stopping only this connect (disable, new token, reconnect, removal) also ends these calls; a write that turns it off or changes its token ends the run at once (`connect_run_cancel`), and a worker whose run was ended is never kept by a reload.
- A Slack envelope or a Feishu frame of a message is answered only on the sessions actor's word that it is kept
  (`inbound_taken`), within `INBOUND_TAKEN_MS` shared with asking its author's name; a channel the actor answers on
  has room for every word it says of one event, so the actor never waits on a reader that gave up.
  A Telegram update waits the same way for `TG_TAKEN_MS` (30 s, no 3 s socket to meet); anything but the actor's true
  (`Unsettled`: no word, a stop, a closed queue; or its false for a message or a button) is an `Err` for its batch, so the
  offset stays, and a stop ends the wait within 100 ms. A pairing code counts as wrong (`Refused`) only on the actor's
  own false; `Unsettled` counts no miss and says nothing. A pairing sent but unsettled keeps its `ack` under its
  `update_id` (`TgRun.pending`): the same update read again waits on that `ack` before it is parsed, never sends the code
  twice (the first may have spent it) and never reads a bound user's bare code as a message.
- A Feishu chat's reconnect position (`seen` in `feishu-threads.json`) moves only past what the sessions actor kept: a
  message holds it below itself until kept, a catch-up run where it began (`FeishuSeenTracker`). One not kept holds it
  for the worker's life, so a newer one kept first never moves it past; the next process reads it again.
- Slack download requests only attach the bot Bearer token to verified HTTPS
  Slack hosts (`slack.com`, `*.slack.com`, `*.slack-edge.com`) or the exact
  configured base origin.
- The drive's routes and the transfers into it (`drive_http*.pion`, `drive_transfer_*.pion`, `drive_peer.pion`) check
  every path as the member asking reads it (`resolve_drive_target`: a pinned root, links not leading out, the station's
  data never) at each step, a transfer's too, and keep Node's formats on disk (`drive-grant.key`, `drive-transfers/`),
  which a handover between the engines takes up as it is.
- The browser actor owns browser startup and CDP operations independently of the connects registry. On cancellation it refuses queued requests before joining its processes.
- A local account's sign-in (a subscription or service with a home of its own: `LoginPageAsk.own`) opens in that account's own Chrome on `<home>/.stillfail-browser-profile`
  (0700, never a link), in its default context, which is never disposed: one Chrome a home at a time, its screens
  `browser:acct-<n>-<target>`, none it opened with. Its page is claimed (`claim_own`) before the browser is asked; a
  Chrome started for it is ended on a thread of its own (its pool worker stopped and its passkeys written first, one
  writer), told by `LoginPageLife::gone`; whoever moves or removes the home waits for that, never the actor. Machine
  logins (no home) open a separate context of the station's Chrome, saving cookies and passkeys before it is disposed.
  Only the opening workspace can list or view a sign-in's page. Pool sign-ins stay off member screens and use a
  request guard from the first navigation until they close.
- Zero-CDP X11 pool browsers (`pool_x11_browser.pion`, `pool_egress_proxy.pion`; Node `pool-x11-browser.ts`, `pool-egress-proxy.ts`)
  launch Chromium inside an isolated netns via `sudo -n /usr/lib/monoid/pool-netns` with `--watch-stdin` (stdin EOF triggers
  graceful shutdown), `--env KEY=VAL`, `--proxy-sock <egress.sock>`, `--proxy-server=@POOL_PROXY_URL@`, and `--no-policy` for
  `openTab` via `SingletonSocket`. `PoolEgressProxy` supports both direct pinned-IP mode (resolves DNS once and pins `CONNECT`
  to verified public IPs) and upstream `proxy_url` mode (zero local DNS, rejects non-public IP literals with `403`, forwards
  `CONNECT` with Basic auth to the configured upstream proxy, and fails closed with `502` on upstream errors), while admitting
  plaintext loopback callbacks only for the login's `callbackPort` with `Sec-Fetch-Dest: document` (blocking `/favicon.ico` and
  subresources). In `auto` mode, X11 is enabled only for Chrome or Chromium binaries whose managed policy directory exists
  (`/etc/opt/chrome/policies/managed` or `/etc/chromium/policies/managed`, where `pool-netns` mounts policies); unsupported
  browsers or a missing directory fall back to CDP so no X11 browser runs without managed policies. Before launching Chromium,
  X11 pool sign-in pre-writes `<profile>/Default/Preferences` (`cookie_controls_mode = 0`, WebRTC non-proxied UDP disabled,
  `intl` languages when `egress_lang` is set), passes `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` plus optional
  `--lang`/`TZ`/`LANG`/`LC_ALL`/`LANGUAGE` (with `en_US.UTF-8` → `C.UTF-8` locale fallback), cleans up the ephemeral profile
  tree on exit, and when `egress_proxy_url` is set runs a fail-closed preflight (loopback blocked + Cloudflare trace IP check).
- Chrome opens at most one station-owned process beside the accounts' own (`ACCOUNT_BROWSERS_MOST`). On launcher handover it leaves the live browser running. The next host checks the process, its private profile and DevTools identity, then reconciles inherited contexts and vault grants before exposing them. The agents’ browser door admits an unarchived session and gates DevTools target, context and cookie commands to it. Never hand an agent the station browser’s upstream address.
- Farview honors the station's `browser.farview`, `engine` and `sessions`, and stores the chat's choice in Node's
  `browser/farview/<chat>/engine`. The pinned release is checked before extraction and published by rename. The host
  gets `FV_STATE_DIR`, `FV_PROFILE_DIR`, `FV_TAB_ID` and a loopback bind; `host.json` must match the child before the
  tool reports its agent port. The browser actor listens on each live tab's frame port for page-open and close events.
  Its popup gets the same profile and the opener's window identity. The browser actor adopts live tabs by their
  original screen IDs at handover after checking each process’s executable identity and directory. The live host’s
  `FV_TAB_ID` identifies its window within the profile. A page-opened window may have a different ID from its screen.
  Archive and tab replacement use the same check before stopping a detached host. Keep the record if its process
  cannot be identified or stopped.
- Shared screen lists and events carry a browser's site. Only a view that opened the tab gets its address, up to 2048
  UTF-16 units. Chrome installs a chat tab’s virtual passkey authenticator before its first script. A breakpoint in an
  isolated world lets the station restore it before scripts run in a new top-level document. The chat’s tabs share its keys.
- Chrome and Farview transcode their JPEG pictures with the macOS Helper or FFmpeg. FFmpeg receives complete Matroska
  blocks so the first or last static picture does not wait for a later JPEG. A keyframe request keeps working on a static tab.
  Before capture opens, the browser view samples the member's current mesh path. Node's startup rate sets both
  the encoder and pacer. The member's bitrate setting remains the ceiling for later adaptation.
- Browser-mode vault grants install state only in the approved chat and sites. `<data>/browser/contexts.json` keeps grants and proxies.
  On restart the vault rechecks each kept grant before browser access. Expiry may write back refreshed state only to the
  original item under its original authority. Revocation, failed cleanup, and ambiguous state suppress writeback.
- Screen views share one control registry with the desktop MCP tools. Read-only views never inject input. A view releases its held pointer buttons and keys before leaving or changing to watch only.
- A desktop clipboard is watched only while its member drives. Private clips use frame 9 only with `privateClip`.
  Ending or giving up control discards any queued clip. The system audio queue holds at most one packet per view.
- The macOS permissions overview reads a cache. The Helper's authenticated watch refreshes the cache when the Helper comes back or reports a grant change. A request for an older overview refreshes on that thread and tells members through their existing overview stream.
- Simulator listings, screen events, and MCP share geometry read from CoreSimulator device types. Device cases use only the local Xcode DeviceKit PDF assets. The station sends composed PNGs without copying the source PDFs into its data directory or release.
- Android screens follow ready USB, explicitly connected network and emulator devices through the machine's adb, with automatic mDNS connections disabled. Use the bundled scrcpy server and a per-view forward over loopback. Only an emulator can be closed through the member door. Only its current driver can change or read media volume through the view.
  A device away from adb keeps its screen and views for `ANDROID_GONE_AFTER_US` and comes back in place by its id: a listed serial is only checked, its look void once it leaves the list (claimed and bound in one step, `AndroidState.looks`). Only a view's cleanup is asked by the serial of a device away (`AndroidScreen::here`), and an event begins a round only where none goes on. A view's whole opening, the wait for its device and each adb command, is under one deadline and stops as its client goes or the station stops; only its cleanup may outlast it. A list a client is told waits for a first look at adb: it takes a screen its list lacks for gone. The constants, each with why: `android_presence.pion`.
- Windows screen-service setup runs the bundled installer on a dedicated worker. It binds installation to the station's Windows user and asks through UAC when the user is a limited administrator. Agents' computer control never uses the LocalSystem service.
- A member's terminal is served by `serve_terminal_view`, given an already-authenticated `TerminalViewer` and the duplex
  fd: it enters a cancellable `Reactor` before the first byte, so an idle client never holds a stop.
- A terminal view never holds the hub, nor more than its bound beside the last screen given it and one frame (a screen
  is the whole picture anew, never a backlog: one larger than the bound still reaches a view, which then takes output).
  The typing view falling behind is never let go (that would end its typing for output it was too slow to want): its
  backlog is dropped and it is given the state and screen anew once its thread caught up (`lag_view`). A view only
  looking, one behind that lost its typing too, is let go and its client opens it again. Nothing a view waits for may
  depend on an event that might not come: a terminal over tells every view at once (`tell_over`), and a view's
  catching up is answered, false where the hub no longer has it. A view's stream ends only at a frame's end: one whose
  terminal went before it caught up writes out the whole frames it holds first (a frame cut short is a client's decode
  error).
- A runner's line past `TERM_RUNNER_LINE_MAX` (only a screen is that long) is dropped to its newline and answered as
  that screen's failure; the link is never cut for it, which would take the terminal off the list while its runner
  lives on.
- A test waiting for a new terminal's first state waits `HUB_OPEN_MS` (`TERM_RUNNER_READY_MS`, which the host gives
  its runner before refusing, plus the hub's round trip), never a literal of its own, shorter or longer.

## Checks

```sh
PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)
for p in connects_proto group_proto browser_proto signin_proto terminals_proto; do
  PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check --pkg "pion/station-host/host_connects/proto/$p" --out "pion/station-host/host_connects/proto/$p/src/schema_codec_gen.pion"
done
"$PIONC" fmt --check pion/station-host/host_connects
"$PIONC" fmt --check pion/station-host/host_connects/tests
"$PIONC" check --json pion/station-host/host_connects
"$PIONC" check --json pion/station-host/host_connects/tests
"$PIONC" test --json pion/station-host/host_connects
"$PIONC" run pion/station-host/host_connects/tests
PIONC="$PIONC" node pion/station-host/host_connects/tests/node_interop.mjs
```
