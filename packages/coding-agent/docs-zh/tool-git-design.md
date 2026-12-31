# 独立 `git` 工具规格设计文档（A+B 精简定稿版）

> 定位：面向主-子协作模式的**精简 8 动作**原子 Git 写操作工具（`defaultActive: false`，仅在 `/collab` 协作模式开启时动态激活），专注于解决纯 `bash` 无法干净处理的三类问题：① 多 Agent 并发修改同一仓库时的仓锁/文件锁与 `seenStates` 失效同步；② 全屏 TUI 下防 `/dev/tty` 卡死与零明文 `GIT_ASKPASS` 凭据投递；③ 冲突（文本/删改/二进制）结构化定位与防误操作强校验。
> **职责划分**：单 Agent 模式默认不加载本工具（零 Schema Token 占用），直接用 `bash` 自由执行 Git 命令；协作模式下的所有只读查询（`status`/`diff`/`log`/`show`/`blame` 等）与低频管理命令均回归受控 `bash`（子 Agent 通过只读白名单执行只读 Git 查询），不再为只读查询单独维护工具 Schema。
> 关联文档：[主 Agent 与子 Agent 协作架构设计文档](main-sub-agent-collab-design.md)

---

## 1. 设计目标与安全边界

1. **按需激活与物理权限分离（A 路线）**：
   - `git` 工具由内置扩展 `builtin:collab` 以 **`defaultActive: false`** 注册在主 Agent 上：
     - **默认单 Agent 模式（`!isCollabActive(session)`）**：`git` 工具不激活（不进入模型工具列表，零 Token 开销，保持 `DEFAULT_TOOL_NAMES` 不变），模型直接使用 `bash` 执行 Git 命令；
     - **主-子协作模式（`isCollabActive(session) === true`，通过 `/collab on` 或 `--collab` 开启）**：动态激活主 Agent 的 8 动作 `git` 工具（`/collab off` 时自动卸载）；全部 8 个动作在锁外经 `ApprovalGate` 强制 `YES / NO` 审批（选 `NO` 置 `rejectedInCurrentMainTurn = true` 短路同轮后续工具并当轮停机）；
     - **子 Agent**：物理上**不挂载 `git` 写工具**（所有只读 Git 查询走 `shell-guard` 只读白名单，写 Git 命令在 Shell 层硬阻断）。
2. **原子参数防注入与无 Shell 执行**：
   - 所有动作按 `action` 枚举构造固定 `argv`，底层无 Shell 执行（`shell: false`）。
   - 严禁外部参数透传 `-c`、`--exec`、`--upload-pack`、`--receive-pack`（仅第 3 层一次性 `GIT_ASKPASS` 重试路径在引擎内部固定前置 `-c credential.helper=` 与已配置 URL 作用域 `-c credential.<scope>.helper=` 清空项）。
   - **Refspec 与裸 URL `remote` 防注入**：`pull`/`push` 的 `remote` 必须匹配当前仓库 `git remote` 已配置远端名（封堵裸 URL 或本地路径）；`branch` 经同步正则 + `git check-ref-format --branch` 双重校验（前置硬拦 `-`/`@`/`/` 开头、`.lock` 结尾、`..`、`@{` 及 `+`/`:`/`*`/`?`/`[`/`\`/`~`/`^`，封堵 Git 2.31 `+main` 强推与 `:main` 删远端分支）；`ref`/`onto`/`startPoint` 禁 `-` 开头；文件路径参数前强制加 `--` 分隔符。
3. **非交互防卡死、`/dev/tty` 剥离、协议白名单与环境变量净化**：
   - 固定注入 `GIT_TERMINAL_PROMPT=0`、`GIT_ALLOW_PROTOCOL=https:http:ssh:git`（从底层封堵 `ext::`、`file::`、`fd::` 及 `.git/config` `insteadOf file://` 跳转）、`GIT_EDITOR=true`、`GIT_SEQUENCE_EDITOR=true`、`GIT_PAGER=cat`、`LC_ALL=C`、`LANG=C`。
   - **控制终端剥离**：POSIX 通过 `exec.ts` 的 `detachControllingTty: true`（`detached: true` 调用 `setsid` + 负 PID `-proc.pid` 杀进程组）并清空 `GPG_TTY`，防止 `pinentry-tty`/`pinentry-curses` 冲花或卡死 TUI；Windows 固定 `windowsHide: true`。
   - **SSH 强制非交互**：未设 `GIT_SSH_COMMAND` 时注入 `ssh -o BatchMode=yes`；已自定义但未含 `BatchMode=` 时自动补齐。
   - **剥离调试变量防凭据泄露**：剔除 `GIT_TRACE*` 与 `GIT_CURL_VERBOSE`；仅在 `!hasUI` 或无桌面 SSH 会话注入 `GCM_INTERACTIVE=never`，本地桌面交互终端放行系统 GCM 浏览器 OAuth 登录。

---

## 2. 模块归属与可复用底层

- **核心无 UI 引擎（`packages/collab`）**：
  - `src/git-paths.ts`：`findGitPaths(cwd)` 返回 `{ repoRoot, gitDir, commonGitDir, headPath }`（兼容普通仓库与 `git worktree`，`footer-data-provider.ts` 复用）。
  - `src/git-repo-lock.ts`：按规范化 `commonGitDir` FIFO 串行化的 `withGitRepoLock`。
  - `src/file-mutation-queue.ts`：层级 `exact` / `subtree` 文件锁 `withFileMutationQueue` 与防死锁字典序 `withOrderedFileLocks`。
  - `src/git-ops.ts`：8 个核心写动作执行器、`validateGitRemoteUrl`、`--porcelain=v2 --branch -z` 状态解析、文本/删改/二进制冲突扫描、分层凭据脱敏与第 3 层零落盘 `GIT_ASKPASS`。
- **工具定义与渲染层（`packages/coding-agent`）**：
  - `src/core/tools/git.ts`：`createMainGitToolDefinition`（`defaultActive: false`、`executionMode: "sequential"`、`truncateHead` 2,000 行 / 50 KB、脱敏 `renderCall`/`renderResult`）。
  - `src/extensions/collab/`：`index.ts`（`/collab [on|off|status]` 动态 `setActiveTools` 开关 `git` 工具 + `WeakMap` 会话状态 + 选 `NO` 同轮短路停机）、`approval-dialog.ts`（TUI 审批 + RPC `select` 降级）、`git-credential-dialog.ts`（TUI `•` 掩码输入，RPC 严禁降级明文）。

---

## 3. 精简 8 动作规格与 Schema（B 路线）

平铺 Strict JSON Schema（无 `minimum`/`maximum`/`maxItems`/`minLength`，所有 `enum` 显式带 `type: "string"`），全部动作支持可选 `repoPath`（规范化后必须位于 `cwd` 内）；所有含 `files[]` 参数的动作强制校验每个路径同时位于 `repoRoot` 与 `cwd` 内，禁止 `.`、仓库根目录与 `.git` 路径段。

| `action` | 参数（均含可选 `repoPath?`） | 审批前预览、校验与执行期锁范围 |
| :--- | :--- | :--- |
| `commit` | `{ files: string[]; message: string }` | 强制显式非空 `files[]` 与 `message`，无改动直接报错不弹窗；弹窗前生成 diffstat 预览；外层 `withGitRepoLock` → 内层若存在可执行 commit hook 或 `core.hooksPath` 自动升级 `withFileMutationQueue(repoRoot, "subtree")`，否则 `withOrderedFileLocks(files, "exact")`；120s 超时执行 `git add -A -- <files>` + `git commit -m <msg> -- <files>`；释放内层锁前回调 `onWorkspaceMutated`；GPG 签名失败返回解锁提示（严禁 `--no-gpg-sign`）。 |
| `switch` | `{ branch: string; create?: boolean; startPoint?: string }` | `branch` 经同步 + `check-ref-format --branch` 双重校验；`create: true` 时执行 `git switch -c <branch> [startPoint]`，否则 `git switch -- <branch>`；外层 `withGitRepoLock` → 内层 `withFileMutationQueue(repoRoot, "subtree")`（120s 超时）；释放锁前回调 `onWorkspaceMutated`。 |
| `pull` | `{ remote?: string; branch?: string; mode?: "ff-only" \| "merge" \| "rebase" }` | `remote` 须为已配置远端名且有效 URL 过 `validateGitRemoteUrl`；默认 `mode: "ff-only"`；支持第 3 层 `GIT_ASKPASS` 重试；外层 `withGitRepoLock` → 内层 `subtree` 锁（120s）；遇冲突自动扫描并返回结构化 `conflicts`（文本行区间 / `UD`·`DU` 删改 / 二进制）；释放锁前回调 `onWorkspaceMutated`。 |
| `push` | `{ remote?: string; branch?: string; setUpstream?: boolean }` | **硬禁 `--force`/`--force-with-lease`、`+` 强推 refspec、`:` 删远端分支与裸 URL `remote`**；锁外采集待推 commit 列表预览；支持第 3 层 `GIT_ASKPASS` 重试；持 `withGitRepoLock`（120s）。 |
| `merge` | `{ step?: "start" \| "continue" \| "abort"; ref?: string; noFf?: boolean }` | 默认 `step: "start"`（校验 `ref`，遇冲突返回 `conflicts`）；`continue` 先校验无未解决冲突再执行 `git merge --continue`；`abort` 执行 `git merge --abort`；外层 `withGitRepoLock` → 内层 `subtree` 锁；释放锁前回调 `onWorkspaceMutated`。 |
| `rebase` | `{ step?: "start" \| "continue" \| "abort"; onto?: string }` | 默认 `step: "start"`（校验 `onto`，遇冲突返回 `conflicts`）；`continue` 先校验无未解决冲突再执行 `git rebase --continue`；`abort` 执行 `git rebase --abort`；外层 `withGitRepoLock` → 内层 `subtree` 锁；释放锁前回调 `onWorkspaceMutated`。 |
| `resolve` | `{ files: string[]; resolution?: "stage" \| "remove" \| "ours" \| "theirs" }` | **弹窗前与锁内双重调用 `git ls-files -u` 强校验所有目标均处于 `unmerged` 冲突态**（杜绝借 `resolution: "remove"` 删非冲突文件）；`"stage"` 锁内扫描拒残留 `<<<<<<<`/`>>>>>>>` 后 `git add --`；`"remove"` 执行 `git rm -f --`；`"ours"`/`"theirs"` 校验对应 stage 2/3 存在并执行 `git checkout --ours\|--theirs --` + `git add --`；外层 `withGitRepoLock` → 内层 `withOrderedFileLocks(files, "exact")`；释放锁前回调 `onWorkspaceMutated`。 |
| `restore` | `{ files: string[]; staged?: boolean }` | 强制显式非空 `files[]`；弹窗前生成 diffstat 预览；外层 `withGitRepoLock` → 内层 `withOrderedFileLocks(files, "exact")` 执行 `git restore [--staged] -- <files>`；`staged !== true` 时释放锁前回调 `onWorkspaceMutated`。 |

> **手动单 Agent 调用兜底**：若用户通过 `--tools` 或 SDK 在非协作模式下显式调用本工具，不可逆/外发高危动作（`push`、未设 `staged: true` 的 `restore`、`merge`/`rebase` 的 `step: "abort"`、`resolve` 的 `resolution: "remove"`）在 `hasUI === true` 时仍自动触发 `YES / NO` 审批。

---

## 4. 三层 Git 登录凭证、脱敏与锁序协议

1. **安全红线与分层脱敏**：工具 Schema 严禁设 `password`/`token` 字段；`redactGitCredentials` 对所有输出抹除 `scheme://user:secret@host`，启发式 PAT 正则仅作用于 `stderr`、审批预览与错误诊断文本。
2. **第 1 层**：无缝复用本机 `ssh-agent` 与系统 `credential.helper`（本地桌面交互终端放行 GCM OAuth）。
3. **第 2 层**：4 类结构化鉴权诊断（`auth_required_https`、`auth_required_ssh`、`ssh_host_untrusted`、`permission_denied`），明确阻止模型盲目重试。
4. **第 3 层（交互式 TUI 掩码输入 + 零落盘 TCP `GIT_ASKPASS`）**：
   - `pull`/`push` 命中 `auth_required_https` 时先**释放全部仓库/文件锁**，通过专用 `•` 掩码组件采集 `Username`/`Password` 与存储选择（RPC 下 `custom()` 返回 `undefined` 直接回退第 2 层，严禁降级明文 `ctx.ui.input`）；
   - 重试前通过 `git config --null --get-regexp "^credential(\\..+)?\\.helper$"` 枚举并内部前置 `-c credential.helper=` 与所有 URL 作用域 `-c <scopedKey>=` 清空助手列表；
   - 启动 `127.0.0.1:0` + 32 字节 nonce 本地匿名 TCP 服务与跨平台零明文包装器（Windows `.cmd` / POSIX `0o700` `.sh`，兼容 Bun 单文件 `BUN_BE_BUN=1`）重新加锁重试 1 次；
   - 仅当重试认证成功且用户勾选持久化时才通过 `stdin` 管道调用 `git credential approve`（输错密码绝不污染钥匙串）；`finally` 立即关闭 TCP、清内存引用、删临时目录。
5. **唯一合法锁序**：所有用户弹窗与掩码输入均在锁外执行；执行期严格遵守外层 `withGitRepoLock(commonGitDir)` → 内层 `withFileMutationQueue(...)`，且在释放内层文件锁前同步触发 `onWorkspaceMutated`。

---

## 5. 验收测试矩阵（全本地临时仓库，零外网依赖）

1. **8 动作全闭环与锁序**：`commit`（空改动拦截、`pre-commit` hook 升级 `subtree` 锁、释放锁前 `onWorkspaceMutated`）、`switch`（新建/切换）、`pull`/`push`（本地 `127.0.0.1` `git http-backend`）、`merge`/`rebase`（`start`/`continue`/`abort`）、`resolve`（文本残余标记拦截、`UD` 删改冲突、二进制 `ours`/`theirs`、**非冲突文件硬拒**）、`restore`（`staged` 与工作区回滚）。
2. **URL、Refspec 与参数防注入**：`validateGitRemoteUrl`、`+main`/`:main`/`--delete`/裸 URL `remote`/`insteadOf file://`、`GIT_TRACE*` 剥离、`repoPath`/`files` 越界与 `.git`/`.` 拦截、子 Agent 写拒绝。
3. **第 3 层 `GIT_ASKPASS`**：4 类鉴权诊断、锁外采集、通用与 URL 作用域 `credential.*.helper` 清空、输错密码不调 `approve`、验证成功后才 `approve`、`finally` 零残留。
4. **按需激活与宿主集成**：单 Agent 模式默认不激活 `git`（`defaultActive: false`）且不污染 `DEFAULT_TOOL_NAMES`；`/collab on` 动态激活并全审 8 动作、`/collab off` 动态卸载；选 `NO` 或 RPC `select -> undefined` 同轮短路停机；`--collab` 与 `-p`/`--mode json` 启动互斥；`WeakRef` GC 回收。
