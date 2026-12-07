# VCPToolkit-systemd262

本人专用的 VCPToolBox 工具插件，提供 **ReadFile、WriteFile、EditFile、Search、ShellRun、ShellAwait、ShellKill、ShellList** 八个工具。当前插件版本 **0.1.0**；包元数据与 `plugin-manifest.json` 保持一致。

这是 **JavaScript 源码 + 配套原生二进制** 的交付，不是全组件可从源码重建的发行版。私人配置按授权保留；请勿直接公开发布。

## 从这里开始

- [设计不变量与架构决策索引（活宪法）](docs/ARCHITECTURE-INVARIANTS.md)
- [配置与运行边界](docs/CONFIGURATION.md)
- [宿主环境联动改动记录（HOST-CHANGES）](docs/HOST-CHANGES.md)
- [验证与测试](docs/TESTING.md)
- [交付清单、打包与迁移](docs/DELIVERY.md)
- [本次源码整理记录（cleanup-001）](docs/CLEANUP-REPORT.md)
- [原生文件与构建限制](native/README.md)
- [框架协议原文](docs/protocol/README.md)
- [旧工作区参考材料（44 篇，检索静音）](docs/reference/README.md)
- [历史规格、验收材料与改名记录](docs/history/README.md)

## 目录

```text
VCPToolkit-systemd262/
├── VCPToolkit.js          # direct 插件入口与工具注册
├── plugin-manifest.json   # 插件身份、工具参数与配置 schema
├── package.json           # Node 依赖、检查与测试命令
├── package-lock.json      # 固定依赖解析结果
├── config.env.example    # 脱敏配置模板（纳入版本控制）
├── config.env            # 本机私有配置（.gitignore 忽略，不删除）
├── Kernel/               # 文件证据、原子写入、截断等基础能力
├── runtime/              # 协议、适配器、任务控制与持久化
├── tools/                # 文件、搜索、Shell 工具执行器
├── native/               # rg、task helper、SHA-256 与说明
├── queries/              # RepoMap 使用的 tree-sitter 查询
├── scripts/              # 只读交付检查与测试运行器
├── tests/                # 常规、修复回归、平台门禁测试
├── docs/                 # 当前文档；history/ 为冻结历史材料
├── node_modules/         # 本机安装依赖，不进源码包
├── state/                # 本机账本、收据与锁，不进源码包
└── dist/                 # 交付压缩包与验收日志，不递归进源码包
```

## 环境要求

- **Node.js 24+**；运行宿主、安装原生依赖与测试须使用兼容的 Node ABI。用 `VCP_TOOLKIT_NODE` 指定确认过的解释器，或确保 PATH 上的 `node` 为 Node 24；`scripts/run-tests.cjs` 会自动探测 PATH（不再硬编码单机路径）。
- 完整 Shell 后端面向 **Linux x86_64、systemd 262、cgroups v2**，需要可用的 system bus、创建/查询/停止 transient unit 的权限，以及 helper 依赖的 `libsystemd.so.0`。其他平台未作兼容承诺。
- 必需 npm 依赖：`better-sqlite3`、`dbus-next`。`better-sqlite3` 原生模块必须能被宿主实际加载；任务独占锁由 `native/vcp-task-helper lock` 子命令承担，不依赖 fs-ext/node-gyp。
- `native/rg` 与 `native/vcp-task-helper` 必须保留可执行权限；不能只复制 JS 文件。

## 安装与接入

将此目录放在宿主的 `Plugin/VCPToolkit-systemd262/`（当前生产宿主机实际路径：`/data/VCPToolBox/Plugin/VCPToolkit-systemd262`）。本插件使用 **direct** 协议，由宿主加载 `VCPToolkit.js` 并调用生命周期接口；`node VCPToolkit.js` 不是独立服务启动方式。入口与 manifest 身份不因文档归档而变化。

仅在**全新的交付副本**中安装依赖：

```bash
cd /path/to/VCPToolBox/Plugin/VCPToolkit-systemd262
# 将宿主确认使用的 Node 24 所在目录加入 PATH（或用 VCP_TOOLKIT_NODE 指定绝对路径）。
export PATH="/path/to/node24/bin:$PATH"
node --version
node -p process.versions.modules
npm ci
# 首次部署且没有私有 config.env 时：
cp config.env.example config.env
```

若没有适用的预编译 npm 模块，初次安装可能需要 Python 3、make、C/C++ 编译工具链。**不要在当前正常运行目录执行 npm ci、npm rebuild 或替换 .node 文件来修复解释器不匹配**；先用正确的宿主 Node。

检查 [config.env.example](config.env.example) 并按需生成本机 `config.env`（私有文件，不纳入版本控制）后，按宿主运维流程重新加载插件/重启宿主；direct 插件不能仅凭 manifest 修改就假定代码已热更新。现有任务与数据迁移见交付说明。

## 安全验证入口

```bash
npm run check          # 布局、元数据、配置键、原生哈希、文档链接、JS/JSON 语法；不执行插件
npm test               # 常规 + repair 回归；不含真实平台测试
npm run test:contract  # 冻结的阶段一合同，指向当前源码
```

`npm run test:all` 会收集平台测试；只有未设置显式平台授权变量时才跳过真实平台部分。请先读 [测试说明](docs/TESTING.md)，不要把被跳过的用例算作平台验收成功。

## 宿主回执契约与上游演进

- 本插件通过 `runtime/result.js::toHostResult` 统一返回宿主包装：`{ status: 'success', result }` 或 `{ status: 'error', code, error, result }`，其中 `result` 为 `protocolVersion: 1` 结构化回执。
- 宿主侧 `Plugin.js` 在 `status === 'error'` 时会保留 `result` 抛出；为打通失败路径对模型的可见性，已向上游提交通用修复 PR [#660](https://github.com/lioensky/VCPToolBox/pull/660)（`fix(toolExecutor): expose structured error result to AI model view`，在 `ToolExecutor._createErrorResult` 中将结构化 `result` 及标准 `content` 多段文本数组透传至 `contentForAI`，并保护审核留言 `__vcpApprovalFeedback`）。
- **WriteFile / ReadFile 批量能力（2026-12-01 ~ 12-02 落地）**：
  - `WriteFile` 向后兼容支持 `files` 数组（或 JSON 字符串，1..50 项，禁止与单文件 `path`/`content` 混传），逐项复用原有变更队列、原子发布与写后回读验真；任一项失败立即 fail-fast 并返回已完成摘要。
  - `ReadFile` 向后兼容支持 `paths` 数组（或 JSON 字符串，1..20 项，禁止与 `path`/顶层 `expectedHash` 混传），共享单次正文预算顺序读取，单项失败不丢弃其余结果，预算耗尽后对其余项标记 `skipped (budget_exhausted)`。
- **窗口读哈希入账与 EditFile replaceAll（2026-12-07 落地）**：
  - `ReadFile` 的 `offset/limit` 窗口读与 `ranges` 同源：在**同一次打开的 fd** 上读尽同一份快照字节并派生全文 SHA-256，随 `data.baseHash` 静默入账（不二次打开文件，无 TOCTOU），因此常规窗口读即可省略 `expectedHash` 直接 `EditFile`；窗口读后文件被外部改动，`EditFile` 仍精确返回 `CONFLICT`。
  - 仅当本次确实拿不到全文哈希（如 `paths` 批量中预算耗尽被跳过的窗口项）才保留 `unpinned: true`；此时 `EditFile` 的 `HASH_STATE_MISSING` 会区分「从未读过」与「只读过 unpinned 片段」，后者提示整文件 `ReadFile` 或显式传 `expectedHash`。
  - `EditFile` 单条 edit 支持可选严格布尔 `replaceAll: true`：对原文所有非重叠匹配一次性替换（`newText` 包含 `oldText` 不递归、不死循环）；缺省/false 仍保持 `oldText` 全局唯一；非布尔值、与锚点混传、命中 0 次均 `INVALID_ARGUMENT` 且零写入。
- **AI 视图降噪、令牌隐身与确定性收口（2026-12-01 ~ 12-02 落地，详见 [HOST-CHANGES](docs/HOST-CHANGES.md)）**：
  - **提示词瘦身与动态折叠**：`plugin-manifest.json` 拆分为常驻核心合同（Block 0）与 3 个 `threshold=0.35` 语义折叠块；宿主机常驻纯文本变量 `TVStxt/Toolkit262.txt` 同步精简。
  - **跨轮历史对齐与单行紧凑回执**：宿主 `toolExecutor.js` 固化单行紧凑 JSON `[header]` 加零转义 `[output]` 投影（并生成带 6000 字符头尾保护的 `vcpInfoPayload` 供 `streamHandler.js` / `nonStreamHandler.js` 写入历史汇总块，原始 `raw` 审计保持不可变）。按结构化判据省略默认成功态字段、`ReadFile` 文件系统属性与翻页回声、`Search` 默认 `backend` 为 `rg` 与全员已入账的空壳 `evidence[]`、批量满读占位项及空 `[output]` 块；同步消除 `ShellKill` 已确认终止的 `CANCELLED` 误报与分页态 `task.complete`/`meta.complete` 同名对撞，并为 `NOT_FOUND` 补齐近场恢复指引。
  - **游标/句柄短别名与隐式 SHA-256 账本**：宿主维护 `cursorAliasStore`（`cur-<8hex>`）、`handleAliasStore`（活跃任务 `hnd-<8hex>`、终态读尽隐藏）与会话级 `fileHashState`（优先按 `x-vcp-session-id` 请求头隔离，缺失时回退启发式指纹），出站隐藏 64-hex 哈希与 `[FILE_HASH]`，入站自动还原/补全并在失效或未读时 fail-closed 返回 `CURSOR_EXPIRED` / `HANDLE_EXPIRED` / `HASH_STATE_MISSING`；窗口读已由同一次 fd 快照入账全文哈希（不再标 `unpinned`），只有确实拿不到全文哈希的窗口项才标 `unpinned: true`。
  - **历史影子分支退役**：宿主侧移除 `ContinueReceipt` 旁路凭票及 `VCP_262_*` 开关矩阵；插件侧移除 `taskController.legacyShell` 过渡路径与 `VCPToolkitMapEnabled` 符号地图分支，Shell 门禁收敛为 `deterministic` / `gated` 二态。
- **任务终态时间与只读枚举（2026-12-07 落地）**：
  - `tasks.finished_at` 修复：任务**首次**进入 `succeeded / failed / cancelled / timed_out` 时，由 store-worker 的统一写库边界用同源时钟（controller 注入的 `clock`，缺省墙钟）写入真实毫秒时间戳，并保证 `finished_at >= created_at`（`started_at` 非空时 `>= started_at`）；重复对账/清理/迟到的终态证据**不会覆写**已有非空 `finished_at`（幂等护栏）。旧库升级前已终态且 `finished_at IS NULL` 的历史行**不补写**（不伪造历史）；这类行在 `ShellList state=terminal` 中省略 `finishedAt` 字段。
  - 新增 `ShellList` 只读枚举工具：`state=active(默认)|terminal|all`，`limit` **安全正整数** 1..100（默认 20，字符串数字/小数/越界拒绝），按 `createdAt` 倒序返回本会话最近的 N 条任务；状态迁移与 `ShellRun/ShellAwait/ShellKill` 共用同一 `sessionScopeHash` 会话作用域（`tasks.session_key`，Schema v4；旧库平滑升级、历史 NULL 行对任何调用方不可见），无会话调用方只看到无作用域（`''`）任务。每条 `handle` 经 alias-store 签发为 `hnd-<8hex>` 短别名，可直接传给 `ShellAwait/ShellKill`；仅回传 `handle/requestId/state/command(单行截断)/cwd/createdAt/startedAt/finishedAt/exitCode/signal`，不回吐日志正文。Shell 门禁关闭时与其余 Shell 工具一致返回 `DEPENDENCY_UNAVAILABLE`，不影响四个文件工具。
- 待上游合并 PR `#660` 后，宿主成功与失败两条链路均原生支持标准 `content` 数组；本插件后续可在插件自身封装零转义头体分离视图，无需在宿主维护私有特判。

## 使用边界

本机私有 `config.env` 保留在磁盘但不纳入版本控制，源码交付只包含脱敏模板；不提供多租户沙箱安全承诺。Shell、文件写入与编辑会作用于宿主权限范围内的真实资源；工具参数与结果合同以 [plugin-manifest.json](plugin-manifest.json) 及实现为准。

`state/` 不是可随意删除的缓存。源码整理没有清空它，也没有替换已安装依赖、执行真实 systemd 压力测试或改变工具业务逻辑。
