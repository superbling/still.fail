# 运行 still.fail

## 安装与启动

从源码搭建隔离开发环境见 [development.md](development.md)。正式使用时，在 [still.fail web](https://app.still.fail) 的 workspace 设置里添加 station，按页面生成的一次性命令安装并加入 workspace。安装器把发布包放到 `~/.stillfail/app`，把 `stillfail` 链接进 `~/.local/bin`，并注册用户服务（macOS 用 launchd，Linux 用 systemd）。`stillfail update` 更新发布包，`stillfail status` 查看绑定与连接状态。

Linux 上的 station 需要 glibc 2.28 或更新版本（例如 Debian 10+、Ubuntu 20.04+、RHEL 8+）；旧发行版（如 CentOS 7 / RHEL 7、Debian 9）请升级系统，或使用下面的 Docker 镜像。安装器会在下载前检查 glibc 版本，低于 2.28 时直接退出并提示要求与 Docker 选项。

用 Docker 运行：镜像 `ghcr.io/afk-surf/stillfail-station`（x64、arm64）只提供机器（系统、git、编译器等常用工具），发布包不在镜像里。挂一个卷到 `/home/stillfail`，把「添加 station」给的 token 作为参数：

```sh
docker run -d --name stillfail --restart unless-stopped -v stillfail:/home/stillfail ghcr.io/afk-surf/stillfail-station <token>
```

第一次启动时入口程序用 cloud 的安装器把发布包装进卷里（`~/.stillfail/app`）并加入 workspace，之后 station 在卷里自己更新、原地交接，turn、终端和 job 都不断；已加入 workspace 后参数里的 token 不再使用，同一条命令可以原样重启容器。数据、agent 的登录和装在 home 里的东西都在卷里，换镜像不丢；`sudo apt-get` 装的系统包只在这个容器里有效。只有系统和工具要更新时才需要 `docker pull` 后重建容器，这会打断正在跑的 agent。`STILLFAIL_ORIGIN` 指定别的 cloud，`STILLFAIL_CHANNEL=beta` 首次安装测试版。日志在 `~/.stillfail/stillfail.log`，也会输出到 `docker logs`。

卸载：`stillfail uninstall` 停掉 station 并移除开机自启服务（macOS 的 launchd、Linux 的 systemd user service、WSL 的启动脚本、Windows 的计划任务）、still.fail Helper、发布包（`<数据目录>/app`）、它的 Node 和 `~/.local/bin` 里的命令；对话、记忆、密钥等数据留在数据目录，并写一个 `<数据目录>/uninstalled` 标记，app 看到它就显示「已卸载」、不再自动装回来。`stillfail uninstall --purge` 连数据目录一起删。app 的「本机 Station」⋯ 菜单里的「卸载本机 Station」做同样的事（不需要发布包还在）；Windows 上卸载 still.fail 或 youdid.wtf 桌面 app（另一个通道的 app 不在时）也会这样卸掉本机 station。重新安装或在 app 里「启动」会去掉这个标记。app 里点「停止」会同时停用自启（launchd disable、systemd disable、计划任务停用），重启电脑后不再自己起来，「启动」再打开。

station 必须加入 workspace 才接 Slack、运行 agent。数据默认在 `~/.stillfail`（`STILLFAIL_DATA` 可改，那样会被当作开发用的另一台 station：不占固定端口，app 和 `stillfail` 命令也不认它）。monoid 的安装命令默认装在 `~/.monoid`；这台电脑上已有 still.fail 的 station（`~/.stillfail`）而还没有 monoid 自己的时，它接着用原来那台，对话、账号和所在的 workspace 都在，不会再装出第二台空的（新装的或原来那台只跑任务时除外）。确实要两台并存，就用 `STILLFAIL_DATA=~/.monoid` 运行安装命令。要把本机 station 的数据放到别的盘（比如外接盘），用 `stillfail move <文件夹>` 或 app「本机 Station」⋯ 菜单里的「更改存储位置…」（macOS、Linux）：停掉 station 和它跑着的进程，把数据复制到 `<文件夹>/stillfail`（同一块盘上直接改名），`~/.stillfail` 换成指向它的链接，再启动；新位置上 station 没起来（磁盘对 station 不可访问、太慢）就自动移回原处，起来了才删旧的。选个人文件夹则移回 `~/.stillfail`。盘没接上时服务启动不了，接上后 launchd/systemd 会自己再拉起；`stillfail uninstall --purge` 会连链接指向的数据一起删。开发测试使用独立数据目录，不使用已有真实会话的 station。

station 在用哪个引擎、为什么、什么时候换回来：`stillfail engine`。它只读不改，输出不含账号和聊天内容，报告问题时可以直接贴上。station 自己卡住退出（退出码 75）与崩溃分开计：30 分钟内 5 次才先换上一个能用的 Pion 版，1 小时后自动再试新版，再失败间隔翻倍，最长 24 小时。没有能换的版本时 station 停着，启动器约 1 分钟后自己再试，之后每次间隔翻倍，最长 1 小时；同时检查更新，装上新版本就立刻启动。启动器不再启动 Node 版：配置里选 Node 的选项（`config.json` 的 `"engine"`、`STILLFAIL_STATION_ENGINE`）已经不起作用，旧记录里写着 Node 也一样，都只启动 Pion。更新失败、安装器放回旧版本后，如果旧版本带的是另一个启动器，现在的启动器不会替它启动 station，而是交给它自己的启动器。

查内存：station 每 30 秒往 `<数据目录>/run/memory-trend.jsonl` 追加一行自己的内存（RSS、分配器、SQLite、线程数、打开的文件），更新和交接前后都连着记；每 5 分钟在日志里记一行 `memory heartbeat`。`stillfail heap` 让运行中的 station 把诊断快照写到 `<数据目录>/run/heap-*.pion-heap.json`（只留最新一份，0600）：RSS、打开的文件数、运行时长、分配器（含每档的存活对象数和字节数）、SQLite、C 堆、各容器里的条数或字节数，以及内存走势。它是 JSON，不是 Chrome DevTools 的堆快照（`pion/station-host/host_main/src/diagnostics.pion`）。macOS 上看进程占用以 footprint 为准（`footprint -p <pid>`），RSS 含共享库。

查 station 卡顿：会话 actor 有一步超过 10 秒没走完，日志里会记下卡在哪一步，macOS 上还会把各线程的栈采样到 `<数据目录>/run/`（`pion/station-host/host_sessions/src/actor_watch.pion`）。`stillfail cpu-profile` 采的是 Node station 的 V8 profile，Pion station 不支持，会直接报错。

更新支持原地交接：启动器（`pion/launcher`，pid 不变）收到 SIGUSR2，在旁边起新版本的 station 进程，新的就绪后放掉旧的，轮次、运行时和 job 不断（`pion/launcher/launcher/src/run.pion`、`pion/station-host/host_main/src/lifecycle.pion`）；不支持交接的旧版本（Rust station），安装器会先排空再重启。

## 独立 mesh 中继

独立中继从本仓库构建：

```sh
cargo build --release --manifest-path libs/mesh-transport/Cargo.toml --bin mesh-relay
```

workspace 中继由该 workspace 内的 `relays` 工具以 `action: "enroll"` 和名称签发邀请。把返回的完整 JSON 保存为权限受限的邀请文件，交给中继进程；邀请只授予转发身份，不授予业务访问权限，有效期为 24 小时。

```sh
libs/mesh-transport/target/release/mesh-relay /path/to/relay-data /path/to/invitation.json
```

首次注册后，重启只传同一个数据目录。该目录保存私钥、注册及完整目录缓存，必须持久保存，不能让两个中继实例共用。注册成功后可删除邀请文件；程序保存的注册状态不再保留已消费 token。换 workspace 或签发 station 使用新数据目录。用 `relays` 的 `list` 查看节点公钥，`revoke` 加 `node` 撤销；签发 station 必须可达。被撤销的进程退出，重新加入需要新的邀请。

全局中继由 cloud 运营方通过 `POST /v1/admin/relays/mesh-token`（`name`）签发邀请，将响应的 `invitation` 对象保存为文件，使用同一程序的全局模式：

```sh
libs/mesh-transport/target/release/mesh-relay --global /path/to/global-relay-data /path/to/invitation.json
```

全局模式重启也只保留模式和数据目录参数，不能与 workspace 模式共用目录。运营方用 `POST /v1/admin/relays/mesh-remove`（`node`）撤销。注册接口沿用管理员认证；不要把邀请文件、私钥或 token 放进版本库和日志。进程由部署环境的服务管理器托管；程序本身不安装系统服务。

## 官方中继的使用门槛（relay token）

官方中继只给已登录的设备和已注册的站点转发流量。云端用凭据签名密钥签发 relay token（`cloud/src/grants.ts` `signRelayToken`，`typ: stillfail-relay+jwt`，有效期 30 天），token 绑定节点 ID：设备领成员凭据时一并拿到，站点在 presence 连接上收到 `relay_token` 帧，过半有效期时会再收到一次（Node 站点、`pion/station-main` 与 `pion/station-host` 都接上了）。各端连中继时都带上 token。中继进程（still.fail 的 iroh fork，`access.signed_token`）在本地验签，并核对 token 的 `sub` 与握手证明的节点 ID 是否一致，整个过程不访问云端。

- 三档：`off`（不配置，谁都能连）、`observe`（谁都能连，`/metrics` 里按 `access_token_valid` / `access_token_missing` / `access_token_invalid` 计数）、`enforce`（无效或缺 token 的连接拒绝，计入 `access_token_denied`）。先开 `observe`，等 `missing` 占比降到可接受再切 `enforce`。
- Cloudflare 中继：部署时用 `STILLFAIL_RELAY_ACCESS=observe|enforce`（Actions 的 **monoid** workflow 取输入 `relay_access`，留空时取仓库变量 `MONOID_RELAY_ACCESS`）（或写进部署目录的 `relay-access` 文件，免得之后某次部署漏设、退回 off）设 Worker 变量 `RELAY_ACCESS`，公钥由 `deploy.py` 从 `GRANT_SIGNING_JWK` 推出 `RELAY_TOKEN_KEYS`。`deploy.py` 先写密钥再部署，容器重启后就会生效。Worker 只把 relay 类型的 token 透传给容器（`relay-worker.ts` `relayTokenOf`），所以格式不对的 token 在 CF 上计为 `missing`，不计为 `invalid`。每分钟的计数（`token_valid` / `token_missing` / `token_invalid` / `token_denied`）写在中继的那行分钟日志里（Cloud Logging，`relay-load.ts`）；自有机器上的中继经 `relay-load.sh` 上报后，也会写进同一行日志。容器镜像里的 iroh-relay 必须支持 `access.signed_token`（`cloud/Dockerfile` 钉的二进制），否则只能保持 `off`。
- 自有机器上的中继：先用 `relay-update.sh` 换上支持 `access.signed_token` 的二进制，再在 `/etc/iroh-relay/relay.toml` 加：

  ```toml
  [access.signed_token]
  keys = ["<GRANT_SIGNING_JWK 的 x>"]
  issuer = "stillfail-cloud"
  typ = "stillfail-relay+jwt"
  enforce = false
  ```

  改完重启 `iroh-relay`。
- 节点 ID 不同的辅助 endpoint 带主 endpoint 转交的 token：`<token>~<签名>`，签名是主 endpoint 私钥对 `stillfail-relay-delegate/1:<辅助 endpoint ID 的 hex>:<token>` 的 Ed25519 签名（base64url，zzj3720/iroh `iroh_relay::delegate`）。中继先按原样验 token，再用 token 的 `sub` 验这个签名，签名里的 ID 必须是握手证明的 ID；转交的 token 随原 token 一起过期，也不能再转交。这样带 token 的有：站点的 keeper 和中继探测（`keep.rs`）、mesh scope 的 neighbor endpoint（`client/shell/src/mesh.rs`、`client/iroh-wasm/src/mesh.rs`）、core 按中继钉住的 endpoint（`pion/base` 的 `pinned_key`），以及 iroh 自己的入口探测。配对 endpoint 用的是设备主钥，直接带设备自己的 token。
- `stillfail-rescue` 有自己的身份，不读站点私钥：站点每次收到 relay token（presence 每次连上都会收到，相同的也算）、启动时、以及每分钟检查到 `<data>/rescue/node_id` 变了时，都替 rescue 签一份转交 token，写入 `<data>/rescue/relay-token`（0600）。rescue 在每 15 秒一次的中继同步里读这个文件，带给它的自定义中继。
- 切 `enforce` 之前：
  - 中继进程要换成能验转交 token 的构建（zzj3720/iroh `relay/signed-token-delegate`，`cloud/Dockerfile` 和 `relay-update.sh` 钉的版本），否则带 `~` 的 token 一律计为 `invalid`。
  - rescue 只在站点活着时拿得到新 token：站点停摆超过 token 有效期（30 天）后，最后写下的 token 过期，rescue 就连不上官方中继了，只剩直连地址可用。

## 独立中继的公网地址发现（QAD）与单客户端限速

- **公网地址发现（QAD）**：`iroh` 1.0+ 移除了 STUN。当通信双方都在 NAT 后且缺少路由器端口映射（portmapper）或显式公网地址时，station 依赖中继的 QUIC Address Discovery（QAD）发现自己的公网 UDP `IP:port`；若目标中继未开启 QAD，跨 NAT 节点无法获知公网 UDP 地址，流量更容易退化到中继。在具备公网入口的独立中继（自有机器 / 公网 VM）上启用 QAD 时，须满足以下前提：
  - **由 `iroh-relay` 自身加载 TLS（`[tls]`）**：没有 `[tls]` 配置（例如 TLS 由前置反代终结）时开启 QAD，`iroh-relay` 会拒绝启动（`TLS must be configured in order to spawn a QUIC endpoint`）。
  - **放行入站 UDP 7842**：QAD 的 UDP 监听默认沿用 HTTPS 的绑定 IP，且当前 station 固定探测中继 URL 主机的 **UDP 7842**（即使 HTTPS 使用 `:24444` 等非 443 端口，也必须把同一公网 IP 的 UDP 7842 映射到中继进程）。
  - **TOML 位置**：在 `/etc/iroh-relay/relay.toml` **首个 `[table]` 表头之前**修改已有的根键 `enable_quic_addr_discovery = true`（切勿直接追加在 `[access.signed_token]` 之后，该结构带 `deny_unknown_fields` 会导致重启失败；追加在 `[tls]` 之后则会被静默忽略）。
  - **灰度节点选择**：当前 station 对有效 `RelayMap` 按 `RelayUrl` 字典序只取前 **5** 个中继做 QAD 探测（`MAX_RELAYS = 5`）。灰度开启时应先核对目标 station 的实际中继列表，选择排在前 5 位的节点。
  - **外部验收**：重启中继后，确认中继 `/metrics` 中的 `qad_connections` 计数增长；从 NAT 后的 station 观察到 QAD 返回公网地址，且业务连接实际选中直连路径。
- **单客户端入站限速**：表名必须为 **`[limits.client.rx]`**（若旧配置写了 `[limits.client_rx]`，请就地更名；`iroh-relay` 会静默忽略未知表名）。默认值 `bytes_per_second = 4194304`（4 MiB/s）、`max_burst_bytes = 8388608`（8 MiB）用于压平单连接峰值：单连接持续打满且双向计费时，入站约 362.4 GB/天、收发合计约 724.8 GB/天（未计协议开销，十进制 1 TB 约 1.38 天）。按流量包计费的独立中继应按额度与并发下调限速，并在部署后核对实际字节数。配置示意（根键位于文件顶部，表位于其后）：

  ```toml
  # 位于文件顶部、任何 [table] 表头之前：
  enable_quic_addr_discovery = true

  # 已有 [limits.client_rx] 请就地更名为：
  [limits.client.rx]
  bytes_per_second = 4194304
  max_burst_bytes = 8388608
  ```

- **带宽打满的独立中继**：独立中继读自己机器上的 `/etc/iroh-relay/relay.toml`；`cloud/relay-entrypoint.sh` 只管 Cloudflare 容器里的那个，改它、合代码、部署都到不了独立中继。
  - `[limits.client.rx]` 是单客户端上限，不是公平分配：数值不低于链路带宽就等于没有限，几个重流量客户端加起来照样打满。它不丢包，靠推迟读取限速，而一个端点在一个中继上的所有流量走同一条连接：设得太低，心跳会排在它自己的数据后面，这条路径可能被当成空闲而换掉。
  - 改 `relay.toml` 要重启中继，会断开它的全部连接，放在低峰做。
  - 让小流不排在大流后面，要在机器上用 `tc` 按流公平排队（如 `cake`，`bandwidth` 略低于实际链路，用 `flows`：默认按主机分会把同一出口 IP 后的多台机器算成一份）。出口规则只管中继到客户端这一半，入向要另经 IFB；`tc` 规则重启机器就没了，要另做持久化。
  - 先量再改：前后对比 `tc -s qdisc` 的积压与丢包、中继 `/metrics` 的 `send_packets_dropped`、经它的往返延迟。
- **托管中继例外**：
  - Cloudflare Worker 中继（`cloud/relay-entrypoint.sh`）仅在容器内接收 Worker 转发的内部 HTTP，没有公网 TLS/UDP 入口，因此保持 `enable_quic_addr_discovery = false`，并启用 `[limits.client.rx]`。
  - L4ES 托管中继没有 `/etc/iroh-relay/relay.toml`（每次启动由环境变量渲染），且目前 `expose` 仅转发 TCP、无法开启 QAD；其镜像、配置、内置上报与 `move_to` 自动换址运维见 `cloud/l4es/README.md`。

## 管理界面

管理 station 从 workspace 内进入，通过客户端 core 与 station 建立带成员凭证的连接。本机旧管理端口 4760 仅重定向到 cloud，已经不再提供独立管理页；4750 是 agent MCP 端点，不要对公网暴露。这两个端口都默认只监听本机，实际端口以 station 的运行记录为准。

### Admin API Key 与 `stillfail admin` CLI

管理员可在管理后台的「密钥」（`/keys`）页面生成 `sfa_…` 前缀的 Admin API Key（明文仅创建时展示一次，可随时吊销）。Admin API Key 拥有管理后台的用户、workspace、邀请码、反馈、中继和审计操作权限，审计日志记为 `<email> (key:<name>)`，但**不可**读取、生成或吊销任何密钥，也不可封禁创建者或 `ADMIN_EMAIL`。

推荐把生成的密钥以「API 密钥 + 代理模式」存入 still.fail 密钥库（代理域名填目标 cloud 域名如 `app.still.fail`，变量名 `STILLFAIL_ADMIN_KEY`）。`stillfail admin`（由 Pion station 执行）原生支持 `HTTPS_PROXY` CONNECT 隧道与 `SSL_CERT_FILE` / `NODE_EXTRA_CA_CERTS`，通过 `secret_run` 运行时 agent 无需接触明文密钥即可操作管理接口：

```sh
STILLFAIL_ADMIN_ORIGIN=https://app.still.fail stillfail admin whoami
stillfail admin users list --filter beta
stillfail admin relays rename https://bj.relay.example:8443 北京入口2
stillfail admin workspaces delete <id> --yes
```

下面的配置与会话说明包含旧版本兼容字段。新安装使用 workspace 设置管理连接、账号和 station。

### Claude Code 交互式 TUI

在新对话、已有对话或预设的模型设置中选择 Claude Code，点击「运行模式」并选 TUI。已有对话从下次启动 Claude 进程起生效。默认模式为 Print，可在同一处切回。

勾选「新对话默认使用 TUI」后，从当前设备新建的 Claude 对话会在支持 TUI 的 station 上优先使用 TUI。可以单独为其中一个对话选择 Print。已有对话和绑定了模型的预设沿用各自的运行模式。

Claude Code 需要用该 profile 信任聊天的工作目录才能执行 hooks。在 Claude Code 中一次信任该 station 数据目录下的 `sessions`，即可覆盖其下的会话。组织策略禁用 hooks 时请使用默认模式。TUI 会话通过 MCP 发言，运行中收到的新消息由 station 排队，当前回合结束后投递。中断会结束该 TUI 进程，下次使用原会话的 transcript 恢复。重新生成标题使用默认模式。

## config.json

也可以直接编辑，格式如下（改完需要重启 still.fail）：

```json
{
  "connects": [
    { "id": "ds", "kind": "slack", "mode": "multi-session",
      "bind": { "runtime": "claude", "profile": "claude-ocg", "model": "deepseek-flash" },
      "slack": { "appToken": "xapp-…", "botToken": "xoxb-…" } },
    { "id": "ops", "kind": "slack", "mode": "single-session", "requireMention": false,
      "bind": { "runtime": "codex" }, "enabled": false }
  ],
  "profiles": [
    { "id": "claude-ocg", "name": "OpenCode Go（Claude Code）", "runtime": "claude", "home": "homes/claude-ocg",
      "access": { "kind": "opencode-go", "key": "…" } },
    { "id": "codex-main", "runtime": "codex", "home": "homes/codex-main", "access": { "kind": "subscription" } }
  ],
  "maxNudges": 2,
  "warmMinutes": 30,
  "maxWarmClaude": 4,
  "autoArchiveDays": 1,
  "autoArchiveKeep": 20,
  "slackArchiveDays": 3,
  "archivedWorkspaceDays": 7,
  "telemetry": { "logs": true }
}
```

- 连接的 `id` 是会话记录的一部分，创建后不要改。`bind.profile` 可省略：省略时由账号池在该运行时的账号里挑（只挑启用了这个模型的）。
- `autoArchiveDays`：空闲且已结束的会话和对话多少天后自动归档，0 为不自动归档。
- `autoArchiveKeep`：每个 workspace 最近活跃（最后活动或被手动重新显示）的多少个对话无论空闲多久都不自动归档（默认 20，0 为不保留）：列表里不到这么多时完全不自动归档，超出时只归档排在后面的；手动归档不受影响。
- `slackArchiveDays`：只在 Slack 里说话的会话空闲多少天后自动归档，停在 block（等人）的也归档（默认 3，0 为不按这条归档）；在跑、有 job、被固定或保留的照旧不动，Slack 里有人再说话就回来。
- `archivedWorkspaceDays`：会话归档多少天后清掉它的工作区（默认 7，0 为一直保留）：只留聊天里发过的文件（`uploads/`），其余的连同归档压缩包一起删掉，执行历史和聊天记录不动；再打开的会话从空工作区接着做。按归档时间算，再次归档重新计时；在跑、有 job 或别的会话还在用这个目录的不动。搬到别的 station 的对话留在这里的工作区也按这个天数清，但要同时满足：这些天里没有文件改动、没有程序在用，并且那边的 agent 至少提前一天收到过通知（随它的下一轮告诉，不会为此叫醒它），或者对话在那边归档满了这个天数；在工作区里放一个 `.stillfail-keep` 文件就一直保留。Windows 上的 station 看不出哪个程序在用，搬走的对话留下的工作区一律不清。station 数据所在的盘剩不到 20G 时不等满天数：先删别的 station 的任务留下的、不在用的目录副本，还不够就按归档时间从早到晚提前清，直到剩够 25G；设成 0 的不清。
- 账号的 `home` 相对数据目录。用订阅登录时，对这个目录登录一次：`CLAUDE_CONFIG_DIR=<home> claude`，或 `CODEX_HOME=<home> codex login`。
- `env` 里的 `{route}` 会替换成每个会话的路由 ID（Codex 的 app-server 按账号共享，替换成账号 ID），用于 OpenCode Go 这类需要会话亲和头的服务。
- 账号的 `access` 决定运行时怎么接模型：`subscription`（订阅登录）、`opencode-go`、`anthropic-api`（后两种要 `key`）、`api-provider`（用 `provider` 指定服务商，如 `openai`、`deepseek`、`openrouter`、`azure-openai`、`custom`，再加 `key`；Azure OpenAI、Cloudflare、`custom` 还要 `endpoint`，`custom` 的 key 可省），或 `env`（只用 `env` 里手写的变量）。`api-provider` 按服务商目录里的协议决定能跑什么：有 Anthropic 接口的跑 Claude Code，有 Responses 接口的跑 Codex，有 Chat Completions 接口的可用于自动决策；只有 Chat Completions 的服务商不跑任何运行时，`runtimes` 为空。旧版 still.fail 读到 `api-provider` 的账号会显示成 `env`。still.fail 据此生成环境变量；Codex 的服务商配置在启动 app-server 时用 `-c` 传入，不改 `config.toml`。
- `sandboxes`：托管重任务的沙箱，`[{ "name": "l4es-large", "target": "{name}.team@l4es.afk.surf", "size": "large" }]`。每一项是 `station_list` 里一个可排任务的目标，`station_task` 的 station 填它的 `name`，任务在这个对话自己的沙箱里跑（第一次用时建，闲置后由沙箱服务删除），沙箱里不用装任何东西，有 node 就行。`target` 是沙箱服务的入口，`{name}` 处会换成每台沙箱的名字；`size` 是服务方提供的规格，省略用默认；`identity` 是登录用的私钥路径，省略时用 station 自己生成的 `<数据目录>/run/sandbox/id_ed25519`（第一次用时沙箱服务若要求绑定这把 key，绑定链接会出现在任务日志里）。
- `network.backupSlowTiming` 与环境变量 `STILLFAIL_NO_BACKUP_SLOW_TIMING=1`：在 `beta` 通道上，`Backup` 路径默认启用慢速保活与空闲超时（`15000 ms / 45000 ms`，对应 `beta` 特性 `backupSlowTiming` / `stationBackupSlowTiming`；`stable` 通道保持主路径默认档 `2000 ms / 6000 ms`）。将 `config.json` 中的 `network.backupSlowTiming` 设为 `false`，或设置 `STILLFAIL_NO_BACKUP_SLOW_TIMING=1` 后重启（client 与 station 均认），可立即强制回滚至默认档。
- 共享的记忆和 skills 在 `<数据目录>/agent/`（`MEMORY.md` 和 `skills/`；加入的别的 workspace 的在 `agent/workspaces/<id>/`），同一个 workspace 的各台 station 之间自动保持一致：改动停下 2 秒后发给其它台，两台同时改的按共同的旧版本三方合并。不同步的：station 自带的 skill、链接进来的 skill、只有自己能读的文件（权限 600）、`.venv`/`__pycache__`/`node_modules`，以及超过 512 KB 的文件、超过 4 MB 或 200 个文件的 skill。每个文件最近的版本记在 `<数据目录>/share/memory/`。

## 会话方式

- **多会话**（`multi-session`）：每个 thread 一个会话。在 thread 里 @ 它开始，之后这个 thread 的回复都进这个会话；私聊直接开会话。
- **单会话**（`single-session`）：这个连接看到的所有 thread 进同一个会话。`requireMention: true`（默认）时，被 @ 的 thread 才会进来，进来之后的回复不用再 @；`false` 时它能看到的每条消息都进来。

两种方式下，agent 收到的每条消息都带着来源（`thread="频道/thread_ts"`），回复时必须用 `to=` 指明发到哪个 thread，没有默认位置。这样一个会话以后换绑到别的连接，行为也不变。

## 在 Slack 里使用

- `@名字 <任务>`：开始一个会话（单会话连接则把这个 thread 带进它的会话）。
- 同一个 thread 里可以 @ 多个连接，它们各自有独立的会话。
- Slack 的运行状态条可点停止：只中断点中的 bot 在这个 thread 的当前 turn；真正结束后 station 说「已停止当前任务」。新 Slack app 自带此事件订阅；已有 app 在连接拥有者配置了可管理该 app 的 Slack 配置 token 后由 station 自动加上。也可以在连接页保存 app 设置时加上。
- 让 agent 别再跟某个 thread（例如说「别跟了」）：它回一句，然后调 `chat_leave` 离开这个 thread。之后这里的消息照样记下，但不再交给它；有人再 @ 它，它就回来，之后的回复又都能收到。它仍能读这个 thread、在里面发消息。离开后，Slack thread 末尾那行灰色小字会写「🔕 已退出这个 thread，@ 我即可回来」（下面讲 thread 末尾状态的那条），一看就知道它不再跟；被 @ 回来开始干活时这行就去掉。飞书没有这行。still.fail 自己的对话不能这样离开。
- `-stop`：中断当前 turn；同一 thread 有多个代理时，它们都会收到停止请求。
- `-compact`：在两轮之间压缩 agent 的上下文（Claude Code 的 `/compact`、Codex 的 `thread/compact/start`），完成后 station 在 thread 里说一声。
- `-clear`：在两轮之间清空上下文：进程结束，下一条消息开始新的 runtime 会话；之前的会话仍在执行历史里。
- 这两件事在 still.fail 的 app 里也能点。
- agent 的消息以 `markdown` 块发出：Slack 照 still.fail chat 的 Markdown 画（粗体、链接、多级列表、标题、表格、带语言的代码块），agent 不再写 mrkdwn；@人仍是 `<@USER_ID>`。消息的 `text` 是同一段原文，通知和读回历史用它。
- 问题卡片（chat_post 的 `card`，`options` 或 `text`）：一条消息，正文下面是单选（推荐的排最后、默认选中，`detail` 是选项下的灰字；有一项超过 75 字时，全部选项连同说明列在正文后，单选里只留标题）加「确定」；文字卡片（`text`）不放输入框，正文上面是标题「✍️ 需要你回答」，下面一行「在这个线程里回复作答」（有 placeholder 时跟在后面），在 thread 里回复就是回答。按下后经 Socket Mode 的 `interactive` 信封送来（不需要公网地址），当作这个人在 thread 里说了选中的标签（addressed，ts 是这次操作的 `action_ts`），卡片改成「✓ 谁 回答：什么」不再能点；没选就按、或卡片已答过，只回一条他自己看得到的消息。app 要打开 interactivity：新建的 app 自带，旧 app 在连接页保存一次设置就会加上。login 卡片只在 Slack 里出一种：这台 station 上、等着填登录页给的码的登录（login 工具的 `paste`；2026-11-03 定：原来让人把码贴进 thread，链接打开的卡片又不在了，看起来像没发起登录）。消息是正文（登录链接）、一个直接打开登录页的按钮「打开 <域名> 登录」、一个输入框「登录页给的码」和「提交」按钮；按下提交后码只交给这个登录的命令（核对这条消息确实是这个登录的卡片），不作为 thread 里的消息记下，卡片改成「✓ 谁 已填码，正在校验」；没填、或登录已结束，只回一条他自己看得到的消息。设备码登录（gh、docker）也出卡片：正文、码和打开验证页的按钮，没有输入框（2026-11-06 定：原来要先打开整个 still.fail 网页版才拿到登录页，太慢；station 对 workspace 公开，频道里的人就是同一团队，码放在 thread 里不比放在 station 页上更公开）。卡片结束时按钮和码一起去掉，只留正文。频道和别的组织共享（Slack Connect，`conversations.info` 的 `is_ext_shared`，查不到也按共享算）时不放登录页和码：贴码型只有输入框，设备码型只有正文的链接。回环登录和别的 station 的登录在 Slack 里仍只发链接；飞书只发链接。
- agent 一轮结束在 all_done 或 need_human 时，thread 末尾用一行灰色小字（`context` 块）说它现在的状态，和 still.fail 对话末尾那行一样：「✓ 已完成：…」或「🔔 需要你处理：…」；它在这一轮离开了这个 thread（`chat_leave`）时，不管这一轮怎么结束，都写「🔕 已退出这个 thread，@ 我即可回来」。最后一条是 bot 自己的消息时，用 `chat.update` 加在那条下面，不发新消息，跟这个 thread 的人不会再收到一次通知；最后一条是别人的（agent 这轮没说话）时，单独发一条只有这行字的消息。thread 里最多留一行：agent 再开始干活，或者一轮以等待、出错、停下结束，这行就去掉（改回原消息，或删掉那条单独的消息）。最后一条是还没回答的问题卡片时，need_human 不再加这行。station 重启后不记得上一行加在哪，旧的那行会留着。

## 开发

- station：在 station/ 里 `pnpm test`、`pnpm exec tsgo --noEmit`；它的原生部分（station/native/*）在各自目录里 `cargo test`。
- client core（Pion）：`pionc test --json pion/client-core`（`pion/client-core/AGENTS.md` 的 Verify）；core 的原生壳（client/shell、client/iroh-wasm）：在 client/ 里 `cargo test --workspace`。
- `pnpm test`（根目录 `test/` 里的测试，需要先构建 iroh wasm）、`pnpm typecheck`。
- `pnpm check`：跑全部检查（scripts/check.sh all）。
- `pnpm dev:web`：still.fail cloud 网页版（`--mode cloud`）的热更新开发服务器。

## CI

Linux CI 使用 GitHub 免费的 `ubuntu-24.04` runner，包括原生件编译、Rust 检查、分片测试和 `side.yml` 的跨平台测试。`natives-build-linux`（`linux-x64`、`wasm32`）和 `natives-build`（跨平台目标）按目标平台分任务，使用 `.github/actions/setup-native-linux` 安装交叉工具链。每个任务只编译缺少的源码 key。main 上传到 `native-artifacts`，分支把产物暂存到公司 R2，后续任务从本次运行下载收据并校验产物。Cargo target 归各任务使用，避免不同特性的 iroh 等库互相覆盖。Android 发布构建使用 `ubuntu-24.04`，Apple 原生件和模拟器使用 Mac runner。构建签名在 CI 中进行。macOS 的签名身份写在 `.github/mac_signing.py`（`identity`），桌面 app 和 station 原生部分共用它：production 的 MACOS_DEVELOPER_ID_KEYCHAIN_B64_1 / _2（AFK 的 keychain 文件分两半，从 Cue 仓库拷来）用 KEYCHAIN_PASSWORD_AFK 打开，复制一份放进搜索列表，结束后删除；里面有 `Developer ID Application: AFK AI, Inc. (D9AAN3VJK8)` 和 notarytool 的凭据。Cue 那边换了凭据要重新拷。身份是 Developer ID 时，桌面 app 在打 zip 前公证（票据不装订进 app），下载后 Gatekeeper 可在线验证。已装的 app 只接受满足它自己 designated requirement 的更新：认的是 AFK 的 team（D9AAN3VJK8，当初 Electron 版定下的，Pion 的 app 照样签），证书续期不影响更新。身份缺失则拒绝发包。

安卓、Mac、Windows 的正式版和测试版都是 `pion/app`（纯 Pion，跑在 Invar 上）构建的（`pion/app/AGENTS.md`「It is the app」）。此外 main 上每次推送都出一个 still.fail preview（`fail.still.mbui`，和正式版、测试版并排装的预览版），只有 Windows 和 Linux（Linux 只有这个通道；安卓和 Mac 的预览版 2026-11-03 起不再构建，测试版就是它们的测试通道），不在 pipeline 里：`.github/workflows/preview.yml` 在 GitHub 的 runner 上自己跑（`pion/app/scripts/beta.sh`），main 每次改到它的来源（`pion/app/`、`pion/ui/`、`client/`、`vendor/`、`scripts/native.ts` 等，见 workflow 的 `paths`）就构建、签名、放进 R2（`win/stillfail-mbui-<n>-x64-win.exe`、`linux/stillfail-mbui-<n>-<arch>-linux.tar.gz`），从线上地址取回核对大小和 SHA-256 之后才写 feed `win/mbui/latest.json`、`linux/mbui/latest.json`；下载 `/releases/latest/win-mbui`、`linux-mbui`、`linux-arm64-mbui`。feed 和 app id 还叫 mbui：装着的预览版靠它们更新。它不等 pipeline 的检查（用户定：测试 app 不被测试挡），pipeline 也不等它、不因它失败；分支只构建不发。UI 框架是 Invar（`AFK-surf/invar`，全仓钉同一个提交，`pion/app/scripts/check-invar-pin.sh`），组件库在本仓库的 `pion/ui`。

- **分支**：每次 push 跑完整检查（`scripts/check.sh full <merge-base>..HEAD`），并把改到的部分构建、打包一遍（`deploy.py --dry-run`，不部署、不读密钥）。PR 要其中的 `gate` 通过才能合（见下面「main 有保护」）。
- **main**：每半小时（整点和 30 分，GitHub 的定时触发会晚几分钟）发一次测试版，合并本身不触发；要提前发就在 Actions 里手动运行 `pipeline` / `beta-station`。上次成功部署之后没有要发的就不发。每次检查上次成功部署（客户端和云端用 `deployed/beta`，station 用 `deployed/beta-station`）以来改到的部分，过了就按顺序部署改到的：先 api（stillfail-cloud，正式环境，只有一份），再 web-beta（app.youdid.wtf）、admin、preview、site-beta（youdid.wtf），以及测试通道的 station 发布包（`.github/release.sh station`：TypeScript station 加它的 Node 和原生部分，三个平台）、Mac 测试版（2026-10-26 起是自绘的 app 顶替 Electron 的，如今是 `pion/app`：`.github/release-desktop.sh` 跑 `scripts/release.sh --beta desktop`，在 GitHub 的 macos-26 runner 上构建、用原签名身份签名并公证、验证是 Electron 那个 app 的 id 和我们的 team 后上传；改了 app 就发，同一个 zip 写进 app 自己的更新源 `mac/beta/latest.json` 和 Electron 的 `desktop/stillfail-beta-mac.yml`，已装的 Electron 版点「更新」就换成它，数据、登录、密钥照旧）、Windows 测试版（同日起也是它：desktop-win job 在 GitHub 的 Windows runner 上跑 `scripts/release.sh --beta desktop-win`，安装包签 `.sig`，写进 `win/beta/latest.json` 和 Electron 的 `desktop/stillfail-beta.yml`）和安卓测试版（`.github/release.sh android`，用 secret `ANDROID_DEBUG_KEYSTORE_B64` 里的 key 签，不能换）。哪一步不过，后面的都不发（api 和网页只等跟它们有关的检查，不等安卓的，2026-10-17 起）；两个工作流各自在全部发完后记录成功部署，所以被取消或失败的那次，改动会算进下一次。relay 改了只在 Actions 里给个警告，不自动部署（会断所有连接）。
- **正式版手动一键发布**：在 GitHub Actions 的 **Publish stable → Run workflow**，选择 main，revision 留空即可。它按 main 上最新已审核的 `docs/releases/0.1.<n>.md` 选提交（`.github/stable-plan.py`）。正式版发的是前一天的 main（在测试版上跑满一天）加当天提交里写了 `Stable: yes` 的严重修复（用户定，2026-11-09）：
  - 没有严重修复：n 是 main 上那个基础提交的提交数，日志之后再合进 main，不在那个提交里。它得有跑通的 main pipeline；这次 pipeline 留了网页 artifact（90 天）就原样转正，没有（那次没改网页）就在本 workflow 里从该提交构建网页。
  - 有严重修复：从基础提交拉 `release/<日期>` 分支，cherry-pick 修复，日志提交在分支上（抬头加 `base: <基础的提交数>`、`branch: release/<日期>`），n 是分支的提交数，可以和 main 上某个提交同号（用户定，2026-11-09）；同一份日志也合进 main。分支的 pipeline 跑通后发它的最新提交，网页在本 workflow 里构建（它没上过测试版）。cherry-pick 改到原生部分的话，正式版构建拿不到它的预编译件，会失败。
  - 若发布分支锁定的 Pion 工具链与 main 不同，在提交发布日志前，从 GitHub Actions 的 **macos-pion-cache → Run workflow** 选择该 `release/<日期>` 分支。确认三个 macOS 缓存都已命中或保存。若预热跳过了尚未发布的原生依赖，先检查 `shell-apple-station` 是否可用。预热只跑少量测试来生成测试二进制，发布仍须通过分支的完整 pipeline。
  - 也可以填完整 SHA（main 上的基础提交，或日志指定分支的最新提交）。版本号必须比上一个正式版大（不然 station 和 app 不会更新），基础不能比上一个正式版的基础旧。
  先构建签名正式 Android、Mac（分别在 GitHub 的 Ubuntu 和 macOS runner 上）和 Windows（GitHub 的 Windows runner 上），都是 `pion/app` 的，同测试版；再发网页，最后从该提交构建三个平台的正式 station。各端全部成功才记录 `deployed/stable`；不自动更新用户的 station。测试版继续从 main 每半小时自动发布，正式版没有 push 触发器。失败后可用相同 SHA 重跑；已发布到更新正式版后不能借此回退旧版。
- **增量更新（delta）**：各平台的 app 和 station 更新时，若 feed 里有从它正在跑的版本出发的 delta，就只下载 delta，在本机用已装的文件拼出新包（核对的还是 feed 或签名里写的哈希）；没有或出任何错都照旧下载整包，所以 delta 是可有可无的，生成失败从不挡发布（只记一条 warning）。delta 由 `scripts/release-deltas.ts` 在发布时生成：以发布时线上那个 feed 的版本、以及它的 delta 来自的更早版本为底（最多 10 个，被清掉的跳过），不到整包 80% 的才留下。main 上是 pipeline 的 `deltas-<部分>` job（每个部分一台 Linux runner，只等自己那部分构建完就开始，在检查旁边跑，做好的 delta 先上传，改过的 feed 交给 `put`）；正式版和 preview 由各自直接写 feed 的地方顺带生成（`scripts/release.sh` 的 `put_feed`、`.github/release-desktop.sh`、`beta.sh publish`，Windows 正式版在 `desktop-win-feeds` job）。Windows 安装包旁边会多一个 `<exe>.raw.zst`（`--raw` 出的未压缩安装包，签名里写着它的哈希），station 的每个发布包另存一份 `station/archive/<通道>/<build>-<sha256>-<平台>`，供以后的版本做底；`scripts/release-prune.ts` 留下每个 feed 自己的包和它的 delta 来自的包，其余的删掉。看生成了什么：job 的 summary 里每个 feed 一行（`deltas: mac/beta 8147: from 8146 1.8 MB, …; package 24.9 MB`），或直接看 feed 里的 `deltas`。
- **安卓崩溃的符号**：安卓 app 的原生崩溃记录（tombstone 文本）只给出 `libinvar_android.so`（MoonBit app 时期的旧版是 `libmbui.so`）里的地址（APK 里的库去了符号）。每次 still.fail 自己的安卓发布（测试版和正式版，monoid 的不存）在构建时从链接出来、还没去符号的库写出它的函数符号，存进发布桶的 `symbols/android/<APK 名去掉 .apk>.syms.xz`（如 `symbols/android/stillfail-beta-8300.syms.xz`、正式版 `symbols/android/stillfail-8300.syms.xz`），不对外提供下载，放满 30 天由 `scripts/release-prune.ts` 删掉；写不出或传不上只记一条 warning，不挡发布。崩溃报告里的版本号 0.1.<n> 就是 APK 名里的 n。在登录了 Cloudflare 的机器上：`node scripts/crash-symbols.ts --fetch stillfail-beta-8300 tombstone.txt`（tombstone 省略则读标准输入），每个 `libinvar_android.so`（或旧版 `libmbui.so`）帧后面补上 `函数名+0x偏移`；已有符号文件时把 `--fetch <名>` 换成文件路径。
- **仍手动处理**：relay 用部署脚本（会断开连接）。正式官网随上述正式版 workflow 一起发布。
- **密钥**：GitHub 的 Environment `production`（只有 main 能用），secret 是部署目录各文件的内容：`DEPLOY_KEYS_JSON`（keys.json）、`GOOGLE_OAUTH_JSON`、`GCP_TELEMETRY_JSON`（Google Cloud 项目 `cueboard-gamma-prod` 里写 traces 和日志的 service account 的 JSON key，角色 `roles/telemetry.writer`；traces 在 Cloud Trace，日志在 Cloud Logging）、`FCM_SERVICE_ACCOUNT_JSON`、`APNS_JSON`（apns.json）、`VAPID_JSON`（还没有）、`CLOUDFLARE_API_TOKEN`（GitHub-hosted 部署必须配置）。`.github/deploy.sh` 每次把它们写进临时部署目录，用完就删。换密钥：将新的值写入对应的 GitHub Environment secret。
- **monoid 的 cloud**（2026-11-04 起）：同一份代码在公司的 Cloudflare 账号（AFK.Surf）里另部署一套，正式地址 monoid.build，测试通道 monoid.zone（同 youdid.wtf 之于 still.fail：同一个 API、同一套账号）。账号和 still.fail 不通、不迁移。`STILLFAIL_CLOUD=monoid` 时 `deploy.py` 把各部分的 still.fail 域名换成 monoid 的、去掉 3720.org 的旧路由，部署目录默认 `~/monoid-deploy`。main 的 pipeline 在 still.fail 的 api、static 之后跑 `monoid-api`、`monoid-static`（不发官网）；正式版的网页转正同时转 monoid 自己那份构建。中继和第一次部署手动跑 Actions 的 **monoid** workflow。密钥：production 里的 `MONOID_CLOUDFLARE_API_TOKEN`、`MONOID_DEPLOY_KEYS_JSON`（备份在用户密钥库「monoid cloud 部署密钥」），Google 登录用 `MONOID_GOOGLE_OAUTH_JSON`（缺省回退 still.fail 的）；Android 推送用公司 Firebase 项目 `monoid-build`，正式版和测试版分别注册应用，发送凭据为 `MONOID_FCM_SERVICE_ACCOUNT_JSON`。iOS 推送用 `MONOID_APNS_JSON`（`{keyId, teamId, key, topic:"build.monoid.iphone"}`），APNs key 必须允许该 topic 和 production 环境；Google Cloud 的 telemetry 仍用 still.fail 的。
- **iOS TestFlight**：手动运行 `testflight.yml` 默认 `product=both`，一次测试后分别发布 still.fail 和 monoid，使用同一个 main SHA、版本和新 build number；也可以选择 `stillfail` 或 `monoid` 单独发布。每款 App 使用自己的描述文件和发布核对开关，并有独立的上传锁；一款失败不取消另一款，上传成功的各自触发分发，默认都进入内部组和外部组并提交 Beta App Review。发布前分别核对两款的迁移、能力和加密声明，再将 environment `ios-testflight` 的 `IOS_RELEASE_REVIEWED`、`MONOID_IOS_RELEASE_REVIEWED` 设为 true；结束后复原。build number 必须高于以往所有发布任务用过的号，包括失败和取消的。上传成功但分发失败时，只为该产品运行 `testflight-distribute.yml`，沿用已上传的版本和 build number。
- **monoid iOS**：一个应用身份 `build.monoid.iphone`（App Store Connect ID `6832495462`）从 TestFlight 沿用到 App Store，分享扩展 `build.monoid.iphone.share`，共享组 `group.build.monoid.iphone`。在公司 Apple 团队注册这三项、给主 App 启用 Push Notifications，并给两个 App ID 关联共享组后，用 CI 现有 Apple Distribution 证书创建两份 App Store 描述文件。在 GitHub Environment `ios-testflight` 设置 `MONOID_IOS_APP_PROFILE_B64`／`MONOID_IOS_SHARE_PROFILE_B64` secrets，及 `MONOID_IOS_APP_GROUP`、`MONOID_IOS_RELEASE_REVIEWED` vars；最后一项只在应用身份、能力和加密声明已审核后设为 true。共用公司的 CI 签名证书和 ASC 上传凭据，描述文件分开。上传与分发都会校验 App Store Connect 记录的 Bundle ID，后续分发轮次保留产品选择。App 内的名称、云地址和分享扩展说明来自签名的 monoid 配置。
- **发版标记**。GitHub 托管作业用工作流自带的令牌写入 GitHub Deployments。每个环境没有成功记录时才读同名旧 tag，station 再回退到 beta。查询失败会终止规划。设置 `MINI1=off` 时，Apple 原生件、Mac 检查和桌面构建使用 `macos-26`。Fork PR 使用 GitHub 托管 runner。带密钥的发布任务仍只在 main 的 production 环境里。
- **main 有保护**（2026-10-20 起）：谁都不能直接推 main，改动一律走 PR；PR 要 pipeline 的 `gate` 通过才能合；管理员可以越过（`gh pr merge --admin`，2026-10-22 起），只在要紧的时候用。`gate` 汇总分支上跑的每个 job，跳过的算过，失败或取消的算挂；给分支加了新 job，要同时加进 `gate` 的 `needs`。
- 看结果：`gh run list -R AFK-surf/monoid -w pipeline`。
