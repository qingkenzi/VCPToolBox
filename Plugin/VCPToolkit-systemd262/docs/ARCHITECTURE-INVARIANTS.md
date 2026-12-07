# VCPToolkit-systemd262 设计不变量与架构决策索引

[返回首页](../README.md)

> **定位（活宪法）**：本文件浓缩 `VCPToolkit-systemd262` 及其跨宿主薄壳适配层（如 `dsh-toolkit-262`）的**第一性总纲（公理与判定规则）**、**核心不变量（Non-Goals 与红线）**与关键架构决策记录（ADR）。
> 凡评估外部建议、实施内核重构或调整适配层行为前，先对照本清单；任何改动若触碰总纲或红线，须先正面修订本文件并经主人明确授权，**禁止通过同步修改测试断言实现静默设计漂移**。

## 零、总纲：第一性定位与性能公理

> **溯源说明**：原纲领文件《框架第一性定位与性能公理.md》及旧 `stage3/README.md` 随历史归档未提取入仓；本章依据仓内现存引用原文（`docs/reference/refactor-work/第三阶段裁定建议-第一性原理推导.md`、`第三阶段框架层呈现与预算专项建议书.md`、`阶段总索引.md` 及 `docs/history/修正执行包/R11-附注-审核更正.md`）逐条还原并置顶为本仓总纲。

### 1. 两条核心公理

- **公理 A（第一性定位 / 职责）**：框架是**确定性运行时**；使命 = **下沉物理细节与机械编排，上浮意图接口与场景感知（场景结论）**。
  - 物理细节（原子写防半状态、行号/字节统计、`cursor`/`journal`/`sd-journal` 等运输层实现、`O_NOATIME` 等运维诊断）必须沉在底层，**模型面不暴露运输词汇与运维诊断**。
  - 不含语义判断的机械步骤由框架承接，一句话：**框架承担“把话说完”，模型保留“何时停”**。
- **公理 B（性能公理 / 性能最大化准则）**：**性能 = 减少认知循环圈数 n**（LLM 秒级 ≫ 工具毫秒级）⇒ **少调用、少决策、少出错**。
  - **模型面准入判据**（第一性推导）：接受者是 LLM，其唯一能力是语义决策 ⇒ 字段与文案能否进入模型面，唯一判据是**“能否改变 Agent 的语义决策”**（非“是否真实 / 是否内部使用”）。

### 2. 三条派生判定规则（义务项 / 择优项 / 拒绝项三分法）

1. **规则 ❶（义务判据，源自公理 A）**：凡使同一输入可能产生不确定结果、不确定终止或越出声明边界者，违反“确定性”——这不是优化项，而是运行时的**负债，必须修**。
2. **规则 ❷（归属判据，源自公理 A）**：不依赖语义判断的纯机械步骤**必须由框架承担**，暴露给模型即违反公理 A；反之，只把需要语义判断的留在模型。凡新增等价语法糖或重复事实源、扩大决策面的做法，一律归入**拒绝项**。
3. **规则 ❸（度量判据，源自公理 B）**：任何宣称“更优”的主张，**必须先能测出对认知循环圈数 n 的影响**，否则不成立。

### 3. 配套准则与架构红线

- **原则 3.5「失败必须可归因」**：错误码须指向可行动方向（如原生依赖缺失报 `DEPENDENCY_UNAVAILABLE` 而非不可行动的 `INTERNAL_ERROR`）。
- **架构红线②「物理优于纪律」**：能由运行时物理机制或结构化契约兜底的，绝不靠往提示词里“补引导”；越出能力边界时**“承认边界 + 诚实报错，到此为止”**。
- **唯一意图接口**：恢复动作收敛至 `data.nextAction`（`{ kind, tool, args, resubmitAllowed, hint }`），拒绝在 `error.message` 与 `nextAction.hint` 之外新增平行指引字段。

## 一、核心设计不变量（故意如此，非漏做）

1. **本人专用，物理层确定性优先**
   - 面向本机 Linux x86_64、systemd 262、cgroups v2 与 Node 24（`package.json` 标 `private`），不作通用开源发行版或跨平台嗅探妥协。
   - 不新增通用工作流引擎或无数据触发的常驻自研守护进程。

2. **cgroup ≠ 权限沙箱；沙箱属性包须显式授权**
   - 依据 [框架协议.md](protocol/框架协议.md) §6/§8：cgroup 仅提供资源限额（`MemoryMax`/`CPUQuotaPerSecUSec`/`TasksMax` 等），不宣称为文件/网络权限沙箱。
   - `ProtectSystem`/`ProtectHome`/`PrivateTmp`/`SystemCallFilter` 等 systemd 沙箱属性包属于改变访问范围的加固默认，**严禁由模型参数或默认配置自行开启**，须经显式范围变更授权（且已实测备案 `ProtectSystem=strict` 在 root 下 `/root` 仍可写、叠加 `PrivateTmp=yes` 会使 `/tmp` 重新可写）。
   - 跨宿主薄壳（`dsh-toolkit-262`）采用 systemd cgroups v2 替代 DSH 的 `bwrap`，并通过 DSH `fs/write-intent` / `fs/edit-intent` 观测守卫 fail-closed（缺少 `ctx.fs` 时报 `DEPENDENCY_UNAVAILABLE`）。

3. **`CollectMode=inactive` 留尸验真**
   - 瞬态单元必须固定使用 `CollectMode=inactive`，**严禁改为 `inactive-or-failed`**。
   - 理由：`inactive-or-failed` 会在任务失败时立即回收单元，事后 `systemctl show` 退化为默认值 `Result=success`，直接把失败误判为成功；保留失败单元是为了保住 `Result=exit-code` 的确定性证据。

4. **持久化分层与内存态 CAS fail-closed**
   - Shell 任务状态与 `requestId` 账本入 SQLite 跨重启持久化（防止副作用命令重复提交）。
   - 隐式文件 SHA-256 账本（`fileHashState`）与短别名（`hnd-*`/`cur-*`）**刻意仅存于进程内存**。宿主重启后首次省略 `expectedHash` 的 `EditFile` 返回 `CONFLICT`（`reason: "never_read"`）是预期保护，迫使模型重读再改，防止跨进程凭过期上下文盲写。

5. **Direct 模式不承诺热重载**
   - 进程内持有 SQLite 连接、常驻 `vcp-task-helper lock` 子进程与内存态会话账本，强行热替换 JS 模块会导致状态撕裂；代码与配置更新以重启宿主为生效边界。

6. **控制面与数据面绝对隔离**
   - 紧凑投影、回执裁剪与宿主工具名映射**只允许作用于控制面元数据**（`[header]` 与提示文案），严禁改写文件正文或命令输出（`[output]`）。
   - 文件读取保持通用内容语义（代码、文档、日志一致处理），禁止因超量或文件类型隐式用摘要替换正文。

7. **多宿主物理隔离与保守终态红线**
   - 非 Daemon 形态下，每个宿主/客户端必须独立配置 `installId`、`unitPrefix`、`dataDir`、`helperReceiptDir`，禁止共享 `dataDir`（`session` 字段仅做单 `dataDir` 内会话命名空间隔离）。
   - 遇到 `commitState=unknown`、`mutation.state=unknown`、`committed && verified=false`、`needs_operator`、`requestExpired=true` 必须停手交人工或仅凭原键对账，禁止猜状态后重提。

8. **Shell 门禁严格二态**
   - Shell 执行门仅为 `deterministic` / `gated` 二态（已彻底移除 `legacyShell` 过渡路径）；原生依赖（`better-sqlite3`、`native/vcp-task-helper`）不可用时关闭 Shell 门禁并返回 `DEPENDENCY_UNAVAILABLE`，不影响 `ReadFile`、`WriteFile`、`EditFile`、`Search`。

## 二、关键架构决策演进（ADR 索引）

| 日期 | 决策主题 | 核心结论 | 溯源位置 |
|---|---|---|---|
| 2026-09-19 | Search 双擎架构 | 主引擎 `ripgrep`（流式 `--json`、`-C` 下放、达 `limit` 硬断流）；缺 `rg` 时降级 Native Walker（10MB 熔断 + 并发 10 信号量 + `isDegraded:true` 显式告警） | `dailynote/Nova的知识/2026-09-19-18_08_10-VCPToolkit-Ubuntu24_Search模块重构与架构白皮书_合并版.txt` |
| 2026-09-25 ~ 10-10 | 框架协议 v1 与 262 通道定案 | D-Bus `StartTransientUnit` 主通道（Varlink 不可设资源/沙箱属性）；日志主基线 `C + sd-journal`；`vcp.slice` 总闸与 cgroup 回收独立证据门 | [docs/protocol/框架协议.md](protocol/框架协议.md) |
| 2026-12-02 | 回执减负与注意力预算封箱 | 头体分离 `[header]/[output]`、`maxBytes` 对齐宿主外层截断线（VCP 5600B / DSH 7400B）、`vcp_dynamic_fold` 语义折叠、隐式 SHA-256 账本、短别名 `hnd-*`/`cur-*`、退役 `ContinueReceipt` | `dailynote/Nova的知识/2026-12-02-08_04_25-262回执重构与注意力减负演进_脉络卷.txt` |
| 2026-12-04 ~ 12-05 | 宿主解耦与跨 Agent 复用（Magi ADR） | 裁定 **C →（数据触发）→ A** 路线：投影与会话态下沉回 262（`runtime/ai-projection.js`、`runtime/session-state.js`），VCP 宿主纯删除解耦；同机其他 Agent 以独立四件套进程内复用；仅当并发/ABI/Node 版本不同步触发阈值时再演进至 UDS Daemon（方案 A） | `/data/VCPToolBox/file/document/magi/magi-session-1796380493797_*.md` / `/data/VCPToolBox/file/document/magi/magi-session-1796382124299_*.md` |
| 2026-12-06 ~ 12-07 | 去 `fs-ext`、双宿主薄壳与 8 工具形态 | 任务锁迁至 `native/vcp-task-helper lock`（`O_NOFOLLOW` + `flock`），移除 `fs-ext`；`dsh-toolkit-262` v0.4.x 改为进程内直连薄壳；内核扩展至 8 工具（新增会话隔离 `ShellList`）、`ShellRun` `requestId` 可选化（`auto-<8hex>`）、窗口读钉全文哈希、`EditFile` `replaceAll`、`ShellKill` `requestId` 别名 | [docs/CONFIGURATION.md](CONFIGURATION.md) / `/root/dsh-toolkit-262/README.md` |

## 三、文档与跨仓导航

- **现行协议原文（冻结基线）**：[docs/protocol/框架协议.md](protocol/框架协议.md)（修订止于 `2026-10-10`；其后的 8 工具与解耦演进以本文件及活跃文档为准）
- **运行配置与边界**：[docs/CONFIGURATION.md](CONFIGURATION.md)
- **测试与门禁**：[docs/TESTING.md](TESTING.md)
- **交付、打包与回退**：[docs/DELIVERY.md](DELIVERY.md)
- **宿主联动记录**：[docs/HOST-CHANGES.md](HOST-CHANGES.md)
- **阶段三参考材料（44 篇，已由 `.rgignore` 检索静音）**：[docs/reference/README.md](reference/README.md)（含 `refactor-work/阶段总索引.md`）
- **冻结历史验收材料（已由 `.rgignore` 检索静音）**：[docs/history/README.md](history/README.md)（`npm run test:contract` 仍指向该目录）
- **DSH 薄壳适配仓**：`/root/dsh-toolkit-262/`（`README.md`、`SPEC.md`、`SPEC-phase2.md`、`scripts/smoke-host.mjs`）
- **VCP 宿主侧关联文件**：`/data/VCPToolBox/TVStxt/Toolkit262.txt`、`/data/VCPToolBox/tests/toolkit262ContentForAI.test.js`