# Working in `pion/app/packages/sfbase` (for agents)

- A workspace plugin's view runs only at the `views.sidebar_applet` or `views.main_page` API this app speaks
  (`plugin_view_api`, through `plugin_proto`'s `check_surface_api`; its alpha only while the workspace's plugins are on, `plugins_on`),
  checked before its module is audited or compiled: one of another version stops in place with its words, no memory
  held, and its module is not asked for again while it is the one named. `OP_UI_INIT` says `hostApi` (the newest of
  the view's major this app speaks) and `capabilities`, fields a view built before may ignore.
- The `.mbui` vocabulary a view is promised is `viz_widget_contract.pion`'s, frozen by `plugin_view_api_test.pion`, and
  `viz_render_node` dispatches by it (each arm a type's first name): a type or key it draws is never taken away or
  redrawn otherwise while its API version is spoken; one added is added to the vocabulary in the same change. A node this app cannot draw as asked (`minApi`, `requires`, an unknown
  `type`) goes to its `fallback` or nothing, never failing the tree around it; a node asking none of these is drawn as
  before.
- `views.main_page` views may emit `Effect::UiEmbed` (`service` or `file`), validated in `plugin_view_host.pion` against
  the view's `effective_manifest` (`capabilities.uiServices` / `capabilities.uiFiles`) before storing `PluginViewEmbed`.
  The host (`sfpages::plugin_embed_node`) resolves stations strictly within the current workspace (`<ws>/<stationId>`),
  resolves `uiFiles.root` against the station's configured drive roots, and never exposes raw file bytes or network
  handles back to the Wasm guest.
- What a view reaches outside itself (`plugin_view_net.pion`: its HTTP requests and its person's sign-in, `v1alpha2`
  alone) goes through the core's `plugin.view.*` and nothing else: never a request made here, nor a token asked for or
  held. (In a browser neither is had, and its build carries none of it: `plugin_view_reach_web.pion`.) The panel of a sign-in (`plugin_view_signin_node.pion`) is the app's, in the tree's place, its words and buttons
  the app's and the approved manifest's alone, nothing the plugin wrote beside it (not its errors either); a manifest
  changed loads the view anew. The plugin is told only how it ended, never the code. A sign-in begins only from
  a press. An answer that comes after the view stopped, was loaded again or lost its account reaches nothing.
  One its module runs out of fuel on is told it once more as `http_too_large`, never failing the view.
- A view's tree may leave a list to its state (`plugin_proto`'s `tree_over_state`): it is drawn anew as the state changes
  with no tree said, which brings no page of its own.
- A view has two pages at most (its root a `pages`; `plugin_view_pages.pion`), and which is shown is the app's: a page
  comes over the first only out of the last press's own chain (its event and the answers it asked for: `PvChain.press`),
  a press voided by every way back and by the view loaded anew, and the way back (the top's button, the system's, a
  swipe, the row the app draws in place) closes it at once and only then tells the plugin (`back`), never waiting on it
  or asking it, so one that hangs or fails is always left. Narrow, the second is a page of the stack
  (`WorkspacePluginLayer`, opened by a press alone, never by a link), with an embed too; elsewhere it takes the first's
  place, and the system's back there only while its panel is the one in use. Closed any way but by back it leaves the
  history as well (`close_page_alone`, `history_page_gone`), so no back is spent on it and no forward opens it; an entry
  taken from among those behind is counted in `history_dropped`, or a browser's tab and the app no longer agree where
  they are.
- What a `rows` or a `patch` is given is shown as it is, never read for `{…}` (an `openUrl` too): it is mostly somebody
  else's words. A row with an `id` is a press told to the plugin and nothing else; its `openUrl` is opened only where it
  has no `id`, and one that is no https address makes no button.
- What is drawn of a view is bounded (`viz_cap_tree`; `viz_rows.pion`'s own of a patch's lines, a text, a row's parts),
  and what is left out is said in its place, never dropped in silence: a node that holds others is added to
  `viz_cap_tree` in the same change, its `fallback` with it, and only what is drawn counts.
- A view is its window's, its account's as well as its workspace's (`plugin_view_of`'s key; a window closed drops its
  own, `plugin_views_window_gone`): a row pressed or a way back in one window moves no other, and
  what it shows may be one person's own, so it goes as they sign out or the workspace becomes another account's. A
  sign-out in the plugin clears every view of that sign-in, not its own alone (`plugin_views_signed_out`: the other
  windows, and for a built-in plugin every workspace); one on a page opens anew in place, never let go of under it.
  The second page's route names no workspace, so whose it is is kept as it is put on the stack (`PluginPages.stacked`),
  never read off the workspace in view. Views go through `plugin_views_let_go` alone: off the list first, then stopped.
- Voice input (`speech_input.pion`) is off until a way of hearing is turned on in 设置 › 插件 (the built-in 系统听写, a
  speech-to-text provider the app carries built in, or a workspace's speech-to-text plugin's own page, under Workspace › 插件): no microphone is
  offered before, and its settings live there alone, never
  in 通用. It is one at a time, heard as the prefs' `speechMode` says: the system's dictation
  or the microphone's 16 kHz PCM through the native host's `speech.*` calls and `speech` channel, a plugin's session
  through the core alone (`plugin.stt.*` on a station, `plugin.stt.device.*` on this device, a built-in provider's with
  `station: "builtin"`: never a provider run or a request made here, nor a provider's name or endpoint known here beyond
  its id). What it hears goes into the draft as an input method's words and is put in only as it ends with a
  commit, never sent; nothing of the audio is kept once handed on.
- With nobody signed in a desktop opens this device's own space (`local_space.pion`, the core's `local_space.pion`), never
  the sign-in page, wherever its host has a station to run (`local_door`). What the person reads there names no station,
  Profile, preset or workspace. The door's token goes to the core alone (`local.open`): never log it, show it or keep it.
  A station the person stopped or took away is not started again by itself, and one that keeps ending is tried
  `local_starts_most` times, then left to them.
- The station the app runs (`pion/app/native/station_own.h`; Windows' twin in `stillfail_station_win.c`, changed with it)
  is a child of the app, never a login service: only 添加这台 Mac makes one. This machine's own chats go to a workspace
  only where it is their person's alone, with no station yet and nobody invited (`local_join_due`), and by that join
  alone, on the cloud's word (`alone`), never one made by hand; beside colleagues they stay
  here. Joined, the app runs it still as it opens (`local_own_joined`), or this computer reads offline.
  Joined so unasked, it is asked about before the first other person is let in, by every way in (`settings`
  `add_people_after_carried`): nobody joins, and no link is made, until its person said whether it goes, in a step
  of its own that asks nothing else; the cloud holds them to it for one that came meanwhile (`stations_changed`). One a person took out of a
  workspace never joins it by itself again, however late the asking: the cloud keeps which (`stations_taken_out`).
- What can be done on a machine (a new terminal, a new browser tab, an end, a disconnect) is offered by what its station
  said, in this run or last (`cap_said`, `new_tab_offered`), never by `open` or `control` alone: the core says these, the
  person's role, of a station that refused them or said nothing too. What is listed there, and a new terminal, opens at
  once, the core asking the station before it shows any of it, and never waits for another of its lists to be told. A
  write is asked for only on its answer in this run (`is_confirmed_known`), and one that cannot go says why as it is
  pressed (`station_wait_said`), never nothing.
