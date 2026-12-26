// The still.fail station's installer, served at /install.sh: `curl -fsSL <origin>/install.sh | sh -s -- <token>` on the
// machine that is to be a station. It gets the release for the machine (scripts/release.sh put it in the releases
// bucket, served at /releases/<file>), puts it in ~/.stillfail/app (the data around it stays), links `stillfail` into
// ~/.local/bin, joins the workspace the token is for (a station already in one
// stays in it and joins this one beside it, `enroll --stay`), before it takes run/install.lock: who holds that lock is
// never waiting for a person, and an install that waits for it says so. It runs the station as
// a service of the user (launchd), started at login and again if it stops. Claude Code and Codex are the machine's own:
// it says how to get them when they are missing.
// On Linux the service is a systemd user service (lingering, so it runs with no one logged in); with no user systemd
// (a container, another init) the station is started in the background, and said not to come back after a reboot.
// In still.fail's own container (station/docker: STILLFAIL_CONTAINER set) the container's entrypoint runs the station
// and starts it again whenever it ends, once no install holds run/install.lock: the installer starts nothing there,
// and a restart only ends the running station (an update hands over in place as anywhere else).
// Without a token, on a station already in a workspace, it updates the station (`stillfail update` runs it so). An update
// does not stop the agents when it can help it: with the service's definition unchanged, the running station hands
// over to the new release in its own process (SIGUSR2, the Rust station's main.rs), turns, runtimes and jobs going on;
// else, or if that fails, the station is first drained (SIGUSR1: it says when it may be stopped; the TS station at
// once, its turns handed over to the next start; the Rust one once no turn runs), then restarted. A station older than these says neither (no run/station.json): it is restarted as before.
// The service's PATH is the caller's (the agents are found on it), so it is not what makes a definition "changed": an
// update from another shell (an agent's, the station's own) would never hand over. Started from inside the station (an
// agent's turn, a job), a restart goes on in the background, apart from the caller: the drain waits for the caller's
// own turn to end, which does not end while it waits. A station already on this release is left as it is.

import { trOf, type Lang } from "./i18n.ts";
import { PRODUCTS, STILLFAIL } from "../../client/i18n/brand.ts";
import { TUI_ARCHIVE, TUI_FEED } from "./install-tui.ts";
import { WEB_DELTA } from "./release-names.ts";
export { tuiInstallScript } from "./install-tui.ts";

/**
 * An installer's words, the product's name and its command in them the script's own to say as it runs: `name` and
 * `command` stand for them. A release carries one installer for every product's stations, and a station gone on with
 * from still.fail keeps that command, so neither is known where the script is made.
 */
export function installWords(lang: Lang, key: string, args: Record<string, string>, name: string, command: string): string {
  // (the station come from still.fail is still.fail's, its command too, whatever cloud says so)
  if (key === "cloud.install.goesOn") return trOf(STILLFAIL, lang, key, args);
  // (marks first: a `{` in what stands for them is not one of the words' own arguments)
  return trOf({ ...STILLFAIL, name: "\u0001", id: "\u0002" }, lang, key, args).replaceAll("\u0001", () => name).replaceAll("\u0002", () => command);
}

/**
 * The installer for a still.fail cloud at `origin`, getting the release of `channel` by default: the stable one, or the
 * test channel's (beta/, scripts/release.sh --beta). STILLFAIL_CHANNEL where it runs says otherwise.
 */
export function installScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh", pairing = false): string {
  return script((key, args = {}) => installWords(lang, key, args, "${product_name}", "${product}")).replace("__PAIRING__", pairing ? "yes" : "").replaceAll("__ORIGIN__", origin).replaceAll("__CHANNEL__", channel).replaceAll("__LANG__", lang).replace("__PRODUCTS__", () => productCases()).replaceAll("__ALL_PRODUCTS__", () => allProducts());
}

/** The installer's `case "$origin"` for each product other than still.fail (client/i18n/brand.ts): its id and reverse
 * domain, for a cloud on its domains or under them, a port or none. */
function productCases(): string {
  return PRODUCTS.map(({ zones, product }) => {
    const hosts = zones.flatMap((zone) => [`*://${zone}`, `*://${zone}:*`, `*://*.${zone}`, `*://*.${zone}:*`]);
    return `  ${hosts.join("|")}) product=${product.id} reverse=${product.reverse} product_name=${product.name} ;;`;
  }).join("\n");
}

/** Every product's id and reverse domain, still.fail's first, as the installer's \`id:reverse\` words: the services
 * one data directory may have been given. */
function allProducts(): string {
  return ["stillfail:fail.still", ...PRODUCTS.map(({ product }) => `${product.id}:${product.reverse}`)].join(" ");
}

/**
 * The installer a release carries (bin/install.<lang>.sh, scripts/installers.ts), for the station that runs it to update
 * itself (station/src/updates/updates.ts): this one, its cloud the one the station names (STILLFAIL_ORIGIN).
 */
export const bundledInstallScript = (lang: Lang) => installScript("$STILLFAIL_ORIGIN", "stable", lang).replace('origin="$STILLFAIL_ORIGIN"', 'origin="${STILLFAIL_ORIGIN:?}"');

/**
 * A release's file, as the bucket keeps it: stillfail-station-<platform>.tar.gz (and .tar.xz for smaller fresh
 * installs). Windows' is a zip (install-windows.ts).
 */
export const RELEASE_FILE = /^(stillfail-station-(darwin-arm64|linux-x64|linux-arm64)\.tar\.(gz|xz)|stillfail-station-win32-(x64|arm64)\.zip)$/;

/** The test channel's release (scripts/release.sh --beta), until promoted to the stable name. */
export const BETA_RELEASE_FILE = /^beta\/stillfail-station-((darwin-arm64|linux-x64|linux-arm64)\.tar\.(gz|xz)|win32-(x64|arm64)\.zip)$/;

/**
 * The station's releases kept each under a name of its own (scripts/release-deltas.ts: the release before is what a
 * delta is made from, and the names above are put over each release), by channel, build and sha256; and the deltas to
 * each from the builds before it, which station.json and station-beta.json offer (station/src/updates/release.ts).
 */
export const STATION_ARCHIVE = /^station\/archive\/(stable|beta)\/[0-9]+-[0-9a-f]{64}-((darwin-arm64|linux-x64|linux-arm64)\.tar\.gz|win32-(x64|arm64)\.zip|(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64)\.from-[0-9]+-[0-9a-f]{16}\.delta)$/;

/** The station's signed included-changes manifests (scripts/release-included.ts). */
export const STATION_INCLUDED = /^station\/included\/[0-9]+-[0-9a-f]{16}\.json$/;

/**
 * The Node a release runs on (its NODE_VERSION file says the version), kept apart from it, once per version (scripts/node-dist.sh):
 * the installer gets it when the machine has none of that version yet, with its sha256 to check it by.
 */
export const NODE_FILE = /^node\/node-v[0-9]+\.[0-9]+\.[0-9]+-((darwin-arm64|linux-x64|linux-arm64)\.tar\.gz|win-(x64|arm64)\.zip)(\.sha256)?$/;

/**
 * The apps' builds, as scripts/release.sh puts them beside the station's: what each app's updater reads for the
 * latest (the desktop app's electron-updater), and the files it names.
 */
const APP_FILES: [RegExp, string][] = [
  // The site's film (on it 2026-10-28 to 10-29; a page built then still asks for it), too large for the site's own files.
  [/^site\/film-[a-z]+-[0-9]+\.mp4$/, "video/mp4"],
  // The station's latest release, for stations to say a newer one is out.
  [/^station\.json$/, "application/json"],
  // Independent slow release channel for `stillfail-rescue` (scripts/release.sh rescue, scripts/release-sign.ts rescue).
  [/^rescue\.json$/, "application/json"],
  [/^rescue\/stillfail-rescue-[0-9.]+-(darwin-arm64|linux-x64|linux-arm64)$/, "application/octet-stream"],
  [/^rescue\/stillfail-rescue-[0-9.]+-win32-(x64|arm64)\.exe$/, "application/vnd.microsoft.portable-executable"],
  // The test channel's (scripts/release.sh --beta): the station's latest, and the beta apps' (fail.still.desktop.beta,
  // fail.still.android.beta, apps of their own beside the released ones): the desktop one's feed (electron-updater's
  // channel stillfail-beta) and the Android one's, with the builds they name (stillfail-beta-…).
  [/^station-beta\.json$/, "application/json"],
  [/^desktop\/stillfail-beta-mac\.yml$/, "text/yaml; charset=utf-8"],
  [/^desktop\/stillfail-beta\.yml$/, "text/yaml; charset=utf-8"],
  [/^android\/beta\/latest\.json$/, "application/json"],
  [/^desktop\/stillfail-mac\.yml$/, "text/yaml; charset=utf-8"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.zip$/, "application/zip"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.dmg$/, "application/x-apple-diskimage"],
  // The Mac app's own updater's feeds, stable and beta (it is the Pion app's, `pion/app`, in the Electron app's place:
  // scripts/release.sh desktop; an AppRelease naming the zip above, which stillfail(-beta)-mac.yml names too).
  [/^mac\/(beta\/)?latest\.json$/, "application/json"],
  // Its blockmap, for the updater to download only what changed since the zip it has (releases.ts).
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.zip\.blockmap$/, "application/octet-stream"],
  // The Windows app's: its feed for an installed Electron app's updater (electron-updater's, named by the channel
  // alone), its installer and, of the Electron app's own installers, their blockmaps.
  [/^desktop\/stillfail\.yml$/, "text/yaml; charset=utf-8"],
  // (x64's, and Windows on ARM64's: scripts/release.sh desktop-win-arm64, an app of the same name and id for that
  // machine, on feeds of its own; no Electron app was ever made for it, so no .yml or blockmap of its own)
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe$/, "application/vnd.microsoft.portable-executable"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-x64-win\.exe\.blockmap$/, "application/octet-stream"],
  // Its signature (scripts/release-sign.ts), which the app checks before installing it (scripts/release-sign.ts).
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe\.sig$/, "application/json"],
  // Their deltas from the builds before (scripts/release-deltas.ts; the feeds below offer them), and the Windows
  // installer's raw form, what later releases' deltas are made from.
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(arm64-mac\.zip|(x64|arm64)-win\.exe)\.from-[0-9]+\.delta$/, "application/octet-stream"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe\.raw\.zst$/, "application/zstd"],
  // It is the Pion app's (`pion/app`) in the Electron app's place (scripts/release.sh desktop-win): its own updater's feeds,
  // stable and beta (an AppRelease naming the installer above, its signed words in it), as the Mac's; ARM64's on
  // win-arm64/ (desktop-win-arm64).
  [/^win(-arm64)?\/(beta\/)?latest\.json$/, "application/json"],
  // The web app the beta Electron app took without a new app, until it was moved to the MoonBit app's (2026-10-26): its signed
  // feed and the archives it names.
  [/^desktop\/web\/stillfail-beta-web\.json$/, "application/json"],
  [/^desktop\/web\/stillfail-beta-web-[0-9.]+\.tar\.gz$/, "application/gzip"],
  [/^android\/latest\.json$/, "application/json"],
  // monoid's (release.sh --product monoid), in its own bucket: monoid(-beta)-<n>.apk.
  [/^android\/(stillfail|stillfail-beta|monoid|monoid-beta)-[0-9]+\.apk$/, "application/vnd.android.package-archive"],
  [/^android\/(stillfail|stillfail-beta|monoid|monoid-beta)-[0-9]+\.apk\.from-[0-9]+\.delta$/, "application/octet-stream"],
  // still.fail preview (`pion/app`'s Android app as fail.still.mbui, a test app of its own; pion/app/scripts/beta.sh):
  // its feed and the builds it names.
  [/^android\/mbui\/latest\.json$/, "application/json"],
  [/^android\/stillfail-mbui-[0-9]+\.apk$/, "application/vnd.android.package-archive"],
  // and its macOS app (pion/app/scripts/mac-app.sh): the same kind of feed, the zips it names
  [/^mac\/mbui\/latest\.json$/, "application/json"],
  [/^mac\/stillfail-mbui-[0-9]+-arm64-mac\.zip$/, "application/zip"],
  // and its Windows app (pion/app/scripts/beta.sh win: its installer, signed; before 2026-10-26 the MoonBit app's .exe with
  // its DLLs and core.hbc, zipped)
  // (and for ARM64: its own feed, win-arm64/mbui, its installers beside x64's)
  [/^win(-arm64)?\/mbui\/latest\.json$/, "application/json"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe$/, "application/vnd.microsoft.portable-executable"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe\.from-[0-9]+\.delta$/, "application/octet-stream"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe\.raw\.zst$/, "application/zstd"],
  [/^win\/stillfail-mbui-[0-9]+-x64-win\.zip$/, "application/zip"],
  // and its Linux app (pion/app/scripts/beta.sh linux: the program with the shell beside it, no engine or core.hbc
  // (scripts/linux.sh), and its installer),
  // each machine's builds a feed of their own (x64's linux/mbui, arm64's linux-arm64/mbui)
  [/^linux(-arm64)?\/mbui\/latest\.json$/, "application/json"],
  [/^linux\/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz$/, "application/gzip"],
  [/^linux\/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz\.from-[0-9]+\.delta$/, "application/octet-stream"],
  // The faces the apps offer beside the system's (scripts/fonts.py): a page's stylesheet and its woff2
  // slices, the Android app's gzipped files; each version in a folder of its own, never changed.
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/font\.css$/, "text/css; charset=utf-8"],
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/[a-z0-9-]+\.woff2$/, "font/woff2"],
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/[a-z0-9]+\.ttf\.gz$/, "application/gzip"],
  // and its preview: the characters of the fonts page alone, for the face to be shown before it is fetched.
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/preview-[0-9a-f]{8}\.ttf$/, "font/ttf"],
  // The iroh-relay still.fail's relays on machines of their own (Beijing's, Hong Kong's) run, built from the iroh the
  // station pins (.github/workflows/relay.yml), named by that commit; cloud/relay-update.sh puts it on a relay.
  [/^relay\/iroh-relay-[0-9a-f]{40}-linux-x64$/, "application/octet-stream"],
  // The DHT node beside it (same workflow), named by its source's tree; cloud/dht-node-update.sh puts it on a relay.
  [/^relay\/dht-node-[0-9a-f]{40}-linux-x64$/, "application/octet-stream"],
  // The native parts published to the releases bucket's natives/ store (scripts/native.ts prebuild and main's
  // --publish-store: Windows/Linux/Android/Apple/iOS parts), each named by the hash of what it is made of.
  [/^natives\/[a-z][a-z0-9-]{0,31}-(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64|wasm32|android-arm64|ios-arm64|ios-sim-arm64)-[0-9a-f]{24}\.tar\.gz$/, "application/gzip"],
];

/**
 * The files every cloud made of this code serves alike, its stations' and not its apps': the station's releases and
 * feeds, the Monoid TUI, the stations' Node, the faces, the prebuilt native parts and the relay. A cloud whose bucket holds its
 * own apps' builds alone (monoid's: RELEASES_UPSTREAM) reads these from still.fail's when it has none (releases.ts
 * upstreamRelease); never an app's feed or build, which would update its apps to another product's.
 */
/**
 * Monoid's L4ES system images, each build content-addressed by its file's sha256, which L4ES's nodes fetch from this
 * cloud's `/releases/` (scripts/l4es-image-put.ts): the station's (station/l4es, `.github/workflows/monoid-station-image.yml`,
 * with the manifest naming the one a new serverless station gets, l4es.ts `stationImage`), and the relay's and the TCP
 * entry's (cloud/l4es, put by hand).
 */
export const L4ES_IMAGE = /^l4es\/monoid-(station|relay|entry)-[0-9a-f]{64}\.erofs\.zst$/;
export const L4ES_IMAGE_MANIFEST = "l4es/monoid-station.json";

export function sharedRelease(file: string): boolean {
  if (TUI_FEED.test(file) || TUI_ARCHIVE.test(file)) return true;
  if (L4ES_IMAGE.test(file) || file === L4ES_IMAGE_MANIFEST) return true;
  if (WEB_DELTA.test(file)) return true;
  return RELEASE_FILE.test(file) || BETA_RELEASE_FILE.test(file) || STATION_ARCHIVE.test(file) || STATION_INCLUDED.test(file) || NODE_FILE.test(file) || /^(station(-beta)?|rescue)\.json$|^(fonts|natives|relay|rescue)\//.test(file);
}

/** The content type a file of the releases bucket is served with; null for a name that is not one of its files. */
export function releaseType(file: string): string | null {
  if (TUI_FEED.test(file)) return "application/json";
  if (TUI_ARCHIVE.test(file)) return "application/gzip";
  if (L4ES_IMAGE.test(file)) return "application/zstd";
  if (file === L4ES_IMAGE_MANIFEST) return "application/json";
  if (WEB_DELTA.test(file)) return "application/octet-stream";
  const archive = file.endsWith(".zip") ? "application/zip" : file.endsWith(".tar.xz") ? "application/x-xz" : "application/gzip";
  if (RELEASE_FILE.test(file) || BETA_RELEASE_FILE.test(file)) return archive;
  if (STATION_ARCHIVE.test(file)) return file.endsWith(".delta") ? "application/octet-stream" : archive;
  if (STATION_INCLUDED.test(file)) return "application/json";
  if (NODE_FILE.test(file)) return file.endsWith(".sha256") ? "text/plain; charset=utf-8" : archive;
  return APP_FILES.find(([name]) => name.test(file))?.[1] ?? null;
}

export const SERVICE_TEMPLATE_REV = "1";

// A variable is always braced where words follow it ("\${app}（…）"): sh may take the first byte of a non-ASCII
// character for part of its name, and set -u stops the script there.
// What it says is in the language it was asked for (?lang=, Accept-Language); `say` gives it, with what the shell puts
// in ($names, $(commands)) given as arguments.
const script = (say: (key: string, args?: Record<string, string>) => string) => `#!/bin/sh
# STILLFAIL_SERVICE_TEMPLATE_REV=${SERVICE_TEMPLATE_REV}
# Installs the station on this machine and joins it to a workspace:
#   curl __ORIGIN__/i | sh
#   curl -fsSL __ORIGIN__/install.sh | sh -s -- <token> [<lock>] [rig:<person>]
# /i (index.ts) is this script asking for a code: the six characters 「添加 station」 shows, asked for at the terminal
# where none is given as <token>, on a machine whose station is in another workspace too; the machine and the app
# prove it to each other (station-host's enroll_pair.pion), so it needs none of the rest.
# <lock>: the workspace lock's hash the station pins (a locked workspace's command gives it).
# rig:<person>: the machine joins as a rig (a station that only runs tasks), its person's own lock's hash pinned (a rig's command gives it).
# STILLFAIL_CHANNEL=beta gets the test channel's release (stable: the usual one); this copy defaults to __CHANNEL__.
# The token comes from 「添加 station」 in the app. Running it again updates it and keeps its data.
set -eu
force_restart="\${STILLFAIL_FORCE_RESTART:-}"
[ "$force_restart" = "0" ] && force_restart=""
unset STILLFAIL_FORCE_RESTART
origin="__ORIGIN__"
token="\${1:-}"
pairing="__PAIRING__"
token_file="\${STILLFAIL_ENROLL_TOKEN_FILE:-}"
if [ -n "$token_file" ]; then
  if [ -n "$token" ] || [ ! -s "$token_file" ] || [ ! -r "$token_file" ]; then
    echo "Provide a readable enrollment token file or a positional token." >&2
    exit 2
  fi
fi
lock="\${2:-}"
rig="\${3:-}"
case "$lock" in rig:*) rig="$lock" lock="" ;; esac
# The product its cloud is (client/i18n/brand.ts): another product's station has a data directory, a command and a
# service of its own beside still.fail's on the same machine (monoid's: ~/.monoid, \`monoid\`, build.monoid.station).
product=stillfail reverse=fail.still product_name=still.fail
case "$origin" in
__PRODUCTS__
esac
# What macOS calls the station's service in 登录项与扩展 and its notice: the name of the file it starts. The product's, of the
# cloud it is, a station gone on with from another's too; none for the first product, whose file is named so already.
# (The rescue daemon is signed: macOS shows its maker, and a new name could cost it what a person allowed it.)
launch_name=""
[ "$product" = stillfail ] || launch_name=$product
# Whether a product's own home ($1 its id, the rest its services' names) is, or was, a station's: what the desktop app
# looks for (pion/app/native/station_home.h, local_dir_has_station of its hosts), so the two never pick different homes.
has_station() {
  hs_dir="$HOME/.$1" hs_id=$1
  shift
  [ ! -L "$hs_dir" ] || return 0
  for hs_at in mesh/cloud.json uninstalled; do [ ! -e "$hs_dir/$hs_at" ] || return 0; done
  # (this system's own services alone: a home copied from another machine may hold the other's)
  if [ "$(uname -s)" = Darwin ]; then
    for hs_at in app bundled; do [ ! -e "$hs_dir/$hs_at" ] || return 0; done
    for hs_at in "$@"; do [ ! -e "$HOME/Library/LaunchAgents/$hs_at.station.plist" ] || return 0; done
  else
    for hs_at in app bundled; do [ ! -d "$hs_dir/$hs_at" ] || return 0; done
    [ ! -e "\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$hs_id-station.service" ] || return 0
  fi
  return 1
}
# Whether the still.fail station here only runs tasks: its cloud.json's own \`rig\`, not one a workspace it joined says
# further in (written on one line or over many, so read by its strings and brackets alone).
only_tasks() {
  [ -f "$HOME/.stillfail/mesh/cloud.json" ] || return 1
  LC_ALL=C tr '\\t\\r\\n' '   ' < "$HOME/.stillfail/mesh/cloud.json" | LC_ALL=C grep -oE '"([^"\\]|\\\\.)*"( *:)?|[][{}]' | awk '
    /^[[{]$/ { if (rig) { found = 1; exit } depth++; next }
    /^[]}]$/ { depth--; rig = 0; next }
    { rig = (depth == 1 && $0 ~ /^"rig" *:$/) }
    END { exit !found }'
}
# The data: $STILLFAIL_DATA, else the product's own home. Someone come from still.fail keeps the station they have, its
# chats, accounts and place in the workspace: ~/.stillfail goes on where the product has no home of its own yet, as its
# app goes on with it, never a second station beside it with none of them. STILLFAIL_DATA=~/.monoid makes one apart; a
# machine that only runs tasks (rig) is one apart too, whichever of the two it is: neither becomes the other unasked.
data="\${STILLFAIL_DATA:-}"
if [ -z "$data" ]; then
  data="$HOME/.$product"
  if [ "$product" != stillfail ] && [ -z "$rig" ] && ! has_station "$product" "$reverse" && has_station stillfail fail.still org.3720.ember && ! only_tasks; then
    echo "${say("cloud.install.goesOn", { dir: "~/.stillfail", own: "\${data}" })}"
    data="$HOME/.stillfail"
  fi
fi
cur="$data"
# Where the update is, for the station to show on its pages: download, handoff, drain,
# restart. Only for a station that is there to read it.
step() { another_update || { [ -d "$cur/run" ] && printf '%s\n' "$1" > "$cur/run/update.step" 2>/dev/null; } || true; }
# A pairing code asked of the person at the terminal (this script itself comes on the standard input): none without one.
ask_code() {
  (: < /dev/tty) 2>/dev/null || return 1
  while :; do
    printf '%s' "${say("cloud.install.code.ask")}" > /dev/tty
    IFS= read -r token < /dev/tty || return 1
    [ -n "$token" ] || return 1
    # (one mistyped is asked again here; a token pasted is taken)
    if is_code "$token" || [ "\${#token}" -ge 40 ]; then return 0; fi
    printf '%s\n' "${say("cloud.install.code.wrong")}" > /dev/tty
  done
}
# Whether $1 is a code (six characters, with or without a dash), not a token (43 and more).
is_code() { case "$(printf '%s' "$1" | tr -d ' -')" in ??????) return 0 ;; *) return 1 ;; esac; }
# A station already in a workspace is only updated: no token, and it stays the same station.
if [ -z "$token" ] && [ -z "$token_file" ] && { [ -n "$pairing" ] || [ ! -f "$cur/mesh/cloud.json" ]; } && ! ask_code; then
  echo "${say("cloud.install.usage", { origin: "$origin" })}" >&2
  echo "${say("cloud.install.updateNoToken")}" >&2
  exit 2
fi
os=$(uname -s)
case "$os-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) echo "${say("cloud.install.unsupported", { machine: "$(uname -s) $(uname -m)" })}" >&2; exit 1 ;;
esac
# Linux station binaries and Node need glibc 2.28 or newer: check before downloading anything.
# getconf and ldd name glibc when it is there; musl and other libcs match neither and are left to the download.
if [ "$os" = Linux ]; then
  glibc=""
  if command -v getconf >/dev/null 2>&1; then
    glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc \\([0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p')
  fi
  if [ -z "$glibc" ] && command -v ldd >/dev/null 2>&1; then
    glibc=$(ldd --version 2>&1 | sed -n '1s/.*[Gg][Ll][Ii][Bb][Cc][^0-9]*\\([0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p;1s/.*GNU libc[^0-9]*\\([0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p' | head -n 1)
  fi
  if [ -n "$glibc" ]; then
    glibc_major=\${glibc%%.*}
    glibc_minor=\${glibc#*.}
    if [ "$glibc_major" -lt 2 ] || { [ "$glibc_major" -eq 2 ] && [ "$glibc_minor" -lt 28 ]; }; then
      echo "${say("cloud.install.glibc.old", { version: "\${glibc}" })}" >&2
      exit 1
    fi
  fi
fi
# Windows' Linux (WSL): its PATH carries Windows' own directories (/mnt/c/…), whose programs are not the agents'; its
# systemd is off unless /etc/wsl.conf turns it on; and it runs only while Windows keeps it up (keep_wsl).
wsl=""
[ "$os" = Linux ] && grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null && wsl=yes
# The app that shows the code is told the machine is here (its name and system, shown while it waits; only what the
# station proves later counts): not 0 for a code mistyped or too old. A cloud that shows how an install gets on answers
# this one's key, by which tell_app says it.
install_key="" install_slot="" install_said=0 fail_why=other
arrive() {
  install_key=""
  is_code "$token" || return 0
  case "$os" in Darwin) os_name=macOS ;; *) os_name=$os ;; esac
  here_name=$(uname -n 2>/dev/null | cut -d. -f1 | tr -cd 'A-Za-z0-9_-' | cut -c1-60)
  slot=$(printf '%s' "$token" | tr -d ' -' | tr 'abcdefghijklmnopqrstuvwxyz' 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' | cut -c1-2 | tr -cd 'A-Z0-9')
  heard=$(curl -sS -m 10 -w ' %{http_code}' -H 'content-type: application/json' -d "{\\"slot\\":\\"$slot\\",\\"host\\":\\"$here_name\\",\\"os\\":\\"$os_name\\",\\"says\\":true}" "$origin/v1/pair/arrived" 2>/dev/null) || heard=""
  case "$heard" in *" 400"|*" 404") return 1 ;; esac
  install_key=$(printf '%s' "$heard" | sed -n 's/.*"install":"\\([0-9a-f]*\\)".*/\\1/p')
  install_slot=$slot install_said=0
}
# Where this install is ($1: installing, waiting, failed for $2, done), for that app to show. Said in the background and
# never waited for: the install takes as long, and ends the same, with a cloud that does not answer. (HUP: the last word
# goes on where the terminal closes as this ends. The subshell is waited for, so curl is begun, ignoring it, before that.)
tell_app() {
  [ -n "$install_key" ] || return 0
  install_said=$((install_said + 1))
  ( trap '' HUP; curl -sS -m 5 -o /dev/null -H 'content-type: application/json' -d "{\\"slot\\":\\"$install_slot\\",\\"install\\":\\"$install_key\\",\\"k\\":$install_said,\\"step\\":\\"$1\\"\${2:+,\\"reason\\":\\"$2\\"}}" "$origin/v1/pair/install" </dev/null >/dev/null 2>&1 & )
}
# (first in every EXIT trap below, with the code this ends with)
tell_end() { if [ "$1" = 0 ]; then tell_app done; else tell_app failed "$fail_why"; fi; }
until arrive; do
  echo "${say("cloud.install.code.wrong")}" >&2
  ask_code || exit 3
done
trap 'tell_end $?' EXIT
app="$data/app"
unit_dir="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
# Whether this install manages an OS service (launchd on macOS, user systemd on Linux).
# In still.fail's container (STILLFAIL_CONTAINER set), the container's entrypoint supervises both the station and
# rescue, so neither service manager is queried or touched even when launchctl or systemctl is on PATH.
use_launchd() { [ -z "\${STILLFAIL_CONTAINER:-}" ] && [ "$os" = Darwin ]; }
user_systemd() { [ -z "\${STILLFAIL_CONTAINER:-}" ] && [ "$os" != Darwin ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }
# Paths and PATH are XML text in a plist: an ampersand or angle bracket in either must survive launchd's parser.
xml() { printf '%s' "$1" | sed -e 's/&/\\&amp;/g' -e 's/</\\&lt;/g' -e 's/>/\\&gt;/g'; }
# One service runs a data directory, whichever cloud updates it. A data directory of its own (Monoid Machine's
# /data/station, its stillfail-station.service with the machine's own settings beside it) keeps the service it has
# when it moves to another product's cloud: one of that product's beside it would run the same data, the two taking
# its lock in turn. The products' own homes (~/.stillfail, ~/.monoid) are each their product's. Any other product's
# service found running this data is a duplicate, taken away below.
svc_dup=""
user_systemd && svc_dup=yes
owns() {
  if use_launchd; then
    grep -qF "<key>STILLFAIL_DATA</key><string>$(xml "$data")</string>" "$HOME/Library/LaunchAgents/$2.station.plist" 2>/dev/null
  else
    [ -n "$svc_dup" ] && grep -qxF "Environment=STILLFAIL_DATA=$data" "$unit_dir/$1-station.service" 2>/dev/null
  fi
}
owners="" svc_owner=""
for pr in __ALL_PRODUCTS__; do
  owns "\${pr%%:*}" "\${pr#*:}" && owners="$owners $pr"
  [ "$data" != "$HOME/.\${pr%%:*}" ] || svc_owner=$pr
done
if [ -z "$svc_owner" ]; then
  case "$owners " in
    *" stillfail:fail.still "*) svc_owner=stillfail:fail.still ;;
    " "?*) svc_owner=\${owners# }; svc_owner=\${svc_owner%% *} ;;
    *) svc_owner="$product:$reverse" ;;
  esac
fi
product=\${svc_owner%%:*} reverse=\${svc_owner#*:}
dup_products=""
for pr in $owners; do [ "$pr" = "$svc_owner" ] || dup_products="$dup_products $pr"; done
label="$reverse.station"
plist="$HOME/Library/LaunchAgents/$label.plist"
unit="$product-station.service"
rescue_label="$reverse.rescue"
rescue_plist="$HOME/Library/LaunchAgents/$rescue_label.plist"
rescue_unit="$product-rescue.service"
rescue_dir="$data/rescue"
rescue_bin="$rescue_dir/bin/current/stillfail-rescue"
launch_dir="$data/service"
# Every directory the install writes in is checked before anything is downloaded or joined: one a sudo made root's
# (~/.config after a \`sudo\` command made it, mkdir's "Permission denied" at the service once the machine had joined,
# 2026-11-17) stops it here with the command that gives it back. Not run as root instead: the station is the user's,
# its service a user service, and the agents run as the user.
unwritable=""
writable() {
  w_dir=$1
  while [ ! -e "$w_dir" ]; do w_dir=$(dirname "$w_dir"); done
  [ -d "$w_dir" ] && [ -w "$w_dir" ] || unwritable="$w_dir"
}
writable "$data"
writable "$data/run"
writable "$HOME/.local/bin"
if use_launchd; then writable "$(dirname "$plist")"; elif user_systemd; then writable "$unit_dir"; fi
if [ -n "$unwritable" ]; then
  owner=$(ls -ld "$unwritable" | awk '{print $3}')
  me=$(id -un)
  fail_why=unwritable
  echo "${say("cloud.install.unwritable", { dir: "${unwritable}", owner: "${owner}", user: "${me}" })}" >&2
  exit 1
fi
# WSL keeps a distribution up only while something of Windows' holds it (a terminal, a wsl.exe): with none, its
# services stop with it, and it does not start with Windows. So a wsl.exe that holds it, hidden, started at each
# Windows sign-in from the user's Startup folder ($keeper, a script for wscript) and now. Through WSL's interop
# (cmd.exe, wscript.exe on its PATH): none from a station's own update (no terminal of Windows' there; done before).
keeper_sleep=3153600000
keep_wsl() {
  [ -n "\${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1 && command -v cmd.exe >/dev/null 2>&1 || return 1
  appdata=$(cd / && cmd.exe /c "echo %APPDATA%" 2>/dev/null | tr -d '\\r')
  case "$appdata" in ?:\\\\*) ;; *) return 1 ;; esac
  startup="$(wslpath -u "$appdata")/Microsoft/Windows/Start Menu/Programs/Startup"
  [ -d "$startup" ] || return 1
  keeper="$startup/$product-station-$WSL_DISTRO_NAME.vbs"
  keeper_win=$(wslpath -w "$keeper")
  printf 'CreateObject("WScript.Shell").Run "wsl.exe -d ""%s"" --exec sleep %s", 0, False\\r\\n' "$WSL_DISTRO_NAME" "$keeper_sleep" > "$keeper" || return 1
  pgrep -fx "sleep $keeper_sleep" >/dev/null 2>&1 || (cd / && cmd.exe /c wscript.exe "$keeper_win" >/dev/null 2>&1) || return 1
}
tmp=$(mktemp -d)
# (a Node made ready below, until it is put in its place)
part=""
trap 'tell_end $?; rm -rf "$tmp" \${part:+"$part"}' EXIT

channel="\${STILLFAIL_CHANNEL:-__CHANNEL__}"
# (Said once: not again by the release's own installer, handed the download below.)
case "$channel" in
  beta) release="beta/stillfail-station-$platform.tar.gz"; [ -n "\${STILLFAIL_INSTALLER_HANDED:-}" ] || echo "${say("cloud.install.downloadBeta")}" ;;
  *) channel=stable; release="stillfail-station-$platform.tar.gz"; [ -n "\${STILLFAIL_INSTALLER_HANDED:-}" ] || echo "${say("cloud.install.download")}" ;;
esac
# Which of the station's own updates this is (STILLFAIL_UPDATE_RUN, named so in run/update.started too), and the app as
# it was when that began: a slow download can end after another update took its place. One nobody named (a person's own
# run, a station from before) answers to nobody, whatever else ran. Never left to what is started from here.
run_id="\${STILLFAIL_UPDATE_RUN:-}" run_base="\${STILLFAIL_UPDATE_BASE:-}"
unset STILLFAIL_UPDATE_RUN STILLFAIL_UPDATE_BASE
case "$run_id" in *[!0123456789]*) run_id="" ;; esac
app_now() {
  printf '%s:%s' "$(ls -di "$app" 2>/dev/null | awk '{print $1}')" "$(cat "$app/VERSION" "$app/BUILD" "$app/OVERRIDE" 2>/dev/null | cksum)"
}
[ -z "$run_id" ] || [ -n "$run_base" ] || run_base=$(app_now)
another_update() {
  [ -n "$run_id" ] || return 1
  case "$(cat "$cur/run/update.started" 2>/dev/null || true)" in ''|*"\\"run\\":\\"$run_id\\""*) return 1 ;; esac
}
# Another update began, or the app is not the one this began over: that stands, and this ends having done nothing. By
# what happened, never by which version is the newer: going back to an older one is an update as well.
stand_down() {
  [ -n "$run_id" ] || return 0
  another_update || [ "$(app_now)" != "$run_base" ] || return 0
  echo "Another update took the place of this one while it was downloading: nothing changed."
  step superseded
  exit 0
}
step download
# Downloads $1 to $2 (curl given the rest before them: how it shows its progress). On servers that support HTTP byte
# ranges with a strong ETag (app.still.fail's /releases/), files >= STILLFAIL_DOWNLOAD_MIN_PARALLEL (default 4 MiB) are
# split across STILLFAIL_DOWNLOAD_JOBS (default 4) parallel range requests; each chunk resumes from its partial file
# with If-Range on disconnect, never discarding downloaded bytes, and restarts cleanly if a new release changes the ETag
# mid-transfer. Smaller files and non-Range servers fall back to a single resumable stream. Retries use
# STILLFAIL_DOWNLOAD_PAUSES (seconds; default 1 2 4 4 8 8 10 10; a test's 0 0 0) for transient network/gateway errors
# (502/503/504, curl 5/6/7/16/18/28/35/52/55/56/92); 4xx/500 refusals fail immediately.
dl_size() { ( [ -f "$1" ] || { echo 0; exit 0; }; n=$({ wc -c < "$1"; } 2>/dev/null | tr -d ' \\t\\r\\n') || n=""; case "$n" in ''|*[!0-9]*) echo 0 ;; *) echo "$n" ;; esac ); }
dl_retryable() {
  case "$1:$2" in
    22:502|22:503|22:504|5:*|6:*|7:*|16:*|18:*|28:*|35:*|52:*|55:*|56:*|92:*) return 0 ;;
    *) return 1 ;;
  esac
}
dl_hdr_status() { [ -f "$1" ] || return 0; awk 'toupper($1) ~ /^HTTP\\// { c=$2 } END { if (c != "") print c }' "$1"; }
dl_hdr_total() {
  [ -f "$1" ] || return 0
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^content-range:[ \\t]*bytes[ \\t]+[0-9]+-[0-9]+\\/[0-9]+/ { sub(/^.*\\//, ""); sub(/[^0-9].*$/, ""); t=$0 } END { if (t != "") print t }'
}
dl_hdr_etag() {
  [ -f "$1" ] || return 0
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^etag:[ \\t]*/ { v=$0; sub(/^[^:]*:[ \\t]*/, "", v); sub(/[ \\t]*$/, "", v); e=v } END { if (e ~ /^"/) print e }'
}
dl_hdr_ranges() {
  [ -f "$1" ] || return 1
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^accept-ranges:[ \\t]*bytes([ \\t]|$)/ { ok=1 } END { exit(ok ? 0 : 1) }'
}
dl_chunk() {
  dc_url=$1 dc_etag=$2 dc_start=$3 dc_end=$4 dc_dir=$5 dc_idx=$6 dc_pauses=$7
  dc_part="$dc_dir/part.$dc_idx"
  dc_seg="$dc_dir/seg.$dc_idx"
  dc_hdr="$dc_dir/hdr.$dc_idx"
  dc_rc="$dc_dir/rc.$dc_idx"
  dc_want=$((dc_end - dc_start + 1))
  dc_stalls=0
  while :; do
    dc_have=$(dl_size "$dc_part")
    if [ "$dc_have" -eq "$dc_want" ]; then echo 0 > "$dc_rc"; return 0; fi
    if [ "$dc_have" -gt "$dc_want" ]; then echo 18 > "$dc_rc"; return 1; fi
    dc_from=$((dc_start + dc_have))
    dc_rem=$((dc_want - dc_have))
    rm -f "$dc_seg" "$dc_hdr"
    if dc_code=$(curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 30 --max-filesize "$dc_rem" -D "$dc_hdr" -H "If-Range: $dc_etag" -r "\${dc_from}-\${dc_end}" -w '%{http_code}' "$dc_url" -o "$dc_seg" 2>/dev/null); then
      dc_status=0
    else
      dc_status=$?
    fi
    [ -n "$dc_code" ] && [ "$dc_code" != 000 ] || dc_code=$(dl_hdr_status "$dc_hdr")
    if [ "$dc_code" = 200 ]; then rm -f "$dc_seg" "$dc_hdr"; echo 200 > "$dc_rc"; return 1; fi
    dc_gained=0
    if [ "$dc_code" = 206 ] && [ -f "$dc_seg" ]; then
      dc_gained=$(dl_size "$dc_seg")
      if [ "$dc_gained" -gt 0 ]; then
        cat "$dc_seg" >> "$dc_part"
      fi
    fi
    rm -f "$dc_seg" "$dc_hdr"
    dc_have=$(dl_size "$dc_part")
    if [ "$dc_status" -eq 0 ] && [ "$dc_have" -eq "$dc_want" ]; then echo 0 > "$dc_rc"; return 0; fi
    if [ "$dc_status" -eq 0 ] && [ "$dc_have" -gt "$dc_want" ]; then echo 18 > "$dc_rc"; return 1; fi
    if [ "$dc_status" -ne 0 ] && ! dl_retryable "$dc_status" "$dc_code"; then
      echo "$dc_status" > "$dc_rc"; return 1
    fi
    if [ "$dc_gained" -gt 0 ]; then
      dc_stalls=0
      dc_wait=1
    else
      dc_stalls=$((dc_stalls + 1))
      dc_wait=""
      dc_n=0
      for dc_p in $dc_pauses; do
        dc_n=$((dc_n + 1))
        if [ "$dc_n" -eq "$dc_stalls" ]; then dc_wait=$dc_p; break; fi
      done
      if [ -z "$dc_wait" ]; then echo "\${dc_status:-18}" > "$dc_rc"; return 1; fi
    fi
    [ "$dc_wait" = 0 ] || sleep "$dc_wait"
  done
}
dl_single() {
  ds_url=$1 ds_out=$2 ds_etag=$3 ds_total=$4
  shift 4
  ds_pauses="\${STILLFAIL_DOWNLOAD_PAUSES-1 2 4 4 8 8 10 10}"
  ds_hdr="$tmp/dl-single.$$.hdr"
  ds_seg="$tmp/dl-single.$$.seg"
  ds_stalls=0
  ds_restarts=0
  ds_can_resume=""
  [ -z "$ds_etag" ] || ds_can_resume=yes
  while :; do
    ds_have=$(dl_size "$ds_out")
    if [ -n "$ds_total" ] && [ "$ds_have" -eq "$ds_total" ]; then rm -f "$ds_hdr" "$ds_seg"; return 0; fi
    rm -f "$ds_hdr" "$ds_seg"
    if [ "$ds_have" -gt 0 ] && [ -n "$ds_can_resume" ] && [ -n "$ds_etag" ]; then
      if ds_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$ds_hdr" -H "If-Range: $ds_etag" -C "$ds_have" -w '%{http_code}' "$ds_url" -o "$ds_seg"); then ds_status=0; else ds_status=$?; fi
      [ -n "$ds_code" ] && [ "$ds_code" != 000 ] || ds_code=$(dl_hdr_status "$ds_hdr")
      dl_last_code=$ds_code
      if [ "$ds_code" = 200 ] && [ "$ds_status" -eq 0 ]; then
        mv "$ds_seg" "$ds_out"
        rm -f "$ds_hdr"
        return 0
      fi
      if [ "$ds_code" = 200 ] || [ "$ds_status" -eq 33 ] || [ "$ds_code" = 416 ]; then
        # Representation changed mid-resume (If-Range mismatch: server sent 200 and curl -C exited 33) or range invalid.
        rm -f "$ds_out" "$ds_seg" "$ds_hdr"
        ds_can_resume=""
        ds_etag=""
        ds_total=""
        ds_restarts=$((ds_restarts + 1))
        if [ "$ds_restarts" -le 3 ]; then continue; fi
        return "\${ds_status:-18}"
      elif [ "$ds_code" = 206 ] && [ -f "$ds_seg" ]; then
        ds_gained=$(dl_size "$ds_seg")
        if [ "$ds_gained" -gt 0 ]; then cat "$ds_seg" >> "$ds_out"; fi
        rm -f "$ds_seg" "$ds_hdr"
        if [ "$ds_status" -eq 0 ]; then return 0; fi
        if [ "$ds_gained" -gt 0 ]; then
          ds_stalls=0
          echo "${say("cloud.install.downloadAgain", { seconds: "1" })}" >&2
          sleep 1
          continue
        fi
      else
        rm -f "$ds_seg" "$ds_hdr"
      fi
    else
      rm -f "$ds_out"
      if ds_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$ds_hdr" -w '%{http_code}' "$ds_url" -o "$ds_out"); then
        rm -f "$ds_hdr"
        dl_last_code=$ds_code
        return 0
      else
        ds_status=$?
      fi
      [ -n "$ds_code" ] && [ "$ds_code" != 000 ] || ds_code=$(dl_hdr_status "$ds_hdr")
      dl_last_code=$ds_code
      ds_gained=$(dl_size "$ds_out")
      ds_etag=$(dl_hdr_etag "$ds_hdr")
      # Resume only when a strong ETag is present so If-Range guarantees the same representation.
      if [ "$ds_code" = 200 ] && [ "$ds_gained" -gt 0 ] && [ -n "$ds_etag" ]; then
        ds_can_resume=yes
      else
        rm -f "$ds_out"
        ds_gained=0
        ds_etag=""
      fi
      if [ "$ds_gained" -gt 0 ] && dl_retryable "$ds_status" "$ds_code"; then
        ds_stalls=0
        echo "${say("cloud.install.downloadAgain", { seconds: "1" })}" >&2
        sleep 1
        continue
      fi
    fi
    rm -f "$ds_hdr" "$ds_seg"
    if ! dl_retryable "$ds_status" "$ds_code"; then
      rm -f "$ds_out"
      return "$ds_status"
    fi
    ds_stalls=$((ds_stalls + 1))
    ds_wait=""
    ds_n=0
    for ds_p in $ds_pauses; do
      ds_n=$((ds_n + 1))
      if [ "$ds_n" -eq "$ds_stalls" ]; then ds_wait=$ds_p; break; fi
    done
    if [ -z "$ds_wait" ]; then
      rm -f "$ds_out"
      return "$ds_status"
    fi
    echo "${say("cloud.install.downloadAgain", { seconds: "${ds_wait}" })}" >&2
    sleep "$ds_wait"
  done
}
dl_last_code=""
download() {
  dl_url=$1 dl_out=$2
  shift 2
  dl_last_code=""
  dl_pauses="\${STILLFAIL_DOWNLOAD_PAUSES-1 2 4 4 8 8 10 10}"
  dl_jobs="\${STILLFAIL_DOWNLOAD_JOBS:-4}"
  case "$dl_jobs" in ''|*[!0-9]*|0) dl_jobs=4 ;; esac
  dl_min_par="\${STILLFAIL_DOWNLOAD_MIN_PARALLEL:-4194304}"
  case "$dl_min_par" in ''|*[!0-9]*) dl_min_par=4194304 ;; esac
  dl_show_prog=""
  for dl_arg in "$@"; do [ "$dl_arg" = "--progress-bar" ] && dl_show_prog=yes; done
  if [ "$dl_jobs" -le 1 ]; then
    dl_single "$dl_url" "$dl_out" "" "" "$@"
    return $?
  fi
  for dl_round in 1 2 3; do
    dl_hdr="$tmp/dl-probe.$$.hdr"
    dl_probed=""
    dl_code=""
    dl_status=0
    for dl_pause in $dl_pauses last; do
      rm -f "$dl_hdr" "$dl_out"
      if dl_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$dl_hdr" -r 0-0 -w '%{http_code}' "$dl_url" -o "$dl_out"); then
        dl_status=0
        dl_probed=yes
        break
      else
        dl_status=$?
      fi
      [ -n "$dl_code" ] && [ "$dl_code" != 000 ] || dl_code=$(dl_hdr_status "$dl_hdr")
      dl_last_code=$dl_code
      rm -f "$dl_out" "$dl_hdr"
      if ! dl_retryable "$dl_status" "$dl_code"; then return "$dl_status"; fi
      [ "$dl_pause" != last ] || return "$dl_status"
      echo "${say("cloud.install.downloadAgain", { seconds: "${dl_pause}" })}" >&2
      sleep "$dl_pause"
    done
    [ -n "$dl_probed" ] || return "\${dl_status:-1}"
    dl_last_code=$dl_code
    if [ "$dl_code" != 206 ]; then
      rm -f "$dl_hdr"
      return 0
    fi
    dl_total=$(dl_hdr_total "$dl_hdr")
    dl_etag=$(dl_hdr_etag "$dl_hdr")
    rm -f "$dl_hdr"
    case "$dl_total" in ''|*[!0-9]*|0)
      rm -f "$dl_out"
      dl_single "$dl_url" "$dl_out" "" "" "$@"
      return $?
    ;; esac
    if [ "$dl_total" -eq 1 ]; then return 0; fi
    if [ -z "$dl_etag" ]; then
      # Without a strong ETag, never splice byte 0 with a later Range response: fetch one complete response.
      rm -f "$dl_out"
      dl_single "$dl_url" "$dl_out" "" "" "$@"
      return $?
    fi
    if [ "$dl_total" -lt "$dl_min_par" ]; then
      dl_single "$dl_url" "$dl_out" "$dl_etag" "$dl_total" "$@"
      return $?
    fi
    dl_pdir="$tmp/dl-parts.$$.$dl_round"
    rm -rf "$dl_pdir"
    mkdir -p "$dl_pdir"
    cp "$dl_out" "$dl_pdir/part.0"
    rm -f "$dl_out"
    dl_chunk_sz=$(( (dl_total + dl_jobs - 1) / dl_jobs ))
    dl_pids=""
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      dl_s=$((dl_i * dl_chunk_sz))
      dl_e=$((dl_s + dl_chunk_sz - 1))
      if [ "$dl_e" -ge "$dl_total" ]; then dl_e=$((dl_total - 1)); fi
      if [ "$dl_s" -le "$dl_e" ]; then
        dl_chunk "$dl_url" "$dl_etag" "$dl_s" "$dl_e" "$dl_pdir" "$dl_i" "$dl_pauses" &
        dl_pids="$dl_pids $!"
      fi
      dl_i=$((dl_i + 1))
    done
    dl_last_pct=""
    while :; do
      dl_alive=""
      for dl_pid in $dl_pids; do
        if kill -0 "$dl_pid" 2>/dev/null; then dl_alive=yes; break; fi
      done
      if [ -n "$dl_show_prog" ]; then
        dl_got=0
        for dl_f in "$dl_pdir"/part.* "$dl_pdir"/seg.*; do
          [ -f "$dl_f" ] || continue
          dl_sz=$(dl_size "$dl_f")
          dl_got=$((dl_got + \${dl_sz:-0}))
        done
        if [ "$dl_got" -gt "$dl_total" ]; then dl_got=$dl_total; fi
        dl_p10=$((dl_got * 1000 / dl_total))
        dl_pct="$((dl_p10 / 10)).$((dl_p10 % 10))%"
        if [ "$dl_pct" != "$dl_last_pct" ]; then
          dl_last_pct=$dl_pct
          printf '\\r  %s' "$dl_pct" >&2
        fi
      fi
      [ -n "$dl_alive" ] || break
      sleep 0.2 2>/dev/null || sleep 1
    done
    dl_etag_changed=""
    dl_fail=""
    for dl_pid in $dl_pids; do wait "$dl_pid" || true; done
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      dl_s=$((dl_i * dl_chunk_sz))
      if [ "$dl_s" -lt "$dl_total" ]; then
        dl_r=$(cat "$dl_pdir/rc.$dl_i" 2>/dev/null || echo 1)
        if [ "$dl_r" = 200 ]; then dl_etag_changed=yes
        elif [ "$dl_r" != 0 ]; then dl_fail=$dl_r; fi
      fi
      dl_i=$((dl_i + 1))
    done
    if [ -n "$dl_etag_changed" ]; then
      rm -rf "$dl_pdir"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      continue
    fi
    if [ -n "$dl_fail" ]; then
      rm -rf "$dl_pdir"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      return "$dl_fail"
    fi
    : > "$dl_out"
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      if [ -f "$dl_pdir/part.$dl_i" ]; then cat "$dl_pdir/part.$dl_i" >> "$dl_out"; fi
      dl_i=$((dl_i + 1))
    done
    rm -rf "$dl_pdir"
    if [ "$(dl_size "$dl_out")" -ne "$dl_total" ]; then
      rm -f "$dl_out"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      return 18
    fi
    [ -z "$dl_show_prog" ] || printf '\\r  100.0%%\\n' >&2
    return 0
  done
  return 18
}
sha256_of() { { shasum -a 256 "$1" 2>/dev/null || sha256sum "$1"; } | cut -d' ' -f1; }
# Prefer .tar.xz on fresh installs (no pinned .tar.gz hash) when tar can extract it (macOS bsdtar natively, Linux with xz);
# fall back to .tar.gz on 404.
can_xz=""
if [ -z "\${STILLFAIL_RELEASE_SHA256:-}" ]; then
  if [ "$os" = Darwin ] || command -v xz >/dev/null 2>&1; then can_xz=yes; fi
fi
# Handed a release already downloaded (by the installer of the release before, below, or by the station, which made it
# from a delta: station/src/updates/release.ts): taken, its directory removed.
fail_why=network
case "\${STILLFAIL_ARCHIVE:-}" in
  */stillfail-handed.*/stillfail.tar.gz)
    mv "$STILLFAIL_ARCHIVE" "$tmp/stillfail.tar.gz"
    rm -rf "$(dirname "$STILLFAIL_ARCHIVE")" ;;
  *)
    # A station updating itself names its build too (STILLFAIL_RELEASE_BUILD): that build's own archive, kept under a
    # name no later release takes (station/archive/…, scripts/release-deltas.ts), not the channel's name, which a
    # release put out meanwhile holds by then. Not kept (404: pruned, a cloud from before): the channel's name, as before.
    # (each class named whole, never a range: a range follows the locale's collation, which may let A-F or more in)
    own=""
    case "\${STILLFAIL_RELEASE_BUILD:-}" in
      ''|*[!0123456789]*) ;;
      *) case "\${STILLFAIL_RELEASE_SHA256:-}" in
           *[!0123456789abcdef]*) ;;
           ????????????????????????????????????????????????????????????????) own="station/archive/$channel/$STILLFAIL_RELEASE_BUILD-$STILLFAIL_RELEASE_SHA256-$platform.tar.gz" ;;
         esac ;;
    esac
    # (its status is the last download's)
    get_release() {
      if [ -n "$own" ]; then
        download "$origin/releases/$own" "$tmp/stillfail.tar.gz" -fL --progress-bar && return 0
        [ "\${dl_last_code:-}" = 404 ] || return 1
      elif [ -n "$can_xz" ]; then
        download "$origin/releases/\${release%.tar.gz}.tar.xz" "$tmp/stillfail.tar.gz" -fL --progress-bar && return 0
        [ "\${dl_last_code:-}" = 404 ] || return 1
      fi
      download "$origin/releases/$release" "$tmp/stillfail.tar.gz" -fL --progress-bar
    }
    # (curl's own words stand above: what to do is said after them)
    get_release || { echo "${say("cloud.install.downloadFailed", { origin: "${origin}" })}" >&2; exit 1; } ;;
esac
fail_why=other
# A station updating itself says what the release must hash to, as its signed words say (station/src/updates/signed.ts):
# anything else is not installed.
if [ -n "\${STILLFAIL_RELEASE_SHA256:-}" ] && [ "$(sha256_of "$tmp/stillfail.tar.gz")" != "$STILLFAIL_RELEASE_SHA256" ]; then
  echo "${say("cloud.install.release.mismatch")}" >&2
  exit 1
fi
# Gzipped or not (tar finds out as it reads): what a station made from a delta is the tar itself, under the same name,
# and STILLFAIL_RELEASE_SHA256 then that tar's. Only an installer from this one on is handed one: the station that made
# it runs the installer it carries, which hands it on to the new release's own, with the same hash.
# On pass 1 of a self-update, extract only bin/install.<lang>.sh before handing off so we never unpack the full archive twice.
lang="\${STILLFAIL_INSTALL_LANG:-__LANG__}"
if [ -n "\${STILLFAIL_RELEASE_SHA256:-}" ] && [ -z "\${STILLFAIL_INSTALLER_HANDED:-}" ]; then
  case "$lang" in
    ''|*[!A-Za-z0-9_-]*) ;;
    *)
      if tar -xf "$tmp/stillfail.tar.gz" -C "$tmp" "stillfail/bin/install.$lang.sh" 2>/dev/null && [ -s "$tmp/stillfail/bin/install.$lang.sh" ]; then
        # (here too: the installer handed on to may be one from before it looked)
        stand_down
        keep=$(mktemp -d "\${TMPDIR:-/tmp}/stillfail-handed.XXXXXX")
        mv "$tmp/stillfail.tar.gz" "$keep/stillfail.tar.gz"
        cp "$tmp/stillfail/bin/install.$lang.sh" "$keep/install.sh"
        rm -rf "$tmp"
        trap - EXIT
        # (only to one that knows it: another would leave it to the station it starts)
        if [ -n "$run_id" ] && grep -q STILLFAIL_UPDATE_RUN "$keep/install.sh"; then
          export STILLFAIL_UPDATE_RUN="$run_id" STILLFAIL_UPDATE_BASE="$run_base"
        fi
        if [ -n "$force_restart" ] && grep -q STILLFAIL_FORCE_RESTART "$keep/install.sh"; then
          export STILLFAIL_FORCE_RESTART="$force_restart"
        fi
        STILLFAIL_ARCHIVE="$keep/stillfail.tar.gz" STILLFAIL_INSTALLER_HANDED=1 exec sh "$keep/install.sh" "$@"
      fi
      rm -f "$tmp/stillfail/bin/install.$lang.sh" ;;
  esac
fi
tar -xf "$tmp/stillfail.tar.gz" -C "$tmp"
# Refuse to replace an existing station runtime with an incomplete archive (for example, a test stub missing
# station/, NODE_VERSION, and node/bin/node) before swapping out the live app/.
if [ -d "$app/station" ] && [ ! -d "$tmp/stillfail/station" ] && [ ! -f "$tmp/stillfail/NODE_VERSION" ] && [ ! -x "$tmp/stillfail/node/bin/node" ]; then
  echo "Refusing to replace $app with an incomplete release (missing station/, NODE_VERSION, and node/bin/node)." >&2
  exit 1
fi
# Which channel the release came from, for the station.
printf '%s\n' "$channel" > "$tmp/stillfail/CHANNEL"

# The Node it runs on (NODE_VERSION: its version) is not in the release: kept apart in node/v<version> beside the data, once per
# version, and linked at <app>/node, where the launcher finds it (and a launcher of an older release handing over to
# this one: it looks there too). The machine's own Node does when it is that very version (another one is not what the
# station was tested on); else it is downloaded and checked. A release from before (Node in it, no NODE_VERSION) needs none.
node_dir=""
if [ -f "$tmp/stillfail/NODE_VERSION" ]; then
  node_version=$(cat "$tmp/stillfail/NODE_VERSION")
  node_dir="$cur/node/v$node_version"
  # Made ready here, before the lock below, in a directory of this install's own; put in its place only under that lock
  # (put_node): others may be at the same, and none takes away what another just put there or runs on.
  node_part=""
  take_node() {
    [ -z "$node_part" ] && [ ! -x "$node_dir/bin/node" ] || return 0
    # This install's own (the station's update and one asked for can run at once), not one of the v* the next one prunes.
    part="$cur/node/.part-v$node_version.$$"
    rm -rf "$part"
    mkdir -p "$part/bin"
    own=$(command -v node 2>/dev/null || true)
    # With the signed hash of the Node binary (STILLFAIL_NODE_SHA256), the machine's own only when it is that very one.
    if [ -n "$own" ] && [ "$("$own" -v 2>/dev/null)" = "v$node_version" ] && { [ -z "\${STILLFAIL_NODE_SHA256:-}" ] || [ "$(sha256_of "$own")" = "$STILLFAIL_NODE_SHA256" ]; }; then
      cp "$own" "$part/bin/node"
    elif [ -n "\${STILLFAIL_NODE_SHA256:-}" ]; then
      node_file="node-v$node_version-$platform.tar.gz"
      echo "${say("cloud.install.node.download", { version: "${node_version}" })}"
      if ! download "$origin/releases/node/$node_file" "$tmp/$node_file" -fL --progress-bar; then
        fail_why=network
        echo "${say("cloud.install.node.failed", { version: "${node_version}", origin: "${origin}" })}" >&2
        exit 1
      fi
      tar -xzf "$tmp/$node_file" -C "$part"
      if [ "$(sha256_of "$part/bin/node")" != "$STILLFAIL_NODE_SHA256" ]; then
        rm -rf "$part"
        echo "${say("cloud.install.node.mismatch", { version: "${node_version}" })}" >&2
        exit 1
      fi
    else
      node_file="node-v$node_version-$platform.tar.gz"
      echo "${say("cloud.install.node.download", { version: "${node_version}" })}"
      if ! download "$origin/releases/node/$node_file" "$tmp/$node_file" -fL --progress-bar || ! download "$origin/releases/node/$node_file.sha256" "$tmp/$node_file.sha256" -fsSL; then
        fail_why=network
        echo "${say("cloud.install.node.failed", { version: "${node_version}", origin: "${origin}" })}" >&2
        exit 1
      fi
      want=$(cut -d' ' -f1 < "$tmp/$node_file.sha256")
      got=$(sha256_of "$tmp/$node_file")
      if [ -z "$want" ] || [ "$want" != "$got" ]; then
        echo "${say("cloud.install.node.mismatch", { version: "${node_version}" })}" >&2
        exit 1
      fi
      tar -xzf "$tmp/$node_file" -C "$part"
    fi
    "$part/bin/node" -v >/dev/null 2>&1 || { rm -rf "$part"; echo "${say("cloud.install.node.broken", { version: "${node_version}" })}" >&2; exit 1; }
    node_part=$part
  }
  put_node() {
    # (one that went first took away the Nodes its own release does not run on)
    take_node
    if [ -z "$node_part" ]; then return 0; fi
    # Another install put the same one there meanwhile: that one stays.
    if [ -x "$node_dir/bin/node" ]; then rm -rf "$node_part"; else rm -rf "$node_dir" && mv "$node_part" "$node_dir"; fi
    node_part=""
  }
  take_node
  ln -s "$node_dir" "$tmp/stillfail/node"
fi
# Legacy station runtime Nodes (v[0-9]*) no release runs on any more; preserve station-owned node-v* and global.
prune_node() {
  for d in "$cur/node"/v[0-9]*; do
    [ -e "$d" ] || [ -L "$d" ] || continue
    [ -n "$node_dir" ] && [ "$d" = "$node_dir" ] && continue
    rm -rf "$d"
  done
}

# The agents it starts are found on this PATH (Claude Code, Codex, and what they run). Each directory once: run from
# the station (whose PATH is this), it would otherwise grow with every update.
# In WSL, none of Windows' (a Windows npm's \`claude\` there would run Windows' Node).
agent_path=$(printf '%s' "$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH:/usr/bin:/bin" | tr ':' '\n' | awk -v wsl="$wsl" 'NF && !(wsl && index($0, "/mnt/") == 1) && !seen[$0]++' | paste -sd: -)
# Whether the station's service is to start by the product's name (the file $launch_dir/$launch_name) rather than the
# release's own command: a new one, one that does already ($launch_named), and one allowed in 登录项与扩展 ($launch_on,
# macOS's word for it, 1, as it is before anything is stopped). macOS keeps a new record, allowed, for a new name, so one
# a person turned off there keeps the name it has, running or not: this never turns it on again.
launch_named=""
launch_on=""
if [ -n "$launch_name" ] && [ -f "$plist" ]; then
  ! grep -qF "<string>$(xml "$launch_dir/$launch_name")</string>" "$plist" || launch_named=yes
  launch_on=$(osascript -l JavaScript -e 'function run(a) { ObjC.import("ServiceManagement"); return $.SMAppService.statusForLegacyURL($.NSURL.fileURLWithPath(a[0])) }' "$plist" 2>/dev/null) || launch_on=""
fi
named_launch() { [ -n "$launch_name" ] && { [ ! -f "$plist" ] || [ -n "$launch_named" ] || [ "$launch_on" = 1 ]; }; }
# A plist put in place whole, or the one before left as it is (a full disk, the power gone). One that says so already is
# not written; one kept elsewhere, a link, is replaced where it is (no \`readlink -f\`: an older macOS has none).
put_plist() {
  ! cmp -s "$1" "$2" || return 0
  pp_to=$2
  pp_links=0
  while [ -L "$pp_to" ]; do
    pp_links=$((pp_links + 1))
    [ "$pp_links" -le 32 ] && pp_link=$(readlink "$pp_to") || return 1
    case "$pp_link" in /*) pp_to=$pp_link ;; *) pp_to="$(dirname "$pp_to")/$pp_link" ;; esac
  done
  [ ! -d "$pp_to" ] || return 1
  pp_part="$(dirname "$pp_to")/.$(basename "$pp_to").$$"
  if cp "$1" "$pp_part" 2>/dev/null && cmp -s "$1" "$pp_part" && { sync || true; } && mv -f "$pp_part" "$pp_to"; then return 0; fi
  rm -f "$pp_part"
  return 1
}
station_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$label</string>
    <key>ProgramArguments</key><array><string>$(xml "$1")</string><string>start</string></array>
    <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml "$agent_path")</string><key>STILLFAIL_DATA</key><string>$(xml "$data")</string></dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$(xml "$data/stillfail.log")</string>
    <key>StandardErrorPath</key><string>$(xml "$data/stillfail.log")</string>
</dict>
</plist>
PLIST
}
# The script the station's service starts by the product's name, there and able to run before any plist says it. It
# becomes the release's command (exec: the same process, arguments and environment), found from where it is itself.
put_launcher() {
  pl_part="$launch_dir/.$launch_name.$$"
  cat > "$tmp/launcher" <<'LAUNCHER' || return 1
#!/bin/sh
# Started by launchd: macOS shows the service by this file's name.
service=\${0%/*}
exec "\${service%/*}/app/bin/stillfail" "$@"
LAUNCHER
  [ ! -f "$station_program" ] || [ ! -x "$station_program" ] || ! cmp -s "$tmp/launcher" "$station_program" || return 0
  # (into a directory of that name, mv would put it there and say it went well)
  [ ! -d "$station_program" ] || return 1
  if mkdir -p "$launch_dir" 2>/dev/null && cp "$tmp/launcher" "$pl_part" 2>/dev/null && chmod 755 "$pl_part" && cmp -s "$tmp/launcher" "$pl_part" && [ -x "$pl_part" ] && { sync || true; } && mv -f "$pl_part" "$station_program"; then return 0; fi
  rm -f "$pl_part"
  return 1
}
# With no such script, the service starts the release's own command as before; the next update tries again. But one that
# has the product's name already and is not allowed is left as it is, and this fails: the name before would be a new
# one to macOS, allowed.
ready_launcher() {
  [ "$station_program" != "$app/bin/stillfail" ] || return 0
  put_launcher && return 0
  [ -z "$launch_named" ] || [ "$launch_on" = 1 ] || return 1
  station_program="$app/bin/stillfail"
  cp "$tmp/service.unnamed" "$tmp/service"
}
# A station that goes on running (handed over, or on this release already) has its service named in its plist alone:
# launchd reads it at the next start, macOS shows the name at once. Its PATH stays the one it has.
name_station() {
  use_launchd && [ -f "$plist" ] || return 0
  ready_launcher || return 0
  [ "$station_program" != "$app/bin/stillfail" ] || return 0
  NS_OLD="<string>$(xml "$app/bin/stillfail")</string>" NS_NEW="<string>$(xml "$station_program")</string>" awk '
    BEGIN { old = ENVIRON["NS_OLD"]; new = ENVIRON["NS_NEW"] }
    !done && (at = index($0, old)) { $0 = substr($0, 1, at - 1) new substr($0, at + length(old)); done = 1 }
    { print }' "$plist" > "$tmp/service.named" || return 0
  cmp -s "$tmp/service.named" "$plist" || put_plist "$tmp/service.named" "$plist" || true
}
# The service's definition, as this release has it: written below, and compared with the one running now.
if use_launchd; then
  service_file="$plist"
  station_program="$app/bin/stillfail"
  if named_launch; then station_program="$launch_dir/$launch_name"; fi
  station_plist "$station_program" > "$tmp/service"
  station_plist "$app/bin/stillfail" > "$tmp/service.unnamed"
elif user_systemd; then
  service_file="$unit_dir/$unit"
  # KillMode=process: stopping the service stops the station, not the jobs it runs (the next one takes them up).
  # OOMPolicy=continue: the kernel killing one process of it for memory (a job's browser, a session's tool) leaves the
  # station running; systemd's default stops the whole service then, every session and job with it.
  cat > "$tmp/service" <<UNIT
[Unit]
Description=$product_name station
After=network-online.target

[Service]
ExecStart=$app/bin/stillfail start
Environment=PATH=$agent_path
Environment=STILLFAIL_DATA=$data
Restart=always
RestartSec=5
KillMode=process
OOMPolicy=continue
StandardOutput=append:$data/stillfail.log
StandardError=append:$data/stillfail.log

[Install]
WantedBy=default.target
UNIT
else
  service_file=""
fi

# Joins the workspace the token or the code is for, by the station's own command ($1).
join_station() {
  echo "${say("cloud.install.join")}"
  # (its data named: called as \`stillfail\`, the command takes ~/.stillfail, not another product's ~/.monoid)
  if [ -n "$token_file" ]; then
    set -- "$1" --token-file "$token_file"
  else
    set -- "$1" "$token"
  fi
  # What the app shows of this machine as it asks to be let in, said by the station under the code's proof (enroll_pair.pion).
  if is_code "$token"; then
    case "$os" in
      Darwin)
        STILLFAIL_HERE_OS="macOS $(sw_vers -productVersion 2>/dev/null || true)"
        here_chip=$(sysctl -n machdep.cpu.brand_string 2>/dev/null || true)
        here_mem=$(sysctl -n hw.memsize 2>/dev/null || true) here_mem=$((\${here_mem:-0} / 1073741824))
        ;;
      *)
        STILLFAIL_HERE_OS=$(sed -n 's/^PRETTY_NAME="\\{0,1\\}\\([^"]*\\)"\\{0,1\\}$/\\1/p' /etc/os-release 2>/dev/null | head -1 || true)
        here_chip=$(sed -n 's/^model name[^:]*: *//p' /proc/cpuinfo 2>/dev/null | head -1 || true)
        # (the kernel keeps some of it: rounded up)
        here_mem=$(sed -n 's/^MemTotal: *\\([0-9]*\\).*/\\1/p' /proc/meminfo 2>/dev/null || true) here_mem=$(((\${here_mem:-0} + 1048575) / 1048576))
        ;;
    esac
    [ "$here_mem" -gt 0 ] && STILLFAIL_HERE_ABOUT="\${here_chip:+$here_chip, }$here_mem GB" || STILLFAIL_HERE_ABOUT=$here_chip
    STILLFAIL_HERE_USER=$(id -un 2>/dev/null || true)
    export STILLFAIL_HERE_OS STILLFAIL_HERE_ABOUT STILLFAIL_HERE_USER
  fi
  # (a code the app did not know, 3: it said so; another one may be given)
  while :; do
    enrolled=0
    cli="$1"
    shift
    STILLFAIL_LANG="\${STILLFAIL_LANG:-__LANG__}" STILLFAIL_DATA="$data" "$cli" station enroll "$origin" "$@" --stay \${lock:+--lock "$lock"} \${rig:+--rig "\${rig#rig:}"} || enrolled=$?
    [ "$enrolled" = 0 ] && return 0
    { [ "$enrolled" = 3 ] && is_code "$token" && ask_code && { arrive || true; }; } || { [ "$enrolled" = 3 ] && return 3; return 1; }
    set -- "$cli" "$token"
  done
}
# Whether process $1 is there: another user's too, though it may not be signalled.
lock_alive() { kill -0 "$1" 2>/dev/null || ps -p "$1" >/dev/null 2>&1; }
# Joined before the lock below is asked for, by the new release's command: a person may take their time (another code to
# type, a yes in the app), and an install that waits for one holds up no other, nor the station here, which runs on.
# Refused or given up, nothing here was touched; joined, the rest is an update as any other, and reads what is here anew
# once it has the lock.
station_json="$cur/run/station.json"
said() { sed -n "s/.*\\"$1\\": *\\([0-9]*\\).*/\\1/p" "$station_json" 2>/dev/null | head -1; }
joined_over=""
joined_at=""
if [ -n "$token" ] || [ -n "$token_file" ]; then
  joined_at=$(app_now)
  # Taken out of its workspace (or in none), it enrolls anew: the station that ran before that is started again for it.
  if [ ! -f "$cur/mesh/cloud.json" ] || grep -q '"removed_at": *[0-9"]' "$cur/mesh/cloud.json"; then
    joined_over="$(said pid):$(said startedAt)"
  fi
  # (from the data where the temporary directory's mount runs no programs, noexec: a directory of this process's own,
  # those of installers that were cut off taken away)
  new="$tmp/stillfail"
  printf '#!/bin/sh\\n' > "$tmp/can-run"
  chmod 755 "$tmp/can-run"
  if ! "$tmp/can-run" 2>/dev/null; then
    mkdir -p "$data"
    for left in "$data"/joining.*; do
      if [ -d "$left" ] && ! lock_alive "\${left##*.}"; then rm -rf "$left" 2>/dev/null || true; fi
    done
    new="$data/joining.$$"
    trap 'tell_end $?; rm -rf "$tmp" "$data/joining.$$" \${part:+"$part"}' EXIT
    rm -rf "$new"
    cp -R "$tmp/stillfail" "$new"
  fi
  # (a code that is over, 3, is said on: a container's entrypoint does not try it again)
  join_station "$new/bin/stillfail" || exit $?
  [ "$new" = "$tmp/stillfail" ] || rm -rf "$new"
fi

# One install at a time: two at once (the station updating itself as CI's \`stillfail update\` ran, both to a release
# that could not start, 2026-11-04) each put aside the app the other had just put in, and the one whose handover failed
# put back the release that could not start. Never steal the lock while its holder PID is still alive (a legitimate
# drain can take up to 630 s); only reclaim dead holders or an abandoned lock directory with no pid after 30 s.
# Whoever holds it is at work, never waiting for a person (joined above). A wait is said at once, and a directory that
# cannot be made at all (a full disk, another user's) is an error, not a wait: nobody would ever let go of it.
lock_dir="$cur/run/install.lock"
mkdir -p "$cur/run"
lock_boot_id() {
  if [ -r /proc/sys/kernel/random/boot_id ]; then
    tr -d ' \\r\\n' < /proc/sys/kernel/random/boot_id 2>/dev/null || true
  elif [ "$os" = Darwin ]; then
    sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*sec = \\([0-9]*\\).*/\\1/p' || true
  fi
}
lock_proc_sig() {
  ps -o lstart=,command= -p "$1" 2>/dev/null | tr '\\n' ' ' | sed 's/^ *//;s/ *$//' || true
}
lock_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true
}
cur_boot=$(lock_boot_id)
lock_failed() {
  fail_why=unwritable
  echo "${say("cloud.install.lockFailed", { product: "\${product}", dir: "\${cur}/run", why: "\${lock_why}" })}" >&2
}
# (a lock nobody holds, taken away; tried again where another installer is at the same)
reclaim_lock() {
  lock_why=$(rm -rf "$lock_dir" 2>&1) && return 0
  no_rm=$((no_rm + 1))
  [ "$no_rm" -lt 3 ] || { lock_failed; return 1; }
}
acquire_install_lock() {
  waited=0
  no_rm=0
  told_wait=""
  no_lock=0
  until lock_why=$(mkdir "$lock_dir" 2>&1); do
    # Not there though it could not be made: let go of just now, or not to be made at all, which three in a row are.
    if [ ! -e "$lock_dir" ] && [ ! -L "$lock_dir" ]; then
      no_lock=$((no_lock + 1))
      [ "$no_lock" -lt 3 ] || { lock_failed; return 1; }
      continue
    fi
    no_lock=0
    holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if [ -n "$holder" ]; then
      stale=""
      if ! lock_alive "$holder"; then
        stale=1
      elif [ -f "$lock_dir/meta" ]; then
        h_boot=$(sed -n '1p' "$lock_dir/meta" 2>/dev/null || true)
        h_sig=$(sed -n '2p' "$lock_dir/meta" 2>/dev/null || true)
        if [ -n "$h_boot" ] && [ -n "$cur_boot" ] && [ "$h_boot" != "$cur_boot" ]; then
          stale=1
        elif [ -n "$h_sig" ]; then
          cur_sig=$(lock_proc_sig "$holder")
          if [ -n "$cur_sig" ] && [ "$cur_sig" != "$h_sig" ]; then
            stale=1
          fi
        fi
      fi
      if [ -n "$stale" ]; then
        next_h=$(cat "$lock_dir/next_pid" 2>/dev/null || true)
        cur_h=$(cat "$lock_dir/pid" 2>/dev/null || true)
        if [ -n "$next_h" ] && [ "$next_h" != "$holder" ] && { [ -z "\${h_boot:-}" ] || [ -z "$cur_boot" ] || [ "$h_boot" = "$cur_boot" ]; } && lock_alive "$next_h"; then
          stale=""
        elif [ -n "$cur_h" ] && [ "$cur_h" != "$holder" ]; then
          stale=""
        fi
      fi
      if [ -n "$stale" ]; then
        reclaim_lock || return 1
        continue
      fi
      if [ -z "$told_wait" ]; then
        told_wait=yes
        tell_app waiting
        echo "${say("cloud.install.waiting", { pid: "\${holder}" })}" >&2
      fi
      if [ "$waited" -ge 900 ]; then
        fail_why=busy
        echo "${say("cloud.install.busy", { product: "\${product}", pid: "\${holder}" })}" >&2
        return 1
      fi
    else
      lmt=$(lock_mtime "$lock_dir")
      now_s=$(date +%s 2>/dev/null || true)
      if [ -n "$lmt" ] && [ -n "$now_s" ] && [ $((now_s - lmt)) -ge 30 ]; then
        reclaim_lock || return 1
        continue
      fi
      if [ "$waited" -ge 900 ]; then
        fail_why=busy
        echo "${say("cloud.install.busyHere", { product: "\${product}" })}" >&2
        return 1
      fi
    fi
    sleep 1
    waited=$((waited + 1))
  done
  lock_self="$1"
  printf '%s\\n%s\\n' "$cur_boot" "$(lock_proc_sig "$lock_self")" > "$lock_dir/meta.tmp" && mv "$lock_dir/meta.tmp" "$lock_dir/meta"
  printf '%s\\n' "$lock_self" > "$lock_dir/pid.tmp" && mv "$lock_dir/pid.tmp" "$lock_dir/pid"
}
acquire_install_lock "$$" || exit 1
trap 'tell_end $?; rm -rf "$tmp" \${part:+"$part"}; [ "$(cat "$lock_dir/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$app.new" "$lock_dir"' EXIT
[ -z "$told_wait" ] || tell_app installing
stand_down
if [ -n "$node_dir" ]; then
  put_node
  # (those of installers that were cut off)
  for left in "$cur/node"/.part-*; do
    if [ -d "$left" ] && ! lock_alive "\${left##*.}"; then rm -rf "$left" 2>/dev/null || true; fi
  done
fi

# Verify a PID actually belongs to this station's data/app directory (using kernel NUL-delimited argv on Linux
# or exact boundary matching on macOS) before sending any lifecycle signal (USR1, USR2, TERM, KILL).
is_our_station_pid() {
  sp_id="$1"
  [ -n "$sp_id" ] && kill -0 "$sp_id" 2>/dev/null || return 1
  real_data=$(cd "$data" 2>/dev/null && pwd -P || printf '%s' "$data")
  real_app=$(cd "$app" 2>/dev/null && pwd -P || printf '%s' "$real_data/app")
  if [ -r "/proc/$sp_id/cmdline" ]; then
    # Linux: /proc/<pid>/cmdline is NUL-delimited exact argv[], preserving spaces in STILLFAIL_DATA / app paths.
    tr '\\0' '\\n' < "/proc/$sp_id/cmdline" 2>/dev/null | awk -v app="$app" -v rapp="$real_app" -v data="$data" -v cur="$cur" -v rdata="$real_data" '
      function is_data(v) { return (v == data || v == cur || v == rdata) }
      function is_app(v) { return (v == app || v == data "/app" || v == rapp || v == rdata "/app") }
      { args[++n] = $0 }
      END {
        if (n < 1) exit 1
        has_our = 0
        for (i = 1; i <= n; i++) {
          if (args[i] == "--data" && i < n) {
            if (!is_data(args[i+1])) exit 1
            has_our = 1
          } else if (args[i] == "--app" && i < n) {
            if (!is_app(args[i+1])) exit 1
            has_our = 1
          } else if (index(args[i], "--data=") == 1) {
            if (!is_data(substr(args[i], 8))) exit 1
            has_our = 1
          } else if (index(args[i], "--app=") == 1) {
            if (!is_app(substr(args[i], 7))) exit 1
            has_our = 1
          }
        }
        exe = args[1]
        base = exe; sub(/^.*\\//, "", base)
        if ((base == "sh" || base == "dash" || base == "bash") && n >= 2) {
          exe = args[2]
        }
        if (exe == app "/bin/stillfail" || exe == data "/app/bin/stillfail" || exe == rapp "/bin/stillfail" || exe == rdata "/app/bin/stillfail" || exe == app "/mesh/target/release/stillfail-station" || exe == data "/app/mesh/target/release/stillfail-station" || exe == rapp "/mesh/target/release/stillfail-station" || exe == rdata "/app/mesh/target/release/stillfail-station") exit 0
        ebase = exe; sub(/^.*\\//, "", ebase)
        if (ebase == "stillfail-station" && has_our == 1) exit 0
        exit 1
      }
    '
    return $?
  fi
  cmd_s=$(ps -ww -p "$sp_id" -o command= 2>/dev/null || true)
  [ -n "$cmd_s" ] || return 1
  printf '%s\\n' "$cmd_s" | awk -v app="$app" -v rapp="$real_app" -v data="$data" -v cur="$cur" -v rdata="$real_data" '
    function starts_exact(s, pfx) {
      if (index(s, pfx) != 1) return 0
      rest = substr(s, length(pfx) + 1)
      return (rest == "" || substr(rest, 1, 1) == " ")
    }
    function has_flag_val(s, flag, val) {
      pat = " " flag " " val
      pos = index(s, pat)
      if (pos > 0) {
        after = substr(s, pos + length(pat))
        if (after == "" || substr(after, 1, 2) == " -") return 1
      }
      pat2 = " " flag "=" val
      pos2 = index(s, pat2)
      if (pos2 > 0) {
        after2 = substr(s, pos2 + length(pat2))
        if (after2 == "" || substr(after2, 1, 2) == " -") return 1
      }
      return 0
    }
    function matches_data_flag(s) {
      return (has_flag_val(s, "--data", data) || has_flag_val(s, "--data", cur) || has_flag_val(s, "--data", rdata))
    }
    function matches_app_flag(s) {
      return (has_flag_val(s, "--app", app) || has_flag_val(s, "--app", data "/app") || has_flag_val(s, "--app", rapp) || has_flag_val(s, "--app", rdata "/app"))
    }
    {
      s = $0
      if (index(s, " --data ") > 0 || index(s, " --data=") > 0) {
        if (!matches_data_flag(s)) exit 1
      }
      if (index(s, " --app ") > 0 || index(s, " --app=") > 0) {
        if (!matches_app_flag(s)) exit 1
      }
      t = s
      if (sub(/^(\\/bin\\/|\\/usr\\/bin\\/)?(sh|dash|bash) /, "", t) == 0) t = s
      if (starts_exact(t, app "/bin/stillfail") || starts_exact(t, data "/app/bin/stillfail") || starts_exact(t, rapp "/bin/stillfail") || starts_exact(t, rdata "/app/bin/stillfail") || starts_exact(t, app "/mesh/target/release/stillfail-station") || starts_exact(t, data "/app/mesh/target/release/stillfail-station") || starts_exact(t, rapp "/mesh/target/release/stillfail-station") || starts_exact(t, rdata "/app/mesh/target/release/stillfail-station")) exit 0
      has_our = (matches_data_flag(s) || matches_app_flag(s))
      if (has_our && (t ~ /(^|\\/)stillfail-station($| )/)) exit 0
      exit 1
    }
  '
}

# Read running station state AFTER acquiring install.lock so a queued installer never acts on a stale pre-lock PID.
# A positive integer startedAt means a child station is serving (0 is the launcher's idle self-heal receipt).
started_ready() { case "$1" in *[!0-9]*|"") return 1 ;; *[1-9]*) return 0 ;; *) return 1 ;; esac; }
pid=""
anew=""
if [ -f "$station_json" ]; then
  pid=$(said pid)
  # Still this station (a pid is reused once its process is gone): signals go to nothing else.
  if [ -n "$pid" ] && ! is_our_station_pid "$pid"; then
    pid=""
  fi
  # The one that ran before this machine enrolled anew: stopped and started, never handed over nor left as it is.
  # (Another one meanwhile, an install that went first: it started with the workspace.)
  if [ -n "$pid" ] && [ "$joined_over" = "$pid:$(said startedAt)" ]; then anew=yes; fi
fi
# The service's definition, less its PATH and the name it is shown by: what makes a service "changed".
without_path() { sed -e 's#<key>PATH</key><string>[^<]*</string>##' -e '/^Environment=PATH=/d' -e '/^Description=/d' "$1"; }
same_definition() { [ -f "$1" ] && [ "$(without_path "$1")" = "$(without_path "$service_file")" ]; }
# (one that differs in the name it starts by alone is not changed: name_station)
# (another product's service beside it for the same data is a change too: taken away by a restart)
same_service() { [ -z "$dup_products" ] && { [ -z "$service_file" ] || { [ -f "$service_file" ] && { same_definition "$tmp/service" || { [ -n "$launch_name" ] && same_definition "$tmp/service.unnamed"; }; }; }; }; }
# Whether this runs inside the station: the station among the processes it comes from (an agent's turn, a job).
inside_station() {
  p=$$
  while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    [ "$p" = "$pid" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}

# Resolves a systemd unit file's effective data directory following stillfail-rescue semantics (main.rs parse_cli +
# default_data_dir): tokenizes ExecStart and Environment with systemd quoting/escaping, then takes the last --data
# flag in ExecStart, else the last non-empty STILLFAIL_DATA in Environment. Bare ExecStart= or Environment= resets
# prior directives. A line ending in an odd number of backslashes continues on the next non-comment line, as in systemd.
# Returns 0 if it matches $2, 1 if it targets another dir, 2 if the unit sets neither --data nor STILLFAIL_DATA, and 3
# if the unit file cannot be read or holds an unclosed quote or an escape other than an escaped backslash or quote.
unit_targets_data() {
  ut_file="$1"
  ut_data="$2"
  [ -r "$ut_file" ] || return 3
  while [ "$ut_data" != "/" ] && [ "\${ut_data%/}" != "$ut_data" ]; do ut_data="\${ut_data%/}"; done
  ut_out=$(UT_DATA="$ut_data" awk '
    function norm_path(p) {
      sub(/\\r$/, "", p)
      while (p != "/" && length(p) > 1 && substr(p, length(p), 1) == "/") {
        p = substr(p, 1, length(p) - 1)
      }
      return p
    }
    function split_systemd_tokens(s, toks,    k, len, i, ch, nx, q, cur, in_tok, n) {
      for (k in toks) delete toks[k]
      len = length(s)
      n = 0
      i = 1
      while (i <= len) {
        while (i <= len) {
          ch = substr(s, i, 1)
          if (ch != " " && ch != "\\t") break
          i++
        }
        if (i > len) break
        cur = ""
        in_tok = 1
        q = ""
        while (i <= len && in_tok) {
          ch = substr(s, i, 1)
          if (ch == "\\\\") {
            nx = substr(s, i + 1, 1)
            if (nx != "\\\\" && nx != "\\"" && nx != "\\047") parse_err = 1
            cur = cur nx
            i += 2
            continue
          }
          if (q != "") {
            if (ch == q) q = ""
            else cur = cur ch
          } else if (ch == "\\"" || ch == "\\047") {
            q = ch
          } else if (ch == " " || ch == "\\t") {
            in_tok = 0
          } else {
            cur = cur ch
          }
          i++
        }
        if (q != "") parse_err = 1
        n++
        toks[n] = cur
      }
      return n
    }
    function read_directive(line,    rhs, n, i) {
      if (line ~ /^Environment[ \\t]*=/) {
        rhs = line
        sub(/^Environment[ \\t]*=[ \\t]*/, "", rhs)
        if (rhs == "") env_val = ""
        n = split_systemd_tokens(rhs, toks)
        for (i = 1; i <= n; i++) {
          if (substr(toks[i], 1, 15) == "STILLFAIL_DATA=") env_val = substr(toks[i], 16)
        }
      } else if (line ~ /^ExecStart[ \\t]*=/) {
        rhs = line
        sub(/^ExecStart[ \\t]*=[ \\t]*/, "", rhs)
        if (rhs == "") { exec_set = 0; exec_val = "" }
        n = split_systemd_tokens(rhs, toks)
        for (i = 1; i <= n; i++) {
          if (toks[i] == "--data" && i < n) {
            i++
            exec_set = 1
            exec_val = toks[i]
          } else if (substr(toks[i], 1, 7) == "--data=") {
            exec_set = 1
            exec_val = substr(toks[i], 8)
          }
        }
      }
    }
    BEGIN { d = norm_path(ENVIRON["UT_DATA"]); env_val = ""; exec_set = 0; exec_val = ""; held = ""; parse_err = 0 }
    {
      line = $0
      sub(/\\r$/, "", line)
      sub(/^[ \\t]+/, "", line)
    }
    line ~ /^[#;]/ { next }
    {
      line = held line
      held = ""
      if (match(line, /\\\\+$/) && RLENGTH % 2 == 1) held = substr(line, 1, length(line) - 1) " "
      else read_directive(line)
    }
    END {
      if (held != "") read_directive(held)
      if (parse_err) print "error"
      else if (exec_set) print (norm_path(exec_val) == d ? "match" : "other")
      else if (env_val != "") print (norm_path(env_val) == d ? "match" : "other")
      else print "none"
    }
  ' "$ut_file" 2>/dev/null) || return 3
  case "$ut_out" in
    match) return 0 ;;
    other) return 1 ;;
    none) return 2 ;;
    *) return 3 ;;
  esac
}

# Lists every product rescue unit name, with $rescue_unit first and no duplicates.
rescue_unit_names() {
  printf '%s' "$rescue_unit"
  for sr_pr in __ALL_PRODUCTS__; do
    sr_x="\${sr_pr%%:*}-rescue.service"
    [ "$sr_x" = "$rescue_unit" ] || printf ' %s' "$sr_x"
  done
}

# Whether a system-level systemd rescue unit (/etc/systemd/system > /run/systemd/system > /usr/lib/systemd/system,
# honoring /dev/null masks) already manages $data on a host actually booted under systemd (/run/systemd/system present).
system_rescue_unit() {
  [ -z "\${STILLFAIL_CONTAINER:-}" ] && [ "$os" != Darwin ] && [ -d /run/systemd/system ] || return 1
  sr_real=""
  [ -d "$data" ] && sr_real=$(cd "$data" && pwd -P 2>/dev/null || true)
  for sr_unit in $(rescue_unit_names); do
    sr_file=""
    if [ -e "/etc/systemd/system/$sr_unit" ] || [ -L "/etc/systemd/system/$sr_unit" ]; then
      [ -f "/etc/systemd/system/$sr_unit" ] && [ -s "/etc/systemd/system/$sr_unit" ] && sr_file="/etc/systemd/system/$sr_unit"
    elif [ -e "/run/systemd/system/$sr_unit" ] || [ -L "/run/systemd/system/$sr_unit" ]; then
      [ -f "/run/systemd/system/$sr_unit" ] && [ -s "/run/systemd/system/$sr_unit" ] && sr_file="/run/systemd/system/$sr_unit"
    elif [ -e "/usr/lib/systemd/system/$sr_unit" ] || [ -L "/usr/lib/systemd/system/$sr_unit" ]; then
      [ -f "/usr/lib/systemd/system/$sr_unit" ] && [ -s "/usr/lib/systemd/system/$sr_unit" ] && sr_file="/usr/lib/systemd/system/$sr_unit"
    fi
    [ -n "$sr_file" ] || continue
    if unit_targets_data "$sr_file" "$data" || { [ -n "$sr_real" ] && [ "$sr_real" != "$data" ] && unit_targets_data "$sr_file" "$sr_real"; }; then
      return 0
    fi
  done
  return 1
}

# Cleans stale user systemd rescue units across all product names that target $data, preserving /dev/null masks,
# unrelated units targeting other directories, and unit files whose disable --now failed (so the next run retries).
cleanup_user_rescue_units() {
  sr_user_sd="unset"
  sr_reload=""
  sr_real=""
  [ -d "$data" ] && sr_real=$(cd "$data" && pwd -P 2>/dev/null || true)
  sr_d_norm="$data"
  while [ "$sr_d_norm" != "/" ] && [ "\${sr_d_norm%/}" != "$sr_d_norm" ]; do sr_d_norm="\${sr_d_norm%/}"; done
  sr_default_data="$HOME/.stillfail"
  sr_default_real=""
  [ -d "$sr_default_data" ] && sr_default_real=$(cd "$sr_default_data" && pwd -P 2>/dev/null || true)
  for sr_u in $(rescue_unit_names); do
    sr_uf="$unit_dir/$sr_u"
    sr_wl="$unit_dir/default.target.wants/$sr_u"
    [ -e "$sr_uf" ] || [ -L "$sr_uf" ] || [ -e "$sr_wl" ] || [ -L "$sr_wl" ] || continue
    if [ -L "$sr_uf" ] && [ "$(readlink "$sr_uf" 2>/dev/null || true)" = "/dev/null" ]; then
      if [ -e "$sr_wl" ] || [ -L "$sr_wl" ]; then
        rm -f "$sr_wl" 2>/dev/null || true
        sr_reload=yes
      fi
      continue
    fi
    if [ -f "$sr_uf" ]; then
      sr_rc=0
      unit_targets_data "$sr_uf" "$data" || sr_rc=$?
      if [ "$sr_rc" -eq 1 ] && [ -n "$sr_real" ] && [ "$sr_real" != "$data" ]; then
        sr_rc=0
        unit_targets_data "$sr_uf" "$sr_real" || sr_rc=$?
      fi
      if [ "$sr_rc" -eq 3 ]; then
        echo "warning: cannot read or parse user rescue unit $sr_u; keeping $sr_uf" >&2
        continue
      fi
      sr_match=""
      if [ "$sr_rc" -eq 0 ]; then
        sr_match=yes
      elif [ "$sr_rc" -eq 2 ] && [ "$sr_u" = "$rescue_unit" ]; then
        if [ "$sr_d_norm" = "$sr_default_data" ] || { [ -n "$sr_real" ] && [ -n "$sr_default_real" ] && [ "$sr_real" = "$sr_default_real" ]; }; then
          sr_match=yes
        fi
      fi
      [ -n "$sr_match" ] || continue
      if [ "$sr_user_sd" = unset ]; then
        if user_systemd; then sr_user_sd=yes; else sr_user_sd=""; fi
      fi
      if [ -n "$sr_user_sd" ]; then
        if systemctl --user disable --now "$sr_u" 2>/dev/null; then
          rm -f "$sr_uf" "$sr_wl" 2>/dev/null || true
          sr_reload=yes
        else
          rm -f "$sr_wl" 2>/dev/null || true
          echo "warning: failed to disable user rescue unit $sr_u; keeping $sr_uf for retry" >&2
        fi
      else
        # Only a user manager known to be stopped cannot be running the unit: a failed query says nothing.
        sr_um_state=$(systemctl show -p ActiveState --value "user@$(id -u).service" 2>/dev/null) || sr_um_state=""
        if [ "$sr_um_state" = inactive ]; then
          rm -f "$sr_uf" "$sr_wl" 2>/dev/null || true
        else
          rm -f "$sr_wl" 2>/dev/null || true
          echo "warning: user systemd bus unreachable while user@$(id -u).service is \${sr_um_state:-in an unknown state}; keeping $sr_uf for retry" >&2
        fi
      fi
    elif [ ! -e "$sr_uf" ] && [ ! -L "$sr_uf" ] && [ -L "$sr_wl" ] && [ ! -e "$sr_wl" ]; then
      rm -f "$sr_wl" 2>/dev/null || true
      sr_reload=yes
    fi
  done
  if [ -n "$sr_reload" ]; then
    if [ "$sr_user_sd" = unset ]; then
      if user_systemd; then sr_user_sd=yes; else sr_user_sd=""; fi
    fi
    [ -z "$sr_user_sd" ] || systemctl --user daemon-reload 2>/dev/null || true
  fi
}

# Independent out-of-band rescue daemon (station/native/rescue): installed outside $app under $data/rescue/bin/current/.
# Seeds the initial binary ONLY when missing (passing --self-check) and idempotently registers its separate OS service.
# When a system-level rescue unit already manages $data, keeps binary seeding but cleans stale user units targeting
# $data instead of starting a competing user-level daemon.
# Routine daily station updates NEVER overwrite an existing $rescue_bin or restart an already-running rescue service.
ensure_rescue() {
  [ -z "\${STILLFAIL_NO_RESCUE:-}" ] || return 0
  r_src=""
  if [ -x "$tmp/stillfail/rescue/stillfail-rescue" ]; then
    r_src="$tmp/stillfail/rescue/stillfail-rescue"
  elif [ -x "$app/rescue/stillfail-rescue" ]; then
    r_src="$app/rescue/stillfail-rescue"
  fi
  if [ ! -x "$rescue_bin" ] && [ -n "$r_src" ]; then
    if "$r_src" --self-check >/dev/null 2>&1; then
      mkdir -p "$rescue_dir/bin/current"
      chmod 700 "$rescue_dir" 2>/dev/null || true
      cp "$r_src" "$rescue_bin.part" && chmod 755 "$rescue_bin.part" && mv "$rescue_bin.part" "$rescue_bin"
      if [ -f "$tmp/stillfail/BUILD" ]; then
        printf '0.1.%s\n' "$(cat "$tmp/stillfail/BUILD")" > "$rescue_dir/VERSION"
      elif [ -f "$app/BUILD" ]; then
        printf '0.1.%s\n' "$(cat "$app/BUILD")" > "$rescue_dir/VERSION"
      fi
    fi
  fi
  [ -x "$rescue_bin" ] || return 0
  if use_launchd; then
    mkdir -p "$(dirname "$rescue_plist")"
    cat > "$tmp/rescue.plist" <<RPLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$rescue_label</string>
    <key>ProgramArguments</key><array><string>$(xml "$rescue_bin")</string><string>run</string><string>--data</string><string>$(xml "$data")</string></array>
    <key>EnvironmentVariables</key><dict><key>STILLFAIL_DATA</key><string>$(xml "$data")</string></dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>StandardOutPath</key><string>$(xml "$rescue_dir/rescue.log")</string>
    <key>StandardErrorPath</key><string>$(xml "$rescue_dir/rescue.log")</string>
</dict>
</plist>
RPLIST
    if [ ! -f "$rescue_plist" ] || ! cmp -s "$tmp/rescue.plist" "$rescue_plist"; then
      cp "$tmp/rescue.plist" "$rescue_plist"
      launchctl bootout "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$rescue_label" >/dev/null 2>&1 || break; sleep 1; done
      launchctl enable "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$rescue_plist" 2>/dev/null || true
    elif ! launchctl print "gui/$(id -u)/$rescue_label" >/dev/null 2>&1; then
      launchctl enable "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$rescue_plist" 2>/dev/null || true
    fi
  elif system_rescue_unit; then
    cleanup_user_rescue_units
  elif user_systemd; then
    mkdir -p "$unit_dir"
    cat > "$tmp/rescue.service" <<RUNIT
[Unit]
Description=$product_name rescue daemon
After=network-online.target

[Service]
ExecStart="$rescue_bin" run --data "$data"
Environment="STILLFAIL_DATA=$data"
Environment="MALLOC_ARENA_MAX=2"
Restart=always
RestartPreventExitStatus=0
RestartSec=3
KillMode=process
OOMScoreAdjust=-500
StandardOutput=append:$rescue_dir/rescue.log
StandardError=append:$rescue_dir/rescue.log

[Install]
WantedBy=default.target
RUNIT
    if [ -f "$unit_dir/$rescue_unit" ] && ! cmp -s "$tmp/rescue.service" "$unit_dir/$rescue_unit" && [ "$(without_path "$tmp/rescue.service")" = "$(without_path "$unit_dir/$rescue_unit")" ]; then
      # (only the name people read in systemctl is another: put right without a restart)
      cp "$tmp/rescue.service" "$unit_dir/$rescue_unit"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
    if [ ! -f "$unit_dir/$rescue_unit" ] || ! cmp -s "$tmp/rescue.service" "$unit_dir/$rescue_unit"; then
      cp "$tmp/rescue.service" "$unit_dir/$rescue_unit"
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user enable "$rescue_unit" >/dev/null 2>&1 || true
      systemctl --user restart "$rescue_unit" 2>/dev/null || true
    else
      systemctl --user is-active --quiet "$rescue_unit" 2>/dev/null || systemctl --user start "$rescue_unit" 2>/dev/null || true
    fi
  elif [ -n "\${STILLFAIL_CONTAINER:-}" ]; then
    :
  else
    r_alive=""
    if command -v flock >/dev/null 2>&1 && [ -f "$rescue_dir/rescue.lock" ]; then
      flock -n "$rescue_dir/rescue.lock" true 2>/dev/null || r_alive=yes
    elif [ -f "$rescue_dir/rescue.pid" ]; then
      r_pid=$(cat "$rescue_dir/rescue.pid" 2>/dev/null || true)
      case "$(ps -p "\${r_pid:-0}" -o command= 2>/dev/null)" in
        *stillfail-rescue*) r_alive=yes ;;
      esac
    fi
    if [ -z "$r_alive" ]; then
      nohup env MALLOC_ARENA_MAX=2 STILLFAIL_DATA="$data" "$rescue_bin" run --data "$data" >> "$rescue_dir/rescue.log" 2>&1 &
      echo $! > "$rescue_dir/rescue.pid"
    fi
  fi
}

write_service_template_rev() {
  mkdir -p "$data/run" || return 0
  printf '${SERVICE_TEMPLATE_REV}\\n' > "$data/run/service-template-rev.tmp" && mv -f "$data/run/service-template-rev.tmp" "$data/run/service-template-rev" || rm -f "$data/run/service-template-rev.tmp"
}

# Another installer put its release in while this one's person was asked: that one stays where it runs, joined by this one
# too. By what happened, never by which is the newer (as stand_down): what this one downloaded may be hours old.
other_in=""
[ -z "$joined_at" ] || [ "$(app_now)" = "$joined_at" ] || other_in=yes
# Already on this release, and running as its service would: nothing to do (unless locally replaced).
if [ -n "$pid" ] && [ -z "$anew" ] && started_ready "$(said startedAt)" && [ ! -f "$app/OVERRIDE" ] && [ -f "$app/VERSION" ] && { [ -n "$other_in" ] || { cmp -s "$tmp/stillfail/VERSION" "$app/VERSION" && same_service; }; } && [ -z "$force_restart" ]; then
  name_station
  ensure_rescue
  write_service_template_rev
  [ -n "$other_in" ] || cp "$tmp/stillfail/CHANNEL" "$app/CHANNEL" 2>/dev/null || true
  echo "${say("cloud.install.upToDate", { version: '$(cut -c1-7 "$app/VERSION")' })}"
  exit 0
fi

# Back up the existing service definition BEFORE any \`swap_app\` (including a handoff attempt that may later
# fall back to non-handoff restart), so an unreadable plist/unit fails closed while the previous station is untouched.
had_prev_service=""
had_prev_nohup=""
if use_launchd && [ -f "$plist" ]; then
  if ! cp "$plist" "$tmp/service.old"; then
    echo "${say("cloud.install.backupFailed", { product: "\${product}", file: "\${plist}" })}" >&2
    exit 1
  fi
  had_prev_service=yes
elif user_systemd && [ -f "$unit_dir/$unit" ]; then
  if ! cp "$unit_dir/$unit" "$tmp/service.old"; then
    echo "${say("cloud.install.backupFailed", { product: "\${product}", file: "\${unit_dir}/\${unit}" })}" >&2
    exit 1
  fi
  had_prev_service=yes
elif [ -z "\${STILLFAIL_CONTAINER:-}" ] && { [ -f "$cur/stillfail.pid" ] || [ -n "$pid" ]; }; then
  had_prev_nohup=yes
fi

swapped=""
# Atomically exchange two directories on the same filesystem so $app is never absent between renames
# (macOS renamex_np RENAME_SWAP=0x2, Linux renameat2 AT_FDCWD=-100 RENAME_EXCHANGE=0x2, or GNU mv --exchange).
exchange_dirs() {
  if command -v python3 >/dev/null 2>&1 && python3 -c '
import ctypes, os, sys
try:
    libc = ctypes.CDLL(None)
    a, b = os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2])
    if sys.platform == "darwin":
        fn = libc.renamex_np
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(a, b, 2)
    elif sys.platform.startswith("linux"):
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(-100, a, -100, b, 2)
    else:
        rc = -1
    sys.exit(0 if rc == 0 else 1)
except Exception:
    sys.exit(1)
' "$1" "$2" 2>/dev/null; then
    return 0
  fi
  mv --exchange "$1" "$2" 2>/dev/null
}

swap_app() {
  mkdir -p "$data"
  rm -rf "$app.old" "$app.new"
  # Stage on $data's filesystem before moving $app aside: when $tmp is on another mount (e.g.
  # tmpfs /tmp vs btrfs /data), mv falls back to a multi-second recursive copy; staging into
  # $app.new first keeps $app live until the same-filesystem swap completes.
  if ! mv "$tmp/stillfail" "$app.new"; then
    rm -rf "$app.new"
    return 1
  fi
  if [ -d "$app" ]; then
    if exchange_dirs "$app.new" "$app"; then
      if ! mv "$app.new" "$app.old"; then
        if exchange_dirs "$app.new" "$app"; then
          rm -rf "$app.new"
        fi
        return 1
      fi
      swapped=yes
      return 0
    fi
    if ! mv "$app" "$app.old"; then
      rm -rf "$app.new"
      return 1
    fi
  fi
  if ! mv "$app.new" "$app"; then
    [ -d "$app.old" ] && [ ! -e "$app" ] && mv "$app.old" "$app"
    rm -rf "$app.new"
    return 1
  fi
  swapped=yes
}

# Handed over without stopping: the new release goes where the old one was, and the running station execs it. Only a
# launcher that becomes the release's own as it hands over (\`renew\`, pion/launcher/launcher/src/renew.pion) is handed
# over to: one from before would run on, never changed, until the machine's next start; it is restarted once instead.
handed=""
if [ -n "$pid" ] && [ -z "$anew" ] && [ -n "$(said handoff)" ] && [ -n "$(said renew)" ] && same_service && [ -z "$force_restart" ]; then
  started=$(said startedAt)
  swap_app
  rm -f "$data/run/handoff-failed"
  step handoff
  echo "${say("cloud.install.handoff.start")}"
  is_our_station_pid "$pid" && kill -USR2 "$pid" || true
  # The new one's 60 s to be ready and 90 s to take over (launcher/src/lifecycle.rs Times), and some.
  # Poll at 200 ms against wall-clock seconds and tick budget so handover finishes promptly without stretching,
  # octal-parsing leading zeros, or hanging if the wall clock jumps backward.
  handoff_wait="\${STILLFAIL_HANDOFF_WAIT:-180}"
  case "$handoff_wait" in ''|*[!0-9]*) handoff_wait=180 ;; esac
  while :; do
    case "$handoff_wait" in
      0?*) handoff_wait="\${handoff_wait#0}" ;;
      *) break ;;
    esac
  done
  handoff_now=$(date +%s 2>/dev/null || true)
  case "$handoff_now" in ''|*[!0-9]*) handoff_now="" ;; esac
  handoff_end=""
  [ -z "$handoff_now" ] || handoff_end=$((handoff_now + handoff_wait))
  handoff_ticks=0
  handoff_max_ticks=$((handoff_wait * 5))
  while [ "$handoff_wait" -gt 0 ]; do
    if sleep 0.2 2>/dev/null; then
      handoff_ticks=$((handoff_ticks + 1))
    else
      sleep 1
      handoff_ticks=$((handoff_ticks + 5))
    fi
    cur_started=$(said startedAt)
    cur_pid=$(said pid)
    if started_ready "$cur_started" && [ "$cur_started" != "$started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
      [ "$cur_pid" = "$pid" ] && handed=yes
      break
    fi
    [ -f "$data/run/handoff-failed" ] && break
    if [ -n "$handoff_end" ]; then
      handoff_now=$(date +%s 2>/dev/null || true)
      case "$handoff_now" in ''|*[!0-9]*) handoff_now="" ;; esac
      [ -z "$handoff_now" ] || [ "$handoff_now" -lt "$handoff_end" ] || break
    fi
    [ "$handoff_ticks" -lt "$handoff_max_ticks" ] || break
  done
  cur_started=$(said startedAt)
  cur_pid=$(said pid)
  if [ -n "$handed" ]; then
    rm -rf "$app.old" "$data/app.before-replace"
    prune_node
  elif [ -f "$data/run/handoff-failed" ] && kill -0 "$pid" 2>/dev/null && [ "$cur_started" = "$started" ]; then
    # The new release did not come up or take over, and the station is the launcher it was: the release before goes
    # back, for the Node serving on it (one that did not get ready) or the one the launcher starts after a while (one
    # that did not take over, its old one gone; Times::rollback).
    rm -rf "$app.failed"
    if [ -d "$app" ] && [ -d "$app.old" ] && exchange_dirs "$app.old" "$app"; then
      rm -rf "$app.old"
    else
      mv "$app" "$app.failed" && { mv "$app.old" "$app" || mv "$app.failed" "$app"; }
      rm -rf "$app.failed"
    fi
    echo "${say("cloud.install.handoff.keptOld", { why: '$(cat "$data/run/handoff-failed")' })}" >&2
    exit 1
  elif [ -f "$data/run/handoff-failed" ]; then
    echo "${say("cloud.install.handoff.failed", { why: '$(cat "$data/run/handoff-failed")' })}" >&2
  elif started_ready "$cur_started" && [ "$cur_started" != "$started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
    # It went down mid-way and its service started the new release with a verified live PID: done, the usual way.
    handed=restarted
    rm -rf "$app.old" "$data/app.before-replace"
  else
    echo "${say("cloud.install.handoff.noAnswer")}" >&2
  fi
fi

# Stopped and started again (when not handed over), and said how it went.
restart_and_finish() {
prev_started=$(said startedAt)
new_pid=""
service_written=""
stopped_prev=""
stop_pid() {
  sp="$1"
  sp_wait="\${2:-15}"
  [ -n "$sp" ] && kill -0 "$sp" 2>/dev/null || return 0
  is_our_station_pid "$sp" || return 0
  kill "$sp" 2>/dev/null || true
  for _ in $(seq 1 "$sp_wait"); do kill -0 "$sp" 2>/dev/null || return 0; sleep 1; done
  is_our_station_pid "$sp" || return 0
  kill -9 "$sp" 2>/dev/null || true
  for _ in 1 2 3; do kill -0 "$sp" 2>/dev/null || return 0; sleep 1; done
}
rollback_restart() {
  rb_why="$1"
  if [ -d "$app.old" ] || [ -n "$stopped_prev" ]; then
    if [ -d "$app.old" ]; then
      if use_launchd; then
        launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
        for _ in 1 2 3 4 5; do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 1; done
      elif user_systemd; then
        systemctl --user stop "$unit" 2>/dev/null || true
      fi
      [ -n "\${new_pid:-}" ] && stop_pid "$new_pid"
      rm -rf "$app.failed"
      rb_restored=""
      if [ -d "$app" ] && exchange_dirs "$app.old" "$app"; then
        rm -rf "$app.old"
        rb_restored=yes
      elif mv "$app" "$app.failed"; then
        if mv "$app.old" "$app"; then
          rm -rf "$app.failed"
          rb_restored=yes
        else
          mv "$app.failed" "$app" 2>/dev/null || true
        fi
      fi
      if [ -z "$rb_restored" ]; then
        echo "${say("cloud.install.rollback.kept", { product: "\${product}", why: "\${rb_why}", path: "\${app}.old" })}" >&2
        exit 1
      fi
      [ -e "$app/bin/stillfail" ] && ln -sf "$app/bin/stillfail" "$HOME/.local/bin/$product" 2>/dev/null || true
    fi
    rb_start_ok=yes
    if use_launchd; then
      if [ -n "$had_prev_service" ] && [ -f "$tmp/service.old" ]; then
        put_plist "$tmp/service.old" "$plist" || rb_start_ok=""
        launchctl enable "gui/$(id -u)/$label" 2>/dev/null || true
        rb_boot=""
        for _ in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && { rb_boot=yes; break; }; sleep 1; done
        [ -n "$rb_boot" ] || rb_start_ok=""
      else
        [ -n "$service_written" ] && rm -f "$plist" 2>/dev/null || true
        if [ -n "$had_prev_nohup" ]; then
          if [ -x "$app/bin/stillfail" ]; then
            nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
            rb_pid=$!
            echo "$rb_pid" > "$data/stillfail.pid"
            sleep 0.2 2>/dev/null || sleep 1
            kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
          else
            rb_start_ok=""
          fi
        fi
      fi
    elif user_systemd; then
      if [ -n "$had_prev_service" ] && [ -f "$tmp/service.old" ]; then
        cp "$tmp/service.old" "$unit_dir/$unit" || rb_start_ok=""
        systemctl --user daemon-reload 2>/dev/null || rb_start_ok=""
        systemctl --user restart "$unit" 2>/dev/null || rb_start_ok=""
      else
        if [ -n "$service_written" ]; then
          systemctl --user disable --now "$unit" 2>/dev/null || true
          rm -f "$unit_dir/$unit" 2>/dev/null || true
          systemctl --user daemon-reload 2>/dev/null || true
        fi
        if [ -n "$had_prev_nohup" ]; then
          if [ -x "$app/bin/stillfail" ]; then
            nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
            rb_pid=$!
            echo "$rb_pid" > "$data/stillfail.pid"
            sleep 0.2 2>/dev/null || sleep 1
            kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
          else
            rb_start_ok=""
          fi
        fi
      fi
    elif [ -z "\${STILLFAIL_CONTAINER:-}" ]; then
      if [ -x "$app/bin/stillfail" ]; then
        nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
        rb_pid=$!
        echo "$rb_pid" > "$data/stillfail.pid"
        sleep 0.2 2>/dev/null || sleep 1
        kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
      else
        rb_start_ok=""
      fi
    fi
    if [ -n "$rb_start_ok" ]; then
      echo "${say("cloud.install.restart.rolledBack", { why: "\${rb_why}" })}" >&2
    else
      echo "${say("cloud.install.rollback.restartFailed", { product: "\${product}", why: "\${rb_why}", path: "\${app}" })}" >&2
    fi
  else
    echo "${say("cloud.install.failed", { product: "\${product}", why: "\${rb_why}" })}" >&2
  fi
  exit 1
}

if [ -z "$handed" ] && [ -n "$pid" ] && [ -z "$anew" ] && [ -n "$(said drain)" ] && [ -z "\${STILLFAIL_NO_DRAIN:-}" ] && is_our_station_pid "$pid"; then
  # Restarted: once no turn runs, so none is cut off (at most 10 minutes; it takes no new ones meanwhile).
  rm -f "$cur/run/drained"
  step drain
  kill -USR1 "$pid" 2>/dev/null || true
  echo "${say("cloud.install.drain")}"
  for _ in $(seq 1 630); do
    { [ -f "$cur/run/drained" ] || ! kill -0 "$pid" 2>/dev/null; } && break
    sleep 1
  done
fi

if [ -z "$handed" ]; then
step restart
# One running at a time: the old one stops and releases run/station.lock before the new one takes its place.
if [ -n "$had_prev_service" ] || [ -n "$had_prev_nohup" ] || [ -n "$pid" ]; then
  stopped_prev=yes
fi
if use_launchd; then
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  # bootout returns before the service is gone; bootstrapping it again before then fails.
  for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 1; done
  if [ -f "$cur/stillfail.pid" ]; then
    stop_pid "$(cat "$cur/stillfail.pid" 2>/dev/null || true)"
    rm -f "$cur/stillfail.pid"
  fi
  if [ -n "$pid" ]; then
    if [ -n "\${STILLFAIL_CONTAINER:-}" ]; then stop_pid "$pid" 30; else stop_pid "$pid"; fi
  fi
else
  if user_systemd; then
    systemctl --user stop "$unit" 2>/dev/null || true
  fi
  if [ -f "$cur/stillfail.pid" ]; then
    stop_pid "$(cat "$cur/stillfail.pid" 2>/dev/null || true)"
    rm -f "$cur/stillfail.pid"
  fi
  if [ -n "$pid" ]; then
    if [ -n "\${STILLFAIL_CONTAINER:-}" ]; then stop_pid "$pid" 30; else stop_pid "$pid"; fi
  fi
fi
# Another product's service for this same data, and its command linked to this release: taken away for good.
for dp_pair in $dup_products; do
  dp=\${dp_pair%%:*} dr=\${dp_pair#*:}
  if use_launchd; then
    launchctl bootout "gui/$(id -u)/$dr.station" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$dr.station" >/dev/null 2>&1 || break; sleep 1; done
    launchctl enable "gui/$(id -u)/$dr.station" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/$dr.station.plist"
  else
    systemctl --user disable --now "$dp-station.service" 2>/dev/null || true
    rm -f "$unit_dir/$dp-station.service"
  fi
  if [ -L "$HOME/.local/bin/$dp" ]; then case "$(readlink "$HOME/.local/bin/$dp")" in "$data/app/"*) rm -f "$HOME/.local/bin/$dp" ;; esac; fi
done
if [ -z "$swapped" ]; then
  if [ -n "$force_restart" ] && [ -d "$app.old" ] && [ -f "$app/VERSION" ] && cmp -s "$tmp/stillfail/VERSION" "$app/VERSION"; then
    # Native station-apply already swapped the new release into $app and left the previous release in $app.old
    # before exiting 76; keep $app.old intact so rollback_restart restores the real previous release.
    swapped=yes
  else
    swap_app || rollback_restart "failed to stage new release"
  fi
fi
fi
mkdir -p "$HOME/.local/bin" || rollback_restart "failed to create bin directory"
ln -sf "$app/bin/stillfail" "$HOME/.local/bin/$product" || rollback_restart "failed to link command"
# Installed again after stillfail uninstall (or the app's 卸载本机 Station): no longer said so.
rm -f "$data/uninstalled"

# Wait for the new launcher+station to publish a fresh \`startedAt\` receipt (written only after Node/station takes over)
# with a live PID. Returns 0 on verified takeover, 1 on premature crash/timeout.
wait_station_ready() {
  ws_mode="$1"
  ws_wait="\${STILLFAIL_START_WAIT:-150}"
  [ "$ws_wait" = "0" ] && return 0
  for _ in $(seq 1 "$ws_wait"); do
    cur_started=$(said startedAt)
    cur_pid=$(said pid)
    if started_ready "$cur_started" && [ "$cur_started" != "$prev_started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
      return 0
    fi
    case "$ws_mode" in
      launchd)
        lp=$(launchctl print "gui/$(id -u)/$label" 2>/dev/null || true)
        case "$lp" in
          *"last exit code = (never exited)"*) ;;
          *"last exit code = 0"*) ;;
          *"last exit code = "*) return 1 ;;
        esac
        ;;
      systemd)
        unit_state=$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || true)
        if [ "$unit_state" = failed ] || [ "$unit_state" = inactive ]; then
          return 1
        fi
        ;;
      nohup)
        if [ -n "\${new_pid:-}" ] && ! kill -0 "$new_pid" 2>/dev/null; then
          return 1
        fi
        ;;
    esac
    sleep 1
  done
  return 1
}

if [ -n "$handed" ]; then
  name_station
  ensure_rescue
elif use_launchd; then
  mkdir -p "$(dirname "$plist")" || rollback_restart "failed to create LaunchAgents directory"
  if ! ready_launcher || ! put_plist "$tmp/service" "$plist"; then
    rollback_restart "failed to write LaunchAgent plist"
  fi
  service_written=yes
  started=""
  # (stopped from the app, the service is disabled: enabled, or bootstrap would load it and never start it)
  launchctl enable "gui/$(id -u)/$label" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && { started=yes; break; }
    sleep 2
  done
  if [ -z "$started" ]; then
    echo "${say("cloud.install.launchdFailed", { command: "launchctl bootstrap gui/$(id -u) ${plist}" })}" >&2
    rollback_restart "launchctl bootstrap"
  fi
  if [ -d "$app.old" ]; then
    if ! wait_station_ready launchd; then
      rollback_restart "launchd station did not become ready"
    fi
  fi
else
  if user_systemd; then
    mkdir -p "$unit_dir" || rollback_restart "failed to create systemd user directory"
    if ! cp "$tmp/service" "$unit_dir/$unit"; then
      rollback_restart "failed to write systemd unit"
    fi
    service_written=yes
    if ! { systemctl --user daemon-reload && systemctl --user enable "$unit" >/dev/null 2>&1 && systemctl --user restart "$unit"; }; then
      rollback_restart "systemctl restart"
    fi
    if [ -d "$app.old" ]; then
      if ! wait_station_ready systemd; then
        unit_state=$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || true)
        rollback_restart "systemd station did not become ready (\${unit_state:-unknown})"
      fi
    fi
    # Also with no one logged in (a server): the user's services start with the machine.
    loginctl enable-linger "$(id -un)" 2>/dev/null || lingering="no"
  elif [ -n "\${STILLFAIL_CONTAINER:-}" ]; then
    # (the container's entrypoint starts it once install.lock is released; container trial rollback is out of scope here)
    in_container="yes"
  else
    nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
    new_pid=$!
    echo "$new_pid" > "$data/stillfail.pid"
    if [ -d "$app.old" ]; then
      if ! wait_station_ready nohup; then
        rollback_restart "station failed to start"
      fi
    fi
    no_service="yes"
  fi
fi
if [ -z "$handed" ]; then
  rm -rf "$app.old" "$data/app.before-replace"
  prune_node
fi
[ -n "$handed" ] || ensure_rescue
write_service_template_rev

echo
if [ "$handed" = yes ]; then
  echo "${say("cloud.install.updated")}"
else
  echo "${say("cloud.install.installed")}"
fi
echo "  ${say("cloud.install.where.app", { app: "${app}" })}"
# Joining from a shell whose PATH lacks ~/.local/bin (a fresh Linux user, a macOS one before any tool put it there):
# the command just linked would be "not found". Said how to run it now and how to have it in new terminals.
if [ -n "$token" ] || [ -n "$token_file" ]; then
  case ":$PATH:" in
    *":$HOME/.local/bin:"*|*":$HOME/.local/bin/:"*) ;;
    *)
      case "\${SHELL:-}" in */zsh) rc='~/.zshrc' ;; */bash) if [ "$os" = Darwin ]; then rc='~/.bash_profile'; else rc='~/.bashrc'; fi ;; *) rc='~/.profile' ;; esac
      echo "  ${say("cloud.install.where.path", { command: "\${product}", dir: "\${HOME}/.local/bin", rc: "\${rc}" })}"
      echo "    echo 'export PATH=\\"\\$HOME/.local/bin:\\$PATH\\"' >> \${rc}"
      ;;
  esac
fi
echo "  ${say("cloud.install.where.data", { data: "$data" })}"
echo "  ${say("cloud.install.where.status")}"
[ "$os" = Linux ] && [ -z "\${no_service:-}" ] && [ -z "\${in_container:-}" ] && echo "  ${say("cloud.install.where.service", { unit: "$unit" })}"
[ -n "\${lingering:-}" ] && echo "  ${say("cloud.install.where.linger", { user: "$(id -un)" })}"
if [ -n "\${in_container:-}" ]; then
  echo "  ${say("cloud.install.where.container")}"
elif [ -n "$wsl" ] && [ -n "\${no_service:-}" ]; then
  echo "  ${say("cloud.install.where.wslSystemd")}"
elif [ -n "\${no_service:-}" ]; then
  echo "  ${say("cloud.install.where.noService")}"
elif [ -n "$wsl" ]; then
  # Said when it is set up, or could not be on a machine joining a workspace (an update leaves it as it was).
  if keep_wsl; then echo "  ${say("cloud.install.where.wslKept", { distro: "\${WSL_DISTRO_NAME}" })}"
  elif [ -n "$token" ]; then echo "  ${say("cloud.install.where.wslKeep", { distro: "\${WSL_DISTRO_NAME:-<distro>}" })}"; fi
fi
# The agents as the station will find them (its PATH).
missing=""
(PATH="$agent_path"; command -v claude) >/dev/null 2>&1 || missing="$missing Claude Code"
(PATH="$agent_path"; command -v codex) >/dev/null 2>&1 || missing="$missing Codex"
if [ -n "$missing" ]; then
  echo
  echo "${say("cloud.install.agents.missing", { missing: "${missing}" })}"
  echo "  ${say("cloud.install.agents.claude")}"
  echo "  ${say("cloud.install.agents.codex")}"
  echo "${say("cloud.install.agents.signIn")}"
fi
}

if [ -z "$handed" ] && [ -n "$pid" ] && inside_station; then
  # Apart from the caller (a process group of its own, output to a file): it restarts once the caller's turn is over.
  mkdir -p "$cur/run"
  echo "${say("cloud.install.inside")}"
  echo "  ${say("cloud.install.insideLog", { log: "$data/run/update.log" })}"
  trap - EXIT
  set -m
  # (the lock held on by what goes on: publish next_pid while parent is still alive so a concurrent reaper
  # observing parent exit sees next_pid alive and never deletes the handed-off lock)
  ( trap '' HUP
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -f "$lock_dir/bg" ] && break; sleep 0.1 2>/dev/null || sleep 1; done
    my_lock_pid=$(cat "$lock_dir/pid" 2>/dev/null || true)
    trap 'tell_end $?; rm -rf "$tmp"; [ -n "\${my_lock_pid:-}" ] && [ "$(cat "$lock_dir/pid" 2>/dev/null || true)" = "$my_lock_pid" ] && rm -rf "$app.new" "$lock_dir"' EXIT
    restart_and_finish
  ) > "$cur/run/update.log" 2>&1 < /dev/null &
  bg_pid=$!
  printf '%s\\n' "$bg_pid" > "$lock_dir/next_pid.tmp" && mv "$lock_dir/next_pid.tmp" "$lock_dir/next_pid"
  rm -f "$lock_dir/meta"
  printf '%s\\n' "$bg_pid" > "$lock_dir/pid.tmp" && mv "$lock_dir/pid.tmp" "$lock_dir/pid"
  printf '%s\\n%s\\n' "$cur_boot" "$(lock_proc_sig "$bg_pid")" > "$lock_dir/meta.tmp" && mv "$lock_dir/meta.tmp" "$lock_dir/meta"
  rm -f "$lock_dir/next_pid"
  : > "$lock_dir/bg"
  exit 0
fi
restart_and_finish
`;
