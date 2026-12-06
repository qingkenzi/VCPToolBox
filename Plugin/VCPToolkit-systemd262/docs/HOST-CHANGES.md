# 262 宿主环境联动改动记录（HOST-CHANGES）

[返回首页](../README.md)

本文件完整记录为了支持 **VCPToolkit-systemd262** 的零转义头体分离、高风险状态防呆、跨轮历史减负、游标/句柄短别名、隐式 SHA-256 账本、单行紧凑回执及确定性收口，对宿主核心仓库（`/data/VCPToolBox`）所做的全部文件改动与架构约定。

用于日后宿主跟踪上游（`upstream/main`）更新、Rebase、Cherry-pick 或迁移部署时精准对账，防止宿主侧联动逻辑被冲掉或产生语义断层。

---

## 一、 宿主改动总览表

| 序号 | 宿主文件路径 | 改动性质 | 归属阶段 / 目的 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| **1** | `modules/vcpLoop/toolExecutor.js` | 核心执行器 | PR #660 + 头体分离 + 游标/句柄短别名 + 隐式 SHA-256 账本 + 单行紧凑回执 + `vcpInfoPayload` 投影 + 退役 `ContinueReceipt` 与 `VCP_262_*` 开关 | 已上线验真 |
| **2** | `modules/handlers/streamHandler.js` | 流式循环 | 提取 `x-vcp-session-id` 透传给 `toolExecutor`；2 处 `streamVcpInfo` 优先复用 `vcpInfoPayload` | 已上线验真 |
| **3** | `modules/handlers/nonStreamHandler.js` | 非流式循环 | 提取 `x-vcp-session-id` 透传给 `toolExecutor`；2 处 `streamVcpInfo` 优先复用 `vcpInfoPayload` | 已上线验真 |
| **4** | `modules/toolCallRecordStore.js` | 调用持久化 | `startWatcher` 补充 `persistent: false` 防止短进程/测试挂起 | 已上线验真 |
| **5** | `TVStxt/Toolkit262.txt` | 常驻提示词 | 精简 262 路由与红线，同步 `ReadFile(paths)`、`WriteFile(files)` 与宿主托管 `expectedHash` 口径 | 已上线验真 |
| **6** | `tests/toolkit262ContentForAI.test.js` | 宿主单测 | 覆盖头体分离、短别名、隐式哈希账本、会话隔离、紧凑回执、`WriteFile(files)`、`unpinned`、`ShellKill`/分页/`NOT_FOUND` | 全量 PASS |
| **7** | `tests/continueReceipt.test.js` | 宿主单测 | 验证 `ContinueReceipt` 旁路凭票已彻底退役、标准 `nextAction` 保持单一通道 | 全量 PASS |
| **8** | `tests/toolExecutorErrorResult.test.js` | 宿主单测 | PR #660 配套单测，验证失败 `result` 穿透给 AI | 全量 PASS |

---

## 二、 逐文件详细修改清单

### 1. `modules/vcpLoop/toolExecutor.js`

#### A. 游标与句柄短别名池（内存态，上限 500、TTL 2h、LRU 续期）
* **`cursorAliasStore`**：出站将不透明长游标映射为 `cur-<8hex>`；入站自动还原，缺失或宿主重启时 fail-closed 返回 `CURSOR_EXPIRED`。
* **`handleAliasStore` + `handleReverseStore`**：同一活跃任务 `rawHandle` 跨页复用稳定短别名 `hnd-<8hex>`（存在 `nextAction.args.handle` 时单点保留并去重 `data.handle`/`task.handle`）；终态读尽且无 `nextAction`、非 `unknown` 时直接隐藏 `handle`；入站自动还原，失效时 fail-closed 返回 `HANDLE_EXPIRED`。

#### B. 会话级隐式 SHA-256 账本与冲突护栏
* **`fileHashState` + `conflictCounter`**（单会话上限 500 路径、全局 200 会话、TTL 2h）：
  * **会话隔离键**：`resolveFileHashScopeKey` 优先使用 `options.sessionId`（来自请求头 `x-vcp-session-id`，前缀 `sess:`）；未提供时回退为 `clientIp + 首条 system 前 128 字符 + 早期真实用户消息（不足 32 字符顺延最多 3 条）` 的启发式指纹。
  * **路径归一化**：相对路径未设 `VCP_TOOLKIT_CWD` 时，由插件目录反推仓库根目录（`Plugin/<plugin-name>` 的上两级），不再硬编码宿主机绝对路径。
  * **出站自动记账**：`ReadFile`（单/批）、`Search(evidence)`（`versioned === true`）、`WriteFile`（单/批，含批量报错态已落盘的 `data.batch.completed`/`hashes`）与 `EditFile` 成功时自动写入/刷新真实 64-hex SHA-256。
  * **入站补全与防错红线**：
    * `EditFile` 省略 `expectedHash` 时自动注入账本值；未观测过的文件严格 fail-closed 返回 `HASH_STATE_MISSING`（绝不偷读磁盘）；显式传入 64-hex 时原样透传。
    * `ReadFile`（含批量 `paths`）在 `offset > 1` 且未传 `expectedHash` 时，命中账本则自动补全；未命中不拦断只读，但在 AI 视图显式标出 `unpinned: true`（避免静默失锁）。
    * `EditFile` 触发 `CONFLICT`（严格限定 `receipt.tool === 'EditFile'`，不误伤 `WriteFile` 的 `EEXIST`）时立即清账并递增计数：第 1 次置顶重读指引，连续 ≥ 2 次置顶硬告警阻断死循环。

#### C. 单行紧凑回执投影与 `vcpInfoPayload`（`_projectProtocolV1ForAI` + `buildProtocolV1SummaryPayload`）
* **头体分离与单行控制面**：`protocolVersion === 1` 回执拆分为 `[header]\n<单行紧凑JSON>` 与零转义 `[output]\n<正文>`；原始 `result.raw` 与落盘审计记录保持完整不可变。
* **高风险告警置顶**：`mutation.state === 'committed' && verified === false`、`commitState === 'unknown'` / `COMMIT_UNKNOWN`、`EditFile` `CONFLICT` 均在 `[header]` 前置顶中文红线告警。
* **结构化去噪（无业务文案正则猜测）**：
  * 省略 `protocolVersion`、`timestamp`、`meta.invocationId`、默认 `status: "success"`、与 `error.code` 同义的 `status: "error"`、默认 `retryable: false`（保留 `retryable: true`）以及纯 `{ complete: true }` 的 `meta`。
  * 终态成功/失败的 `ShellRun`/`ShellAwait` 省略冗余 `task`/`requestId`/`records` 与 `COMMAND_FAILED` 样板文案；分页态（`nextAction.kind === 'reread'`）省略 `task.complete: true`，消除与 `meta.complete: false` 的同名对撞。
  * `ShellKill` 在 `task.termination === 'confirmed'` 或 `data.kill === 'already_terminal'` 时剥离 `error: { code: "CANCELLED" }`，避免将成功终止误标为错误。
  * `ReadFile` 成功态省略 `mtime`/`mode`/`size`/`requestedPath`、满读 `outputLines`、单页导航及尾部翻页复读；纯窗口切页（`truncationKind === 'window'`）省略 `truncated`/`truncationKind`/重复外层 `path`/冗余 `meta`（预算硬截断 `bytes`/`lines`/`both` 完整保留）。
  * `Search` 省略默认 `backend: "rg"` 与全员已入账的空壳 `evidence[]`（仅保留 `versioned === false` 的 `{ path, reason }` 与 `native` 降级信息）。
  * 批量 `ReadFile(paths)` / `WriteFile(files)` 全成功态省略派生计数与满读/冗余属性；`EditFile`/`WriteFile` 成功且无 `warnings` 时省略正文；所有 `error` 回执及非 Shell 工具在 `output === ''` 时省略空 `[output]` 块。
  * `NOT_FOUND` 错误在 `error.message` 尾部补齐极短恢复指引（核对路径 / 新建改用 `WriteFile`）。
  * 标准续办 `nextAction` 统一收敛为 `{ kind, tool, args }`；`buildProtocolV1SummaryPayload` 复用 `contentForAI` 并对超 `6000` 字符 `[output]` 做头尾截断（前 `2500` + 后 `1500`，不劈代理对）。

#### D. 历史旁路与开关退役
* 彻底移除 `ContinueReceipt` 旁路凭票（`receiptStore`、`_issueReceiptRef`、`_executeContinueReceipt`）以及 `VCP_262_IMPLICIT_HASH`、`VCP_262_COMPACT_RECEIPT`、`VCP_262_READ_DEDUP` 环境变量开关，收敛为单一确定运行形态。

---

### 2. `modules/handlers/streamHandler.js` & `modules/handlers/nonStreamHandler.js`

* **真实会话标识透传**：统一从 `req?.headers?.['x-vcp-session-id']` 提取 `sessionId` 并传入 `toolExecutor.execute` / `executeAll`（前端未传时自动回退启发式指纹）。
* **消除跨轮历史污染**：normal 与 archery 共 4 处 `vcpInfoHandler.streamVcpInfo(...)` 统一改为优先传入 `result.vcpInfoPayload || result.raw || result.error`，保留 `[[VCP调用结果信息汇总: ... VCP调用结果结束]]` 外壳兼容 `roleDivider` 与 `contextBudget.slimToolResultBlocks`。

---

### 3. `modules/toolCallRecordStore.js`

* `startWatcher()`（L172）为 `chokidar.watch` 增加 `persistent: false`，避免短进程或单元测试结束后事件循环挂起，不影响常驻 `server.js` 的配置热加载。

---

## 三、 验收基准与对账命令

在宿主仓库根目录 `/data/VCPToolBox` 下执行：

```bash
# 宿主 6 份联动回归套件全量验收（85/85 PASS，自然退出）
node --test tests/toolkit262ContentForAI.test.js \
            tests/continueReceipt.test.js \
            tests/contextBudget.test.js \
            tests/toolResultBatch.test.js \
            tests/jevToolLoop.test.js \
            tests/dynamicFoldFallback.test.js

# PR #660 与审核留言回归
node --test tests/approvalFeedbackPassthrough.test.js \
            tests/toolExecutorErrorResult.test.js

# 验证短进程不挂起
node -e "const s = require('./modules/toolCallRecordStore'); s.initialize();"
```

---

## 四、 升级与合并（Rebase）维护守则

当宿主同步上游更新（`git fetch upstream && git merge/rebase upstream/main`）发生冲突时：
1. **`modules/vcpLoop/toolExecutor.js`**：保留 `cursorAliasStore`、`handleAliasStore`、`fileHashState`/`conflictCounter`、入站还原与拦截分支、`_projectProtocolV1ForAI` 与 `buildProtocolV1SummaryPayload`（勿重新引入 `ContinueReceipt` 旁路）。
2. **`modules/handlers/streamHandler.js` & `nonStreamHandler.js`**：保留 `x-vcp-session-id` 提取透传及 4 处 `result.vcpInfoPayload || result.raw || result.error`。
3. **`modules/toolCallRecordStore.js`**：确保 `chokidar.watch` 包含 `persistent: false`。
4. 合并后必须重新执行上述宿主回归套件与插件 `npm run check && npm test && npm run test:contract`。
