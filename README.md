<p align="center">
  <a href="https://monoid.build"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/mark-dark.svg">
    <img src="website/assets/mark.svg" alt="" width="44">
  </picture></a>
</p>

<h1 align="center">monoid</h1>

<p align="center"><strong>Join the coding agents on all your computers into one.</strong></p>

<p align="center">
  Share one account pool across <a href="#agents-and-providers">15 agent runtimes</a>, including Claude Code, Codex and Cursor.<br>
  Work in Slack, Feishu, Telegram, <a href="https://comma.surf">Comma</a> or the native Pion apps for desktop and mobile.<br>
  Chats stay on your machines. Clients connect peer to peer over <a href="https://github.com/n0-computer/iroh">iroh</a> without opening inbound ports.
</p>

<p align="center">
<a href="https://monoid.build"><b>Website</b></a> ·
<a href="https://app.monoid.build"><b>Web App</b></a> ·
<a href="#download">Download</a> ·
<a href="#get-started">Quick Start</a> ·
<a href="#how-it-works">Architecture</a> ·
<a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-575754?labelColor=424240" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/platforms-web%20%7C%20desktop%20%7C%20mobile-575754?labelColor=424240" alt="Web, desktop, mobile">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-hero-dark.webp">
  <img src="docs/images/readme-hero-light.webp" width="100%" alt="A release checklist with a decision card, a CLI sign-in and a side chat on desktop. A phone shows a request to use a vault secret.">
</picture>

## What you get

### One account pool and a seven-day forecast

Share subscriptions across machines and track five-hour and weekly quotas, usage rates and output speed. When an account runs out, monoid picks another available account and restores the chat history.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-pool-dark.webp">
  <img src="docs/images/readme-pool-light.webp" width="100%" alt="Account dashboard with five-hour and weekly quotas, a seven-day forecast, net usage and output at 61 tokens per second.">
</picture>

### Live load across your fleet

Run stations on macOS, Linux, Windows or Docker alongside task-only rigs, on-demand L4ES serverless stations and Google Colab GPUs. Compare concurrency, CPU and memory across machines before you adjust scheduling.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-fleet-dark.webp">
  <img src="docs/images/readme-fleet-light.webp" width="100%" alt="Fleet overview with 17 of 19 machines online, 61 active chats and charts for concurrency, CPU and memory.">
</picture>

### Remote workspaces and real devices

Open a Ghostty-VT terminal, a remote browser or a desktop with one window or multiple displays. Agents can connect to devices over USB (adb) or serial ports, or test on a virtual Android screen while you keep using your phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-remote-dark.webp">
  <img src="docs/images/readme-remote-light.webp" width="100%" alt="Remote workspace with Neovim in a terminal, the Willow desktop and a Proton Mail browser tab.">
</picture>

### More built-in capabilities

- **Runtime controls.** During a turn, choose the runtime, model and reasoning effort for the next turn.
- **Team chats and Monoid Hub.** Share chats, `MEMORY.md`, presets and MCP services across stations. Connect Slack, Feishu (Lark), Telegram or Comma. Monoid Hub can host Slack and Feishu connections outside safe mode.
- **Inbox and side chats.** Triage requests in two panes on desktop or full screen on mobile. Read status syncs across devices. Mute notifications, ask a side question with `/btw` or hand off to a fresh context in one click.
- **Dictation and plugins.** Hold to dictate a draft. Workspace Wasm plugins use `monoid-plugin-v1` to add interactive components inside chats.
- **Safe mode and vault.** Trusted devices sign approvals for access. You decide which requests for encrypted vault secrets to approve. Share a chat through an end-to-end encrypted read-only link.

In **Settings › Experimental features**, turn on the Comma look and Arc-style sidebar shown here. The new inbox and remote workspace also have separate switches. A manager turns on workspace plugins and Telegram for everyone in **Settings › Workspace**, under **Features for everyone**.

## Agents and providers

Use each runtime's own subscription login, a provider API key, or a local model server.

| Category | Supported |
| --- | --- |
| **Agent runtimes (15)** | Claude Code, Codex, Cursor, GitHub Copilot, Kiro, Devin, Grok Build, DeepSeek Harness, Hermes Agent, Antigravity CLI, Pi, fx, Mistral Vibe, ACP, Monoid Agent Runtime (separate installation) |
| **Model providers and gateways** | OpenAI, Anthropic, Google Gemini, Google Vertex AI, xAI, Mistral, DeepSeek, Qwen, Kimi / Kimi Code, Z.ai, MiniMax, Xiaomi MiMo, Ant Ling, OpenRouter, Vercel AI Gateway, OpenCode Zen / Go, Command Code, Open Design, Cloudflare AI Gateway, Azure OpenAI, Cloudflare Workers AI, Groq, Together AI, Fireworks, Cerebras, Hugging Face, NVIDIA, Baseten (plus China endpoints for Qwen, Kimi, Z.ai, and MiniMax) |
| **Local and custom endpoints** | Ollama, custom OpenAI-compatible or Anthropic-compatible HTTP endpoints |
| **GPU sandboxes** | Google Colab (G4, L4, T4) via your own Google Colab accounts |

## Download

| Platform | Client | Notes |
| --- | --- | --- |
| **Web** | [Open app](https://app.monoid.build) | Nothing to install. Opens in a browser on Linux and other platforms. |
| **macOS** | [Download](https://app.monoid.build/releases/latest/mac) | Apple silicon desktop app. |
| **Windows** | [Download](https://app.monoid.build/releases/latest/win) | x64 desktop app. |
| **iOS** | [App Store](https://apps.apple.com/app/monoid/id6832495462) | iPhone app. |
| **Android** | [Download](https://app.monoid.build/releases/latest/android) | Phone app. Supports virtual-screen debugging for agents. |

## Get started

With an agent installed, you can start your first chat in about a minute.

> [!NOTE]
> Agent runtimes and their accounts are separate from monoid. Agents run with that computer's OS user permissions. Read the [trust boundary](SECURITY.md#trust-boundary) before enrolling a machine.

1. Open the [web app](https://app.monoid.build) or a native app above and create a workspace.
2. Select **Add station** and run the enrollment command on the computer that will run your agents.

   **macOS (Apple silicon) and Linux (x64, arm64):**

   ```sh
   curl -fsSL https://app.monoid.build/install.sh | sh -s -- <token>
   ```

   Linux requires glibc 2.28 or newer (for example Debian 10+, Ubuntu 20.04+, or RHEL 8+). On older distributions such as CentOS 7 or Debian 9, use a newer host or the Docker image below. See [Operations](docs/operations.md) for details.

   **Windows (x64, PowerShell):**

   ```powershell
   & ([scriptblock]::Create((irm https://app.monoid.build/install.ps1))) <token>
   ```

   **Docker (x64, arm64):**

   ```sh
   docker run -d --restart unless-stopped \
     -v stillfail:/home/stillfail \
     -e STILLFAIL_ORIGIN=https://app.monoid.build \
     ghcr.io/afk-surf/stillfail-station <token>
   ```

3. Sign in to one of the [supported agents](#agents-and-providers) on that station, or add a provider API key. That account joins the pool. Start a chat in the app or mention your bot in Slack, Feishu, Telegram or Comma.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img src="docs/images/architecture-light.svg" width="100%" alt="Clients use the encrypted iroh mesh. Stations connect out to team chat services and keep chats, files and vault data local.">
</picture>

- **Station.** Each station runs agents, keeps sessions across restarts and stores chats in local SQLite. It connects out to Slack, Feishu, Telegram and Comma.
- **Cloud.** The cloud manages accounts, workspaces, member credentials and station lists. Its database stores no chats.
- **Clients.** Native apps run the pure Pion client core. The web runs the same core as WebAssembly. All clients cache workspace data locally. They use [iroh](https://github.com/n0-computer/iroh) to connect directly or through an end-to-end encrypted relay. No VPN is required.

In **safe mode**, trusted devices must approve members, devices and stations. The cloud cannot grant access on its own. The encrypted vault releases a secret to an agent only with your approval.

<details>
<summary>Plans and workspace limits</summary>

Agents use your own subscriptions or API keys. Plans limit what an account creates:

| Plan | Workspaces | Members per workspace | Stations per workspace | Rigs per workspace |
| --- | --- | --- | --- | --- |
| **Free** | 2 | 2 | 3 | 3 |
| **Standard** | 5 | 5 | 10 | 10 |
| **Enterprise** | Custom | Custom | Custom | Custom |

Standard is unlocked with an invite code, or by referring 3 friends: each friend who signs up with your referral link (Settings › Account) and connects their first full station moves both of you up a step. Enterprise is for teams of more than 5 people.

</details>

<details>
<summary>Repository layout and build from source</summary>

## Repository

- **Station (`pion/station-host/`, `pion/station-main/`, `pion/station/`, `station/`).** Written in Pion, with a Pion reader/builder (`pion/station/`) that does every read, index build, and output parse, and prebuilt native parts (launcher, Pion runner, mesh, screen, and Swift Helper on macOS). It runs its agents' scripts on a bundled Node.
- **Clients (`pion/app/`, `pion/ui/`, `pion/client-core/`).** One cross-platform app for Android, iOS, macOS, Windows, Linux, and the web, written in Pion on `AFK-surf/invar`. Every native app (Android, iOS, macOS, Windows, Linux) runs the pure-Pion core (`pion/client-core/`) alone, with nothing of Hermes and no second core to switch or fall back to. The web app runs the same core compiled to WebAssembly in a worker. The core caches workspace state locally and syncs with stations over the mesh.

| Path | Contents |
| --- | --- |
| `station/` | What the station runs with: its agents' scripts and skills (`station/assets/`), native parts (`station/native/`), Docker setup (`station/docker/`), and tests |
| `client/` | Rust native shell (`shell/`), browser iroh (`iroh-wasm/`), and translations (`i18n/`) |
| `apps/extension/` | Chrome and Edge extension to send browser pages, links, and selections to a chat ([README](apps/extension/README.md)) |
| `libs/` | `mesh-transport` (Rust mesh packet transport) |
| `pion/` | Pion workspaces: the cross-platform app (`app`: Android, iOS, macOS, Windows, Linux, web) and its component library (`ui`), the terminal client (`tui`), the station (`station-host`, `station-main`, `station-test-harness`: agent runtimes, Slack, Feishu, Telegram, Comma, jobs, files, screens, vault) and its reader/builder (`station`), `client-core`, the runner (`runner`), the station CLI (`cli`), the auto-updater (`updater`), scheduling (`sched`), plugins (`plugin_sdk`, `plugin_registry`) and their Wasm interpreter (`wasm_vm`), lock and vault rules (`rules`), `base`, and `tools` |
| `web/` | Web host for the app plus sign-in, share, preview, and admin pages |
| `website/` | Official site: [monoid.build](https://monoid.build) |
| `cloud/` | Accounts, workspaces, relays, releases on Cloudflare Workers, and [self-hosted `workerd`](cloud/selfhost/README.md) |
| `pion/rules/` | Lock and vault verification for stations, cloud and clients (native Pion and WebAssembly), plus Tamarin protocol models |
| `shared/` | Shared TypeScript modules (locks, deltas, release signing, rules runtime) |
| `bin/` | Station launcher and admin CLI scripts |
| `scripts/` | Repository checks, release tooling, and CI planning |
| `design/` | Brand assets and icons |
| `docs/` | Development and operations guides, diagrams, and release notes (`docs/releases/`) |
| `test/` | Integration and browser tests |
| `vendor/` | Patched third-party code |

## Build from source

Requires Git, Python 3, Node.js 24+, and pnpm 10.33.0. Run the cloud test suite with no external accounts or deployment credentials:

```sh
git clone https://github.com/AFK-surf/monoid.git
cd monoid
pnpm install --frozen-lockfile
cd cloud && pnpm install --frozen-lockfile && pnpm run types && pnpm test
```

- **Local stack and native builds:** [docs/development.md](docs/development.md) covers toolchains, an isolated local control plane with mock sign-in, a local `iroh-relay`, disposable stations, and native client builds.
- **Self-hosting:** Run the cloud outside Cloudflare on `workerd` with your own domain, relay, and sign-in. See [cloud/selfhost/README.md](cloud/selfhost/README.md) and [Production self-hosting](docs/development.md#production-self-hosting).

</details>

<details>
<summary>Documentation, privacy, and telemetry</summary>

## Documentation

- [Development setup](docs/development.md) and [contributing](CONTRIBUTING.md)
- [Self-hosting the cloud](cloud/selfhost/README.md): run outside Cloudflare on `workerd`
- [Operations](docs/operations.md): how maintainers build and deploy the hosted service
- [Security](SECURITY.md): private vulnerability reporting and station trust boundary
- [Linux desktop setup](docs/linux-desktop-setup.md): packages needed for a Linux station to share its desktop
- [LAN connections behind an outbound firewall](docs/station-lan-firewall.md): configure a fixed mesh port

### More capabilities

- New chats select an account by model, available quota and reset time. Set concurrency limits per account. Extra chats queue until a slot opens. Accounts can fall back to API keys or Vertex AI.
- Share background jobs and skills across your workspace.
- Agents can open chats on other stations and use their profiles and skills. Add task-only stations (**rigs**) with owner approval, or move live chats and accounts between stations.
- Browse and share files, control a desktop or browser, open a remote terminal, or sign in to a CLI from the app. Connect USB devices with adb, serial ports on macOS and Linux, or network devices.
- Each chat keeps its working directory, history and memory. Builds, watches, scheduled jobs and web previews can continue after a turn and report back.

## Privacy and telemetry

Chats automatically back up to two other workspace stations. The mesh encrypts the transfer, but those stations store the copies unencrypted so they can resume a chat. Optional backups to your own R2 or S3 bucket use end-to-end encryption.

Official monoid and still.fail builds send the following by default:

| Signal | Sent by | Contents | How to turn off |
| --- | --- | --- | --- |
| **App request traces** (Google Cloud) | Apps, through the official cloud they sign in to (monoid or still.fail) | Operation names, timings, crash and hang summaries, errors, account ID, and cloud-added network metadata (carrier, country, region, city, never IP). Never message content. Until startup reads the switch, traces stay on the device and requests ask not to be recorded. | Turn off **Send usage and error reports** in app settings (shown wherever the app sends traces). The cloud then keeps only failed, rate-limited, or slow requests from that device. |
| **Station request traces** (Google Cloud) | Stations | Failed or slow mesh request spans by default, plus cloud-added network metadata (carrier, country, region, city, never IP). Never message content. | Set `"telemetry": { "traces": false }` in `config.json`. |
| **Station run logs** (Google Cloud) | Stations | Scrubbed runtime logs (home paths, emails, secrets, and quoted text removed), plus cloud-added network metadata (carrier, country, region, city, never IP) | A workspace admin turns them off in station **Diagnostics** settings, or with `"telemetry": { "logs": false }` in `config.json`. |

- Nothing in monoid reads other tools' accounts to identify you. Stations read agent runtime logins only to run agents and show them only to workspace devices.
- In builds from this repository, request traces follow the same settings switch when signed in to an official cloud. Official monoid apps connect to `app.monoid.build`. See the [privacy policy](https://monoid.build/en/privacy).

</details>

## Status

[Service status](https://monoid.build/status)

monoid is under active development and pre-1.0. Versions use `0.1.<n>`. The beta channel follows `main`, and stable releases publish from reviewed release notes (in Chinese) in [docs/releases](docs/releases). Stations, clients, and the cloud update independently while keeping older and newer versions compatible.

## License

[MIT](LICENSE). Vendored code, dependencies, and third-party marks keep their own licenses. See [third-party notices](THIRD_PARTY_NOTICES.md).
