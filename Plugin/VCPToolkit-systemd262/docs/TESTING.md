# 验证与测试

[返回首页](../README.md)

## 解释器纪律

测试统一经过 `scripts/run-tests.cjs`。它先在当前解释器探测 `better-sqlite3` 的真实可用性（实际打开 `:memory:` 并查询）；不可用时按 `VCP_TOOLKIT_NODE` → PATH 上第一个 Node 24 → 当前解释器的顺序选择解释器，不重编译原生模块，也不再硬编码 `/usr/local/bin/node`。

运行器的通过分支依赖原生探测，不负责强制校验 Node 主版本；调用前仍须确认宿主要求的 Node 24+。本机 PATH 中的 Node 22 与宿主 Node 24 不同，不能凭 `node` 名称判断。

```bash
export PATH="/path/to/node24/bin:$PATH"  # 换成宿主确认的 Node 24 目录
node --version
node -p process.versions.modules
```

## 检查层次

| 命令 | 覆盖 | 边界 |
|---|---|---|
| `npm run check` | 交付文件、版本/锁文件、配置键、native 哈希/权限、当前文档链接、全部源码 JS/JSON 语法 | 只用 Node 内置模块，不加载插件，不打开状态，不证明平台可运行 |
| `npm test` | `tests/*.test.cjs` + `tests/repair/*.test.cjs` | 含临时目录里的真实文件 I/O、rg 与 SQLite；不执行 L4 平台套件 |
| `npm run test:contract` | `docs/history/阶段一验收包/contract.test.cjs` | 用绝对 `TOOLKIT_CANDIDATE` 指向当前插件；历史测试原文保留 |
| `npm run test:all` | `tests/**/*.test.cjs` | 收集平台套件，但**不包含**历史阶段一合同；有授权环境变量时可能真实执行平台动作 |

显式指定单个回归：

```bash
node scripts/run-tests.cjs tests/search-rg-integrity.test.cjs
```

历史 `skeleton/` 只用于理解早期设计，不是当前插件，不应覆盖现有实现。历史 README 中的旧位置与命令以 [历史索引](history/README.md) 的路径映射为准。

## 平台验收门禁

真实平台套件会创建/停止 systemd unit、操作 cgroup、制造输出或资源压力、验证收据及生命周期。文件整理不能替代该验收。

- `tests/platform/R10-contract.test.cjs`：由 `R10=1`、`R10_SOURCE_DIR`、`R10_ROOT` 共同开门；部分检查还依赖 `R10_HOST_PLUGIN` / `R10_BASELINE_DIR`。
- `tests/platform/shell-result-live.test.cjs`：由 `VCP_SHELL_LIVE=1` 和绝对路径 `VCP_SHELL_LIVE_ROOT` 共同开门。
- 必须先按冻结规格准备隔离路径、确认宿主与 systemd 平台权限，再单独执行。不要把生产 `state/` 当测试沙盒。

只想收集全部套件而明确不执行平台动作，可先去掉门禁变量：

```bash
env -u R10 -u R10_SOURCE_DIR -u R10_ROOT \
    -u R10_HOST_PLUGIN -u R10_BASELINE_DIR \
    -u VCP_SHELL_LIVE -u VCP_SHELL_LIVE_ROOT npm run test:all
```

## 结果判读

- 只有 `fail 0` 且进程退出码为 0 才算该轮测试通过。
- `skipped` 不等于通过，尤其不能将平台跳过当作 systemd 262 的运行验收。
- LSP 在某些服务上只推送错误，零诊断可能是 inconclusive；本交付以显式语法检查和实际测试结果为证据，不据此宣称类型全绿。
- 整理前常规基线：**273 项通过，0 失败**。历史交付日志位置见 [交付记录](DELIVERY.md)。
- **2026-11-28 实测复核**（Node `v24.22.3` / ABI 137，`/usr/local/bin/node -> /opt/node-v24.22.3/bin/node`）：
  - `npm run check`：通过（含 manifest `configSchema` 与 `config.env.example`（及存在时的私有 `config.env`）对齐校验、native 哈希与语法检查）。
  - `npm test`：**273 项通过，0 失败，0 跳过**（不含 L4 平台门禁套件）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
- **2026-11-29 实测复核**（Node `v24.22.3` / ABI 137，审计修复闭环）：
  - `npm run check`：通过（92 个 JS/CJS 文件 + 5 个 JSON 文件语法与交付清单校验全绿；已清理遗留 `runtime/result.js.bak-20261103`）。
  - `npm test`：**279 项通过，0 失败，0 跳过**（新增 `tests/audit-fixes.test.cjs` 5 项回归守护：P1-1 `ShellAwait` 游标前置 fail-fast、P1-2 `CANCELLED` 受控文案保留、P2-1 `INVALID_CURSOR` 枚举 `reason` 透传、P2-2 `Search.limit` `1..10000` 严格校验统一、P2-3 `EditFile` 缺失/非法 `edits` 类型诊断）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
- **2026-12-01 实测复核**（Node `v24.22.3` / ABI 137，P0/P1/P2 注意力降噪、Cursor 短别名隐身与 WriteFile 批量写盘闭环）：
  - `npm run check`：通过（94 个 JS/CJS 文件 + 5 个 JSON 文件语法、配置键、native 哈希与文档链接校验全绿）。
  - `npm test`：**287 项通过，0 失败，0 跳过**（含新增 `tests/writefile-batch.test.cjs` 4 项批量写盘解码、顺序原子写盘与中途 `EEXIST` fail-fast 回归）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
  - 宿主侧回归：`tests/approvalFeedbackPassthrough.test.js`（18/18）、`tests/continueReceipt.test.js`（2/2）、`tests/toolExecutorErrorResult.test.js`（5/5）、`tests/toolkit262ContentForAI.test.js`（6/6，含 P0 视图裁剪与 P1 短别名往返/`CURSOR_EXPIRED` 拦截用例），共 **31/31 通过**；同步将 `modules/toolCallRecordStore.js` 的 `chokidar` 监听器改为 `persistent: false`，解决短进程单测结束后事件循环挂起。
- **2026-12-02 实测复核**（Node `v24.22.3` / ABI 137，阶段 A/B/C、隐式 SHA-256 账本、句柄短别名、紧凑回执收口、确定性边界清理与压测提案 3 项最小改动闭环）：
  - `npm run check`：通过（23 项必备文件、元数据一致性、配置键、native 哈希、文档链接及 95 个 JS/CJS + 5 个 JSON 语法全绿）。
  - `npm test`：**291 项通过，0 失败，0 跳过**（含 `tests/readfile-batch-elastic.test.cjs` 4 项 `ReadFile(paths)` 批量读回归；已移除弹性尾吸收特例、`VCPToolkitMapEnabled` 符号地图分支与 `taskController.legacyShell` 过渡路径）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
  - 宿主侧回归：`tests/toolkit262ContentForAI.test.js`、`tests/continueReceipt.test.js`、`tests/contextBudget.test.js`、`tests/toolResultBatch.test.js`、`tests/jevToolLoop.test.js`、`tests/dynamicFoldFallback.test.js`，共 **85 / 85 通过**（含 `x-vcp-session-id` 隔离、`unpinned` 失锁标记、`WriteFile(files)` 语义隔离、`ShellKill` 去 `CANCELLED` 误报、分页去 `task.complete` 对撞与 `NOT_FOUND` 恢复指引）。
- **2026-12-06 实测复核**（Node `v24.22.3` / ABI 137，P0 fs-ext 移除与 native lock、P1 路径解耦、P1/P2 配置模板与 configSchema 齐平）：
  - `npm run check`：通过（26 项必备文件、元数据/配置键/native 哈希/文档链接及 113 个 JS/CJS + 5 个 JSON 语法全绿）。
  - `npm test`：**340 项通过，0 失败，0 跳过**（含 `tests/task-lock-native.test.cjs` 5 项 native 锁回归、`tests/config-assembly-passthrough.test.cjs` 2 项配置贯通、`tests/path-decoupling.test.cjs` 2 项路径解耦、`tests/toolkit-debt-cleanup.test.cjs` 5 项技术债静态护栏）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
  - `/tmp` 冷安装（排除 `node_modules/`、`state/`、私有 `config.env`，隔离 npm cache）：`npm install` 成功（54 packages），随后 `npm run check` / `npm test` / `npm run test:contract` 全部通过；`usocket@0.3.0` 作为 dbus-next 的 optional 依赖未安装，不影响安装与运行。
- **2026-12-07 实测复核**（Node `v24.22.3` / ABI 137，P1 `tasks.finished_at` 终态落库 + 只读枚举 `ShellList`）：
  - `npm run check`：通过（26 项必备文件、元数据/配置键/native 哈希/文档链接及 119 个 JS/CJS + 5 个 JSON 语法全绿）。
  - `npm test`：**400 项通过，0 失败，0 跳过**。新增覆盖：
    - `tests/task-finished-at.test.cjs` 9 项：`succeeded/failed/cancelled/timed_out` 首次进入终态写入 `finished_at` 且 `>= created_at`（`started_at` 非空时 `>= started_at`）；启动拒绝路径；receipt 首导终态 = `importedAt` 且重复导入不覆写；非终态 patch 不写 `finished_at`；重复对账空 patch 与迟到终态 patch 均不覆写；时钟回拨钳制；controller 注入 `clock` 同源。
    - `tests/shelllist.test.cjs` 10 项：`active(默认)/terminal/all` 过滤与 `createdAt DESC` + limit；非法 `state`/`limit`（含字符串数字、小数、0/101）`INVALID_ARGUMENT`；`command` 单行截断；A/B 跨会话隔离与无会话仅见 `''`；v3→v4 迁移历史 NULL 行不可见；`ShellRun(background)`→`ShellList`→`hnd-8hex`→`ShellAwait/ShellKill` 闭环；Shell 门禁 `DEPENDENCY_UNAVAILABLE`；ai-projection 保留短别名；session-state 入站还原。
    - 既有 `tests/repair/R05-contract.test.cjs`、`tests/shellkill-requestid.test.cjs` 的 schema 版本断言改为与 `schema.SCHEMA_VERSION` 同源（v4）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**（阶段一 protocol-v1 合同不变）。
- **2026-12-07 实测复核**（Node `v24.22.3` / ABI 137，窗口读同 fd 全文哈希入账 + unpinned 诚实化 + `EditFile` 可选 `replaceAll`）：
  - `npm run check`：通过（26 项必备文件、元数据/配置键/native 哈希/文档链接及 117 个 JS/CJS + 5 个 JSON 语法全绿）。
  - `npm test`：**381 项通过，0 失败，0 跳过**（新增 `tests/readfile-window-hash.test.cjs` 6 项：同一次 open 内派生全文 SHA-256、窗口读不标 `unpinned` 且省略 `expectedHash` 的 `EditFile` 一次成功、外部改动后仍 `CONFLICT`、从未读过 vs 只读过 unpinned 片段文案区分、unpinned 观察可升级、批量窗口读入账；新增 `tests/editfile-replaceall.test.cjs` 10 项：非重叠全量替换/`newText` 含 `oldText` 不递归、缺省与 `false` 多处命中拒、非布尔拒、与锚点混传拒、命中 0 次拒、重叠拒、CRLF 保持与宿主直连隐式哈希联动，均零写入）。
  - `npm run test:contract`：**14 项通过，0 失败，0 跳过**。
- **宿主侧联动回归**：与上游 PR `#660` 对应的宿主错误回执穿透单测位于宿主仓库 `tests/toolExecutorErrorResult.test.js`（另配套验证 `tests/approvalFeedbackPassthrough.test.js`、`tests/continueReceipt.test.js`、`tests/toolkit262ContentForAI.test.js`、`tests/toolBatchUpstreamProjection.test.js`、`tests/nativeToolLoop.test.js`）。
