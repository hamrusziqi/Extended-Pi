# 主 Agent 与子 Agent 协作架构设计文档（v3 定稿实施规格）

> 状态：已完成跨文档一致性核查与全部边界冻结，可直接按第 8 节拆分为并行编码任务。
> 架构选型：**独立编排包 `packages/collab`（`@earendil-works/pi-collab`）+ `packages/coding-agent/src/extensions/collab/` 内置扩展适配**，前端交互优先在 **`pi` CLI 交互式 TUI（全屏独立 Overlay 子视图）**落地。
> 配套原子工具规格：[独立 `delete` 工具规格设计文档](tool-delete-design.md) | [独立 `git` 工具规格设计文档](tool-git-design.md)

---

## 1. 设计目标与核心职责模型

1. **多 Session 隔离与跨进程并发边界**
   - 同一进程（SDK / 服务端）可同时运行多个独立主 Session；模型流式响应、子 Agent 注册表、审批队列与每个子 Agent 的独立权限状态严格绑定单个主 Session，互不串台；进程内通过内存级层级文件锁与仓库锁串行化同路径修改。
   - **跨进程并发**：内存级互斥锁仅在单进程内生效；多个独立 `pi` 进程共享同一目录时，不提供跨进程文件锁，依靠三段式落盘前磁盘指纹乐观复检（冲突自动退回重推理）与 Git 自身的 `.git/index.lock` 保证安全。
   - 主 Agent 与每个子 Agent 各自持有独立 `Agent` 实例与 `messages` 历史，杜绝并发 `toolCall`/`toolResult` 交错导致模型 API 400 错误。
2. **主 Agent 全量工具能力与双模式权限矩阵**
   - **主 Agent 始终具备完整工具能力**：任何模式下均**不卸载**主 Agent 的 `read`、`edit`、`write`、`bash`/`powershell`、`grep`、`find`、`ls`、`delete` 等基础能力；其中 `delete` 由内置扩展 `builtin:collab` 以 `defaultActive: true` 默认激活，而精简 8 动作 `git` 写工具以 **`defaultActive: false`** 注册——**单 Agent 模式默认不加载 `git` 工具（零 Schema Token 开销，直接用 `bash` 自由执行 Git 命令），仅在 `/collab on` 或 `--collab` 开启协作模式时动态激活、`/collab off` 时自动卸载**。
   - **模式唯一判定函数 `isCollabActive(session)`**：三份规格文档统一以会话级布尔状态 `session.collabEnabled === true`（仅通过 `/collab [on]` 或 `--collab` 开启，`/collab off` 关闭）作为“是否处于主-子协作模式”的**唯一判定依据**；已进入终态驻留的历史子 Agent 在 `!collabEnabled` 期间处于**只读冻结历史态**（仅可通过 `/agent <id>` 查看历史输出与 `mutatedFiles`，禁止下发新指令运行），亦不会隐式维持协作审批门禁。
   - **默认单 Agent 模式（`!isCollabActive(session)`）**：4 个协作路由工具与精简 `git` 工具均未激活；仅主 Agent 运行并通过自带 `read`/`edit`/`write`/`bash` 直接完成任务：
     - **常规本地读写与 `bash` Git 命令免确认直接执行**（仅硬拦 `reset --hard`、`clean -f/-fd`、无路径 `add .|-A|--all`、`push --force|--force-with-lease` 及 `+` 强推 refspec、`checkout -f` / `checkout -- .`、`restore .`、`tag -f`、`stash clear`、`reflog expire`、`gc --prune*` 等整仓高危禁令；交互模式下对 `bash` 里的不可逆丢弃/外发 Git 命令同样弹 `YES / NO` 确认）；
     - **删除门禁与无头兼容（`--allow-delete`）**：交互模式（`hasUI === true`）下，`delete` 工具与 `shell-guard` 语法级识别出的直接/嵌套 Shell 删除命令（不含 `node`/`python` 等通用编程语言脚本内部的文件系统 API 调用）始终强制弹 `YES / NO` 确认；无 UI 非交互单 Agent 模式（`pi -p` / `--mode json`）下，`bash`/`powershell` 保持既有非交互免审行为不破坏现有 CI 清理脚本，而 `delete` 工具默认 fail-closed 报错拒绝（可通过 CLI `--allow-delete` 显式放行）。
   - **主子协作模式（`isCollabActive(session) === true`，仅通过 `/collab` 或 `--collab` 显式开启；禁止与 `-p` / `--mode json` 无 UI 模式同开）**：
     - 动态激活 4 个子 Agent 管理路由工具（`spawn_subagents`、`route_to_subagent`、`discard_subagent`、`list_subagents`）与**精简 8 动作 `git` 写工具**（`commit`、`switch`、`pull`、`push`、`merge`、`rebase`、`resolve`、`restore`，只读 Git 查询回归只读 `bash` 白名单）。
     - **主 Agent 默认职责（通过 `<collab_role>` 系统提示词约束）**：直接对接用户、对用户输入做语义识别、创建或销毁子 Agent、将任务与后续提示词路由分发给对应子 Agent，以及统一执行 [`delete`](tool-delete-design.md)（含承接子 Agent 的 `request_delete` 请求并向全体子 Agent 广播）与整仓 [`git`](tool-git-design.md) 写操作，**默认不亲自下场替代子 Agent 完成具体任务**。
     - **协作模式主 Agent 写、Git 写与非只读 Shell 门禁**：协作模式开启期间，主 Agent 执行 `git` 全部 8 个写动作（或 Shell 非只读 Git 命令）、动用自身的 `edit`/`write` 工具、以及执行非只读白名单的 `bash`/`powershell` 命令，均强制弹出 `YES / NO` 用户确认框（选 `NO` 时置位当轮拒绝标志 `rejectedInCurrentMainTurn = true`，自动短路阻断主 Agent 同轮后续剩余工具调用并当轮立即停机；选 `YES` 锁内复检落盘或执行完成后自动同步失效驻留子 Agent 的 `seenStates` 并写入被动通知）。

   | 能力维度 | 单 Agent 模式（默认） | 主-子协作：主 Agent | 主-子协作：子 Agent |
   | :--- | :--- | :--- | :--- |
   | **访问 `cwd` 及子目录** | 免确认直接访问 | 免确认直接访问 | **免确认直接访问**（经 `realpath` 防符号链接逃逸校验） |
   | **访问 `cwd` 以外其他路径** | 免确认直接访问 | 免确认直接访问 | **向主 Agent 申请访问权限**（`1. Yes[本次协作只读该外部路径]` / `2. 允许该子agent都有访问权限[只读]` / `3. No[立即停止等待]`）；**外部路径仅限只读** |
   | **修改 & 新增文件** | 免确认直接执行 | 强制 `YES / NO` 确认 + 锁内复检 + 广播失效 | **仅限 `cwd` 内具体文件（严禁申请目录路径、严禁改 `cwd` 外文件）**：确认变更范围后按 1~N 个具体文件（含行号范围/摘要）申请权限（`1. Yes[本次协作可改这几个文件]` / `2. 允许该子agent都有修改权限` / `3. No[立即停止等待]`；受保护配置路径不豁免） |
   | **`git` 操作** | **不激活独立 `git` 工具（零 Schema 开销），直接用 `bash` 执行**（高危破坏性禁令硬拦；`hasUI` 下 Shell 不可逆丢弃/外发 Git 弹 `YES / NO`） | **动态激活精简 8 动作 `git` 写工具（全 8 动作强制 `YES / NO` + 仓锁/文件锁 + 广播失效）**；只读 Git 查询走 `bash` 白名单免审 | 物理不挂载 `git` 工具；只读 Git 查询走 `shell-guard` 只读白名单，非只读 Git 命令硬阻断 |
   | **删除文件 / 目录** | **`hasUI` 下 `delete` 与语法级识别的 Shell 删除强制 `YES / NO` 确认**（无 UI `pi -p` 下 `bash` 保持免审，`delete` 工具需 `--allow-delete`） | **`delete` 与识别出的 Shell 删除每次 `YES / NO` 确认**，由主 Agent 统一执行并向全体子 Agent 广播 | 物理不挂载 `delete`（Shell 硬阻断删除）；调 `request_delete` 请主 Agent 确认代删并原地等待广播 |

3. **子 Agent 独立最小权限模型、单子 Agent 终态即刻回收与协作收尾兜底清零**
   - **按单个子 Agent 独立隔离 + 高危配置路径不豁免**：无论是外部路径访问权还是具体文件修改权（包括选项 2 的“允许该子agent都有访问/修改权限”），均严格挂载在**当前单个 `SubagentEntry.permissions`** 上，兄弟子 Agent 之间绝不共享，且绝不写入磁盘 `.jsonl`；工作区内可触发代码执行的高危配置路径（`.husky/**`、`.githooks/**`、`core.hooksPath` 目录、`.pi/**`、`.vscode/**`、`.idea/**`、`.github/workflows/**`、`AGENTS.md`、`CLAUDE.md`）**不受选项 2 全量写豁免覆盖**，修改时仍必须逐文件单独审批。
   - **单子 Agent 进入终态即刻回收 + 整轮协作收尾全量清零**：任一子 Agent 进入 `completed`、`failed` 或 `aborted` 终态的瞬间，协调器**立即清空回收该子 Agent 自身的全部权限**（防止兄弟子 Agent 因存在其他 `paused_rejected` 挂起项而跨轮残留宽权限）；同时在整轮协作收尾完成、主视图按 `Esc` 中止任务、或执行 `/collab off` 关闭协作时，对全会话执行兜底 `revokeAllSubagentPermissions()` 清零（亦支持中途通过 `/collab-reset-approval` 手动立即回收）。
4. **删除权限统一收归主 Agent + 子 Agent `request_delete` 与三级 Shell 守卫**
   - 子 Agent 物理不挂载 `delete`，且 `shell-guard` 对子 Agent 实施**三级分流**（删除命令与 Git 写命令硬阻断；`cwd` 内只读白名单免审批，引用 `cwd` 外路径的只读命令走外部访问权限审批；其余任意 Shell 命令一律逐次弹 YES/NO 审批）。
   - 子 Agent 需删文件/目录时调用 `request_delete({ path, recursive?, reason })` 向主 Agent 发请求并**原地暂停等待**：主 Agent 向用户发起确认 → 用户点 `YES` 后主 Agent 用 `delete` 工具执行（若失败经二次确认后按当前操作系统执行对应平台安全强制删除指令兜底）→ 删除成功后向**所有子 Agent** 广播删除路径及名称（其他挂起子 Agent 只存被动缓冲绝不误唤醒；发起请求的该子 Agent 收到完成回执后**立即自动继续后续任务**）；若用户点 `NO`，该子 Agent 挂起停等用户新命令（或由主 Agent 识别用户新提示词后通过 `route_to_subagent` 路由给它）。
5. **跨平台环境感知 Hook（内存注入 `<runtime_env>`，不改写 `AGENTS.md`）**
   - `session_start` 启动 Hook 探测宿主机真实操作系统（Windows / Linux / macOS）、架构与 Shell 环境（PowerShell 5.1 / pwsh / bash / zsh），在 `before_agent_start` 通过内存区块 `sections.runtime_env` 注入主 Agent，并同步注入所有子 Agent（同时驱动 `delete` 的跨平台系统指令兜底），**绝不修改磁盘 `AGENTS.md` 污染 Git 工作区**。
6. **并发冲突防护、层级写锁与全局锁序**
   - `withFileMutationQueue` 升级为层级路径锁（`exact` | `subtree`），严格遵守“交互弹窗在锁外、执行期外层 `withGitRepoLock` → 内层 `withFileMutationQueue`”锁序；即使子 Agent 已获批某文件的修改权，每次物理落盘前仍执行不可变快照 `expectedState` 三段式校验及写盘成功后不因延迟 `abort` 谎报失败的规则，防止两个已获批子 Agent 并发覆盖同一文件。
7. **选 `NO` 挂起、主视图中止联动与子 Agent 崩溃隔离**
   - 子 Agent 任一权限请求被选 `3. No` 时，仅该子 Agent 立即进入 `paused_rejected` 停止等待，同批兄弟继续跑完后主 Agent 确定性停机；在**主视图按 `Esc` 中止主 Agent** 时，联动中止全部运行中/排队中子 Agent、保留 `mutatedFiles` 审计并立即回收权限。
   - 子 Agent 10 分钟超时按**活跃执行时长**计时（等待审批/删除期间暂停计时）；单子 Agent 崩溃严格故障隔离，强制撤销其审批队首、释放锁与租约、清理尾部残缺 `toolCall`，并将崩溃原因与已落盘 `mutatedFiles` 回报主 Agent 与用户；子 Agent 具备 80% 上下文窗口软水位预警防突然溢出硬崩。
8. **TUI 全屏独立 Overlay 子视图、RPC 降级与跨视图主 Agent 待决预案**
   - 单 Agent 模式且无驻留子 Agent 时隐藏状态条；协作模式下支持全屏 Overlay 切入任意子 Agent 观战与直接输入（运行中 `Enter` 排队、空框二次 `Enter` 安全抢占，Overlay 内按 `Esc` 仅退回主视图不中断主 Agent）。
   - RPC 模式下（`ctx.ui.custom` 返回 `undefined`）审批自动降级为 `ctx.ui.select` 且返回 `undefined` 一律 fail-closed 视为拒绝。
   - 按 `subagentId` 自动保留输入草稿；人在子 Agent 页面时若主 Agent 需要审批或回复，顶栏高亮提醒、不抢焦点、不把弹窗压在底层，按 `Esc`（或 `Alt+A`）即可切回主视图处理。

---

## 2. 包依赖边界与目录结构

```mermaid
flowchart TD
    subgraph Foundations["基础层 (零循环依赖)"]
        AI["@earendil-works/pi-ai"]
        SCHEMA["@earendil-works/pi-schema"]
        AGENT["@earendil-works/pi-agent-core"]
        DIFFDEP["diff (8.0.4)"]
    end

    subgraph CollabPkg["packages/collab (@earendil-works/pi-collab)"]
        HOST["host.ts (CollabHost + 共享审批/观测类型契约)"]
        LOCK["canonical-path.ts + file-mutation-queue.ts (层级锁) + git-paths.ts + git-repo-lock.ts"]
        DIFF["edit-diff.ts (含 splitBom，无 TUI 依赖)"]
        SEEN["seen-state.ts (SeenFileState + DirectoryTreeSnapshot)"]
        ATOMIC["delete-ops.ts (见 tool-delete-design.md) + git-ops.ts (见 tool-git-design.md)"]
        SHELL["shell-guard.ts (词法守卫: 子只读白名单/全审/硬阻断; 主删与Git写拦截)"]
        COORD["approval-queue.ts + coordinator.ts + gated-tools.ts + orchestration-tools.ts"]
    end

    subgraph CodingAgent["packages/coding-agent"]
        CORE_PATCH["极小核心补丁: exec.ts(env)、args.ts/main.ts(--collab)、agent-session.ts(TurnEndEventResult.stop)、interactive-mode.ts(onEditorChange + AppKeybinding 桥接)、virtual-modules.ts"]
        CORE_TOOLS["src/core/tools/ (复用 collab 锁/diff；fail-closed 的 delete.ts 与 git.ts)"]
        EXT_COLLAB["src/extensions/collab/ (index.ts + approval-dialog.ts + subagent-overlay.ts + status-bar.ts)"]
    end

    AI --> AGENT
    SCHEMA --> AGENT
    AGENT --> CollabPkg
    AI --> CollabPkg
    SCHEMA --> CollabPkg
    DIFFDEP --> CollabPkg
    CollabPkg --> CORE_TOOLS
    CollabPkg --> EXT_COLLAB
    CORE_PATCH --> EXT_COLLAB
```

### 2.1 `packages/collab` 源码清单（零反向依赖 `packages/coding-agent`）
- `src/index.ts`：公共 API 与类型导出。
- `src/host.ts`：`CollabHost`、`ApprovalGate`、`ApprovalRequest`、`ApprovalDecision`、`RuntimeEnvInfo`、`CollabEvent`。
- `src/canonical-path.ts`：`canonicalizeFilePath`（委托宿主 `resolvePath` 对齐 `@`/`~`/macOS NFD，Windows 统一小写键）。
- `src/file-mutation-queue.ts`：层级路径互斥锁 `withFileMutationQueue(path, fn, { mode?: "exact" | "subtree" })`（`coding-agent` 重导出）。
- `src/git-paths.ts`、`src/git-repo-lock.ts`、`src/git-ops.ts`：见 [tool-git-design.md](tool-git-design.md)。
- `src/delete-ops.ts`：见 [tool-delete-design.md](tool-delete-design.md)。
- `src/edit-diff.ts`：纯文本匹配、行号区间计算、unified diff 与内置 `splitBom`（`coding-agent` 重导出）。
- `src/seen-state.ts`：`SeenFileState` 与 `DirectoryTreeSnapshot` 模型及版本等价判定。
- `src/shell-guard.ts`：面向模型误操作的保留引号语义分词守卫（按 POSIX / PowerShell 规则解析参数边界而不丢弃引号内字面量，剥离前缀包装器并递归检查静态嵌套 `sh/bash/cmd/pwsh -c`；子 Agent 硬阻断删除与非只读 Git、严格参数级只读白名单免审、其余全部走审批；主 Agent 检测 Shell 删除及协作模式下的非只读命令）。
- `src/approval-queue.ts`：按主 Session 隔离的 FIFO 审批队列（支持按 `subagentId` 精准撤销崩溃/中止子 Agent 的挂起项）。
- `src/gated-tools.ts`：子 Agent 路径边界守卫 `read`/`grep`/`find`/`ls`（`cwd` 内免审采集 `seenStates`、`cwd` 外向主 Agent 申请访问权限）、具体文件批量写权限申请工具 `request_write_access`、受控 `edit`/`write`、`request_delete`、`bash`/`powershell` 包装器，以及主 Agent 协作模式 `edit`/`write`/`git` 写门禁。
- `src/coordinator.ts`：`SessionCoordinator`（子 Agent 注册表、子 Agent 独立权限生命周期与协作完成自动全量回收、`activeOwner` 租约、80% 上下文软水位预警、崩溃隔离、删除/Git 被动广播、安全抢占）。
- `src/orchestration-tools.ts`：`spawn_subagents`、`route_to_subagent`、`discard_subagent`、`list_subagents`。

### 2.2 `packages/coding-agent` 核心极小补丁清单
1. `src/core/exec.ts`：`ExecOptions` 新增 `env?: NodeJS.ProcessEnv` 与 `detachControllingTty?: boolean`（透传 `env` 给 `spawn`；POSIX 下启用 `detachControllingTty: true` 时以 `detached: true` 调用 `setsid` 脱离控制终端 `/dev/tty`，并在超时/中止时对负 PID `-proc.pid` 发送进程组信号防止孤儿进程残留；Windows 下固定 `windowsHide: true` 且不设 `detached: true` 避免弹出闪烁控制台窗口）。
2. `src/core/extensions/types.ts`、`src/core/extensions/runner.ts`、`src/core/agent-session.ts`：
   - `TurnEndEventResult` 独立于 `AgentBeforeSettleEventResult`，新增 `stop?: boolean`；多个扩展监听 `turn_end` 时在 `runner.ts` 按粘性布尔或合并（`shouldStop = shouldStop || handlerResult?.stop === true`），且 `stop: true` 优先于 `continue: true`；
   - `AgentSession` 新增 `_turnStoppedByExtension`，置位时跳过 `_handlePostAgentRun()` 的续跑与 `_runBeforeSettleBoundary()` 直接退出 `_startRun`（下一轮用户输入开始时正常走既有自动压缩检查，不丢失压缩能力），并在 `agent_settled` 携带 `stoppedByExtension: true`；
   - `InteractiveMode` 收到 `agent_settled({ stoppedByExtension: true })` 且存在排队消息时，调用 `restoreQueuedMessagesToEditor({ abort: false })` 将主输入框排队消息安全退回编辑器。
3. `src/cli/args.ts` 与 `src/main.ts`：
   - 原生解析布尔标志 `--collab` 与 `--allow-delete`（加入 `Args`、`RESUME_FLAGS`、`printHelp()`），并在 `main.ts` 显式写入 `extensionFlagValues`；
   - **启动期互斥校验**：若 `--collab` 与 `-p` / `--print` 或 `--mode json`（无交互审批通道的 `hasUI === false` 模式）同时传入，`main.ts` 在启动阶段直接打印明确错误并以非零状态码退出（协作模式必须运行在交互式 TUI 或支持 `select` 审批的 RPC 模式下）；`--allow-delete` 仅用于单 Agent 无 UI 模式下显式放行 `delete` 工具。
4. `src/core/keybindings.ts`、`src/core/extensions/types.ts`、`src/modes/interactive/interactive-mode.ts`：
   - `APP_KEYBINDINGS` 注册 `app.collab.nextAgent`、`app.collab.prevAgent`、`app.collab.openPendingApproval`；
   - `ExtensionAPI` 新增 `registerKeybindingAction(action: AppKeybinding, handler)`；
   - `ExtensionUIContext` 新增 `onEditorChange(handler: (text: string) => void): () => void`。
5. `src/core/extensions/virtual-modules.ts`：暴露 `"@earendil-works/pi-collab"`。
6. `src/core/tools/edit.ts`、`src/core/tools/write.ts`、`src/core/tools/delete.ts` 与 `src/core/tools/git.ts`：
   - `delete.ts` 由 `builtin:collab` 以 `defaultActive: true` 默认注册在主 Agent 上；`git.ts`（精简 8 动作）以 `defaultActive: false` 注册，仅在 `/collab on` 或 `--collab` 时由扩展动态激活、`/collab off` 时卸载（保持 `DEFAULT_TOOL_NAMES` 常量不变以兼容 `noExtensions: true` 的核心 SDK 单测）；
   - **主 Agent 内置工具拦截与锁内联动机制**：`edit.ts` / `write.ts` 支持注入可选 `MainMutationGate`（或由 `builtin:collab` 在协作模式下接管执行管线），确保协作模式下主 Agent `edit`/`write` 严格执行“锁外拍 `expectedState` + 弹窗审批 → `withFileMutationQueue` 锁内复检 `expectedState` 落盘 → **释放锁前**失效驻留子 Agent `seenStates`”；主 Agent 的 `bash`/`powershell`（含 `codemode` 嵌套 `ctx.executeTool()` 调用）及同轮被拒后的后续剩余工具调用，统一通过 `builtin:collab` 注册的 `pi.on("tool_call", ...)` 拦截（当 `rejectedInCurrentMainTurn === true` 时直接返回 `{ block: true, terminate: true }` 短路后续工具弹窗）。
7. `src/extensions/collab/` + `src/extensions/index.ts`：注册 `{ name: "collab", factory: collabExtension, replaceable: true, builtin: true }`。

---

## 3. 冻结的共享类型与核心契约

所有业务联合类型统一采用 `kind` 标签联合；所有源码仅使用可擦除 TypeScript 语法。

### 3.1 共享基础状态、审批与事件契约（供三份文档共用）

```ts
export const MAX_SINGLE_FILE_HASH_BYTES = 10 * 1024 * 1024; // 单文件 ≤ 10 MiB 采 sha256，超出自动降级为 stat 指纹

export type FileFingerprint =
	| { readonly kind: "sha256"; readonly sha256: string }
	| { readonly kind: "stat"; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number; readonly ino: number };

export type SeenFileState =
	| { readonly kind: "absent" }
	| {
			readonly kind: "present";
			readonly entryKind: "regular" | "symlink";
			readonly fingerprint: FileFingerprint;
			readonly coverage: "full" | "partial";
			readonly lineCount?: number;
			readonly byteLength: number;
			readonly symlinkTarget?: string;
			readonly isBinary: boolean;
			readonly isBrokenSymlink?: boolean;
	  };

export interface DirectoryTreeSnapshot {
	readonly rootCanonicalKey: string;
	readonly rootIno: number;
	/** ≤ 5,000 项为 "full"（含逐文件哈希/stat entries）；5,001 ~ 200,000 项自动降级为 "summary_only"（仅目录结构、条目计数与重解析点/嵌套 .git 清单） */
	readonly snapshotMode: "full" | "summary_only";
	readonly fileCount: number;
	readonly directoryCount: number;
	readonly symlinkCount: number;
	readonly totalBytes: number;
	readonly usedStatFallback: boolean;
	readonly sampleEntries: readonly string[];
	/** 目录树内全部符号链接、Junction 与 Windows 重解析点相对/规范路径（用于落盘前自深向浅非递归解绑） */
	readonly reparseEntries: readonly string[];
	/** 子目录内检测到的嵌套 .git 路径清单（非空时在审批弹窗顶部强高亮警示） */
	readonly nestedGitPaths: readonly string[];
	readonly entries: ReadonlyMap<string, string>;
}

export interface WriteFileScopeItem {
	readonly displayPath: string;
	readonly absolutePath: string;
	readonly canonicalKey: string;
	readonly changeKind: "edit" | "create" | "overwrite";
	readonly lineRanges?: readonly { readonly startLine: number; readonly endLine: number }[];
	readonly summary?: string;
	readonly diffPreview?: string;
	readonly totalDiffLines?: number;
	readonly previousLines?: number;
	readonly newLines?: number;
}

export type ApprovalActor =
	| { readonly kind: "main" }
	| { readonly kind: "subagent"; readonly subagentId: string; readonly roleLabel: string };

export type ApprovalOperation =
	| {
			readonly kind: "external_read";
			readonly toolName: "read" | "grep" | "find" | "ls" | "git" | "bash" | "powershell";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly canonicalKey: string;
			readonly targetKind: "file" | "directory";
			readonly reason?: string;
	  }
	| {
			/** 子 Agent 申请 1~N 个具体文件（严禁目录路径）的修改/新增权限，或主 Agent 协作模式下的单次 edit/write */
			readonly kind: "write_files";
			readonly source: "declared_plan" | "measured_diff";
			readonly containsProtectedPath: boolean;
			readonly files: readonly WriteFileScopeItem[];
	  }
	| {
			readonly kind: "delete";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly targetKind: "file" | "symlink" | "directory";
			readonly snapshotMode: "full" | "summary_only";
			readonly targetSummary: string;
			readonly gitRecoverability: "tracked_clean" | "tracked_dirty" | "untracked_or_non_git";
			readonly nestedGitPaths?: readonly string[];
			readonly requestedBySubagent?: { readonly subagentId: string; readonly roleLabel: string; readonly declaredReason: string };
			readonly recentSubagentTouchWarning?: string;
			readonly sampleEntries?: readonly string[];
	  }
	| {
			readonly kind: "delete_system_fallback";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly targetKind: "file" | "symlink" | "directory";
			readonly platform: NodeJS.Platform;
			readonly firstFailureReason: string;
	  }
	| {
			readonly kind: "git_write";
			readonly gitAction: string;
			readonly repoRoot: string;
			readonly summary: string;
			readonly previewLines: readonly string[];
	  }
	| {
			readonly kind: "shell_delete";
			readonly shell: "bash" | "powershell";
			readonly command: string;
			readonly matchedCommands: readonly string[];
	  }
	| {
			readonly kind: "shell_git_write";
			readonly shell: "bash" | "powershell";
			readonly command: string;
			readonly matchedSubcommands: readonly string[];
	  }
	| {
			readonly kind: "shell_exec";
			readonly shell: "bash" | "powershell";
			readonly command: string;
	  };

export type ApprovalScopeOption =
	| "none" // 仅 1. Yes / 2. No（如 delete、主 Agent 协作写/Git 写、子 Agent shell_exec）
	| "subagent_read_all" // 1. Yes（授权该外部路径） / 2. 允许该子agent都有访问权限 / 3. No
	| "subagent_write_all"; // 1. Yes（授权所列具体文件） / 2. 允许该子agent都有修改权限 / 3. No

export interface ApprovalRequest {
	readonly requestId: string;
	readonly sessionId: string;
	readonly actor: ApprovalActor;
	readonly operation: ApprovalOperation;
	readonly scopeOption: ApprovalScopeOption;
}

export type ApprovalDecision =
	| { readonly kind: "allow_target" } // 对应选项 1. Yes
	| { readonly kind: "allow_subagent_all" } // 对应选项 2. 允许该子agent都有访问权限 / 修改权限
	| { readonly kind: "reject" }; // 对应选项 No

export type ApprovalGate = (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;

export interface QueuedSubagentPrompt {
	readonly id: string;
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly queuedAt: number;
}

export interface RejectedOperationInfo {
	readonly toolName:
		| "read"
		| "grep"
		| "find"
		| "ls"
		| "git"
		| "request_write_access"
		| "edit"
		| "write"
		| "request_delete"
		| "bash"
		| "powershell";
	readonly summary: string;
	readonly timestamp: number;
}

export type CollabEvent =
	| { readonly type: "subagent_spawned"; readonly sessionId: string; readonly subagentId: string }
	| { readonly type: "subagent_status_changed"; readonly sessionId: string; readonly subagentId: string; readonly status: SubagentStatus }
	| { readonly type: "subagent_agent_event"; readonly sessionId: string; readonly subagentId: string; readonly event: AgentEvent }
	| { readonly type: "subagent_queue_updated"; readonly sessionId: string; readonly subagentId: string; readonly queuedPrompts: readonly QueuedSubagentPrompt[] }
	| { readonly type: "approval_pending"; readonly sessionId: string; readonly request: ApprovalRequest }
	| { readonly type: "approval_resolved"; readonly sessionId: string; readonly requestId: string; readonly decision: ApprovalDecision }
	| { readonly type: "subagent_discarded"; readonly sessionId: string; readonly subagentId: string };
```

### 3.2 `CollabHost` 注入契约

```ts
export interface RuntimeEnvInfo {
	readonly platform: NodeJS.Platform;
	readonly osRelease: string;
	readonly arch: string;
	readonly shellKind: "powershell" | "pwsh" | "bash" | "zsh" | "sh";
	readonly pathSeparator: "\\" | "/";
	readonly syntaxHints: readonly string[];
}

export interface CollabHost {
	readonly sessionId: string;
	readonly cwd: string;
	readonly runtimeEnv: RuntimeEnvInfo;
	resolvePath(rawPath: string, cwd: string, mode: "read" | "write"): Promise<string>;
	execProcess(command: string, args: readonly string[], cwd: string, options?: ProcessExecOptions): Promise<ProcessExecResult>;
	/** 复用 sdk.ts 的 buildRequestOptions + modelRuntime.resolveModel(支持虚拟模型) + modelRuntime.streamSimple；严禁设 getApiKey */
	streamSubagent(params: SubagentStreamParams): Promise<AssistantMessageEventStream>;
	convertToLlm(messages: AgentMessage[]): Message[] | Promise<Message[]>;
	getActiveModel(): { readonly model: Model<Api>; readonly thinkingLevel: ThinkingLevel } | undefined;
	createSubagentReadTool(cwd: string, onFileObserved: (canonicalKey: string, state: SeenFileState) => void): AgentTool<any>;
	createSubagentSearchTools(cwd: string): readonly AgentTool<any>[]; // grep, find, ls
	createSubagentShellTool(cwd: string): AgentTool<any>; // POSIX 用 bash，win32 用 powershell
	/** 仅复用主 AgentSession 已通过 isProjectTrusted() 校验加载的内存 contextFiles，禁止自行从磁盘盲读未信任目录规则 */
	buildSubagentSystemPrompt(params: { readonly roleLabel: string; readonly cwd: string; readonly allowShell: boolean }): string;
	hasUI(): boolean;
	requestApproval: ApprovalGate;
	requestGitCredentials?(
		params: { readonly host: string; readonly protocol: "https" | "http"; readonly operation: string },
		signal?: AbortSignal,
	): Promise<{ readonly username: string; readonly password: string; readonly persistToHelper: boolean } | undefined>;
	appendUsage(record: {
		readonly kind: "subagent";
		readonly provider: string;
		readonly model: string;
		readonly usage: Usage;
		readonly note: string;
	}): void;
	/** Stage 3 物理写盘/删除/Git 变更成功后立即追加自定义审计记录至主会话 .jsonl，确保进程崩溃或 /resume 后仍可完整追溯子 Agent 磁盘副作用 */
	appendMutationAudit(record: {
		readonly actor: ApprovalActor;
		readonly op: "edit" | "write" | "delete" | "git";
		readonly paths: readonly string[];
		readonly summary: string;
		readonly timestamp: number;
	}): void;
	sendMainNextTurnSync(content: string, details: unknown): void;
}
```

### 3.3 `SubagentEntry` 与编排路由工具（4 个）

```ts
export type SubagentOwner = "none" | "main_batch" | "direct_user";

export type SubagentCrashKind = "provider_error" | "tool_exception" | "timeout" | "max_turns" | "internal_error";

export interface MutatedFileRecord {
	readonly path: string;
	readonly op: "edit" | "write";
	readonly timestamp: number;
}

export type SubagentStatus =
	| { readonly kind: "queued"; readonly position: number }
	| { readonly kind: "running" }
	| { readonly kind: "waiting_approval"; readonly request: ApprovalRequest }
	| { readonly kind: "waiting_main_delete"; readonly path: string; readonly reason: string }
	| { readonly kind: "paused_rejected"; readonly rejected: RejectedOperationInfo }
	| { readonly kind: "completed"; readonly finalOutput: string }
	| {
			readonly kind: "failed";
			readonly errorKind: SubagentCrashKind;
			readonly errorMessage: string;
			readonly lastCompletedTurn: number;
			readonly mutatedFiles: readonly MutatedFileRecord[];
	  }
	| { readonly kind: "aborted"; readonly mutatedFiles: readonly MutatedFileRecord[] };

export type WriteGrantKind = "edit" | "create" | "overwrite";

export interface SubagentPermissions {
	/** 本次协作期间已获批只读访问的 cwd 外路径集合（规范化 realpath key，可为外部文件或外部目录） */
	readonly allowedExternalReadPaths: Set<string>;
	/** 用户选择“2. 允许该子agent都有访问权限”（仅作用于本子 Agent，仅限只读） */
	allowAllExternalRead: boolean;
	/** 本次协作期间已获批修改/新增的 cwd 内具体文件及获批操作级别（"edit" 授权禁止免审升级为整文件 write 覆写） */
	readonly allowedWriteFiles: Map<string, WriteGrantKind>;
	/** 用户选择“2. 允许该子agent都有修改权限”（仅作用于本子 Agent，仅限 cwd 内非 .git 且非高危受保护配置的具体文件） */
	allowAllWrites: boolean;
}

export interface CoordinatorTurnGuards {
	/** 主 Agent 当前 turn 是否已有操作被用户选 NO 拒绝（在主 Agent agent_start / turn_start 时复位 false；置 true 后短路同轮后续工具弹窗） */
	rejectedInCurrentMainTurn: boolean;
	/** 主 Agent 直接调用 delete 的连续 Stage 1 ENOENT 计数（在主 Agent agent_start 或主 Agent 成功删除后清零） */
	mainConsecutiveMissingDeletes: number;
}

export interface SubagentEntry {
	readonly subagentId: string;
	readonly providerSessionId: string;
	readonly roleLabel: string;
	readonly initialTask: string;
	readonly cwd: string;
	readonly agent: Agent;
	readonly permissions: SubagentPermissions;
	readonly seenStates: Map<string, SeenFileState>;
	readonly pendingUserPrompts: QueuedSubagentPrompt[];
	/** 主 Agent 执行 delete / git 工作区变更 / 主 Agent 写文件 / 受控 Shell 后写入的被动通知（绝不主动唤醒 prompt） */
	readonly pendingSystemNotices: string[];
	readonly mutatedFiles: MutatedFileRecord[];
	status: SubagentStatus;
	activeOwner: SubagentOwner;
	rejectedInCurrentTurn: boolean;
	preemptRequested: boolean;
	contextWarningInjected: boolean;
	/** 仅统计该子 Agent 自身的 Stage 1 ENOENT 连续次数，新唤醒开始或删除成功后清零 */
	consecutiveMissingDeletes: number;
	/** 本轮活跃执行累计毫秒数（仅 running 时累计；waiting_approval / waiting_main_delete 期间暂停计时） */
	activeElapsedMs: number;
	lastTerminalAt?: number;
	turns: number;
}
```

- **硬上限与淘汰策略**：
  - `MAX_PARALLEL_TASKS = 8`、`MAX_CONCURRENCY = 4`（超出并发槽位的任务处于 `queued` 状态依次补位）、`MAX_RETAINED_SUBAGENTS = 16`、`MAX_SUBAGENT_TURNS = 30`、`DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000`（**活跃执行时长**，等审批/等主 Agent 删除期间暂停计时）、`PER_TASK_OUTPUT_CAP = 50 * 1024`。
  - **`MAX_RETAINED_SUBAGENTS = 16` 安全 LRU 淘汰**：新创建子 Agent 将超出 16 个时，按 `lastTerminalAt` 从旧到新仅自动淘汰已处于安全终态（`completed` / `aborted`）且 `activeOwner === "none"` 的条目（同步调 `cleanupSessionResources` 与清空草稿）；**绝不自动淘汰** `running` / `queued` / `waiting_approval` / `waiting_main_delete` / `paused_rejected` / `failed` 条目；若无足够可淘汰项则报错提示主 Agent 先调用 `discard_subagent`。
- **主 Agent 协作管理与路由工具（`defaultActive: false`、`exposure: "model-only"`、`executionMode: "sequential"`）**：
  1. `spawn_subagents({ tasks: Array<{ role?: string; task: string; cwd?: string; allowShell?: boolean; maxTurns?: number }> })`：
     - **参数安全钳制**：`task.cwd` 默认取会话 `host.cwd`；若传入自定义 `cwd`，经 `realpath` 解析后**必须位于 `realpath(host.cwd)` 内部（含 `host.cwd` 自身）且严禁指向 `.git` 或 `.git/**`**（否则立即报错拒绝，严禁借 `cwd: "~"` 或 `".."` 放大子 Agent 免审边界）；`task.maxTurns` 强制钳制在 `1 .. MAX_SUBAGENT_TURNS (30)` 区间内。
     - **同步批次屏障模型（首期固定同步阻塞，不设后台并发批次）**：同步阻塞主 Agent 当前工具调用，按并发池（上限 4，其余 `queued`）调度全部子 Agent 直至本批全部进入终态（`completed` / `paused_rejected` / `failed` / `aborted`），统一汇总输出与 `mutatedFiles` 返回给主 Agent（避免主、子同时并发推理争抢审批队列；阻塞期间主视图用户输入按 `InteractiveMode` 既有队列暂存，用户可随时切入子视图直接干预或按主视图 `Esc` 中止整批）；
     - **主视图中止联动**：运行期间若用户在**主视图**按 `Esc` 中止主 Agent（触发工具 `signal.aborted`），协调器同步中止全部仍处于 `running` / `queued` / `waiting_approval` / `waiting_main_delete` 的子 Agent（撤销审批队列、等待 `waitForIdle()`、清理尾部残缺 `toolCall`、保留已落盘 `mutatedFiles`，状态置为 `aborted`），并**立即调用 `revokeAllSubagentPermissions()` 回收全部子 Agent 权限**。
  2. `route_to_subagent({ subagentId: string; instruction: string })`：主 Agent 识别用户提示词语义后，按目标当前状态分流路由：
     - 目标处于 `paused_rejected` / `failed` / `completed` / `aborted`（且 `activeOwner === "none"`）：获取 `activeOwner = "main_batch"`，合并 `pendingSystemNotices`，**重置本轮 `turns = 0`（使上次因 `max_turns` 失败的子 Agent 获得新一轮 `maxTurns` 配额）、`activeElapsedMs = 0` 与 `consecutiveMissingDeletes = 0`**，同步阻塞运行至本轮到达终态并返回结构化结果给主 Agent；
     - 目标处于 `running` / `queued` / `waiting_approval` / `waiting_main_delete`：不抢占 `activeOwner`，不中断当前挂起审批或删除，安全追加至 `entry.pendingUserPrompts` 并立即返回 `{ queued: true, currentStatus: entry.status.kind, queueLength }`；当该子 Agent 后续脱离 `spawn_subagents` 批次独立消费完该排队指令进入空闲时，协调器自动调用 `host.sendMainNextTurnSync(...)` 将执行结果与 `mutatedFiles` 同步回主 Agent 下一轮上下文（若此前审批被拒转入 `paused_rejected` 则保留在队列中待下次路由消费）。
  3. `discard_subagent({ subagentId: string })`：
     - **归属保护**：若目标当前 `activeOwner === "direct_user"`（用户正在子视图直接驱动运行），拒绝静默销毁并报错提示主 Agent 等待用户直接运行结束或由用户中止；
     - **挂起删除联动清理**：若目标处于 `waiting_main_delete`，立即触发关联的 `requestDeleteAbortController.abort()` 撤销 `approvalQueue` 中尚未确认的代删弹窗（若 Stage 3 物理删除已在锁内执行中，则等待该次锁回调完成对账与广播后再移除条目）；运行/排队中则先 `abort()` + `waitForIdle()`，最后移除注册表、回收权限并调 `cleanupSessionResources`。
  4. `list_subagents({})`：返回当前会话所有驻留子 Agent 的 `subagentId`、`roleLabel`、`initialTask`、`status` 与最近修改文件，支撑主 Agent 准确语义路由。
- **子 Agent 工具集与 80% 上下文水位保护**：
  - 挂载：带 `cwd` 路径边界守卫的 `read`（采集 `seenStates`）、`grep`、`find`、`ls`、**`request_write_access`（确认变更范围后按 1~N 个具体文件批量申请修改权限）**、受控 `edit`、`write`、`request_delete`；`allowShell: true` 时追加带三级 `shell-guard` 的 `bash`/`powershell`（子 Agent 只读 Git 查询通过 `shell-guard` 只读白名单放行，不再单独挂载只读 `git` 工具）。
  - **上下文软水位预警**：子 Agent 是裸 `Agent` 无自动压缩，在 `prepareRequest` 中检测到上下文估算达到模型 `contextWindow` 的 **80%**（且 `!entry.contextWarningInjected`）时，注入一次性系统提示要求其停止大范围读文件、尽快收敛当前修改并汇报主 Agent。

---

## 4. 并发锁协议、三段式校验、抢占与删除联动

### 4.1 锁与交互分离、全局锁序与子 Agent 外部路径访问门禁
1. **交互必在锁外**：所有用户权限审批弹窗与 Git 掩码输密码一律在获取写锁**之前（或释放锁之后）**执行，严禁持锁等待人工输入。
2. **层级文件写锁 `withFileMutationQueue(path, fn, { mode?: "exact" | "subtree" })`**：活动锁集 + FIFO 等待队列；同路径或任一方为 `subtree` 且互为路径祖先/子孙时严格互斥。
3. **唯一合法加锁序**：外层 `withGitRepoLock(commonGitDir)` → 内层 `withFileMutationQueue(...)`。
4. **子 Agent 路径读取/访问边界（`cwd` 内免审 vs `cwd` 外三选一申请）**：
   - 子 Agent 调用 `read`、`grep`、`find`、`ls`、`git`（只读 `repoPath`）或只读 Shell 命令时，先对目标路径（若不存在则取最近已存在祖先目录）做 `realpath` 规范化：
     - **位于 `realpath(cwd)` 内部（含 `cwd` 自身及所有子目录）**：**无需用户确认，直接执行**；
     - **位于 `realpath(cwd)` 外部（含 `cwd` 内指向外部的符号链接）**：
       - 若 `entry.permissions.allowAllExternalRead === true`，或目标路径已被包含在 `entry.permissions.allowedExternalReadPaths`（精确匹配该外部文件或位于已获批外部目录之下），直接放行只读访问；
       - 否则子 Agent 置为 `waiting_approval`（暂停活跃超时计时），向主 Agent `approvalQueue` 提交 `external_read` 请求（`scopeOption: "subagent_read_all"`），向用户展示 3 个选项：
         1. **`1. Yes`（`allow_target`）**：将该外部路径写入本子 Agent 的 `allowedExternalReadPaths`（本次协作结束回收前可只读访问该外部路径，访问其他外部路径仍需重新申请）；
         2. **`2. 允许该子agent都有访问权限`（`allow_subagent_all`）**：置本子 Agent `allowAllExternalRead = true`（仅本子 Agent 生效，兄弟子 Agent 不共享）；
         3. **`3. No`（`reject`）**：置 `rejectedInCurrentTurn = true`，该子 Agent 立即停止并转入 `paused_rejected` 等待用户新提示词，其他兄弟子 Agent 不受影响继续运行。
   - **外部路径只读硬红线**：外部路径权限**仅限只读访问**；子 Agent 的 `request_write_access`、`edit`、`write` 与 `request_delete` 对任何 `realpath(cwd)` 之外的路径一律在 Stage 1 直接报错拒绝，不进审批弹窗。

### 4.2 子 Agent 具体文件修改赋权、三段式乐观校验与协作完成权限回收

#### 1. 按具体文件（严禁目录路径、严禁符号链接/硬链接越界）申请修改权限 + 高危配置路径保护 + 三段式防并发覆盖
- **防符号链接/硬链接写逃逸与受保护高危路径规则（Stage 1 通用前置校验）**：
  - **禁止借尾部符号链接或硬链接写穿 `cwd`**：对每个待写/申请写入路径，不仅校验父目录 `realpath` 位于 `realpath(host.cwd)` 与 `realpath(entry.cwd)` 之内，若目标已存在（或为悬空符号链接），还必须解析目标最终 `realpath`（悬空链接解析 `readlink` 指向路径）并确认同样严格位于 `realpath(host.cwd)` 内且不含 `.git` 路径段；若已存在文件的 `stat.nlink > 1`（硬链接可能关联工作区外文件），直接拒绝子 Agent 原地写入。
  - **高危代码执行配置路径（`PROTECTED_WRITE_PATHS`，不受 `allowAllWrites` 豁免）**：命中 `.husky/**`、`.githooks/**`、Git `core.hooksPath` 指向目录、`.pi/**`、`.vscode/**`、`.idea/**`、`.github/workflows/**`、`AGENTS.md`、`CLAUDE.md` 的文件，**即使子 Agent 已获 `allowAllWrites === true` 也绝不免审**，必须以 `scopeOption: "none"`（仅 `1. Yes / 2. No`）弹出带高危配置警示徽标的逐文件确认框，杜绝子 Agent 静默篡改 Git Hook 或扩展脚本在后续提交中借主 Agent 身份执行任意代码。
- **具体文件列表批量预申请 `request_write_access`**：
  - 子 Agent 在阅读代码并确认变更范围后，调用 `request_write_access({ files: Array<{ path: string; changeKind: "edit" | "create" | "overwrite"; lineRanges?: string; summary: string }> })` 申请 1~N 个**具体文件**的修改/新增权限：
    - **严禁目录级赋权**：对每个 `path` 执行上述前置边界校验；若 `path` 指向已存在的文件夹（`lstat.isDirectory === true`）、以 `/` 或 `\` 结尾、或包含 `*`/`?` 通配符，**立即报错拒绝（`"禁止对目录路径申请修改权限，请列出具体文件路径"`）**，绝不弹窗。
    - **操作级别（`changeKind`）强约束与模型自述标注**：`allowedWriteFiles` 记录每个文件的获批级别 `WriteGrantKind`——仅获批 `"edit"` 的文件**严禁**免审调用 `write` 整文件覆写；获批 `"create"` 的文件若落盘前发现磁盘原本已存在非本子 Agent 创建的同名文件则必须重新弹窗。审批弹窗对 `request_write_access` 传入的 `lineRanges` 与 `summary` 显式标注 `[子 Agent 申报计划，多次编辑后行号可能偏移]`，与 Stage 2 直接拦截渲染的 `[系统实测 Diff]` 视觉区分。
    - 若所列文件均非 `PROTECTED_WRITE_PATHS` 且（`entry.permissions.allowAllWrites === true` 或所列文件均已在 `entry.permissions.allowedWriteFiles` 中具备兼容 `changeKind`），直接返回已获批；否则对未获批的具体文件集合进入 `approvalQueue`（`operation.kind === "write_files"`，`source: "declared_plan"`，含受保护路径时 `scopeOption: "none"`，否则 `scopeOption: "subagent_write_all"`），提供选项：
      1. **`1. Yes`（`allow_target`）**：将本次申请的这 1~N 个具体文件的规范化键与 `changeKind` 写入本子 Agent 的 `allowedWriteFiles`（本次任务结束前，该子 Agent 对这几个已获批文件执行兼容级别的多步修改无需重复弹窗；若中途升级为整文件 `write` 覆写或修改未申报新文件，仍须再次弹窗申请）；
      2. **`2. 允许该子agent都有修改权限`（`allow_subagent_all`，仅非受保护路径显示）**：置本子 Agent `allowAllWrites = true`（本次任务结束前可修改/新增 `cwd` 内非 `.git` 且非 `PROTECTED_WRITE_PATHS` 的具体文件，兄弟子 Agent 不共享）；
      3. **`3. No`（`reject`）**：置 `rejectedInCurrentTurn = true`，该子 Agent 立即停止进入 `paused_rejected` 等待，兄弟子 Agent 继续运行。
- **子 Agent `edit` / `write` 执行管线（防漏申拦截 + 三段式乐观校验，`executionMode: "sequential"`）**：
  1. **Stage 1（入队前边界与快照预检）**：执行上述实路径、尾部符号链接/`nlink`、非 `.git` 与非目录校验；校验 `seenStates` 与磁盘一致（`edit` 试跑 `edit-diff` 算精确行号区间 `Lstart-Lend` 与红绿 Diff；`write` 覆写已有文件需 `coverage === "full"`，>2000 行/50KB 大文件强制改用 `edit`），拍下不可变快照 `expectedState`。
  2. **Stage 2（权限核验与按需弹窗）**：检查 `signal.aborted` 与 `rejectedInCurrentTurn` → 校验该文件是否已具备有效授权（非 `PROTECTED_WRITE_PATHS` 且 `allowAllWrites === true`，或 `allowedWriteFiles.get(canonicalKey)` 兼容当前 `edit`/`write` 操作级别）。若未获授权，则在 FIFO `approvalQueue` 队首重读磁盘核对 `expectedState`（失配直接跳过弹窗退回 LLM 重推理），并弹出 `write_files`（`source: "measured_diff"`）确认框（展示精确行号范围 `Lstart-Lend` 与实测红绿 Diff 预览；选 `1. Yes` 记入 `allowedWriteFiles`，选 `2` 置 `allowAllWrites = true`，选 `3. No` 立即停入 `paused_rejected`）。**若已具备兼容授权，则直接跳过弹窗进入 Stage 3**。
  3. **Stage 3（层级写锁内终检与落盘）**：持 `withFileMutationQueue(key, ..., { mode: "exact" })` 锁最后核对磁盘指纹仍等于本次调用的 `expectedState`（防止两个均获批改 `a.ts` 的子 Agent 并发覆盖彼此修改；若失配不落盘，退回 LLM 重新读取最新内容再推理） → 调用物理 `writeFile`。**关键一致性铁律：一旦物理 `writeFile` settled 成功，绝不再因 `signal?.aborted` 抛出中断错误**，必须同步完成 `seenStates`、`entry.mutatedFiles` 与 `host.appendMutationAudit(...)`（写入主会话 `.jsonl`）记账并返回成功 `AgentToolResult`。
- **协作模式下主 Agent 自身的 `edit` / `write`（锁前指纹快照 + 强制确认 + 锁内复检）**：
  - `isCollabActive(session) === true` 期间，主 Agent 自身调用 `edit`/`write` 不受任何子 Agent 权限豁免：锁外拍下 `expectedState` 并进 `approvalQueue` 弹 `YES / NO`（`scopeOption: "none"`）；选 `NO` 置 `rejectedInCurrentMainTurn = true` 短路同轮后续工具并让主 Agent 当轮立即停机；选 `YES` 在 `withFileMutationQueue` 锁内复检 `expectedState` 一致后落盘，记录 `appendMutationAudit`，并在**释放锁前**清空/刷新所有驻留子 Agent 对该路径的 `seenStates` 与写入 `[Workspace Updated by Main Agent]` 被动通知。

#### 2. 单子 Agent 终态即刻回收 + 整轮协作收尾自动全量回收协议
协调器同时提供单条目 `revokeSubagentPermissions(entry)` 与全会话 `revokeAllSubagentPermissions()`（清空 `allowedExternalReadPaths`、`allowedWriteFiles`，并将 `allowAllExternalRead`、`allowAllWrites` 复位为 `false`），在以下时机**自动强制触发**：
1. **单个子 Agent 进入非挂起终态时即刻回收**：每当任一子 Agent 进入 `completed`、`failed` 或 `aborted` 状态，**立即对该子 Agent 调用 `revokeSubagentPermissions(entry)`**（确保即使同批另一兄弟子 Agent `Sub-A` 处于 `paused_rejected` 等待用户补充指令，已完工的 `Sub-B` 也绝不会把 `allowAllWrites` 残留到下一轮新任务中；仅正处于 `paused_rejected` 待续跑的 `Sub-A` 暂留其已获批的具体目标权限直至其任务完结）。
2. **每轮主-子协作任务收尾完成时全量兜底清零**：每当主 Agent 当轮运行进入 `agent_settled`（或用户在子视图直接驱动的子 Agent 运行结束回到空闲），若本会话所有子 Agent 均已无活跃/未决任务（不存在 `running`、`queued`、`waiting_approval`、`waiting_main_delete` 或 `paused_rejected`），立即执行 `revokeAllSubagentPermissions()` 兜底全量清零。
3. **主视图按 `Esc` 中止整轮任务、关闭/重开协作模式（`/collab off` / `/collab on`）、手动 `/collab-reset-approval`、销毁最后一个挂起子 Agent、或 `/new` / `/resume` / `/fork` / `session_tree` 切分支时**：无条件调用 `revokeAllSubagentPermissions()` 全量清零。

### 4.2.1 `shell-guard.ts` 保留引号语义分词规则与双模式同步协议

> **安全边界声明**：`shell-guard` 是面向模型常见命令与嵌套 Shell 调用的**语法/词法级防护层**，不能替代操作系统容器沙箱（无法静态透视任意 `node`/`python` 脚本或 `npm` 生命周期脚本内部的文件系统 API 调用）；因此在子 Agent 及协作模式主 Agent 上，所有非只读白名单命令一律经人工 `YES / NO` 确认。

1. **保留引号语义的分词与包装器剥离（严禁盲删引号内容）**：
   - 按目标 Shell（POSIX `sh`/`bash` 或 PowerShell）执行**保留字面量的词法分词**：仅剥离未加引号的 `#` 行尾注释，单/双引号仅用于确定参数边界，**完整保留每个 Token 的去引号字面值与是否含变量/命令展开标记**（杜绝因剥离引号漏检 `bash -c "rm -rf x"` 或 `cat "../secret"`）；
   - 按 `;`、`&&`、`||`、`|`、`&`、换行拆分命令段；自动剥离命令前缀包装器（路径前缀如 `/bin/rm` 或 `rm.exe`、反斜杠转义 `\rm`、`command`、`builtin`、`env`、`nohup`、`time`、`nice`、`xargs`、PowerShell 调用符 `&` / `.`）；
   - **嵌套 Shell 与动态求值识别**：命中 `sh`/`bash`/`zsh`/`dash -c`、`cmd /c|/k`、`powershell`/`pwsh -c|-Command`、`eval`、`Invoke-Expression`/`iex`、`Start-Process` 时，若内层命令参数为静态字面量字符串则**递归进入 `shell-guard` 分词判定**；若内层含动态变量展开或 `-EncodedCommand`（Base64 可解码则解码后递归判定，不可静态确定则标记为 `opaque_dynamic_exec`，绝不视为只读白名单）。
2. **硬识别删除命令清单**：
   - POSIX（含经包装器或静态 `sh -c` 调用）：`rm`、`rmdir`、`unlink`、`shred`、`trash`、`trash-put`、`rimraf`、`find` 带 `-delete` 或 `-exec/-execdir ... rm`、`fd` 带 `-x/-X rm`、`git clean`、`git stash drop|clear`、`mv` 移向 `/tmp`、`$TMPDIR` 或 `/dev/null`；
   - Windows / PowerShell：`del`、`erase`、`rd`、`rmdir`、`Remove-Item`、`ri`、`rm`、`Clear-Content`、`clc`、`Move-Item`/`mi`/`move` 移向 `$env:TEMP`/`$env:TMP`、`cmd /c del|rd|rmdir`。
3. **Git 命令“只读子命令白名单”反查机制（彻底覆盖 Git 底层命令与自定义 Alias）**：
   - 识别到 `git` 命令（允许跳过 `-C <dir>`，但**一旦携带 `-c`、`--config-env`、`--exec-path`、`--git-dir`、`--work-tree` 一律归为非只读 Git 写/高危调用**）时，不再用易漏检的写命令黑名单，而是**仅当子命令命中 9 个只读形式且无写标志时才判为只读 Git**：
     `status`、`diff`（无 `--output*` / `--ext-diff`）、`log`（无 `--output*`）、`show`（无 `--ext-diff`）、`branch`（仅 `-l`/`--list`/`-a`/`-r`/`-v`/`--show-current`/`--format`）、`tag`（仅 `-l`/`--list`）、`remote`（仅无子命令或 `-v`/`get-url`）、`blame`、`rev-parse`/`ls-files`；
   - **其余一切 `git <subcommand|alias>`**（含所有写子命令、`worktree`/`submodule`/`update-ref`/`notes`/`gc`/`reflog`/`bisect` 及用户自定义别名如 `git co`）一律判定为 **Git 写/变更命令**；
   - 其中整仓破坏性 Git 命令（`git reset --hard`、`git clean -f*`、`git push -f|--force*` 或带 `+` 强推 refspec、`git checkout -f`、`git checkout -- .`、`git restore .`、`git branch -D`、`git tag -f`、`git stash clear`、`git reflog expire`、`git gc --prune*`、无路径 `git add .|-A|--all`）对**任何模式下的主、子 Agent 均直接报错拒绝**，引导改用受控 `git` 工具。
4. **按身份与模式分流策略**：
   - **子 Agent（`allowShell: true`）**：
     - 命中「删除命令清单」→ **硬阻断（不弹窗）**，提示改用 `request_delete`；
     - 命中「非只读 Git 命令」→ **硬阻断（不弹窗）**，提示由主 Agent 执行；
     - **严格参数级只读白名单**：全部拆分段落均无写重定向（无 `>`/`>>`/`2>`/`&>`、无管道至 `tee`/`Out-File`/`Set-Content`/`Add-Content`）、无命令替换（`$(...)`/`` ` ``）、无 `opaque_dynamic_exec`，且每段命令与参数均满足只读约束——`ls`/`dir`/`pwd`/`cat`/`type`/`Get-Content`/`head`/`tail`/`wc`/`stat`/`file`/`which`/`where`/`tree`/`echo`、`grep`/`Select-String`、`rg`（**禁 `--pre`/`--pre-glob`**）、`find`（**禁 `-delete`/`-exec*`/`-ok*`/`-fprint*`/`-fls`**）、`fd`（**禁 `-x`/`-X`/`--exec*`**）、`Get-ChildItem`、`git` 上述只读白名单、`node -v`、`npm -v`：
       - 若参数不含未静态展开的环境变量（`$VAR`/`$env:X`）且解析后全部位于 `realpath(entry.cwd)` 内（或该外部路径已获本子 Agent 外部只读授权）→ **免审批直接放行**；
       - 若静态路径参数指向未获批的 `cwd` 外路径 → 触发 `external_read` 三选一访问权限审批；若含无法静态确定边界的变量展开 → 降级走 `shell_exec` 逐次审批；
     - **其余全部命令**（含 `tsc`、`npm test`、`sed -i`、`mv`、`cp`、运行脚本等）→ 走 `approvalQueue` 弹 `shell_exec` 逐次 `YES / NO` 审批（`scopeOption: "none"`，永不免确认）。
   - **主 Agent**：
     - 命中整仓破坏性 Git 命令 → 任何模式（含无 UI `-p`）一律硬阻断；
     - **`!isCollabActive(session)`（单 Agent 模式）**：
       - 若 `hasUI === false`（`pi -p` / `--mode json` 非交互无头模式）：其余 `bash`/`powershell` 命令保持既有非交互免审行为直接放行（不破坏 CI / 自动化脚本）；
       - 若 `hasUI === true`（交互式 TUI / RPC）：命中删除命令 → 弹 `shell_delete` `YES / NO` 审批；命中单 Agent 8 类不可逆丢弃/外发 Git 命令（`git push`、`git remote set-url`、未带 `--staged` 的 `git restore`、`git checkout -- <path>`、`git branch -D`、`git merge|rebase|cherry-pick|revert --abort`）→ 弹 `shell_git_write` `YES / NO` 审批（选 `NO` 置 `rejectedInCurrentMainTurn = true` 并当轮停机）；其余命令直接放行；
     - **`isCollabActive(session) === true`（主-子协作模式，启动期已禁止 `!hasUI`）**：命中删除命令弹 `shell_delete` `YES / NO` 审批；命中任何非只读 Git 命令弹 `shell_git_write` `YES / NO` 审批；命中上述只读白名单（不限 `cwd` 内外）直接放行；**其余一切非只读命令（如 `sed -i`、`echo > f`、`cp`、`mv`、构建/格式化脚本）均弹 `shell_exec` `YES / NO` 审批**（杜绝主 Agent 借 Shell 绕过协作模式写文件门禁）。
5. **受控 Shell 执行后的 `seenStates` 同步**：
   - 协作模式下，每当主 Agent 的 `shell_delete`/`shell_git_write`/`shell_exec` 或子 Agent 的 `shell_exec` 获批执行完毕后，若静态可确定受影响的精确工作区路径则按路径失效驻留子 Agent `seenStates`，否则**保守失效全部驻留子 Agent 的 `seenStates`** 并写入 `[Workspace Updated by Shell]` 被动通知（绝不主动唤醒挂起子 Agent）。

### 4.3 审批弹窗选项矩阵、租约互斥与安全二次 `Enter` 抢占

#### 1. 审批弹窗选项矩阵
| 发起方与操作 | 弹窗固定选项 | 各选项行为 |
| :--- | :--- | :--- |
| 子 Agent 访问 `cwd` 外路径（`external_read`） | `1. Yes` / `2. 允许该子agent都有访问权限` / `3. No` | `1`: 本次协作期间允许该子 Agent 只读访问该外部路径；`2`: 本次协作期间允许该子 Agent 只读访问任意外部路径；`3`: 该子 Agent 立即停止等待（`paused_rejected`），兄弟子 Agent 继续 |
| 子 Agent 申请修改/新增 1~N 个具体文件（`write_files`） | `1. Yes` / `2. 允许该子agent都有修改权限` / `3. No` | `1`: 本次协作期间允许该子 Agent 修改本次申报的这几个具体文件（限 `cwd` 内非目录）；`2`: 本次协作期间允许该子 Agent 修改 `cwd` 内任意具体文件；`3`: 该子 Agent 立即停止等待（`paused_rejected`），兄弟子 Agent 继续 |
| 子 Agent 删除请求（经主 Agent `delete`）或非白名单 Shell（`shell_exec`） | `1. Yes` / `2. No` | 永不免确认；`Yes`: 执行本次操作（`request_delete` 由主 Agent 代删并向全体子 Agent 广播后恢复请求方继续执行）；`No`: 该子 Agent 立即停止等待（`paused_rejected`），兄弟子 Agent 继续 |
| 主 Agent 交互模式删除 / 单 Agent 8 类高危 Git 写 / 协作模式主 Agent 写、Git 写与非只读 Shell / 二次兜底删 | `1. Yes` / `2. No` | 永不免确认；主 Agent 直接发起选 `No` 置 `rejectedInCurrentMainTurn = true` 短路同轮后续工具并当轮立即停机（源于子 Agent `request_delete` 的二次兜底选 `No` 仅暂停请求方子 Agent） |

> 注：若用户在审批或运行期间希望**一次性中止全部正在运行的子 Agent**，直接在主视图按 `Esc` 即可触发主-子联动中止并立即回收全部权限。

#### 2. 租约互斥与安全二次 `Enter` 抢占
- `activeOwner` 在 `"none"` / `"main_batch"` / `"direct_user"` 间互斥切换。
- `pendingUserPrompts` 仅保存在 `SubagentEntry` 中；`getSteeringMessages` 在 `preemptRequested || signal?.aborted` 时恒返回 `[]`；`finishTurn` 此时恒返回 `{ action: "end" }`。
- 空输入框且 `pendingUserPrompts.length > 0` 时再按 `Enter`：置 `preemptRequested = true` → 仅 `entry.agent.abort()` → `await entry.agent.waitForIdle()` → 执行 `sanitizeBrokenTail` 清除尾部残缺的未配对 `toolCall` → 复位标志、排空 `pendingUserPrompts` 并在原任务外层循环内立即 `entry.agent.prompt(drained)`。

### 4.4 子 Agent `request_delete` 代理执行与被动广播协议
1. **子 Agent 请求与原地等待**：`Sub-A` 调用 `request_delete({ path, recursive, reason })` 后状态置为 `waiting_main_delete` 并原地暂停等待（暂停其活跃超时计时；同批兄弟子 Agent 照常并发运行）；主 Agent 协调器调用 [tool-delete-design.md](tool-delete-design.md) 的删除管线向用户发起确认、执行删除（含快照复检与失败后二次确认的安全系统指令兜底；`ENOENT` 熔断计数归属 `Sub-A.consecutiveMissingDeletes`）。
2. **获批删除成功 → 广播全体 + 请求方自动继续**：
   - 将所有驻留子 Agent `seenStates` 中被删路径（及被删目录下子路径）更新为 `{ kind: "absent" }`；
   - 对**所有其他子 Agent（无论 `running` 还是挂起/静止态 `paused_rejected` / `failed` / `aborted` / `completed`）**：统一先将 `[File Deleted] 主 Agent 已删除：<paths...>` 追加写入 `entry.pendingSystemNotices`——静止态子 Agent **严禁调用 `prompt()` 主动唤醒，零模型请求**；`running` 子 Agent 仅当下一轮 `getSteeringMessages` 在 `!preemptRequested && !signal?.aborted` 条件下实际投递成功时才从 `pendingSystemNotices` 出队（若恰逢二次 `Enter` 抢占压制了 `getSteeringMessages`，通知仍安全保留在 `pendingSystemNotices` 中并随抢占后的新 `prompt()` 一并送入，零丢失；主 Agent 执行 Git 写或受控写/Shell 变更的广播同理）；
   - 对**发起本次 `request_delete` 的 `Sub-A`**：直接返回删除成功 `AgentToolResult`，`Sub-A` 恢复 `running` 状态并**立即自动继续完成后续任务**。
3. **用户选 `NO`（或二次系统指令删除仍失败）→ 请求方挂起停等路由**：
   - `Sub-A` 的 `request_delete` 返回拒绝/失败结果，置 `rejectedInCurrentTurn = true` 并通过 `finishTurn -> { action: "end" }` 转入 `paused_rejected` 停止等待态；待同批兄弟子 Agent 跑完汇合后主 Agent 立即停机，等待用户直接发命令或由主 Agent 通过 `route_to_subagent` 路由新提示词。

---

## 5. 子 Agent 崩溃隔离、资源回收与恢复协议

1. **故障隔离（Blast Radius = 1）**：`spawn_subagents` 池中每个子任务以独立 `try / catch / finally` 隔离，单子 Agent 崩溃（`provider_error` / `tool_exception` / `timeout` / `max_turns` / `internal_error`）绝不中断同批兄弟子 Agent。
2. **防死锁强制清理（`finally` 守卫）**：触发专属 `subagentAbortController.abort()` 自动撤销其在 `approvalQueue` 中排队或队首的弹窗（立刻放行兄弟子 Agent 审批），释放文件锁与 `activeOwner = "none"`，运行 `sanitizeBrokenTail` 修复尾部残缺 `toolCall`。
3. **副作用审计与恢复**：`status` 置为 `failed` 并携带 `mutatedFiles` 回报主 Agent 与用户；协调器不静默无限重启，由主 Agent 决策向用户汇报、`route_to_subagent` 原地续跑、或 `discard_subagent` 后重派；若需回滚已改文件必须走需用户确认的 `git(restore)` 或 `delete`。

---

## 6. TUI 全屏独立 Overlay 子视图与跨视图待决预案

### 6.1 状态条显隐与 `/collab off` 退出规则
- **状态条自动显隐**：默认单 Agent 模式下，只要 `/collab` 未开启且无驻留子 Agent / 无待审批项，调用 `setWidget("collab-status", undefined)` **完全隐藏状态条**，不额外占用终端行高；开启 `/collab` 或存在子 Agent 时单行紧凑展示：`[* Main] [sub-1 worker: running t3] [! sub-2: 待审批]`。
- **`/collab off` 安全退出与驻留子 Agent 只读历史冻结**：
  - 若当前仍有活跃子 Agent（`running` / `queued` / `waiting_approval` / `waiting_main_delete`），提示用户选择“等待完成”或“立即中止全部活跃子 Agent 并退出协作模式”；若存在 `paused_rejected` 挂起子 Agent，提示选择“一并销毁（`discard`）”或“保留为只读历史记录”；
  - **退出时无条件调用 `revokeAllSubagentPermissions()` 回收清零全部子 Agent 权限**，置 `session.collabEnabled = false`，动态卸载 4 个协作路由工具与精简 `git` 工具并恢复单 Agent 默认提示词；
  - **只读历史冻结（防关闭协作后仍在后台跑子 Agent）**：在 `!isCollabActive(session)` 期间，内存中保留的已完结驻留子 Agent 仅供通过 `/agent <subagentId>` 或 `/agents` **只读调阅历史对话与 `mutatedFiles` 审计记录**——子视图底部 `Editor` 锁定为只读态并提示 `"[协作模式已关闭（只读历史）— 执行 /collab on 后可继续向该子 Agent 发送指令]"`，直到重新执行 `/collab on` 后方可再次唤醒或路由。

### 6.2 全屏子 Agent Overlay 内部闭环
通过 `/agent <subagentId>`、`/agents` 或可配置键位 `app.collab.nextAgent` / `app.collab.prevAgent` 打开 `ctx.ui.custom({ overlay: true })`：
1. **顶栏**：Agent 标签、状态徽标与待审批/主 Agent 待决提醒，支持快捷键直接在子 Agent 间切换。
2. **中段（专属 `ScrollView`）**：水合完整历史与 `streamingMessage`，实时流式刷新；崩溃态展示诊断卡片与 `mutatedFiles`。
3. **内嵌审批栏**：当前查看的子 Agent 处于 `waiting_approval`（或发起了 `waiting_main_delete` 待批）时直接内嵌渲染红绿 Diff 着色 ≤ 10 行预览与审批选项。
4. **排队提示词条与底部专属 `Editor`**：`isCollabActive(session) === false` 时 `Editor` 处于只读历史查看态；协作开启时，非空 `Enter` 入队（或唤醒静止态并在结束后 `sendMainNextTurnSync`）；空框二次 `Enter` 安全抢占；**在 Overlay 内按 `Esc` 仅暂存草稿并关闭 Overlay 返回主视图**，绝不中断主 Agent 或子 Agent（只有在**主视图**按 `Esc` 中断主 Agent 时，才联动中止本会话所有运行中/排队中子 Agent）。

### 6.3 跨视图焦点保护、RPC 模式降级与主 Agent 待决预案
1. **草稿自动保留**：按 `subagentId` 在内存缓存输入框未提交文本（`editorDrafts: Map<subagentId, string>`），按 `Esc` 回主视图或切其他子 Agent 后再切回时原样恢复。
2. **RPC 模式能力降级（兼容 `rpc-mode.ts`）**：
   - `packages/coding-agent/src/modes/rpc/rpc-mode.ts` 中 `hasUI` 为 `true`，但 `ctx.ui.custom()` 直接返回 `undefined`；
   - 审批网关检测为 RPC 环境（或 `custom()` 返回 `undefined`）时，自动降级调用 `ctx.ui.select` 展示纯文本路径/行号/操作摘要选项，且任何返回 `undefined` 一律 **fail-closed 视为 `{ kind: "reject" }`**；
   - 全屏子视图 Overlay 与 Git 第 3 层掩码输入在 RPC 下不可用（严禁把 Git 密码输入降级为明文 `ctx.ui.input`）。
3. **人在子 Agent 页面时主 Agent 需要用户做决定**：
   - **绝不强抢当前输入框焦点、绝不把弹窗画在全屏 Overlay 底下**；
   - 主 Agent 发起受控审批（`delete` / `git` 写 / 协作模式主 Agent `edit`/`write` / Shell 审批 / Git 掩码认证）时，子 Agent 页面顶栏高亮：`[! 主 Agent 等你决定: <操作摘要> — 按 Esc 或 Alt+A 切回主视图处理（草稿自动保留）]`；
   - 主 Agent 完成本轮等待自然语言回复（`agent_settled`）或其他扩展触发 `ui_prompt_start` 时，顶栏高亮：`[! Main: 等待你的回复 — 按 Esc 返回主视图查看]`；
   - 用户按 `Esc` 或 `Alt+A` 返回主视图后立即呈现主 Agent 的审批框或提问。
4. **主视图打字保护**：在主视图且 `getEditorText().trim().length > 0` 时收到审批请求同样暂缓抢焦，顶栏提示并通过 `onEditorChange` 在清空/提交后自动弹出着色审批框。

---

## 7. 宿主生命周期、鉴权与 Monorepo 配置清单

### 7.1 生命周期与内存安全
- 使用 `WeakMap<ReadonlySessionManager, SessionCoordinator>`（配 `WeakRef` GC 单测）；`/reload` 保留驻留子 Agent、草稿与排队消息，`/new`/`/resume`/`/fork` 自动释放。
- `session_start` / `session_tree` 从 `ctx.sessionManager.getBranch()` 同步协作模式；`session_tree` 切分支时清理旧分支子 Agent 并关闭 Overlay；子 Agent 的 `SubagentPermissions` 仅驻留内存、绝不持久化写入 `.jsonl`，且在每轮协作收尾与 `/collab off` 时自动清零。
- 子 Agent 委托 `CollabHost.streamSubagent`（支持虚拟模型与超时重试，不传 `getApiKey` 防 `#11520`），终态调 `cleanupSessionResources`，逐条 `message_end` 调 `pi.appendUsage`。

### 7.2 Monorepo 工程同步清单
1. `packages/collab/{package.json,tsconfig.build.json,vitest.config.ts,README.md,CHANGELOG.md}`（`@earendil-works/pi-collab`，版本 `1.9.1`，精确锁定 `@earendil-works/pi-agent-core`、`@earendil-works/pi-ai`、`@earendil-works/pi-schema`、`diff: "8.0.4"`）。
2. 根 `package.json`：`"build"` 与 `"build:offline"` 在 `../agent` 与 `../coding-agent` 之间加入 `&& cd ../collab && npm run build`。
3. 根 `tsconfig.json` 与 `packages/coding-agent/examples/tsconfig.json`：`paths` 均映射 `@earendil-works/pi-collab`。
4. 根 `vitest.base.ts`、`scripts/check-entry-graphs.mjs`、`scripts/profile-coding-agent-node.mjs`：加入 `@earendil-works/pi-collab`。
5. `packages/coding-agent/package.json`：加入依赖 `"@earendil-works/pi-collab": "1.9.1"` 并在 `"build:binary"` 加入构建步。
6. `packages/coding-agent/src/core/extensions/virtual-modules.ts` 与 `src/extensions/index.ts`：注册虚拟模块与 `builtin:collab`。
7. Lockfile：`npm install --package-lock-only --ignore-scripts` 与 `node scripts/generate-coding-agent-install-lock.mjs`。

---

## 8. 实施拆解计划（4 个垂直切片）

### Phase 1：基础锁、Diff 原语与 `coding-agent` 极小核心补丁
- `packages/collab` 脚手架与第 7.2 节全部 Monorepo 配置；
- `canonical-path.ts`、层级锁 `file-mutation-queue.ts`（`coding-agent` 重导出）、`git-paths.ts`、`git-repo-lock.ts`、`edit-diff.ts`（`coding-agent` 重导出）、`seen-state.ts`；
- `coding-agent` 核心补丁：`exec.ts`（`env` + `detachControllingTty`）、`TurnEndEventResult.stop`（粘性 `OR` 合并 + `InteractiveMode` 退回队列）、`args.ts`/`main.ts`（`--collab`、`--allow-delete` 及 `--collab` 与 `-p`/`--mode json` 启动互斥校验）、`edit.ts`/`write.ts`（`MainMutationGate` 锁内联动）、`keybindings.ts`/`interactive-mode.ts`（`app.collab.*` 桥接与 `onEditorChange`）。

### Phase 2：原子工具引擎（可独立并行开发）
- 按 [tool-delete-design.md](tool-delete-design.md) 实现 `delete-ops.ts`（含父目录与非链接本体双重 `realpath` 防 `GIT~1`/ADS 逃逸、根 `.git` 硬禁 vs 子目录嵌套 `.git` 强警示审批、5,000 项全量快照 + 200,000 项大目录摘要模式、重解析点自深向浅非递归解绑、部分删除对账与按发起者隔离的 `ENOENT` 2 次熔断）及完整单测；
- 按 [tool-git-design.md](tool-git-design.md) 实现精简 8 动作 `git-ops.ts`（`commit`/`switch`/`pull`/`push`/`merge`/`rebase`/`resolve`/`restore`、防 `+`/`:` refspec 与裸 URL `remote` 注入、文本/删改/二进制冲突扫描与 `resolve` 四模式、非冲突文件硬拒、URL 作用域 `credential.<url>.helper` 清空与先验真后 `approve`、跨平台 `process.execPath` `GIT_ASKPASS`）及本地临时仓库全量单测；
- 实现 `shell-guard.ts`（保留引号语义分词与嵌套 `sh/cmd/pwsh -c` 递归检查；子 Agent 删除/非只读 Git 硬阻断 + 严格参数级只读白名单 + 其余全审；主 Agent 单 Agent/协作双模式拦截）及词法单测。

### Phase 3：协调器、子 Agent 独立权限与自动回收、`request_delete` 联动、崩溃隔离与路由工具（`packages/collab` 闭环）
- `host.ts`、`approval-queue.ts`、`gated-tools.ts`（含 `cwd` 内外访问边界、`request_write_access` 具体文件级批量申请、禁目录赋权）、`coordinator.ts`（含 `revokeAllSubagentPermissions` 协作收尾自动回收）、`orchestration-tools.ts`（`spawn_subagents`、`route_to_subagent`、`discard_subagent`、`list_subagents`）；
- `faux` provider 集成测试：多 Session 隔离、`cwd` 内读取免审 vs `cwd` 外路径三选一申请与外部只读红线、`request_write_access` 1~N 具体文件赋权（禁目录路径、改未申报新文件重新弹窗、单子 Agent 独立权限不串兄弟、每轮协作完成后自动全量回收清零）、两个已获批子 Agent 同改一文件仍受三段式指纹锁防覆盖、写盘成功后抢占不谎报失败、审批期间活跃超时暂停计时、`queued` 排队与 16 上限安全 LRU 淘汰、主视图中止联动全部子 Agent 并回收权限、`route_to_subagent` 全状态分支与 `max_turns` 续跑清零、子 Agent `request_delete` 暂停等待主 Agent 删除广播后自动继续 / 被拒后挂起停等路由、单子 Agent 崩溃隔离与 `mutatedFiles` 审计、80% 上下文水位预警、运行中排队与二次回车安全抢占、`activeOwner` 租约互斥。

### Phase 4：`coding-agent` 工具与 `builtin:collab` TUI 接入
- `packages/coding-agent/src/core/tools/{delete.ts,git.ts}`（`delete` 以 `defaultActive: true` 默认挂载；精简 8 动作 `git` 以 `defaultActive: false` 注册，仅在 `/collab` 协作模式开启时动态激活并全审 + 渲染器）；
- `packages/coding-agent/src/extensions/collab/{index.ts,approval-dialog.ts,subagent-overlay.ts,status-bar.ts}`；
- 集成测试（`test/suite/harness.ts`）：单 Agent 模式下 `git`（20 常规写免审 + 8 类高危必审）与 `delete`（交互必审 / `-p` 需 `--allow-delete`）默认可用、`--collab -p` 启动互斥拦截、主 Agent 全量工具保留 + 协作模式 `<collab_role>` 职责与主 Agent `edit`/`write`/`git` 写及非只读 Shell 强制确认、单子 Agent 终态即刻回收 + 每轮收尾及 `/collab off` 权限清零与只读历史冻结、受控 Shell 获批后 `seenStates` 失效广播、RPC 降级 `ctx.ui.select` 与 fail-closed、单 Agent 模式隐藏状态条、启动 Hook 内存注入 `<runtime_env>`、全屏子 Agent Overlay（排队/二次 `Enter` 抢占/Overlay `Esc` 仅返回 vs 主视图 `Esc` 联动中止/草稿自动保留/主 Agent 待决顶栏提醒/崩溃卡片）、`/reload` 与 `/tree` 同步、`WeakRef` GC 回收。
