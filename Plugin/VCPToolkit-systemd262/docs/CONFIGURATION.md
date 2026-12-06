# 配置与运行边界

[返回首页](../README.md)

## 配置来源

宿主 `Plugin.js` 读取插件目录的 `config.env`，按 manifest 的 `configSchema` 合并配置，再传给插件初始化函数。插件级配置优先于同名全局项。业务入口不是一个自动加载 dotenv 的独立 CLI；仅设置 shell 环境变量并直接执行入口文件，不能代替宿主初始化。

仓库只跟踪脱敏模板 [config.env.example](../config.env.example)；本机私有 `config.env` 已被 `.gitignore` 忽略，保留在磁盘上供现网宿主读取，不随源码提交、也不会在整理时被删除。首次部署：

```bash
cp config.env.example config.env
# 按宿主环境填写（尤其是 installId、dataDir、cursorSecret）
```

以下是本机现网当前值与模板默认值的对照（`config.env` 属私有文件，实际值以磁盘为准）：

| 键 | 当前值 | 作用 |
|---|---|---|
| `taskController.enabled` | `true` | 启用新任务管家 |
| `taskController.installId` | `vcp-toolkit-systemd262` | 账本安装身份，不可随意修改 |
| `taskController.unitPrefix` | `vcp-task-` | systemd unit 前缀 |
| `taskController.dataDir` | `state/tasks` | SQLite 账本与锁 |
| `taskController.helperReceiptDir` | `state/task-receipts` | helper 收据目录 |
| `taskController.helperPath` | `native/vcp-task-helper` | 配套 helper（receipt / journal / lock） |
| `budget.maxBytes` | `5600` | 单次正文读取字节预算（对齐外层 6000 字符汇总截断线；未配置时回退 `50KB`，`budgetSource=default`） |
| `budget.maxLines` | `5540` | 单次正文读取行数预算（未配置时回退 `2000` 行） |
| `taskController.retentionDays` | `7` | 任务记录保留天数（动态接入：计算 `tasks.expires_at`） |
| `taskController.requestRetentionDays` | `30` | 请求墓碑保留天数（透传至 `policy.requestRetentionDays`） |
| `taskController.expirySweepIntervalMs` | `3600000` | 到期清扫间隔毫秒（驱动 `scheduleExpirySweep`；未设则 1 小时） |
| `taskController.extraPath` | `/data/VCPToolBox/node_modules/.bin` | 追加至子进程 PATH 前端的绝对路径（冒号分隔） |
| `taskController.cursorSecret` | `<本机随机 64 位十六进制>` | 游标 HMAC-SHA256 密钥（同时注入 controller 与 reader；模板留空时按插件目录派生） |

可选资源与时限键（未配置时使用 `runtime/tasks/spec.js` 的默认值）：

| 键 | 默认值 | systemd 映射 |
|---|---|---|
| `taskController.memoryMaxBytes` | `1073741824`（1 GiB） | `MemoryMax` |
| `taskController.memorySwapMaxBytes` | `0` | `MemorySwapMax` |
| `taskController.cpuPercent` | `200` | `CPUQuotaPerSecUSec` |
| `taskController.tasksMax` | `256` | `TasksMax` |
| `taskController.stopGraceMs` | `5000` | `TimeoutStopUSec`（毫秒 × 1000） |
| `taskController.runtimeLimitMs` | `3600000`（1 小时） | `RuntimeMaxUSec`（毫秒 × 1000） |
| `taskController.slice` | `vcp.slice` | `Slice` |

> **保留与清扫键生效机制**：以上键已通过 `plugin-manifest.json`（`configSchema`）与 `VCPToolkit.js::createConfiguredTaskController` 统一校验并注入 `policy`。`retentionDays` 参与 `tasks.expires_at` 计算，`expirySweepIntervalMs` 控制后台清扫周期；未配置或填空时安全回退至代码默认值。

相对路径以插件目录为基准解析。初始化将任务后端所需路径转换为绝对路径。不要用进程当前工作目录推断这些配置的落点。

## 原生依赖与 Shell 门禁

- Shell 后端依赖 `better-sqlite3`（SQLite 引擎）与随包的 `native/vcp-task-helper`（receipt / journal / lock 子命令）。初始化会真实探测 `better-sqlite3`，不仅检查包名是否存在。
- 任务存储的独占锁由 `vcp-task-helper lock --path <abs>` 常驻子进程持有：`O_NOFOLLOW` 打开锁文件、非阻塞 `flock(LOCK_EX|LOCK_NB)`，成功后输出 `LOCKED` 并等待 stdin EOF 或 SIGTERM；主进程异常退出时管道关闭，helper 自动退出并由内核释放锁。**不再依赖 fs-ext / node-gyp 原生扩展。**
- 原生依赖不可用时，三个 Shell 工具会关闭执行门并返回 `DEPENDENCY_UNAVAILABLE`；不会静默降级到旧 Shell。
- Shell 门禁为严格的二态（`deterministic` / `gated`）：过渡性 `taskController.legacyShell` 路径已移除；当 `taskController.enabled!==true` 或装配失败时，直接关闭 Shell 执行门并返回 `DEPENDENCY_UNAVAILABLE`，不影响 `ReadFile`、`WriteFile`、`EditFile` 与 `Search`。

ABI 不匹配时，先确认宿主解释器及 `process.versions.modules`，再用同一兼容 Node 运行。不要对正常安装执行 `npm rebuild`；依赖确实未安装时，才在正确解释器下安装。

helper 的平台要求和构建/替换纪律见 [原生文件说明](../native/README.md)。

## 状态与迁移

`installId` 是账本身份，已有数据库会核对它；只修改配置而保留旧账本可能导致拒绝打开。生产迁移需要先停止任务入口并按宿主运维流程停止相关进程，确保 SQLite/WAL、收据与身份配置的一致性，再备份迁移。

- 新安装：源码包不附旧 `state/`，由运行时按配置建立新状态。
- 原实例恢复：不要删除、覆盖或从旧源码备份恢复正在使用的账本。
- 同机并行副本：不得直接同时启用相同身份/前缀的副本；先规划隔离的 installId、unitPrefix 与状态路径。

源码包只保留脱敏配置模板；本机 `config.env` 与运行账本属于私有运行态，不应把高权限工具作为面向不可信用户的沙箱。
