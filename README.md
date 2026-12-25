# Clinavat

**Clinavat**（CLI in a vat）是一个多人共用的网页版 AI 编程工作台。它在服务器上运行官方的 Claude Code、Codex 和 Antigravity CLI，让团队成员在浏览器里与智能体对话，而代码的构建、测试和命令执行发生在每个人自己的开发机上。

- **使用官方 CLI**：不做 API 转换，智能体就是原版的 Claude Code / Codex / Antigravity，会话可以随时恢复。
- **账号集中管理**：管理员登录若干个 CLI 账号（称为“槽位”），再分配给成员使用。
- **代码留在开发机**：服务器上只保存一份同步副本，命令通过 SSH 回到开发机执行。

## 工作原理

```text
 浏览器 ──HTTPS──▶ Web 入口（Caddy / Nginx）──▶ Hub（后端）
                                                 │ 启动官方 CLI
                                                 ▼
                     Claude Code / Codex / Antigravity（使用槽位中的账号）
                                │ 读写源码           │ 执行命令
                                ▼                    ▼
                         项目镜像（服务器）  ◀─Mutagen─▶  开发机（SSH）
```

1. 用户在网页发送消息，Hub 用对话所选槽位的账号启动官方 CLI。
2. CLI 在服务器上的**项目镜像**里读取和修改源码；镜像由 Mutagen 与开发机上的真实目录双向同步。
3. CLI 需要执行构建、测试、Git 等命令时，命令经 `remote-shell` 转发到开发机执行。执行前后都会等待同步完成，保证两边文件一致。
4. 输出通过 SSE 实时推送到网页；需要用户确认的操作会在网页上弹出审批。

管理员还可以使用**本机开发机**：直接打开服务器上的目录，不经过 SSH 和同步。

### 术语

| 术语 | 含义 |
| --- | --- |
| 号池机 | 运行 Clinavat 和官方 CLI 的服务器 |
| Hub | Clinavat 的后端服务（Fastify + SQLite） |
| 槽位 | 一个已登录的 Claude Code、Codex 或 Antigravity 账号；每个槽位只对应一种 CLI |
| 开发机 | 实际存放代码、执行命令的机器，通过 SSH 连接；也可以是号池机本机 |
| 项目 | 开发机上的一个代码目录 |
| 项目镜像 | 号池机上该目录的同步副本，CLI 直接在这里读写文件 |
| 对话 | 一次与智能体的会话，对应一个官方 CLI 原生会话 |

## 主要功能

- **账号与权限**：首次访问时创建管理员；管理员创建成员并分配槽位。登录使用 HttpOnly Cookie，并有来源校验和登录限流。同一槽位同一时间只能被一位用户使用，同一用户可以同时开多个对话。
- **Claude 自动账号**：按授权与最新订阅额度选择账号，遇到明确的订阅额度拒绝后安全交接并恢复原生会话，保留模型设置和排队消息；也可固定账号。Codex 和 Antigravity 保持手动选择。
- **开发机**：每个用户有独立的 SSH 密钥（加密保存），支持导入私钥、跳板机、主机指纹校验。
- **对话**：流式输出、工具调用卡片、网页审批、暂停 / 继续 / 停止、归档、从任意一轮分支，服务重启后可恢复；每个对话可以单独选择槽位、模型、思考强度和权限模式。消息中的 Mermaid 和 flowchart.js 流程图直接渲染，过长的提问默认折叠。
- **原生交互**：Plan 模式、规划提问、`/` 命令、`@` 引用文件、Codex Goal、上下文压缩。
- **双向 MCP**：Claude Code、Codex、Antigravity 与自定义 API（Pi）四引擎均可调用远程 Streamable HTTP / SSE，以及运行在桌面客户端、SSH 开发机或工作区环境内的本地 stdio MCP 服务器，统一接入网页审批与只读护栏；同时可通过 `/api/mcp` 与个人访问令牌（PAT）将项目文件、搜索、Git、命令执行与会话控制能力对外暴露给外部 IDE 和 CLI。
- **工作台**：文件预览、上传文件和文件夹、在线编辑文本文件、Git 状态与 Diff、网页终端（xterm.js）、账号额度与订阅期限显示、额度重置、Token 用量统计、对话大纲导航，适配手机。
- **管理面板**：用户、槽位、开发机、MCP 全局策略与共享预设、站点外观与登录页定制、公开访问地址、上游网关。
- **客户端**：macOS、Windows、Android、iOS 客户端打开同一份网页版工作台；默认 Hub 地址在打包时指定，运行时可以切换。

## 快速开始

需要 Linux、Node.js 22.13+，以及[部署文档](docs/deployment.md#环境要求)列出的系统工具和官方 CLI。

```bash
install -d -m 700 ~/.config/clinavat && install -m 600 .env.example ~/.config/clinavat/hub.env
openssl rand -hex 32        # 把输出填入 hub.env 的 CLINAVAT_MASTER_KEY，并妥善保存
npm ci
npm run dev
```

打开 `http://localhost:5173`，创建管理员账号（密码至少 12 位）。接下来：

1. 在「管理面板 → 槽位管理」创建槽位，并按页面提示登录官方 CLI，详见[账号与槽位](docs/accounts.md)。
2. 添加开发机并创建项目，详见[开发机与项目](docs/projects.md)。
3. 在项目中新建对话，开始使用，详见[与智能体对话](docs/agents.md)。

不想安装也可以先体验[在线预览](docs/development.md#在线预览)：它使用同一份前端和模拟数据，可托管在 GitHub Pages 上。

## 文档

| 文档 | 内容 |
| --- | --- |
| [部署与运维](docs/deployment.md) | 宿主机 / Docker 部署、配置项、公开访问、备份、不中断任务的发布、重置管理员密码 |
| [虚拟机隔离](docs/vm-isolation.md) | 用户隔离的架构、隔离边界、LXD 环境与实施计划 |
| [账号与槽位](docs/accounts.md) | 创建用户和槽位、登录 CLI、切换账号、额度与订阅信息、用量统计、凭据存放 |
| [开发机与项目](docs/projects.md) | SSH / 跳板机、三种项目模式、同步与排除规则 |
| [与智能体对话](docs/agents.md) | 命令与快捷键、暂停与 Goal、权限模式、双向 MCP 接入、命令如何在开发机执行 |
| [登录页自定义](docs/login-customization.md) | 品牌、配色和整页登录页模板 |
| [客户端](docs/client.md) | 桌面与移动客户端的工作方式、Hub 地址配置、构建与平台差异 |
| [技术路线](docs/roadmap.md) | 下一阶段：在 Windows / macOS 电脑上作为本机开发机 |
| [开发指南](docs/development.md) | 本地开发、在线预览、目录结构、验证记录 |
| [网关控制面](deploy/gateway/README.md) | 上游 sing-box 网关的安装与变更 |

## 安全边界

每个用户拥有独立的 HOME 目录和路径校验，但所有用户的 CLI 都以同一个系统用户运行，没有独立的 Linux 用户、容器或网络隔离。**Clinavat 适合互相信任的团队**；面向不受信任的用户开放前，需要额外加上操作系统级隔离。

多人共用订阅账号须遵守提供方的服务条款。本项目无法保证网络出口或原生 CLI 能避免账号风控。
