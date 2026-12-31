# 独立 `git` 工具规格设计文档

> 定位：原子级、零新增第三方依赖的 Git 操作工具，覆盖只读查询、远端地址与克隆、分支、显式提交、冲突定位与解决闭环、推送、单文件回滚及三层登录凭证管理。
> 关联文档：[主 Agent 与子 Agent 协作架构设计文档](main-sub-agent-collab-design.md)

---

## 1. 设计目标与安全边界

1. **原子职责与参数防注入**：
   - 不接受自由拼接的原始命令行参数数组，所有动作按 `action` 枚举构造**固定 `argv`**，底层通过无 Shell 子进程执行（`shell: false`）。
   - 严禁外部/模型参数透传 `-c`、`--exec`、`--upload-pack`、`--receive-pack` 等任意命令执行参数（仅一次性 `GIT_ASKPASS` 重试路径在引擎内部固定前置 `-c credential.helper=` 与已配置 `credential.<scope>.helper=` 清空项，阻止临时凭据落盘）；
   - **禁止 Refspec 与裸 URL `remote` 注入**：所有分支/Tag/Ref/Remote 名称硬拦 `-` 开头（`!/^-/`）；`push`/`pull`/`fetch`/`remote_set_url`/`remote_remove` 的 `remote` 参数**必须匹配当前仓库 `git remote` 已存在的远端名称**（严禁直接传 `https://...` URL 或 `../path` 本地路径绕过 `validateGitRemoteUrl`）；`push`/`pull` 的 `branch` 必须通过 `git check-ref-format --branch` 且**严禁包含 `+`、`:`、`*`、`?`、`[`**（封堵 `+main` 强推与 `:branch` 删除远端分支 refspec 注入）；`fetch` 的 `ref` 严禁以 `+` 开头或包含 `:` refspec 映射；所有文件路径参数前强制添加 `--` 分隔符。
2. **默认激活与主、子权限物理分离**：
   - 提供两套独立 `ToolDefinition`（对外工具名均为 `git`）：
     - **主 Agent**：由内置扩展 `builtin:collab` 以 `defaultActive: true` 默认注册激活全量 **37 个动作**（9 只读 + 28 写），单 Agent 启动即与自带 `read`/`edit`/`write`/`bash` 一样直接可用（保持底层 `core` 的 `DEFAULT_TOOL_NAMES` 常量不变以兼容 `noExtensions: true` 的核心 SDK 单测）；
     - **子 Agent**：仅挂载只读 Schema（**9 个只读动作**），28 个写动作在 Schema 层面物理不可见；子 Agent 解决合并/变基/挑拣/回退冲突时只负责用 `git(conflicts)` 定位冲突并用受控 `edit`（或 `request_delete`）处理冲突内容。
3. **双模式写操作权限策略（统一由 `isCollabActive(session)` 判定：单 Agent 分级确认 vs 主-子协作全量必审）**：
   - **默认单 Agent 模式（`!isCollabActive(session)`，即未开启 `/collab`）**：
     - **9 个只读动作 + 20 个常规可逆本地写动作**（含 `restore({ staged: true })` 仅取消暂存、`branch_delete` 未设 `force: true` 的已合并分支删除、`init`、`clone`、`remote_add`、`remote_remove`、`fetch`、`pull`、`branch_create`、`switch`、`tag_create`、`tag_delete`、`stage_and_commit`、`merge`/`merge_continue`、`rebase`/`rebase_continue`、`cherry_pick`/`cherry_pick_continue`、`revert`/`revert_continue`、`mark_resolved`）像原生自带工具一样**直接加锁执行、不弹审批框**；
     - **8 类不可逆本地数据丢弃或外发/改向高危写动作**（`SINGLE_AGENT_GATED_GIT_WRITES`：① 未设 `staged: true` 的 `restore` 永久丢弃未提交修改；② `branch_delete({ force: true })` 即 `-D` 丢弃未合并提交；③ `merge_abort` / `rebase_abort` / `cherry_pick_abort` / `revert_abort` 丢弃进行中冲突处理；④ 外发 `push` 与改向 `remote_set_url`）：在交互式环境（`hasUI === true`，含 TUI 与 RPC）下**同样必须在锁外弹 `YES / NO` 确认**（选 `NO` 当轮停机）；在无 UI 非交互单 Agent 模式（`pi -p` / `--mode json`，`hasUI === false`）下免弹窗执行以兼容自动化 CI（整仓破坏性禁令如 `reset --hard`、`clean -fd`、无路径 `add .|-A`、`push --force` 及 `+` 强推 refspec、`tag -f` 在任何模式下均硬编码拦截）。
   - **主-子协作模式（`isCollabActive(session) === true`，即通过 `/collab` 或 `--collab` 开启期间；CLI 启动期禁止与 `-p` / `--mode json` 无 UI 同开）**：
     - **全部 28 个写动作**均须先在锁外通过 `ApprovalGate` 经用户逐次 `YES / NO` 批准（`scopeOption: "none"`，永不免确认）；
     - **用户选 `NO`**：立即置位 `rejectedInCurrentMainTurn = true`（通过 `tool_call` 短路同轮后续工具并由 `TurnEndEventResult.stop: true` 让主 Agent 当轮停机），将输入权交还用户等待新指示；
     - **协作模式下无 UI Fail-Closed 与 RPC 降级**：SDK 协作模式下若未注入 `ApprovalGate` 或 `hasUI === false`，9 个只读动作可用，28 个写动作直接报错拒绝；RPC 模式下写操作审批降级为 `ctx.ui.select`，返回 `undefined` 一律视为拒绝。
4. **防破坏性误伤（多 Session / 多 Agent 共享仓库安全）**：
   - 硬禁整仓破坏性命令：`reset --hard`、`clean -fd`、无显式路径的 `git add .` / `git add -A` / `git add --all`、`push --force` / `--force-with-lease`、`tag -f`。
   - 提交（`stage_and_commit`）与单文件回滚（`restore`）强制要求显式传入非空 `files: string[]`（经 `-- <files>` 限定路径范围），避免误提交或误丢弃其他并发会话/子 Agent 的修改。
5. **非交互防卡死、控制终端 `/dev/tty` 剥离、协议白名单与环境变量净化**：
   - 固定注入 `GIT_TERMINAL_PROMPT=0`、`GIT_ALLOW_PROTOCOL=https:http:ssh:git`（从底层封死 `ext::`、`file::`、`fd::` 包括 `.gitmodules` 或 `insteadOf` 间接跳转）、`GIT_EDITOR=true`、`GIT_PAGER=cat`、`LC_ALL=C`，且 `stdio: ["ignore", "pipe", "pipe"]`。
   - **控制终端剥离（防 `pinentry-curses`/`pinentry-tty` 或外部助手直写 `/dev/tty` 冲花/卡死 TUI）**：POSIX 下通过 `exec.ts` 的 `detachControllingTty: true`（`detached: true` 调用 `setsid` 脱离控制终端，配合超时/中止时对 `-proc.pid` 杀整个进程组）启动子进程，并清空子进程 `GPG_TTY`（使终端 curses 版 pinentry 立即快速失败返回诊断，同时不影响桌面 GUI 版 pinentry 弹窗）；Windows 下固定 `windowsHide: true`（不设 `detached: true` 以免闪出控制台窗口）。
   - **SSH 强制非交互**：未设 `GIT_SSH_COMMAND` 时使用 `ssh -o BatchMode=yes`；若宿主已自定义 `GIT_SSH_COMMAND` 且未显式包含 `BatchMode=`，在子进程命令参数中自动补入 `-o BatchMode=yes`。
   - **剥离调试环境变量防凭据泄露**：执行子进程前显式剔除继承自宿主的 `GIT_TRACE`、`GIT_TRACE2`、`GIT_TRACE2_EVENT`、`GIT_TRACE2_PERF`、`GIT_TRACE_PACKET`、`GIT_TRACE_CURL`、`GIT_CURL_VERBOSE`，避免调试输出把凭据打入 `stderr`。
   - **区分无头与交互的 `GCM_INTERACTIVE`**：仅在无交互 UI（`!hasUI`）或无头 SSH 会话（存在 `SSH_CONNECTION`/`SSH_TTY` 且无桌面显示）时设置 `GCM_INTERACTIVE=never`；在本地交互式桌面终端下执行网络操作（单 Agent 模式直接执行或协作模式已点 YES 批准 `push`/`pull`/`fetch`/`clone` 时），**不硬写 `GCM_INTERACTIVE=never`**，允许系统 Git Credential Manager 拉起浏览器 OAuth 登录。

---

## 2. 模块归属与可复用底层

- **核心无 UI 引擎**：
  - `packages/collab/src/git-paths.ts`：纯 `node:fs`/`node:path` 实现的 `findGitPaths(cwd)`（解析普通 `.git` 与 `git worktree` 的 `gitDir` / `commonGitDir` / `repoRoot`；`packages/coding-agent/src/core/footer-data-provider.ts` 复用）。
  - `packages/collab/src/git-repo-lock.ts`：按 `commonGitDir` 串行化的 `withGitRepoLock`。
  - `packages/collab/src/git-ops.ts`：零依赖 `validateGitRemoteUrl`、固定 `argv` 构造、37 个动作执行器、`--porcelain=v2 --branch -z` 状态解析与 `.git` 状态文件检测（借鉴 VS Code 内置 Git 扩展 MIT 模式）、文本与非文本冲突扫描器及全链路凭据脱敏。
- **工具定义与渲染层**：`packages/coding-agent/src/core/tools/git.ts`（注入增强后支持 `env` 的 `execCommand`、审批网关、掩码凭据提供器与终端渲染器）。

---

## 3. 冻结的动作规格与 Schema（共 37 个动作）

为兼容 strict JSON schema 模型，工具参数采用**平铺对象 + `action` 字符串枚举 + 运行时按动作强校验必填字段**。
- **路径基准、工作区双边界与子 Agent 单仓子目录（Monorepo）只读隔离规则**：
  - 除 `clone`、`init`（使用 `targetDir`）外的全部 **35 个动作**均支持可选 `repoPath`（默认当前 `cwd`；若传入，规范化及 `realpath` 后必须位于对应 Agent 的 `cwd` 内部，支持对子目录仓库执行 Git 操作）；
  - 所有含 `files[]` / `file` 参数的动作一律以本次 `baseDir`（即 `resolvedRepoPath`，未传 `repoPath` 时为 `cwd`）为相对路径基准解析，并强制校验规范化实路径**同时位于 `repoRoot` 与当前 Agent `cwd` 之内**（即使 `cwd` 是上级大仓库的子目录，也禁止经 `../` 越出 `cwd` 操作父目录文件），最后转为相对 `repoRoot` 的 POSIX pathspec 传给 `-- <files>`；
  - **子 Agent 在 Monorepo 子目录下的只读边界收束**：当调用方为**子 Agent** 且 `realpath(repoRoot)` 位于 `realpath(subagentCwd)` 之上（即 `subagentCwd` 只是大仓库的子目录）时，若该子 Agent 尚未获得覆盖 `repoRoot` 的外部只读授权（`external_read`）：
    - `status`、`diff`、`log`、`conflicts` 在未显式传 `files` 时，自动追加 `-- <relative(repoRoot, subagentCwd)>` 限定只输出 `subagentCwd` 子树内的状态、差异与历史；
    - `show` 若传入 `<rev>:<path>` 对象语法且 `<path>` 解析后位于 `subagentCwd` 之外，必须先触发 `external_read` 三选一访问权限审批（绝不免审泄露 `subagentCwd` 外文件内容）；普通提交 `show <rev>` 默认追加 `-- <relative(repoRoot, subagentCwd)>` 限定补丁范围（需查看整仓补丁时触发 `repoRoot` 的 `external_read` 审批）。
- **输出截断与超时**：所有命令输出统一经 `truncateHead` 截断（上限 2,000 行 / 50 KB）；超时限制：**常规本地动作 30s；网络动作（`clone`/`fetch`/`pull`/`push`）及可能触发 Git Hook 或多提交重放的动作（`stage_and_commit`、`switch`、`branch_create[switch:true]`、`merge`、`merge_continue`、`rebase`、`rebase_continue`、`cherry_pick`、`cherry_pick_continue`、`revert`、`revert_continue`）统一为 120s**。

### 3.1 只读动作（9 个，主/子 Agent 共用，统一加 `--no-optional-locks`，免确认）

| `action` | 参数（均含可选 `repoPath?`） | 底层行为与结构化输出 |
| :--- | :--- | :--- |
| `status` | `{}` | 运行 `git --no-optional-locks status --porcelain=v2 --branch -z`，结合 `.git` 状态文件（`MERGE_HEAD`、`REBASE_MERGE`、`REBASE_APPLY`、`CHERRY_PICK_HEAD`、`REVERT_HEAD`）返回当前分支、upstream、ahead/behind、进行中的操作态，以及 staged / unstaged / untracked / unmerged 文件列表。 |
| `diff` | `{ staged?: boolean; ref?: string; files?: string[]; contextLines?: number }` | 运行 `git --no-optional-locks diff`（支持 `--cached`、`-U<n>`、`ref`，`files` 前强制 `--`）。 |
| `log` | `{ limit?: number; ref?: string; files?: string[] }` | 运行 `git --no-optional-locks log`（`limit` 默认 20，上限 100；`files` 前强制 `--`）。 |
| `show` | `{ ref: string; statOnly?: boolean }` | 运行 `git --no-optional-locks show`（`ref` 禁止 `-` 开头）。 |
| `branch_list` | `{ includeRemote?: boolean }` | 运行 `git --no-optional-locks branch --format=...`（可选 `-a`）。 |
| `tag_list` | `{ pattern?: string; limit?: number }` | 运行 `git --no-optional-locks tag --list --sort=-creatordate`（可选 `pattern` 禁 `-` 开头，`limit` 默认 50、上限 200）。 |
| `remote_list` | `{}` | 运行 `git --no-optional-locks remote -v`，输出前强制执行 **URL 凭据脱敏**（如 `https://user:ghp_xxx@github.com/a/b` → `https://***@github.com/a/b`）。 |
| `blame` | `{ file: string; startLine?: number; endLine?: number }` | 运行 `git --no-optional-locks blame`（支持 `-L start,end`，文件路径前加 `--`）。 |
| `conflicts` | `{}` | 以 `git --no-optional-locks status --porcelain=v2 -z` 的 `u <XY>` 未合并条目为主列表（确保**不漏检无 `<<<<<<<` 标记的删改冲突 `UD`/`DU` 与二进制文件冲突**）：文本冲突继续流式扫描 `<<<<<<<`/`=======`/`>>>>>>>` 输出 `{ file, conflictKind: "text", blocks: [{ startLine, separatorLine, endLine, oursRange, theirsRange }] }`；非文本冲突输出 `{ file, conflictKind: "modify_delete" \| "binary", xy, blocks: [] }`。 |

### 3.2 写动作（28 个，仅主 Agent 挂载；单 Agent 模式 20 个常规写免审 + 8 类不可逆/外发写在 `hasUI` 下必审，主-子协作模式全部 28 个写动作锁外 YES/NO 必审）

| 分类 | `action` | 参数（除 `init`/`clone` 外均含 `repoPath?`） | 审批预览、校验与执行期锁范围 |
| :--- | :--- | :--- | :--- |
| **仓库初始化 (1)** | `init` | `{ targetDir?: string; initialBranch?: string }` | 允许在非 Git 目录执行；`targetDir` 默认 `cwd`，须位于 `cwd` 内（含 `cwd`）且不得位于 `.git` 内；若目标已是独立 Git 仓库根则报错提示；`initialBranch` 禁 `-` 开头且经 `check-ref-format` 校验；获批后持 `withFileMutationQueue(targetDir, { mode: "subtree" })` 执行 `git init`。 |
| **远端与克隆 (7)** | `clone` | `{ url: string; targetDir: string; branch?: string; depth?: number }` | 允许在非 Git 目录执行；`url` 过 `validateGitRemoteUrl`；`targetDir` 必须在 `cwd` 内且不存在或为空目录（禁止指向 `.git`）；弹窗展示脱敏 URL 与目标相对目录；获批后执行期持 `withFileMutationQueue(targetDir, { mode: "subtree" })`。 |
| | `remote_add` | `{ name: string; url: string }` | `name` 禁 `-` 开头且不含 `/`、`\`、`:`、`+`、`*`；`url` 过 `validateGitRemoteUrl`；获批后持 `withGitRepoLock`。 |
| | `remote_set_url` | `{ name: string; url: string }` | `name` 必须匹配已存在 remote；`url` 过 `validateGitRemoteUrl`；弹窗展示旧地址（脱敏）→ 新地址（脱敏）；获批后持 `withGitRepoLock`。 |
| | `remote_remove` | `{ name: string }` | `name` 必须匹配已存在 remote；获批后持 `withGitRepoLock`。 |
| | `fetch` | `{ remote?: string; ref?: string; prune?: boolean }` | `remote` 须为已配置 remote 名（禁传裸 URL/路径）；`ref` 禁 `-`/`+` 开头且禁含 `:` refspec；获批后持 `withGitRepoLock`；120s 超时。 |
| | `pull` | `{ remote?: string; branch?: string; mode?: "ff-only" \| "merge" \| "rebase" }` | `remote` 须为已配置 remote 名；`branch` 经 `check-ref-format --branch` 校验（禁 `+`/`:`/`*`）；默认 `mode: "ff-only"`；获批后持外层 `withGitRepoLock` → 内层 `withFileMutationQueue(repoRoot, { mode: "subtree" })`；120s 超时；遇冲突自动附带 `conflicts` 结果；释放锁前失效会话内 `seenStates` 并写入被动通知。 |
| | `push` | `{ remote?: string; branch?: string; setUpstream?: boolean }` | **硬禁 `--force` / `--force-with-lease`、`+` 强推 refspec、`:` 删远端分支 refspec 与裸 URL `remote`**（`remote` 须为已配置 remote 名，`branch` 过 `check-ref-format --branch` 且不含 `+`/`:`/`*`）；弹窗前只读采集目标 remote、分支与待推 commit 列表摘要；获批后持 `withGitRepoLock`；120s 超时。 |
| **分支、标签与提交 (6)** | `branch_create` | `{ name: string; startPoint?: string; switch?: boolean }` | `name` 经 `git check-ref-format --branch` 校验；`switch: true` 时获批后按整仓锁序加锁并在释放锁前刷新 `seenStates` 与被动通知。 |
| | `branch_delete` | `{ name: string; force?: boolean }` | 禁止删除当前检出分支；默认 `-d`（仅删已合并分支）；传 `force: true` 时用 `-D` 且弹窗高亮警示「可能丢失未合并提交」；获批后持 `withGitRepoLock`。 |
| | `switch` | `{ branch: string }` | 获批后持外层 `withGitRepoLock` → 内层 `withFileMutationQueue(repoRoot, { mode: "subtree" })`；释放锁前刷新 `seenStates` 与被动通知。 |
| | `tag_create` | `{ name: string; ref?: string; message?: string }` | `name`/`ref` 禁 `-` 开头，硬禁 `-f` 覆盖已有标签；提供 `message` 创建附注标签（`-a -m`），否则创建轻量标签；获批后持 `withGitRepoLock`。 |
| | `tag_delete` | `{ name: string }` | 仅删除本地标签 `git tag -d -- <name>`（不删远端）；获批后持 `withGitRepoLock`。 |
| | `stage_and_commit` | `{ files: string[]; message: string }` | 强制 `files.length > 0`、`message.trim().length > 0`，硬禁无路径全仓暂存（`.`/`-A`）；**弹窗前先无锁只读确认 `files[]` 存在实际变更并生成 diffstat 预览**（无改动直接报错，不弹窗）；获批后外层 `withGitRepoLock` → 内层锁策略：**若检测到存在可执行 `pre-commit`/`commit-msg`/`post-commit` hook 或配置了 `core.hooksPath`，自动升级为 `withFileMutationQueue(repoRoot, { mode: "subtree" })` 整仓子树锁**（防止 formatter hook 改写 `files[]` 之外的文件与并发子 Agent 落盘竞态），否则按字典序锁 `files[]`（`mode: "exact"`）；以 120s 超时执行带显式路径列表的 `git add -A -- <files>` 与 `git commit -m <msg> -- <files>`；**提交后释放内层文件锁前同步失效对应范围的 `seenStates` 并写入被动通知**；若因 GPG/SSH 签名未解锁失败则归类诊断提示用户解锁签名代理（严禁静默追加 `--no-gpg-sign`）。 |
| **合并、变基、挑拣、回退与冲突 (13)** | `merge` | `{ ref: string; noFf?: boolean }` | 获批后整仓锁序；遇冲突不中止，自动返回结构化 `conflicts` 清单；释放锁前刷新 `seenStates` 与被动通知。 |
| | `merge_continue` | `{}` | 获批后整仓锁序；执行前校验无未解决 `u` 条目；120s 超时执行 `GIT_EDITOR=true git merge --continue`；刷新 `seenStates` 与被动通知。 |
| | `merge_abort` | `{}` | 获批后整仓锁序；`git merge --abort`；刷新 `seenStates` 与被动通知。 |
| | `rebase` | `{ onto: string }` | 获批后整仓锁序；遇冲突自动附带 `conflicts` 清单；刷新 `seenStates` 与被动通知。 |
| | `rebase_continue` | `{}` | 获批后整仓锁序；校验无未解决 `u` 条目；120s 超时执行 `GIT_EDITOR=true git rebase --continue`；刷新 `seenStates` 与被动通知。 |
| | `rebase_abort` | `{}` | 获批后整仓锁序；`git rebase --abort`；刷新 `seenStates` 与被动通知。 |
| | `cherry_pick` | `{ refs: string[]; noCommit?: boolean }` | `refs` 非空且均禁 `-` 开头；获批后整仓锁序；120s 超时执行 `git cherry-pick`；遇冲突不中止，自动附带 `conflicts` 清单；刷新 `seenStates` 与被动通知。 |
| | `cherry_pick_continue` | `{}` | 获批后整仓锁序；校验无未解决 `u` 条目；120s 超时执行 `GIT_EDITOR=true git cherry-pick --continue`；刷新 `seenStates` 与被动通知。 |
| | `cherry_pick_abort` | `{}` | 获批后整仓锁序；`git cherry-pick --abort`；刷新 `seenStates` 与被动通知。 |
| | `revert` | `{ ref: string; noCommit?: boolean }` | `ref` 禁 `-` 开头；获批后整仓锁序；120s 超时执行 `GIT_EDITOR=true git revert`；遇冲突自动附带 `conflicts` 清单；刷新 `seenStates` 与被动通知。 |
| | `revert_continue` | `{}` | 获批后整仓锁序；校验无未解决 `u` 条目；120s 超时执行 `GIT_EDITOR=true git revert --continue`；刷新 `seenStates` 与被动通知。 |
| | `revert_abort` | `{}` | 获批后整仓锁序；`git revert --abort`；刷新 `seenStates` 与被动通知。 |
| | `mark_resolved` | `{ files: string[]; resolution?: "stage" \| "remove" \| "ours" \| "theirs" }` | 强制 `files.length > 0`；获批后外层 `withGitRepoLock` → 内层按字典序锁 `files[]`：默认 `"stage"` 下**锁内先扫描确认文件无残留 `<<<<<<<` / `>>>>>>>` 标记**再 `git add -- <files>`；`"ours"` / `"theirs"` 用于**二进制冲突或整文件取舍**（先校验目标确实处于 unmerged 冲突态且对应 stage 存在，弹窗显式注明当前处于 `merge` 还是 `rebase`/`cherry-pick` 下 `ours`/`theirs` 的含义，执行 `git checkout --ours\|--theirs -- <files>` + `git add -- <files>` 并在释放锁前刷新 `seenStates`）；删改冲突选删除一侧时传 `"remove"` 执行 `git rm -- <files>` 并同步广播删除。 |
| **单文件回滚 (1)** | `restore` | `{ files: string[]; staged?: boolean }` | 强制显式 `files.length > 0`；弹窗展示将被丢弃改动的 diffstat；获批后外层 `withGitRepoLock` → 内层按字典序锁 `files[]`（`mode: "exact"`），执行 `git restore [--staged] -- <files>`；释放锁前刷新对应文件 `seenStates` 并写入被动通知。 |

---

## 4. Git 登录凭证、安全校验与锁序协议

### 4.1 三层 Git 登录凭证架构（全环境覆盖）

**安全红线**：
- 严禁在 `git` 工具 Schema 中设置 `password`/`token` 参数，严禁让 LLM 接触、记忆或传递明文凭据；
- 严禁将明文 Token 写入 `.git/config` URL，严禁自动设置 `StrictHostKeyChecking=no`；
- **精准分层脱敏（防误伤 `diff`/`show`/`blame` 源码字面量）**：`redactGitCredentials()` 对所有输出（含 `stdout` 与 `stderr`）统一抹除 URL 内嵌凭据（`scheme://user:secret@host` → `scheme://***@host`）；启发式 PAT 令牌正则（`ghp_*`、`github_pat_*`、`glpat-*` 等）仅作用于 `stderr`、`remote_list`、错误诊断文本与审批预览，**不对 `diff` / `show` / `blame` 的源码文件行 `stdout` 做启发式替换**，避免篡改业务源码文本导致后续 `edit` 匹配失败。

#### 第 1 层：无缝复用系统标准凭据体系（默认优先）
- **SSH**：继承宿主 `SSH_AUTH_SOCK`、`SSH_AGENT_PID` 与用户自定义 `GIT_SSH_COMMAND`，复用本机 `ssh-agent` / Windows OpenSSH Agent / 1Password Agent。
- **HTTPS**：继承系统 `~/.gitconfig` 的 `credential.helper`（Windows GCM、macOS `osxkeychain`、Linux `libsecret`、`gh auth setup-git`）；本地桌面交互模式下放行系统 GCM 浏览器 OAuth 登录。

#### 第 2 层：4 类结构化鉴权失败诊断（阻止主 Agent 盲目重试）
网络动作（`push` / `pull` / `fetch` / `clone`）非零退出时，解析脱敏后的 `stderr` 归类为 `GitAuthErrorKind`，并在返回文本中明确指示主 Agent **不要循环重试**：
1. `auth_required_https`（`terminal prompts disabled` / `could not read Username|Password` / `Authentication failed` / HTTP 401）：无 UI 模式下直接返回可执行引导（`gh auth login` 或配置系统 `credential.helper`）；交互模式下**先释放已持有的仓库锁与文件锁**，再进入第 3 层。
2. `auth_required_ssh`（`Permission denied (publickey)` / `passphrase`）：引导用户执行 `ssh-add` 解锁密钥后重试。
3. `ssh_host_untrusted`（`Host key verification failed`）：引导用户核验远端主机指纹后手动写入 `known_hosts`。
4. `permission_denied`（HTTP 403 / `push declined` / 受保护分支拒绝）：明确提示账号无写权限或命中分支保护规则。

#### 第 3 层：交互式 TUI 掩码输入 + `git credential approve` / 零落盘一次性 `GIT_ASKPASS`
当交互式 TUI 下网络操作命中 `auth_required_https` 时（每次工具调用最多触发 1 次交互认证重试；**RPC 模式下 `ctx.ui.custom` 返回 `undefined`，直接视为第 3 层不可用，严禁降级为明文回显的 `ctx.ui.input`，回退第 2 层诊断引导**）：
1. **锁外掩码采集**：确保已释放文件/仓库锁（绝不持锁阻塞工作区），通过 `ctx.ui.custom({ overlay: false, blocked: { kind: "permission", message: "Git authentication required" } })` 渲染专用掩码输入框（字符显示为 `•`，绝不使用明文回显的 `ctx.ui.input`），采集 `Username`、`Password / PAT` 及存储选项（`仅本次使用` / `写入系统凭据管理器` / `取消`）。
2. **跨平台零明文投递、先验真后持久化与 URL 作用域 Helper 全量清空（兼容 Windows 与 `bun build --compile` 单文件二进制）**：
   - **清空全部通用与 URL 作用域 `credential.*.helper`**：无论是“仅本次使用”还是“写入系统凭据管理器”的首次验证重试，均先在本地快速读取 `git config --null --get-regexp "^credential(\\..+)?\\.helper$"` 获取所有已配置键名，在单次重试的 `git` 命令最前方由引擎内部固定追加 `-c credential.helper=` **以及每一个匹配到的 URL 作用域键 `-c credential.<scope>.helper=`**（封堵 `credential.https://github.com.helper` 在“仅本次使用”模式下意外将临时凭据持久化写入系统凭据管理器）；
   - **一次性内存 IPC `GIT_ASKPASS` 验证执行**：在主进程内存启动单次使用的本地匿名 TCP 服务（`127.0.0.1:0` + 32 字节一次性 nonce），写入不含任何密码明文的极简 helper JS 文件与平台启动包装器（Node 运行时调用 `"${process.execPath}" <helper.mjs>`；Bun 编译单文件二进制注入 `BUN_BE_BUN=1 "${process.execPath}" <helper.mjs>`，彻底规避 Windows `.cmd` 无原生 TCP 客户端的问题），仅向该单次 `git` 子进程私有 `env` 传入 `GIT_ASKPASS`、端口与 nonce，重新拿锁执行重试；
   - **“写入系统凭据管理器”先验真后写入**：**仅当上述单次 `GIT_ASKPASS` 重试命令认证成功（未再报 `auth_required_https`）后**，才通过 `stdin` 管道调用 `git credential approve` 将已验证有效的凭据写入系统凭据管理器（若用户输错密码重试仍认证失败，绝不调用 `approve` 污染系统钥匙串；若本机未配置任何 `credential.helper`，则在成功结果中明确提示本机无系统凭据助手、本次仅内存生效未持久化）。
3. **强制回收（`finally`）**：重试一结束立即关闭本地 TCP 服务、清空内存凭据引用并删除临时 helper 文件，确保磁盘、`argv`、`.jsonl` 与模型上下文**零明文残留**。

### 4.2 零依赖 URL 白名单校验（`validateGitRemoteUrl`）
- **不复用** `packages/coding-agent/src/utils/git.ts` 的 `parseGitUrl`（会拒绝 `git@github.com:org/repo.git` 且依赖 `hosted-git-info`）。
- 白名单仅允许标准 `https://`、`http://`、`ssh://`、`git://`（`hostname` 非空）及标准 SCP SSH 格式 `/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/`（冒号后不以 `//` 开头、无 `..` 路径穿越）；硬拦空串、`-` 开头、控制字符/空白、`ext::`、`file://`、`fd::` 及任意 `prefix::` 传输助手。

### 4.3 合并/变基/挑拣/回退冲突三步解决闭环
1. **定位**：`pull`/`merge`/`rebase`/`cherry_pick`/`revert` 遇冲突或调用 `git({ action: "conflicts" })`，返回所有文本冲突行区间（`ours`/`theirs`）及删改/二进制冲突类型。
2. **受控解决**：文本冲突由子 Agent（协作模式）或主 Agent（单 Agent 模式）通过 `read` + 受控 `edit` 审批修改；删改冲突若决定保留则编辑/确认文件，若决定删除则由主 Agent 执行审批确认。
3. **验证与收尾**：主 Agent 调用 `git({ action: "mark_resolved", files, resolution })`（`"stage"` 模式下锁内强制扫描无残留 `<<<<<<<` / `>>>>>>>`）→ 调用对应的 `merge_continue` / `rebase_continue` / `cherry_pick_continue` / `revert_continue` 完成操作。

### 4.4 锁与交互分离原则、全局锁序与跨进程边界
- **交互必在锁外**：所有用户 YES/NO 审批弹窗与 TUI 掩码输密码均在获取 `withGitRepoLock` / `withFileMutationQueue` **之前（或释放锁之后）**进行，严禁持锁等待人工输入。
- **执行期唯一合法锁序（单进程内有效）**：`withGitRepoLock(commonGitDir)`（外层）→ `withFileMutationQueue(...)`（内层）。改变工作区文件的动作（含 `stage_and_commit` 触发 hook）必须在**释放内层文件锁之前**回调协调器清空驻留子 Agent 的旧 `seenStates` 并写入 `[Workspace Updated by Git]` 被动通知。
- **跨进程并发**：进程间不维护跨进程文件互斥锁，依赖磁盘指纹乐观校验与 Git 自身 `.git/index.lock`（遇锁冲突明确报错，严禁自动删 `index.lock`）。

---

## 5. 验收测试矩阵（全本地临时 Git 仓库，零外网依赖）

1. **只读解析、Worktree、`repoPath` 与 Monorepo 子目录 `cwd` 边界**：普通仓库、`git worktree` 及 `clone`/`init` 出的子目录 `repoPath` 下 9 个只读动作准确运行；`cwd` 为父仓库子目录时 `../outside.ts` 被拒绝，且子 Agent 调用无参 `diff`/`log`/`status` 自动收束至 `subagentCwd` 子树、调用 `show HEAD:outside/file` 触发 `external_read` 门禁；`remote_list` 与错误 `stderr` 自动脱敏且不破坏 `diff`/`show` 源码行，同时 `GIT_TRACE*` / `GIT_CURL_VERBOSE` 被剥离、`GIT_ALLOW_PROTOCOL` 生效。
2. **冲突与全动作闭环**：覆盖 `init`、`branch_delete`（`-d` / `-D` 警示）、`tag_list`/`tag_create`/`tag_delete`、`cherry_pick*`、`revert*`、常规文本冲突（`<<<<<<<` 行号提取、残留标记拒绝 `mark_resolved`）、**删改冲突（`UD`/`DU` 无文本标记不漏检）与二进制冲突（`mark_resolved` `"ours" | "theirs"` 闭环）**。
3. **URL、Refspec 与参数防注入**：`git@github.com:org/repo.git` 通过；`-u`、`--upload-pack=...`、`ext::sh -c id`、`file:///etc/passwd`、`push({ branch: "+main" })`、`push({ branch: ":main" })`、`fetch({ ref: "+refs/heads/*:refs/heads/*" })` 及 `push({ remote: "https://evil.example/x.git" })` 全部拦截；`stage_and_commit` 空改动提前报错、存在 `pre-commit` hook 时自动升级整仓 `subtree` 锁并在提交后失效 `seenStates`。
4. **双模式权限（`isCollabActive` 唯一判定 + 单 Agent 8 类高危分级确认）、锁外审批、锁序与状态联动**：验证单 Agent 交互模式下（含 `/collab off` 存在只读冻结历史子 Agent 时）20 个常规可逆写动作免审直接执行，而未暂存 `restore`、`branch_delete({ force: true })`、4 个 `*_abort`、`push`、`remote_set_url` 必弹 `YES / NO` 确认（无 UI `-p` 单 Agent 模式下兼容自动化直接执行）；验证主-子协作模式下全部 28 个写动作在锁外弹 `YES / NO` 审批（等待审批/输密码期间不阻塞其他文件读取），执行期外层仓库锁 + 内层文件/子树锁与并发 `edit` 互斥，完成后旧 `seenStates` 失效并写入挂起子 Agent 被动通知，选 `NO` 时短路同轮后续工具并让主 Agent 当轮立即停机。
5. **跨平台 `GIT_ASKPASS`、URL 作用域 Helper 清空、先验真后 `approve`、RPC 降级与无 UI 互斥**：模拟 `auth_required_https` 通过 `process.execPath` 本地 IPC 完成一次性认证，验证同时清空通用 `credential.helper` 与 `credential.<url>.helper`（“仅本次使用”绝不落盘；“写入系统凭据管理器”输错密码不调 `approve`、验证成功后才调 `approve`、`finally` 零残留）；POSIX `setsid` 脱离 `/dev/tty` 防止 `pinentry` 卡死 TUI；自定义 `GIT_SSH_COMMAND` 仍带 `BatchMode=yes`；RPC 写操作审批降级 `ctx.ui.select`、第 3 层掩码输入不降级明文；CLI `--collab` 与 `-p`/`--mode json` 同传启动即报错拦截，SDK 协作无 UI 下 28 个写动作全部 fail-closed 报错拒绝。
