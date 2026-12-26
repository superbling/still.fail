# vendor

Crates taken from crates.io, and Swift packages the native apps build in, changed for still.fail; `[patch.crates-io]` in
mesh/ and client/ points at the crates. iroh is not here: still.fail's branch of it is
[zzj3720/iroh](https://github.com/zzj3720/iroh/tree/stillfail) (`stillfail`: upstream's release and a commit for each of
our changes, its tests in its own CI; STILLFAIL.md there), taken by commit in `[patch.crates-io]`, iroh-relay from the
same commit (its v1.3.0, with the relay's UDP way). Each change is marked `stillfail:` in the source. Drop one here once upstream has
the same.

- **libadb 0.7.0** (src/keys/store.rs; client/): Android's sandbox denies hard links. Publish a new private adb key
  with `renameat2(RENAME_NOREPLACE)` there, so the complete key appears atomically without overwriting an existing
  identity that may already be trusted. Other platforms keep upstream's hard-link publication. `src/keys/cert.rs` also
  builds the Android TV Remote v2 client identity and reads the paired TV's RSA key using the same X.509 library.
  Its rustls runs on aws-lc-rs, not ring (Cargo.toml, src/tls/config.rs, tests/tls.rs, tests/tls_device/tls_device.rs):
  the provider the rest of client/ links, so Android's app and the station carry one TLS crypto library.
  `TlsClientConfig::adb` keeps ring's classical key exchange group order (X25519, P-256, P-384) and initial X25519 key
  share (signature schemes additionally advertise AWS-LC's P-521 and ML-DSA); the tests' device offers X25519 and P-256
  alone, so it takes the host's X25519 share as adbd's BoringSSL does. AWS-LC accepts an identity key with public
  exponent 3 (ring refused below 65537); adb's keys use 65537. `curve25519-dalek` is bumped from 4 to 5 (Cargo.toml) to
  share one copy with iroh's `ed25519-dalek`.

- **PermissionFlow** (Swift, jaywcjlove/PermissionFlow v3.1.0; only SystemSettingsKit and PermissionFlow;
  station/native/helper uses it for its permission window). Up to macOS 27.2 the app is dragged into System Settings'
  list; from 27.3, whose lists take no drops, the panel says how to add it with the list's + (upstream's `pickerGuide`).
  - From Cue's patches (Cue `systems/connector/salix-connect/native/macos/patches/`): the panel lists the steps
    (`guidanceSteps`) with a header that keeps its width, the drag card says the app's display name, its "Drag" label
    is the localizer's.
  - The floating panel takes any file to drag, not only an `.app` (PermissionFlowController.swift).
  - Its words are the host's (`PermissionFlowLocalizer.words`, the station's language), not a resource bundle: the
    helper ships as one app with nothing beside its executable (PermissionFlowResources.swift keeps only the page names'
    keys). A host without a word for 27's Accessibility pages has its word for Accessibility there.
  - Left out: PermissionFlowButton (unused, its words a bundle's), the Calendars and Reminders status providers and the
    extended-status products (they would link EventKit and others into the helper).
  - The floating drop panel stays hidden until System Settings' window frame is tracked (falling back, if tracking
    stalls for 1.5 s, to the bottom of the screen, or for the 27.3 steps to its top right corner, never centered over
    System Settings) and moves beside or above System Settings when space below is too short, so it never covers the
    System Settings permission list. Upstream's waiting panel shows only when it is started from a source frame
    (PermissionFlowController.swift, FloatingDropPanel.swift, PermissionFlowPanelView.swift).
  - The 27.3 guide is a title, numbered steps of a line each and a copy of the app's path for an app not in the list, in
    place of upstream's text and card (PermissionFlowPane.swift, UI/PickerGuideView.swift; its look, Comma's on
    frosted glass, in UI/GuideLook.swift). Its panel is beside System Settings, level with its top, or on a narrow screen
    over its sidebar above the dialogs' buttons, never over what the steps have a person press (FloatingDropPanel.swift).
  - The 27.3 steps follow what System Settings has up (Tracking/GuideProgress.swift, from SettingsWindowTracker.swift's
    list of windows: owner, level and size, which need no grant). The way it works is after egoist/mygo #4168 (a step for
    what is up, a step picked by hand kept) and AccessGuide's `Flow.swift` (the step held between two dialogs), both MIT;
    no code of theirs is copied. That the grant was given is only ever the host's word (`grantsLooked`), and the last
    step is shown done for a beat before the panel goes on (`isFinishing`).
  - The host may ask macOS for the screen 1.5 s after its 27.3 steps are first shown (`requestAccess`), wherever they
    are shown: macOS then lists the app with a switch. Let go as the panel closes or goes on to another pane.
    `saysSteps` tells the host they are up, `isGuiding` that the panel is, which the person may have closed
    (PermissionFlowController.swift).

- **serve-sim** (Swift, EvanBacon/serve-sim at 0193e65, `packages/serve-sim/Sources`, Apache-2.0; still.fail Helper's
  `simulator.view` uses it, docs/remote-screens.md "Simulators"): only the iOS Simulator's capture and input,
  `SimDuoHID/main.m`, `SimNative/{FrameCapture,HIDInjector,DeviceHubKeyboardBridge,DuoHIDBridge,PixelBufferUtils,SimFrameworks,Xcode}.swift`
  and the `SimNativeSupport` they use; not its Node module, encoders, recorder or accessibility dumps. Package.swift is
  ours (no node-swift).
  - Shared.swift: what FrameCapture takes from upstream's files left out (PixelConsumerCount, isoTimestamp,
    jsonString), as they are there.
  - FrameCapture and HIDInjector, and the methods the helper calls, are public (another module uses them).
  - SimDuoHID/main.m, as upstream, is built for the simulator into the helper's Resources (scripts/native.ts): an iPhone Duo's
    hinge. HIDInjector and DuoHIDBridge run CoreSimulator's own simctl, and what the helper calls is public.
  - DTUHIDKeys.swift is ours (the wire format Meta idb's, MIT): keys and the home and lock buttons through the guest's
    `dtuhidd` from CoreSimulator 1155.4, where it drops Indigo's; HIDInjector tries it first.
  - HIDInjector's `sendHardwareButton`: a button by its usage (DeviceKit's chrome.json), held as long as a person holds it. `station/test/support/screens/sim-chrome.ts` is ported from upstream's
    TypeScript (`devicekit-chrome.ts`, `device-displays.ts`), laid out for one picture a client draws; where it differs, it says.
  - FrameCapture re-emits a still screen's picture at its 5 fps idle floor only when asked (`setReemitsIdle`): the
    helper encodes a picture only when it is new.

- **swarm-discovery 0.6.3**
  - src/receiver.rs: a peer's addresses are read from the answers as well as the additionals, and records with
    mDNS's cache-flush bit count as class IN. A router reflecting mDNS between subnets sends the addresses on as
    answers, which 0.6.3 dropped, so a station on the other subnet was never found.
  - src/sender.rs: the first query goes out 20–120 ms after starting (RFC 6762 §5.2) instead of a whole cadence
    (0.7 s, pushed back further by others' queries) later.
  - src/socket.rs: a failed send on one interface (a VM bridge that takes no multicast) is logged at debug, not
    error, and failing on every interface is said once when it starts (and once when it ends), not with every
    announcement: both recur with each one (twice a second on a Mac that denies the process the local network).
  - src/guardian.rs, src/receiver.rs: receivers exit on `NoMoreSenders` so `RemoveInterface` actually stops the
    per-interface task and drops its UDP 5353 socket instead of leaking it; `guardian` holds the main v4/v6 receiver
    handles, ignores duplicate `AddInterface` requests, and keeps running when a dynamic interface receiver exits.
- **iroh-mainline-address-lookup 0.5.0** (src/lib.rs; client/ only)
  - The task that publishes holds the DHT, not the lookup, which holds that task: letting the lookup go ends both, and
    the DHT's actor and UDP socket with them. Upstream's went on for as long as the process, publishing every hour.

- **iroh-mdns-address-lookup 0.4.0** (src/lib.rs)
  - Multicast goes out on, and is received from, every local IPv4 interface (swarm-discovery's `add_interface_v4`),
    not only the default route's. A machine on two networks was only announced on the first.
  - Without advertising (still.fail's devices: they only look stations up), the interfaces are still joined.
  - A republish (same addresses and TXT) is not a new discovery: `Peer`'s equality includes when it was seen, so
    every mDNS packet reached the endpoint as new addresses (also reported upstream-side in rayfish/rayfish#161).
  - (Cargo.toml) iroh without its default features: they turn on `tls-ring`, which linked ring into every app beside
    the aws-lc-rs its users choose (`libs/mesh-transport`'s provider); each user names the iroh features it needs.



- **n0-mainline 0.6.0** (src/actor/socket.rs; client/ only: the DHT lookup of iroh-mainline-address-lookup)
  - A read that fails backs off (50 ms, doubling, at most 2 s), the next read's time kept on the socket so the actor's
    select dropping a read for another branch does not cut the wait short; from the third failure in a row (~150 ms
    after the first) the socket is bound anew, the old one closed first so its port can be taken again, else on
    another. It went straight back to the actor's loop, the socket still readable, a core kept busy for as long as
    the error lasted (a phone's record, 2026-10-31: `n0_mainline::actor::run` → `recv_from` in every sample of the
    thread, minutes after the app came back; that iOS took the suspended app's socket away is a guess, the error not
    recorded). Upstream's 0.7.1 still returns at once.
  - src/stillfail.rs: what the socket and lookups went through (failed reads, their kind and errno, the backoff, binding
    anew, reads back; each lookup of an endpoint asked, first answered, done), lines per DHT kept for the app's
    performance record while it is on (client/shell's `dht.said`), bounded and rate-limited. Ours alone.
  - Left as upstream has it: `core.rs` keeps the new public address before it compares it with the old one, so the node
    never pings itself, stays `firewalled` and never turns to server mode. Before this is fixed (here or by a newer
    version), change the privacy policy (web/public/privacy.html and its English page): machines that can be reached
    from the internet would then answer strangers' lookups, which it does not say.

- **netwatch 0.19.3** (Cargo.toml, src/interfaces/windows.rs, src/interfaces/netdev_impl.rs): on Windows, the
  default-route interface and the home router come from the routing table (`GetBestRoute2`, a local lookup that sends
  nothing) and interfaces from `netdev` built without its `gateway` feature. Upstream asked WMI/COM
  (`Win32_IP4RouteTable`), which under WMI/memory pressure hung for 10–33+ minutes across every
  `iroh::Endpoint::bind()` and named `"0.0.0.0"` rather than the adapter GUID `State.interfaces` keys. `netdev`'s
  `gateway` lookup calls `SendARP` for each gateway on every enumeration, and tcpip.sys answers it by resetting the
  gateway's neighbor entry and resolving it again (ETW TCPIP 1592), dropping the machine's outbound packets meanwhile;
  never turn that feature on for Windows. On Linux and Android (`Cargo.toml`), the netlink crates are aligned to
  upstream 0.20.0 (`netlink-packet-core 0.9`, `netlink-packet-route 0.33`, `netlink-proto 0.13`, `netlink-sys 0.9`,
  matching `netdev 0.46`) so only one copy is linked. `local_addresses` and `is_usable_v4` (`src/interfaces/netdev_impl.rs`)
  skip RFC 2544 benchmarking addresses (`198.18.0.0/15`, commonly assigned to local fake-IP proxy TUN adapters) so iroh
  does not advertise them as peer-to-peer direct candidates or run futile QNT probes against them.

- **noq-udp 1.3.0** (src/linux.rs): no UDP segmentation offload (GSO) on Android, each datagram sent on its own. An
  Android emulator's network accepts a segmented burst and drops all of it; QUIC on a direct path then got nothing
  through once it sent more than a packet or two at once, until iroh dropped the path 15 s later (docs/mesh-lan.md).
- **noq-udp 1.3.0** (src/unix.rs): on Apple platforms a datagram's source address is set with `IP_PKTINFO`. It was
  set with `IP_RECVDSTADDR`, which macOS ignores on send, so a reply left from the address the routing table picked.
  On a machine with two addresses on one network, a device that had dialed one got the answer from the other, and
  the handshake never finished: the station dropped
  what came back as sent to the wrong interface.
- **noq-udp 1.3.0** (src/lib.rs, src/unix.rs, src/apple_fast.rs): `set_dscp`, a DSCP every datagram of the process is
  sent with, above its ECN bits in the `IP_TOS` / `IPV6_TCLASS` message each send carries (on Linux that message
  replaces the socket's TOS byte, so a `setsockopt` would be lost). 0, the default, sends the bytes upstream does. The
  mesh addon and `stillfail-rescue` set it from `STILLFAIL_MESH_DSCP` (docs/station-lan-firewall.md);
  `try_send_with_dscp` is for its tests. `send` in `src/unix.rs` also latches `sendmsg_einval` only after retrying
  without the `IP_TOS` cmsg succeeds or returns `WouldBlock`, so a destination `EINVAL` (such as port 0 or a
  route/source mismatch on Mainline DHT sockets) does not disable `IP_TOS` DSCP marking for later datagrams on that
  socket.
- **noq-udp 1.3.0** (src/unix.rs, src/apple_fast.rs): `recv_single` resets `msghdr` before each `recvmsg` call and
  checks errors before `MSG_TRUNC` (backport of n0-computer/noq#884, GHSA-6pp4-4cxf-xf88). Before this fix, one
  datagram larger than the receive buffer left `MSG_TRUNC` set on the header. Subsequent `EAGAIN` errors did not clear
  that flag, so the loop spun at 100% CPU on Apple platforms and blocked the endpoint mutex. Both `recv_single` and
  `recv_via_recvmsg_x` also map a zero-byte nameless EOF (`SS_CANTRCVMORE`) to `WouldBlock`.
