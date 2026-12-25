# 部署与运维

Clinavat 由两部分组成：**Hub**（Node.js 后端，默认监听 `127.0.0.1:3001`）和 **Web 入口**（托管前端静态文件，并把 `/api/` 转发给 Hub，默认监听 `127.0.0.1:8080`）。可以直接部署在宿主机上，也可以用 Docker / Podman Compose 部署。

## 环境要求

| 类别 | 要求 |
| --- | --- |
| 系统 | Linux；Bash、coreutils、flock（util-linux）、ripgrep、OpenSSH 客户端、Python 3（本机网页终端使用） |
| 运行时 | Node.js 22.13+（建议 22.23.4） |
| 同步 | Mutagen 0.18.1 |
| 官方 CLI | Claude Code（最低 2.1.295，建议 2.1.346）、Codex 0.177.3、Antigravity CLI 1.5.30、Pi 1.10.0 |
| 宿主机部署另需 | Caddy；虚拟机模式还需要 OpenSSH 服务器 |

Docker 镜像已内置以上依赖，版本可以通过 `.env` 中的 `CLAUDE_CODE_VERSION`、`CODEX_VERSION`、`MUTAGEN_VERSION` 调整。

## 配置项

宿主机部署的环境文件默认是 `~/.config/clinavat/hub.env`（可用 `CLINAVAT_ENV_FILE` 修改），从 `.env.example` 复制后修改；Compose 部署使用 `compose.yaml` 旁边的 `.env`。不要把环境文件放在会作为本机项目打开的目录里。常用配置：

| 变量 | 说明 |
| --- | --- |
| `CLINAVAT_MASTER_KEY` | **必填**。64 位十六进制主密钥，用 `openssl rand -hex 32` 生成。用于加密保存 SSH 私钥、Claude 长期令牌以及 MCP 服务器的请求头与环境变量密钥，丢失后已保存的私钥和密钥无法解密，必须长期保留 |
| `CLINAVAT_DATA_DIR` | 数据目录（数据库、密钥、槽位授权等），默认 `~/.local/share/clinavat`；相对路径相对于 `backend/` |
| `CLINAVAT_WORKSPACE_DIR` | 项目镜像目录，默认 `/var/tmp/clinavat-workspace` |
| `CLINAVAT_HOST` / `CLINAVAT_PORT` | Hub 监听地址，默认 `127.0.0.1:3001` |
| `CLINAVAT_WEB_BIND` / `CLINAVAT_WEB_PORT` | Web 入口监听地址，默认 `127.0.0.1:8080` |
| `CLINAVAT_COOKIE_SECURE` | 通过 HTTPS 访问时设为 `true` |
| `CLINAVAT_REGISTRATION` | 是否开放自助注册，默认 `false`；修改后需重启 Hub |
| `CLINAVAT_ORIGIN` | 首次启动时导入的公开访问地址（宿主机部署），见下文 |
| `CLINAVAT_PUBLIC_ORIGIN` | 同上，供 Compose 部署使用 |
| `CLINAVAT_APPROVAL_TIMEOUT_MS` | 网页审批的等待时间，默认 5 分钟；也是提问等待时间的初始全站默认值，之后可在管理面板「对话设置」中修改，见[无人回答的提问](agents.md#无人回答的提问) |
| `CLINAVAT_RUNTIME_IDLE_MS` | 回复结束后 CLI 进程常驻的空闲时间，默认 5 分钟，见[常驻进程](agents.md#常驻进程与空闲回收) |
| `CLINAVAT_UPLOAD_LIMIT_MB` | 网页上传单个文件的大小上限，默认 1024 MiB，见[上传文件](projects.md#上传文件) |
| `CLINAVAT_EXECUTION_HOST` | `process`（默认）或 `lxd`，见[虚拟机隔离](vm-isolation.md) |
| `CLINAVAT_LXD_REMOTE` / `_PROJECT` / `_IMAGE`、`CLINAVAT_LXC_BIN` | LXD 模式的连接配置，默认 `clinavat-host`、`clinavat`、`clinavat-agent`、`lxc` |
| `CLINAVAT_VM_START_TIMEOUT_MS` / `CLINAVAT_VM_BUS_PORTS` | 虚拟机开机等待上限和设备端口数，见[容量与默认值](vm-isolation.md#容量与默认值) |
| `CLINAVAT_VM_ADDRESSES`、`CLINAVAT_WORKSPACE_MEMORY`、`CLINAVAT_LXD_WORKSPACE_IMAGE`、`CLINAVAT_IMAGE_BUILDER_ADDRESS` | 固定地址范围、工作区容器内存初始值与镜像、镜像构建地址，见[容量与默认值](vm-isolation.md#容量与默认值) |
| `CLINAVAT_VM_BRIDGE`、`CLINAVAT_HOST_SSH_PORT` | 本机项目命令登录的宿主机网桥地址和 sshd 端口，见[宿主机命令入口](vm-isolation.md#宿主机命令入口) |
| `CLINAVAT_CLIENT_SSH_PORT` / `CLINAVAT_CLIENT_SSH_HOST` | 桌面客户端（Windows/macOS）反向 SSH 通道的监听端口（默认 `2222`）及对外可达主机名/IP（留空时按请求或公开来源推导），见[桌面客户端主动 SSH 接入](#桌面客户端主动-ssh-接入) |
| `CLINAVAT_GATEWAY_HOST` / `_PORT` / `_USER` | [上游网关](../deploy/gateway/README.md)的 SSH 地址；留空则管理面板不连接网关 |
| `CLINAVAT_*_BIN` | `claude`、`codex`、`mutagen`、`ssh`、`ssh-keygen` 的可执行文件路径 |

## 宿主机部署

使用当前用户的两个 systemd 服务：`clinavat-hub.service` 运行后端，`clinavat-web.service` 用 Caddy 托管前端并代理 `/api/`（包括 SSE 和 WebSocket）。

```bash
install -d -m 700 ~/.config/clinavat
install -m 600 .env.example ~/.config/clinavat/hub.env   # 填写 CLINAVAT_MASTER_KEY 等配置
npm ci
npm run check
npm run build
npm run host:install
```

`host:install` 会记录当前 Node 和 Caddy 的绝对路径，以及当前的 `PATH`，因此请先确保官方 CLI 和 Mutagen 都在 `PATH` 中。日常操作：

```bash
npm run host:status
npm run host:logs
npm run host:stop
npm run host:start
# 修改环境文件后，重启服务生效；更新代码见下文「不中断任务的发布」
```

`host:install` 把构建产物、部署脚本和运行依赖（按 lockfile 重新安装，不含开发依赖）组装到运行目录 `~/.local/lib/clinavat`（可用 `CLINAVAT_INSTALL_DIR` 修改），服务从那里启动。之后的构建不影响线上服务。

需要在退出登录后保持运行、并随系统启动时，执行 `loginctl enable-linger "$USER"`（是否有权限取决于系统策略）。

在项目目录里运行 `npm run build` 不会影响线上服务。

### 运行时文件

- 解密后的 SSH 私钥和 SSH 连接复用套接字放在 `$XDG_RUNTIME_DIR/clinavat`（数据目录中的 `run` 是指向它的链接），服务停止时自动清理。如果 `run` 已经是一个非空目录，安装脚本不会删除其中内容。
- Hub 每次启动时会为已有同步会话的用户启动 Mutagen 守护进程（保留暂停状态）；服务停止时这些进程随之结束。

### 防止项目镜像被系统清理

项目镜像默认位于 `/var/tmp/clinavat-workspace/proj_<id>`。它是持久数据，不能被临时文件清理任务删除。如果号池机或开发机启用了 systemd-tmpfiles 对 `/var/tmp` 的清理，请由管理员安装排除规则：

```bash
sudo cp deploy/clinavat-tmpfiles.conf /etc/tmpfiles.d/clinavat.conf
```

修改了 `CLINAVAT_WORKSPACE_DIR` 时，同步修改该文件中的路径。

### 本机项目的命令

虚拟机模式下，本机项目的命令经 SSH 回到宿主机、以 Hub 用户执行，需要宿主机运行 OpenSSH 服务器。`deploy/lxd/setup.sh` 安装时会配置 sshd（虚拟机网段只能用密钥登录）和出站规则；Hub 启动时自行生成并授权专用密钥。在 `setup.sh` 加入这一步之前安装的环境，由 root 补做一次：

```bash
sudo ~/.local/lib/clinavat/deploy/lxd/host-commands.sh apply --hub-user <Hub 用户>
sudo ~/.local/lib/clinavat/deploy/lxd/host-commands.sh check --hub-user <Hub 用户>   # 之后随时可单独检查
```

运行目录中的脚本只随 `host:install` 更新，发布只替换 `backend/dist` 和 `frontend/dist`。连接状态在管理面板「宿主机 → 本机项目的命令执行」中查看，详见[宿主机命令入口](vm-isolation.md#宿主机命令入口)。

## Docker / Podman Compose

```bash
cp .env.example .env   # 填写 CLINAVAT_MASTER_KEY；首次就用公开域名访问时，可预填 CLINAVAT_PUBLIC_ORIGIN
docker compose up -d --build
```

使用 Podman 时安装 `podman-compose`，并把本文中的 `docker compose` 换成 `podman compose`。

默认只监听 `127.0.0.1:8080`。先访问 `http://localhost:8080` 创建管理员、在管理面板中添加公开访问地址，再把 `.env` 中的 `CLINAVAT_WEB_BIND` 改为号池机的内网地址或 `0.0.0.0`，执行 `docker compose up -d` 生效。修改 `CLINAVAT_WEB_PORT` 时它会同时传给 Hub，用于生成正确的本机默认来源。

两个容器：

- **hub**：以非 root 的 `node` 用户运行，内置官方 CLI、OpenSSH 和 Mutagen，不对外暴露端口。
- **web**：托管前端并代理 SSE / WebSocket，是唯一对外发布的端口。

两个持久卷：`data` 保存数据库、加密的 SSH 私钥、槽位授权和 Mutagen 元数据；`workspaces` 保存项目镜像。解密后的私钥位于 `/srv/clinavat/run` 的内存挂载中，重启后自动恢复。

```bash
docker compose logs -f hub
docker compose exec hub node -e "fetch('http://127.0.0.1:3001/api/health').then(r=>r.json()).then(console.log)"
```

本机开发机在 Compose 部署中指的是**容器内**的目录，需要通过卷或绑定挂载提供项目代码。

## 公开访问与反向代理

为防止跨站请求，Hub 只接受来自允许名单的请求。名单默认只有 `http://localhost:<端口>` 和 `http://127.0.0.1:<端口>`（开发时另含 `VITE_PORT`）。

添加公开地址：进入「管理面板 → 网关和访问 → 访问配置」，在 Public URL 中填写地址并保存，HTTP 请求和 WebSocket 立即使用新名单，无需重启。

- 每个地址是完整的 Origin，例如 `https://clinavat.example.com` 或带非默认端口的 `http://10.0.0.5:8080`；不能包含路径、参数、用户名或通配符。
- 可以添加多个域名，它们共享账号和数据，但登录 Cookie 按域名区分，需要分别登录。
- [桌面和移动客户端](client.md)打开的地址同样要在名单中。
- 名单保存在数据库中。`CLINAVAT_ORIGIN` / `CLINAVAT_PUBLIC_ORIGIN` 只在首次启动时导入一次，之后修改环境变量不会覆盖面板中的配置，删除的地址也不会被重新导入。

首次就想通过公开域名访问时，可以在 `.env` 预填：

```dotenv
CLINAVAT_ORIGIN=https://clinavat.example.com,https://clinavat.example.net   # 宿主机部署
CLINAVAT_PUBLIC_ORIGIN=https://clinavat.example.com,https://clinavat.example.net   # Compose 部署
CLINAVAT_COOKIE_SECURE=true
```

### 多层代理

一种常见的入口是：浏览器 HTTPS → 上层反向代理（终止 TLS）→ 网关内网端口 → 号池机 Web 入口。此时：

1. 上层代理用 HTTP 访问网关的 `8080` 端口，网关再转发到号池机的同一端口。
2. 号池机环境文件中把 `CLINAVAT_WEB_BIND` 设为网关能访问到的内网地址，并设 `CLINAVAT_COOKIE_SECURE=true`。
3. 在管理面板添加浏览器实际访问的 HTTPS 地址。

每一层代理都需要：

- 保留原始的 `Host` 和 `Origin` 请求头，并透传 `/api/mcp` 所需的 `Authorization`、`Mcp-Session-Id` 与 `MCP-Protocol-Version` 头；
- 转发 WebSocket 的 `Upgrade` / `Connection` 头；
- 对 SSE（`/api/events` 与 `/api/mcp`）禁用响应压缩、缓冲和缓存，并设置足够长的连接超时：内置 [`deploy/clinavat.Caddyfile`](../deploy/clinavat.Caddyfile) 已通过 `@compressible not path /api/events /api/mcp` 排除压缩并配置 `flush_interval -1`；上层 Nginx 需开启 `proxy_buffering off;` 与 `proxy_cache off;`，并确保不对 `/api/mcp` 的 `text/event-stream` 响应做 gzip/zstd 压缩缓冲，否则外部 MCP 客户端的 Streamable HTTP 事件流与保活心跳会被代理层攒批阻塞。

可参考 [上层 Nginx 示例](../deploy/nginx-upstream.conf.example)，按注释替换域名和网关地址后合并到现有 HTTPS 站点，其中的 `map` 需放在 `http` 块。

### 桌面客户端主动 SSH 接入

Windows / macOS 桌面客户端通过反向 SSH 隧道接入 Hub，提供以下两种传输方式：

- **默认：WSS 443 隧道（`/api/client-devices/tunnel`）**（推荐，开箱即用）：复用现有 HTTPS 443 入口，可直接穿透 Cloudflare 与上层 Nginx 反向代理，**无需修改网关端口映射，也无需在宿主机对外放行 `2222` 端口**。请确认上层 Nginx/反向代理已保留 WebSocket 的 `Upgrade` / `Connection` 请求头并设置长读写超时（`proxy_read_timeout 3600s;`、`proxy_send_timeout 3600s;`，参见 [上层 Nginx 示例](../deploy/nginx-upstream.conf.example)）；底层链路通过 15 秒 SSH keepalive 保活。
- **可选：原生 TCP 直连（默认 `2222`）**：仅在客户端位于同一局域网直连号池机，或公网环境已在网关配置 TCP DNAT 端口映射时使用。如需为客户端下发独立直连主机名/IP，可在环境文件中设置 `CLINAVAT_CLIENT_SSH_HOST`（端口为 `CLINAVAT_CLIENT_SSH_PORT`，默认 `2222`）：
  1. **网关 DNAT 映射**：在管理面板「网关」的端口映射中新增规则，或在网关上使用 `gwctl.py` 的 `forwards.put` 下发（如 `[{"proto": "tcp", "port": 2222, "to_port": 2222, "note": "client-ssh"}]`，生效后按提示 `confirm`）。**严禁手工编辑 `/etc/clinavat-gw/rendered/guard.nft`**，否则会被控制器识别为配置漂移并在后续渲染时覆盖。
  2. **Compose 部署提醒**：`compose.yaml` 默认仅发布 Web 入口端口；启用原生 TCP 直连时，需把 `CLINAVAT_CLIENT_SSH_PORT`（与可选的 `CLINAVAT_CLIENT_SSH_HOST`）传入 `hub` 服务，并为 `hub` 补充对应的宿主机端口映射（例如 `${CLINAVAT_CLIENT_SSH_PORT:-2222}:${CLINAVAT_CLIENT_SSH_PORT:-2222}`）。
  3. **宿主机防火墙放行（显式 opt-in）**：默认的 `host-commands.sh apply` / `check` 不会自动开放外部 `2222` 端口；启用原生 TCP 直连时，由 root 在宿主机按需执行：

```bash
# 指定外部或内网 zone（如 cv-lan 或 public）；若仅通过网关 DNAT 进入，建议附加 --source 限制来源 CIDR
sudo bash deploy/lxd/host-commands.sh apply-client-ssh --zone <zone> [--client-ssh-port 2222] [--source 10.10.10.1/32]
sudo bash deploy/lxd/host-commands.sh check-client-ssh --zone <zone> [--client-ssh-port 2222] [--source 10.10.10.1/32]
```

> **安全红线**：`cv-users`（firewalld 隔离区）与 `clinavat-egress`（LXD 出站 ACL）是隔离用户虚拟机访问宿主机的边界，**严禁将 `2222`（`CLINAVAT_CLIENT_SSH_PORT`）放行给 `cv-users` 或加入 `clinavat-egress`**。上述 `apply-client-ssh` / `check-client-ssh` 命令仅操作外部/内网 zone，不会修改 `clinavat-egress`，并会自动拒绝 `cv-users`；若宿主机启用 `ufw`，脚本会输出对应的 `sudo ufw allow` 建议命令。

### MCP 运行模式与安全边界

双向 MCP 在不同执行模式（`CLINAVAT_EXECUTION_HOST`）下的隔离与网络边界不同，详见[MCP 服务器与外部接入](agents.md#mcp-服务器与外部接入)：

- **`LXD` 隔离模式（`CLINAVAT_EXECUTION_HOST=lxd`）**：
  - **远程 HTTP/SSE MCP 经用户工作区容器出站**：Hub 宿主机不会直接连接用户配置的远程 MCP URL，而是在该用户的**专属工作区容器**内启动常驻薄代理进程（URL 与解密后的请求头仅通过标准输入首行传入，不出现在命令行参数中），由工作区容器对外发起 Streamable HTTP / SSE 请求。远程 MCP 流量因此受该工作区容器的网络隔离和上游网关规则约束，无法探测 Hub 宿主机环回地址或管理内网；若上游网关启用了按来源绑定出口策略，使用前需已为该工作区容器绑定出口节点（或配置了默认工作区出口）。
  - **工作区本地 stdio MCP（`workspace`）**：同样运行在该用户专属的工作区容器内，按需挂载当前项目镜像目录（Plan 模式、只读子智能体与 Super Agent 下以只读方式挂载），普通成员可直接使用。
- **`process` 宿主机模式（`CLINAVAT_EXECUTION_HOST=process`，默认）**：
  - **远程 HTTP/SSE MCP 固定 IP 防 SSRF**：请求由 Hub 进程直连发起，连接前通过目标网络策略（`targetPolicy`）解析并分类地址，并在底层 HTTP/HTTPS Socket `lookup` 阶段**固定已校验的 IPv4 地址**，防止 DNS 重绑定攻击。普通成员添加的个人远程 MCP 服务器**禁止访问私有/内网地址**；仅管理员创建的全局共享远程 MCP 服务器允许连接内网地址。
  - **工作区本机 stdio MCP（`workspace`）默认仅管理员可用**：由于宿主机模式下 `workspace` 进程会以 Hub 同一系统用户在宿主机直接执行（可触及宿主机文件与环境），管理面板中的 `allowUserWorkspaceStdio` 默认关闭，仅管理员可配置和运行；普通成员仍可在自己的 SSH 开发机或桌面客户端上运行 `ssh` / `client` 本地 stdio MCP。
- **入站 `/api/mcp` 边界**：仅接受 `Authorization: Bearer cv_pat_...` 个人访问令牌（服务端仅存 SHA-256 哈希），完全忽略浏览器 Cookie，消除环境凭据 CSRF 面；吊销令牌、停用账号或关闭管理面板中的 `allowInboundServer` / `enabled` 开关会立即切断对应活跃连接。

## 数据与备份

需要备份的内容：

- `CLINAVAT_DATA_DIR`（Compose 为 `data` 卷）：SQLite 数据库、加密的 SSH 私钥、槽位授权、用户会话数据；
- `CLINAVAT_WORKSPACE_DIR`（Compose 为 `workspaces` 卷）：项目镜像；
- 环境文件中的 `CLINAVAT_MASTER_KEY`。

备份前先停止 Hub。不要只复制正在运行的 SQLite 主文件，否则会漏掉 WAL 中的数据。在新机器恢复时，必须同时恢复数据和原主密钥。

数据库、槽位、项目和会话中记录了绝对路径，SSH / Mutagen 配置也和数据目录位置有关。**更换数据目录位置时必须一起迁移这些路径**；直接换成一个空的数据目录会看到全新的初始化页面。

`docker compose down` 会保留数据，`docker compose down -v` 会**删除**数据卷。

### 从 Compose 迁移到宿主机部署

1. 停止 Hub，完整备份持久卷和原环境文件。
2. 把卷中的数据恢复到宿主机的数据目录，修正文件所有者。
3. 按上文完成宿主机部署并验证。
4. 用 `podman compose down`（不加 `-v`）停用容器，保留旧卷和备份。

## 不中断任务的发布

宿主机部署的线上文件位于运行目录（默认 `~/.local/lib/clinavat`）的 `backend/dist` 和 `frontend/dist`。构建脚本总是在全新的克隆里安装依赖、检查和构建，工作区的 `node_modules`、Git 配置和 hooks 都不会参与。默认只构建指定的提交；加 `--working-tree` 时，构建 HEAD 加上工作区里的全部修改，不需要先提交。

```bash
scripts=~/.local/lib/clinavat/deploy
node $scripts/build-release.mjs --repo <项目目录> <提交>       # 输出下面用到的路径
node $scripts/build-release.mjs --repo <项目目录> --working-tree   # 或：不提交，按工作区现状构建
node --no-warnings $scripts/release.mjs status
node --no-warnings $scripts/release.mjs publish <暂存目录>
node --no-warnings $scripts/release.mjs publish <暂存目录> --wait   # 忙时转入后台，空闲后自动发布
# 依赖或部署脚本也有变化时，改用完整安装（会重启服务）：
node $scripts/host.mjs install --source <源码目录>
```

`--working-tree` 的范围和 `git status` 看到的一致：已跟踪文件的修改和删除，以及未被 `.gitignore` 忽略的新文件。脚本只复制这些文件的内容，不在仓库里执行任何 Git 配置的命令。补充说明：

- **没有经过提交审阅**：构建的是执行那一刻工作区的内容，包括智能体刚写入的修改。构建会运行其中的 `package.json` 脚本和构建配置，权限与运行 Hub 的用户相同。
- **留档**：构建成功后，与 HEAD 的差异保存为 `~/.local/state/clinavat/releases/<HEAD>-worktree-<摘要>.patch`，源码和暂存目录名带同样的后缀。工作区与 HEAD 相同时，按该提交构建，名称不带后缀。
- **一致性**：智能体还在修改文件时，可能构建到改了一半的版本。先等相关对话结束；检查或构建失败时不会留下任何输出。

在运行 Clinavat 的宿主机上，以服务所属用户运行 `release.mjs`。即使通过 `sudo -u` 等非登录方式调用，脚本也会查找该用户的本机 systemd 管理器。若部署目录通过多个挂载路径可见，请在 `hub.env` 中把 `CLINAVAT_INSTALL_DIR` 设为服务实际使用的路径，并把 `CLINAVAT_RELEASE_DIR` 设在同一挂载下，以便发布时原子替换目录。

发布脚本的行为：

- **只在空闲时发布**：有任何运行中的对话、待处理的审批或账号切换进程时，脚本不做任何改动，返回退出码 `75`，稍后重试即可。
- **等待空闲后发布**：加 `--wait` 时，空闲则立即发布；忙时输出 `{"state":"scheduled",…}` 并以 `0` 退出，由 systemd 用户单元 `clinavat-release-wait.service` 在后台每 15 秒检查一次，空闲后自动发布（断开 SSH 不受影响）。同一时间只能有一个等待中的发布，此时再执行 `publish` 会被拒绝。`status` 的 `pendingRelease` 显示等待中的发布，`release.mjs cancel` 取消它（如果已经开始发布，会像按 Ctrl-C 一样回滚）。发布结果和失败原因用 `journalctl --user -u clinavat-release-wait` 查看；遇到退出码 `75` 以外的错误时，后台任务结束，不再重试。
- **防止发布途中有新任务**：空闲时先在数据库中设置发布锁，阻止新任务启动，再更新并重启服务。
- **自动验证和回滚**：发布后检查后端健康接口和前端页面；失败时自动恢复旧版本。旧版本保存在 `~/.local/state/clinavat/releases/<发布编号>/previous`，需要手动回滚时把这个目录传给同一个 `publish` 命令。

只更新前端时，在 `publish` 命令后加 `--frontend-only`：只重启 Web 入口，Hub 和正在进行的额度查询不受影响。此时暂存目录中的 `backend/` 必须与线上 `backend/dist/` 完全一致（可以直接复制线上文件）。这种发布的 `previous/` 只包含前端；回滚时把旧 `frontend/` 和当前线上后端复制到新的暂存目录，再用同样的选项发布。

如果发布进程被意外终止，发布锁会保留，以免不完整的版本接收任务。按 `~/.local/state/clinavat/releases/<发布编号>/release.json` 恢复前后端构建并确认服务正常后，执行 `node deploy/release.mjs unblock` 解除。

## 重置管理员密码

有服务器或容器的运维权限时，可以用本地命令重置管理员密码。命令需要交互式终端，会隐藏输入并要求输入两次（12–256 个字符）；密码不能通过参数或环境变量传入。只修改密码，不影响账号、槽位、项目、对话和 SSH 密钥。

宿主机部署，在项目根目录执行：

```bash
npm run build -w backend   # 更新源码后先构建
npm run admin:reset-password -- --username '管理员用户名'
npm run admin:reset-password -- --list    # 忘记用户名时，列出所有管理员
# 数据目录与当前环境文件不同时，用绝对路径指定：
npm run admin:reset-password -- --username '管理员用户名' --data-dir '/实际数据目录'
```

命令读取环境文件（默认 `~/.config/clinavat/hub.env`）来确定数据目录，不需要主密钥，也不会初始化空数据库。请用运行 Hub 的系统用户执行。

Docker / Podman 部署（镜像需包含最新构建）：

```bash
docker compose exec hub node backend/dist/reset-admin-password.js --username '管理员用户名'
docker compose exec hub node backend/dist/reset-admin-password.js --list
```

不要给 `exec` 加 `-T`，命令需要交互终端。

重置后，该管理员的所有登录会话立即失效：旧 Cookie 的下一次请求会被拒绝，已打开的事件流和终端在 15 秒内断开。如需立即断开所有连接，可以重启 Hub（`systemctl --user restart clinavat-hub.service` 或 `docker compose restart hub`），但这会同时中断其他用户正在运行的任务。
