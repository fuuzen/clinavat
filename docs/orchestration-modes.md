# 多智能体高级编排模式设计（`/boost`、`/swarm`、`/teamwork`）

本文档定义 Clinavat 原生实现的三种高级多智能体编排模式——`/boost`、`/swarm`、`/teamwork`——的架构、数据模型、状态机、MCP 工具协议、HTTP/SSE 接口、安全边界与分阶段落地方案。

三者均构建在 Clinavat 现有的跨引擎编排底座之上（Claude Code / Codex / Antigravity 统一可用），严格复用现有 Git Worktree 隔离、开发机同步 / 客户端直连、权限审批卡片、并发限额与槽位额度调度机制。

---

## 1. 定位对照与跨引擎统一架构

| 模式 | 目标场景 | 核心机制 | 主要复用底座 | 新增核心原语 |
| --- | --- | --- | --- | --- |
| **`/boost`** | 疑难 Bug、竞态条件、高风险单点重构 | Hub 托管多阶段「取证 → 实施 → 常规审查 + 对抗反证」流水线 | Worktree、`ReviewLoops` 思路、交付检查、内置名册 | `challenger` 角色、`boost_runs` 状态机与阶段进度卡片 |
| **`/swarm`** | 可拆分为多条独立轨迹的中大型并行任务 | 共享公共消息板 + 零 Token 休眠 + `@mention` 横向唤醒 + 停滞哨兵 | Worktree、跨引擎槽位调度、`Monitors`、子对话面板 | `swarms` / `swarm_members` / `swarm_posts`、`swarm_*` MCP 工具、实时蜂群看板 |
| **`/teamwork`** | 跨小时/跨天的大型迁移、整模块重构 | 范围访谈 → 规格/里程碑人工审批 → 分里程碑隔离推进 → 三方审计门禁 | Worktree、内置名册、项目记忆、分支合并 | `critic` / `auditor` 角色、`teamwork_runs` / `teamwork_milestones` 可重启恢复状态机、审批与审计台 |

### 统一接入原则

1. **全引擎统一入口**：任意非归档、非子对话会话（Claude / Codex / Antigravity）均支持 `/boost`、`/swarm`、`/teamwork`；前端与后端按统一命令路由，不依赖单一 CLI 的私有协议。
2. **统一面板与事件总线**：复用现有的 `GET /api/sessions/:id/agents` 与 SSE `agents` 事件（`AgentPanelView`），增量扩展 `boost`、`swarm`、`teamwork` 三个字段，自动继承断线重连和权限隔离。
3. **统一安全与限额边界**：
   - 子智能体授权上限不超过主对话（`childPermissionMode`）；
   - 严格遵守管理员配置的 `runningPerMaster`、`runningPerUser`、`worktreeWritersPerMaster`、`sharedWritersPerMaster` 限额；
   - 所有跨智能体文本（反证报告、`@mention` 帖子、审计结论）均包裹在专用 XML 标签内，声明为不可信数据，不传递用户授权；
   - 维护模式下禁止启动新的编排运行；主面板「全部停止（`stopAll`）」同步中止进行中的 Boost / Swarm / Teamwork 及其关联子智能体。
4. **内置专职名册演进**（`backend/src/orchestration/profiles/templates.ts`）：
   - 保留现有 4 个：`explorer`、`coder`、`verifier`、`monitor`；
   - 阶段一新增：**`challenger`**（只读、优先异构模型）：对抗式反证者，专注构造边界条件、并发/故障路径与假设漏洞；
   - 阶段三新增：**`critic`**（只读、优先异构模型，架构/契约/完整性评审）与 **`auditor`**（只读、优先异构模型，验收标准逐条勾稽与命令输出证据核验）。
   - 启动迁移通过 `INSERT OR IGNORE` 注入既有用户，不覆盖用户自定义项。

---

## 2. 阶段一：`/boost`（深度推理与对抗反证流水线）

### 2.1 状态机

```mermaid
stateDiagram-v2
    [*] --> investigating: POST /api/sessions/:id/boost
    investigating --> implementing: explorer 诊断完成
    implementing --> challenging: coder 完成 + 交付检查通过
    challenging --> implementing: 任一方 Blocker/High 且 round < max_rounds
    challenging --> escalated: 任一方 Blocker/High 且达到 max_rounds
    challenging --> finished: verifier 与 challenger 均 PASS
    investigating --> stopped: 用户停止 / 服务重启
    implementing --> stopped: 用户停止 / 服务重启
    challenging --> stopped: 用户停止 / 服务重启
    investigating --> error: 子智能体异常
    implementing --> error: 子智能体异常
    challenging --> error: 子智能体异常
```

### 2.2 数据模型

新增表 `boost_runs`：

```sql
CREATE TABLE IF NOT EXISTS boost_runs (
  id TEXT PRIMARY KEY,
  master_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  problem TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK(status IN ('running','completed','escalated','stopped','error')),
  phase TEXT NOT NULL DEFAULT 'investigating'
    CHECK(phase IN ('investigating','implementing','challenging','finished')),
  round INTEGER NOT NULL DEFAULT 1,
  max_rounds INTEGER NOT NULL DEFAULT 2,
  explorer_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  coder_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  verifier_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  challenger_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  summary TEXT,
  detail TEXT,
  events TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS boost_runs_master ON boost_runs(master_session_id, created_at);
```

### 2.3 执行流程

1. **`investigating`（深度取证）**：派生只读 `explorer`（一次性 `ephemeral`），分析难题根因、定位精确文件路径与行号、给出复现/验证方式与边界风险。
2. **`implementing`（隔离实施）**：在独立 Git worktree 中派生可写 `coder`，传入用户难题与取证结论（返工轮附带 `verifier` 和 `challenger` 的 Blocker/High 原文）。完成后若项目配置了 `review_checks`，由 Hub 在 worktree 根执行交付检查，失败则自动退回 `coder`（最多 2 次）。
3. **`challenging`（常规验收 + 对抗反证双轨并行）**：
   - 并行派生 `verifier`（检查正确性、构建、回归与需求满足度）与 `challenger`（对抗式破坏审查，尝试证伪修复方案、寻找竞态、边界与状态不一致）。
   - 两者均须返回结构化 `<boost_verdict>` 块（`verdict: PASS | NEEDS FIX`，按 `Blocker / High / Medium / Low` 列出问题）。
   - 均无 Blocker/High 即判定 `completed`，保留已验证的 worktree 分支供一键合并，并向主对话投递结构化攻关报告（自动归档只读诊断/审查子对话）。
   - 若存在 Blocker/High 且未超过 `max_rounds`，回退至 `implementing` 返工；达上限则置为 `escalated` 并向主对话汇报分歧，等待用户或主智能体决定。

### 2.4 HTTP 接口与前端交互

- **斜杠命令**：`/boost [rounds=1..3] <难题描述>`（需 Normal 模式，非归档、非子对话）。
- **REST API**：
  - `POST /api/sessions/:id/boost`：`{ problem: string, maxRounds?: number }`
  - `POST /api/sessions/:id/boost/:boostId/stop`
- **前端组件**：
  - `AgentPanel` 新增「攻关（Boost）」页签；
  - `BoostCard.tsx`：4 阶段状态条、关联子智能体（取证/编码/审查/反证）快捷跳转、阶段事件日志、工作分支一键合并与中止按钮。

---

## 3. 阶段二：`/swarm`（共享消息板与 `@mention` 横向协作蜂群）

### 3.1 架构与唤醒模型

```mermaid
flowchart LR
    U["用户 / 协调者 (Master)"] -->|"swarm_manage(add/overview/kill/finish)"| Hub["SwarmService (Hub)"]
    U -->|"swarm_post(@worker-1 ...)"| Board["共享消息板 (swarm_posts)"]
    W1["Worker 1 (worktree)"] -->|"swarm_post(@verifier ...)"| Board
    W2["Verifier (read-only)"] -->|"swarm_post(@worker-1 / @coordinator)"| Board
    Board -->|"@mention 路由唤醒 (零 Token 休眠)"| W1
    Board -->|"@mention 路由唤醒"| W2
    Board -->|"@coordinator 唤醒汇总"| U
    Watch["Hub 停滞哨兵"] -->|"全员休眠超时 → @coordinator"| Board
```

### 3.2 数据模型

1. `sessions` 表新增列：`swarm_id TEXT REFERENCES swarms(id) ON DELETE SET NULL`（标记属于蜂群的子对话；Codex 动态工具位掩码 `native_inspect_tools` 分配 `bit 3 = 8` 表示蜂群成员工具集）。
2. 新增三张表：

```sql
CREATE TABLE IF NOT EXISTS swarms (
  id TEXT PRIMARY KEY,
  master_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','completed','stopped')),
  overview_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS swarms_master ON swarms(master_session_id, created_at);

CREATE TABLE IF NOT EXISTS swarm_members (
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'worker',
  state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('working','waiting','stopped','killed')),
  added_by TEXT NOT NULL DEFAULT 'coordinator',
  brief TEXT NOT NULL,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(swarm_id, name)
);
CREATE INDEX IF NOT EXISTS swarm_members_session ON swarm_members(session_id);

CREATE TABLE IF NOT EXISTS swarm_posts (
  id TEXT PRIMARY KEY,
  swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  author TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(swarm_id, seq)
);
CREATE INDEX IF NOT EXISTS swarm_posts_swarm ON swarm_posts(swarm_id, seq);
```

### 3.3 MCP 工具协议

- **仅协调者（主对话，开启编排可用）**：
  - `swarm_manage`：
    - `action="init"`：创建或更新当前对话的活跃 Swarm（`title`, `goal`）。
    - `action="add"`：添加一个命名成员或通过 `tasks: string[]` 批量分片派生 `<name>-1..k`；可指定 `profile` / `engine` / `model` / `effort` / `access` / `isolation` / `directory` / `brief`；创建后自动向消息板发布 `@<name>` 初始任务帖并唤醒。
    - `action="update_overview"`：更新顶部 `Overview` 进度（`done`, `total`, `blocked`, `threads` 最多 6 条工作流线程）。
    - `action="status"`：查看成员状态、未读帖与当前进度。
    - `action="kill"`：停止并标记指定成员为 `killed`（保留未合并 worktree 提醒）。
    - `action="finish"`：标记 Swarm 完成并写入结项帖。
- **协调者 + 所有 Swarm 成员共享**：
  - `swarm_post`：`{ content: string }`
    - 解析正文中的 `@name`（自动跳过代码块与行内代码）；
    - **防死锁校验**：拒绝未加引号的占位符 `@mention` / `@name` / `@worker`；对未知或已 `killed` 成员名返回明确警告而不静默丢弃；
    - 合法 `@member` 自动向目标成员投递未读消息板增量并唤醒（`mode='queue'`，零 Token 空闲状态仅在被 `@` 时唤醒）；`@coordinator` 唤醒主对话；`@all` 仅协调者与用户可用。
    - 防风暴护栏：单帖最多同时触发 4 个唤醒，单个 Swarm 总帖数上限 200，禁止成员自我 `@` 死循环。
  - `swarm_read`：`{ sinceSeq?: number, member?: string, limit?: number }`
    - 返回消息板增量帖子并更新该成员的 `last_read_seq`。

### 3.4 停滞看门狗（零 Token 状态检测）

- `SwarmService` 在 Hub 侧维护轻量定时器（每 60 秒检查一次活跃 Swarm）：若所有非 `killed` 成员均处于 `waiting` 且距上一条帖子超过 90 秒（且尚未发送过本轮停滞提醒），由 `system` 在消息板自动发帖 `@coordinator` 提醒检查是否死锁或已可收尾。

### 3.5 HTTP 接口与前端交互

- **斜杠命令**：`/swarm <任务目标>`（自动确保主对话具备编排权限、初始化 Swarm 并给协调者发送 Swarm 启动引导）。
- **REST API**：
  - `POST /api/sessions/:id/swarm`：`{ goal: string, title?: string }`
  - `POST /api/sessions/:id/swarm/:swarmId/posts`：`{ content: string }`（人工直接发帖 `@member` / `@coordinator` / `@all` 插话）
  - `POST /api/sessions/:id/swarm/:swarmId/stop`
- **前端组件**：
  - `AgentPanel` 新增「蜂群（Swarm）」页签；
  - `SwarmBoardPanel.tsx`：顶部 `Overview` 进度与线程胶囊 + `Roster` 成员栏（状态/模型/筛选/点开子对话）+ `Posts` 实时帖子流（高亮 `@mention`）+ 底部人工插话发帖输入框。

---

## 4. 阶段三：`/teamwork`（范围访谈、里程碑门禁与多层审计团队）

### 4.1 可重启恢复的状态机

```mermaid
stateDiagram-v2
    [*] --> interviewing: POST /api/sessions/:id/teamwork
    [*] --> planning: skipInterview=true
    interviewing --> planning: 用户提交访谈答案
    planning --> awaiting_approval: 生成规格书与里程碑清单
    awaiting_approval --> planning: 用户要求修订 (feedback)
    awaiting_approval --> executing: 用户批准计划
    executing --> auditing: 里程碑 Mk 编码完成 + 交付检查通过
    auditing --> executing: 审计有 Blocker/High 且轮次未满
    auditing --> paused: 审计超限 / 服务重启中断
    auditing --> executing: 审计全员 PASS 且有后续里程碑
    auditing --> completed: 最后一个里程碑审计 PASS
    paused --> executing: 用户点击继续执行
    executing --> paused: 用户暂停 / 服务重启
```

### 4.2 数据模型

```sql
CREATE TABLE IF NOT EXISTS teamwork_runs (
  id TEXT PRIMARY KEY,
  master_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  objective TEXT NOT NULL,
  skip_interview INTEGER NOT NULL DEFAULT 0 CHECK(skip_interview IN (0,1)),
  status TEXT NOT NULL DEFAULT 'interviewing'
    CHECK(status IN ('interviewing','planning','awaiting_approval','executing','auditing','paused','completed','stopped','error')),
  interview_questions TEXT,
  interview_answers TEXT,
  spec_markdown TEXT,
  current_milestone_seq INTEGER,
  summary TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS teamwork_runs_master ON teamwork_runs(master_session_id, created_at);

CREATE TABLE IF NOT EXISTS teamwork_milestones (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES teamwork_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  scope TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  checks TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','executing','auditing','passed','failed','skipped')),
  coder_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  audit_round INTEGER NOT NULL DEFAULT 0,
  max_audit_rounds INTEGER NOT NULL DEFAULT 2,
  audit_report TEXT,
  summary TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(run_id, seq)
);
CREATE INDEX IF NOT EXISTS teamwork_milestones_run ON teamwork_milestones(run_id, seq);
```

### 4.3 五阶段流程与三权分立审计

1. **范围访谈（`interviewing`）**：派生只读 `explorer` 结合项目结构产出 3–5 个结构化定界问题（JSON 数组，含 `id`, `question`, `hint`, `defaultAnswer`）；前端展示表单等待用户回答（也可带 `[skip-interview]` 跳过）。
2. **规格与里程碑规划（`planning` → `awaiting_approval`）**：生成正式规格书 Markdown + `M1..Mn` 里程碑列表（含范围、验收红线、检查命令），强制停在 `awaiting_approval` 等待用户批准或带意见退回修订。
3. **分里程碑推进（`executing`）**：按 `M1 → M2 → ...` 顺序推进，为当前里程碑派生独立 worktree `coder`，传入总规格书、前序已完成里程碑摘要与当前里程碑验收标准；完成后运行里程碑/项目交付检查。
4. **多层独立审计（`auditing`）**：并行派生三名独立只读审计员对当前里程碑分支进行交叉把关：
   - **`critic`**：架构一致性、接口契约与代码质量评审；
   - **`challenger`**：对抗边界条件、异常/并发路径与假设反证；
   - **`auditor`**：逐条勾稽验收红线、核对构建/检查命令真实输出证据。
   三方均 `PASS` 后标记里程碑 `passed`（若主干无冲突可自动合并并记录提交，有冲突则暂停交人工/主对话处理），再推进下一里程碑；存在 Blocker/High 且未达轮次上限则自动退回 `coder` 返工。
5. **服务重启断点恢复**：Hub 启动初始化时扫描处于 `planning` / `executing` / `auditing` 的 `teamwork_runs`，自动标记为 `paused` 并注明中断原因；用户点「继续执行」后从当前未完成里程碑无缝恢复，不丢失已通过里程碑与规格书。

### 4.4 HTTP 接口与前端交互

- **斜杠命令**：`/teamwork [skip-interview] <大型项目目标>`
- **REST API**：
  - `POST /api/sessions/:id/teamwork`：`{ objective: string, skipInterview?: boolean }`
  - `POST /api/sessions/:id/teamwork/:runId/interview`：`{ answers: Record<string, string> }`
  - `POST /api/sessions/:id/teamwork/:runId/approve`：`{ action: 'approve' | 'revise', feedback?: string, specMarkdown?: string }`
  - `POST /api/sessions/:id/teamwork/:runId/pause`
  - `POST /api/sessions/:id/teamwork/:runId/resume`
  - `POST /api/sessions/:id/teamwork/:runId/stop`
- **前端组件**：
  - `AgentPanel` 新增「团队（Teamwork）」页签；
  - `TeamworkPanel.tsx`：阶段流转条 + 范围访谈问答表单 + 规格书 Markdown 预览与审批操作 + 里程碑清单（展示 `critic` / `challenger` / `auditor` 三方裁决徽章与详情）+ 暂停/断点恢复/中止按钮。

---

## 5. 目录与模块拆分规划

为遵守模块职责清晰、单目录 5–15 文件、单文件尽量控制在 300–500 行以内的规范，三个阶段按以下目录组织：

- **后端**
  - `backend/src/orchestration/boost/`：`store.ts`、`prompts.ts`、`service.ts`
  - `backend/src/orchestration/swarm/`：`store.ts`、`mentions.ts`、`prompts.ts`、`service.ts`
  - `backend/src/orchestration/teamwork/`：`store.ts`、`prompts.ts`、`audit.ts`、`service.ts`
  - `backend/src/routes/session-modes.ts`：统一承载 `/boost`、`/swarm`、`/teamwork` 的 HTTP 路由，避免 `session-agents.ts` 膨胀。
- **前端**
  - `frontend/src/components/chat/agents/BoostCard.tsx`
  - `frontend/src/components/chat/agents/SwarmBoardPanel.tsx`
  - `frontend/src/components/chat/agents/TeamworkPanel.tsx`
  - `frontend/src/components/chat/agents/useSessionModes.ts`：封装三种模式的 API 动作，保持 `useSessionAgents.ts` 精简。
  - `frontend/src/styles/orchestration-modes.css`：集中存放三种模式面板样式。
