<p align="center">
  <a href="https://monoid.build/zh/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/mark-dark.svg">
    <img src="website/assets/mark.svg" alt="" width="44">
  </picture></a>
</p>

<h1 align="center">monoid</h1>

<p align="center"><strong>把每台电脑上的编程 agent 连成一台。</strong></p>

<p align="center">
  Claude Code、Codex、Cursor 等 <a href="#agent-与模型服务商">15 种 agent runtime</a> 跨机器共用一个号池。<br>
  在 Slack、飞书、Telegram、<a href="https://comma.surf">Comma</a> 里协作，也能用纯 Pion 编写的桌面和手机原生应用接着聊。<br>
  对话保存在自己的电脑上，客户端通过 <a href="https://github.com/n0-computer/iroh">iroh</a> 点对点连接，无需开放入站端口。
</p>

<p align="center">
<a href="https://monoid.build/zh/"><b>官网</b></a> ·
<a href="https://app.monoid.build"><b>网页版</b></a> ·
<a href="#下载">下载</a> ·
<a href="#开始使用">开始使用</a> ·
<a href="#工作原理">架构</a> ·
<a href="README.md">English</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-575754?labelColor=424240" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/platforms-web%20%7C%20desktop%20%7C%20mobile-575754?labelColor=424240" alt="Web, desktop, mobile">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-hero-zh-dark.webp">
  <img src="docs/images/readme-hero-zh-light.webp" width="100%" alt="桌面端的发布清单对话里有决策卡、命令行登录卡和侧边对话，手机端显示密钥使用申请。">
</picture>

## 核心能力

### 共享号池与七天额度预测

多台电脑共享订阅账号，一眼看清 5 小时和每周额度、消耗速率与输出速度。额度用尽时，monoid 自动切换到可用账号，读回历史继续工作。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-pool-zh-dark.webp">
  <img src="docs/images/readme-pool-zh-light.webp" width="100%" alt="账号总览展示 5 小时和每周额度、7 天预测、净消耗速率和每秒 61 个 token 的输出速度。">
</picture>

### 集群负载一览

把 macOS、Linux、Windows 和 Docker 上的 station 与只跑任务的 rig、按需唤醒的 L4ES 无服务器 station 和 Google Colab GPU 放在一起管理。对比各台机器的并行度、CPU 和内存用量，再调整调度策略。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-fleet-zh-dark.webp">
  <img src="docs/images/readme-fleet-zh-light.webp" width="100%" alt="19 台机器中 17 台在线，61 个对话正在运行，下方展示并发、CPU 和内存趋势。">
</picture>

### 远程工作区与真机调试

在标签页里打开 Ghostty-VT 终端或远程浏览器，也可以查看单个窗口或多台显示器。agent 可通过 USB（adb）或串口连接设备，也能在 Android 虚拟屏上测试，不影响你使用手机。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme-remote-zh-dark.webp">
  <img src="docs/images/readme-remote-zh-light.webp" width="100%" alt="远程工作区同时打开了运行 Neovim 的终端、Willow 的桌面和 Proton Mail 浏览器标签页。">
</picture>

### 更多内置能力

- **运行时切换。** 当前回合还在运行时，就能为下一回合选好运行时、模型和思考深度。
- **团队对话与 Monoid Hub。** 在 Slack、飞书、Telegram 或 Comma 群聊中接入 agent，跨站共享对话、`MEMORY.md`、预设和 MCP 服务。未开启安全模式时，Monoid Hub 可托管 Slack 和飞书连接。
- **统一收件箱与侧边对话。** 待处理请求在桌面双栏显示，手机全屏查看，支持跨端同步已读和免打扰。用 `/btw` 开侧边对话，也能一键交接到新上下文。
- **语音输入与插件。** 按住说话，转写结果先放进草稿。工作区级 Wasm 插件通过 `monoid-plugin-v1` 在对话里嵌入交互组件。
- **安全模式与密钥库。** 受信任设备签名批准接入，你可以逐次审批加密密钥库的使用申请。用端到端加密的只读链接分享单个对话。

在**设置 › 实验性功能**里开启图中的 Comma 风格界面和 Arc 风格侧栏。新版收件箱和远程工作区也可在这里分别开启。工作区插件和 Telegram 连接由管理员在**设置 › Workspace** 的「全员功能」里开启，对所有人生效。

## agent 与模型服务商

可以使用各 runtime 自己的订阅账号，也可以填服务商 API key 或连接本地模型服务。

| 类别 | 支持范围 |
| --- | --- |
| **agent runtime（15 种）** | Claude Code、Codex、Cursor、GitHub Copilot、Kiro、Devin、Grok Build、DeepSeek Harness、Hermes Agent、Antigravity CLI、Pi、fx、Mistral Vibe、ACP、Monoid Agent Runtime（需单独安装） |
| **模型服务商与网关** | OpenAI、Anthropic、Google Gemini、Google Vertex AI、xAI、Mistral、DeepSeek、Qwen、Kimi / Kimi Code、Z.ai、MiniMax、Xiaomi MiMo、Ant Ling、OpenRouter、Vercel AI Gateway、OpenCode Zen / Go、Command Code、Open Design、Cloudflare AI Gateway、Azure OpenAI、Cloudflare Workers AI、Groq、Together AI、Fireworks、Cerebras、Hugging Face、NVIDIA、Baseten（含 Qwen、Kimi、Z.ai、MiniMax 中国区端点） |
| **本地与自定义端点** | Ollama、自定义 OpenAI 兼容或 Anthropic 兼容 HTTP 端点 |
| **GPU 沙箱** | Google Colab（G4、L4、T4），使用你自己的 Google Colab 账号 |

## 下载

| 平台 | 客户端 | 说明 |
| --- | --- | --- |
| **网页版** | [打开网页版](https://app.monoid.build) | 无需安装，在 Linux 及其他平台的浏览器中直接打开。 |
| **macOS** | [下载](https://app.monoid.build/releases/latest/mac) | Apple 芯片桌面 App。 |
| **Windows** | [下载](https://app.monoid.build/releases/latest/win) | x64 桌面 App。 |
| **iOS** | [App Store](https://apps.apple.com/app/monoid/id6832495462) | iPhone App。 |
| **Android** | [下载](https://app.monoid.build/releases/latest/android) | 手机 App，支持虚拟屏共享调试。 |

## 开始使用

已安装 agent 的话，约一分钟就能开始第一次对话。

> [!NOTE]
> 这些 runtime 及其账号独立于 monoid。agent 以该电脑的系统用户权限运行，加入机器前请先阅读[信任边界](SECURITY.md#trust-boundary)。

1. 打开[网页版](https://app.monoid.build)或上面任一客户端，创建 workspace。
2. 选择「添加 station」，在要运行 agent 的电脑上执行页面生成的加入命令。

   **macOS（Apple 芯片）与 Linux（x64、arm64）：**

   ```sh
   curl -fsSL https://app.monoid.build/install.sh | sh -s -- <token>
   ```

   Linux 需要 glibc 2.28 或更新版本（例如 Debian 10+、Ubuntu 20.04+、RHEL 8+）。旧发行版（如 CentOS 7、Debian 9）请换用较新的主机，或使用下面的 Docker 镜像。详见[运维文档](docs/operations.md)。

   **Windows（x64，PowerShell）：**

   ```powershell
   & ([scriptblock]::Create((irm https://app.monoid.build/install.ps1))) <token>
   ```

   **Docker（x64、arm64）：**

   ```sh
   docker run -d --restart unless-stopped \
     -v stillfail:/home/stillfail \
     -e STILLFAIL_ORIGIN=https://app.monoid.build \
     ghcr.io/afk-surf/stillfail-station <token>
   ```

3. 在该 station 上登录任一[支持的 agent](#agent-与模型服务商)，或添加服务商 API key，账号会自动加入号池。在 app 里新建对话，或在 Slack、飞书、Telegram 或 Comma 里提及已接入的机器人。

## 工作原理

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-zh-dark.svg">
  <img src="docs/images/architecture-zh-light.svg" width="100%" alt="客户端通过加密的 iroh 网络连接 station。station 主动连接聊天平台，对话、文件和密钥库保存在本地。">
</picture>

- **Station** 在本机运行 agent，用 SQLite 保存对话，重启后可以恢复会话。它主动连接 Slack、飞书、Telegram 和 Comma。
- **云端** 管理账号、工作区、成员凭证和 station 名录。云端数据库不存储对话。
- **客户端** 在原生应用中运行纯 Pion 核心，网页版运行同一核心的 WebAssembly 版本。各端在本地缓存工作区数据，通过 [iroh](https://github.com/n0-computer/iroh) 直连 station，或走端到端加密中继，无需配置 VPN。

开启**安全模式**后，成员、设备和 station 都需要受信任设备签名批准。云端无法单独授予访问权限。加密密钥库只在你批准后才向 agent 提供密钥。

<details>
<summary>套餐与工作区限制</summary>

agent 使用你自己的订阅账号或 API key。套餐限制的是一个账号能创建多少：

| 套餐 | workspace 数 | 每个 workspace 成员数 | 每个 workspace station 数 | 每个 workspace rig 数 |
| --- | --- | --- | --- | --- |
| **Free** | 2 | 2 | 3 | 3 |
| **Standard** | 5 | 5 | 10 | 10 |
| **Enterprise** | 定制 | 定制 | 定制 | 定制 |

Standard 可用邀请码解锁，或推荐 3 位好友解锁：每位好友通过你的推荐链接（设置 › 账号）注册并接入第一台完整 station 后，你们双方都升一档。Enterprise 面向 5 人以上的团队。

</details>

<details>
<summary>仓库结构与源码构建</summary>

## 仓库结构

- **station（`pion/station-host/`、`pion/station-main/`、`pion/station/`、`station/`）**：用 Pion 编写，搭配 Pion 编写的读取与索引程序（`pion/station/`，负责所有读取、索引构建与 agent 输出解析）和预编译原生组件（launcher、Pion 编写的 runner、mesh、screen，以及 macOS 上的 Swift Helper）；agent 用的脚本运行在内置的 Node 上。
- **客户端（`pion/app/`、`pion/ui/`、`pion/client-core/`）**：Android、iOS、macOS、Windows、Linux 与网页共用同一套 app，使用 Pion 在 `AFK-surf/invar` 上编写。所有原生端（Android、iOS、macOS、Windows、Linux）只运行纯 Pion 核心（`pion/client-core/`），不含任何 Hermes，也没有第二个核心可切换或回退；网页版在 worker 中运行编译为 WebAssembly 的同一核心。客户端核心负责本地缓存 workspace 数据并通过 mesh 与各 station 同步。

| 路径 | 内容 |
| --- | --- |
| `station/` | station 运行所需的内容：agent 的脚本与技能（`station/assets/`）、原生组件（`station/native/`）、Docker 镜像配置（`station/docker/`）与测试 |
| `client/` | Rust 原生外壳（`shell/`）、浏览器端 iroh（`iroh-wasm/`）与多语言文案（`i18n/`） |
| `apps/extension/` | Chrome / Edge 浏览器扩展，可将网页、链接和选中文本发送到对话（[README](apps/extension/README.md)） |
| `libs/` | `mesh-transport`（Rust 编写的 mesh 数据包传输层） |
| `pion/` | Pion 工作区：跨平台客户端（`app`：Android、iOS、macOS、Windows、Linux、网页）及其组件库（`ui`）、终端客户端（`tui`）、station（`station-host`、`station-main`、`station-test-harness`：agent runtime、Slack / 飞书 / Telegram / Comma、任务、文件、屏幕、密钥库）及其读取与索引程序（`station`）、`client-core`、任务执行器（`runner`）、station 命令行（`cli`）、自动更新器（`updater`）、调度（`sched`）、插件（`plugin_sdk`、`plugin_registry`）及其 Wasm 解释器（`wasm_vm`）、安全锁与密钥库规则（`rules`）、`base` 与 `tools` |
| `web/` | 网页版客户端宿主，以及登录、分享、预览与管理后台页面 |
| `website/` | 官网：[monoid.build](https://monoid.build) |
| `cloud/` | Cloudflare Workers 账号、workspace、中继、发布服务，以及[`workerd` 自托管方案](cloud/selfhost/README.md) |
| `pion/rules/` | station、云端和客户端共用的安全锁与密钥库校验规则（原生 Pion 和 WebAssembly），附 Tamarin 协议模型 |
| `shared/` | 跨包共享的 TypeScript 模块（安全锁、增量更新、发布签名、规则运行时） |
| `bin/` | station 启动脚本与管理 CLI |
| `scripts/` | 仓库检查、发布脚本与 CI 计划 |
| `design/` | 品牌素材与图标 |
| `docs/` | 开发与运维指南、架构图与发布说明（`docs/releases/`） |
| `test/` | 集成测试与浏览器测试 |
| `vendor/` | 打过补丁的第三方依赖源码 |

## 从源码构建

需要 Git、Python 3、Node.js 24+ 和 pnpm 10.33.0。运行 cloud 测试无需任何外部账号或部署凭据：

```sh
git clone https://github.com/AFK-surf/monoid.git
cd monoid
pnpm install --frozen-lockfile
cd cloud && pnpm install --frozen-lockfile && pnpm run types && pnpm test
```

- **本地完整环境与客户端构建**：[docs/development.md](docs/development.md) 介绍了工具链、带模拟登录的本地控制面、本地 `iroh-relay`、一次性 station 及各平台客户端构建方式。
- **自托管**：云端可脱离 Cloudflare 运行在 `workerd` 上，域名、中继与登录方式均由你自行配置，详见 [cloud/selfhost/README.md](cloud/selfhost/README.md) 与[生产环境自托管](docs/development.md#production-self-hosting)。

</details>

<details>
<summary>文档、隐私与遥测</summary>

## 文档

- [开发环境](docs/development.md)与[贡献指南](CONTRIBUTING.md)
- [自托管云端](cloud/selfhost/README.md)：脱离 Cloudflare 在 `workerd` 上部署
- [运维](docs/operations.md)：维护者如何构建与部署托管服务
- [安全](SECURITY.md)：私下报告漏洞的方式与 station 信任边界
- [Linux 桌面控制](docs/linux-desktop-setup.md)：Linux station 共享桌面所需的系统组件
- [出站防火墙后的局域网连接](docs/station-lan-firewall.md)：为受防火墙限制的 station 固定 mesh 端口

### 更多能力

- 新对话会根据模型、剩余额度和重置时间选择账号。可按账号限制并发，超出的对话排队等待，也可以回退到 API key 或 Vertex AI。
- 工作区内可共享后台任务和技能。
- agent 可跨 station 新开对话、借用配置与技能。经所有者批准可添加只执行任务的 station（**rig**），也能在线迁移对话和账号。
- 浏览和分享文件、操控桌面或浏览器、打开远程终端，或在 app 里完成命令行登录。支持通过 adb 连接 USB 设备，接入串口（macOS 和 Linux）或网络设备。
- 每个对话保留工作目录、历史和记忆。构建、监控、定时任务和网页预览可在本轮结束后继续运行并回报结果。

## 隐私与遥测

对话自动备份到工作区内另外两台 station。传输经过加密，接收端以明文保存副本，方便原 station 离线时接手。也可选择端到端加密备份到自己的 R2 或 S3 存储桶。

monoid 和 still.fail 的官方版本默认发送以下诊断数据：

| 类型 | 发送方 | 发送内容 | 关闭方式 |
| --- | --- | --- | --- |
| **客户端请求链路追踪**（Google Cloud） | 各端 app（经所登录的官方云端转发，monoid 或 still.fail） | 操作名称、耗时、崩溃和卡顿摘要、错误和账号 ID，以及云端附上的网络归属（运营商、国家、省份和城市，不含 IP 地址）；不含消息内容。启动读到开关前暂留本机并标记不记录。 | 在 app 设置中关闭「发送使用统计和错误报告」（只要 app 会发送追踪就显示该开关），关闭后云端仅保留该设备失败、被限流或很慢的请求。 |
| **station 请求链路追踪**（Google Cloud） | station | 默认仅发送失败或很慢的 mesh 请求 span，以及云端附上的网络归属（运营商、国家、省份和城市，不含 IP 地址）；不含消息内容。 | 在 `config.json` 中设置 `"telemetry": { "traces": false }`。 |
| **station 运行日志**（Google Cloud） | station | 脱敏后的运行日志（发送前去掉家目录路径、邮箱、密钥和引号内的文字），以及云端附上的网络归属（运营商、国家、省份和城市，不含 IP 地址） | 由 workspace 管理员在 station 设置的「诊断」中关闭，或在 `config.json` 中设置 `"telemetry": { "logs": false }`。 |

- 本项目不读取其他工具的账号来识别你的身份：station 读取所运行 agent runtime 的登录仅用于驱动 agent，并且只向本 workspace 的设备展示。
- 从本仓库自行构建的版本，登录官方云端时链路追踪仍适用上述同一开关。monoid 官方客户端连接 `app.monoid.build`。详见[隐私政策](https://monoid.build/privacy)。

</details>

## 状态

[服务状态](https://monoid.build/status)

monoid 正在活跃开发中，尚未到达 1.0。版本号格式为 `0.1.<n>`，测试版跟随 `main`，正式版基于 [docs/releases](docs/releases) 中审阅过的发布说明发布。station、客户端和云端各自独立更新，所有改动保持新旧版本兼容。

## 许可

[MIT](LICENSE)。内置的第三方代码、依赖和第三方商标保留各自的许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
