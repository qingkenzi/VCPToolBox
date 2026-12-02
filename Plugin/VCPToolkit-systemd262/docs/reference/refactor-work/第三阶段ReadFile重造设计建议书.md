# 第三阶段 · ReadFile 重造设计建议书（待主审裁定）

> 生成：2026-10-03 ｜ 性质：**设计建议书，非施工规格，非施工授权**。施工须主审裁定后另行出规格。
> 依据：主审裁定 A/B/C、《第三阶段执行规格》§1/§5、《决策包》§3 缺陷①、《框架协议》、《README》§4/§5 指纹契约。
> 范围：R7 第三件（`… → Search → WriteFile → **ReadFile** → EditFile`）。
> 基线：`stage3` ↔ 生产（U-10 见 §1；`ReadFile.js` `c3501ab7c4e4…` SAME）。
> 配套：[第三阶段ReadFile业界实现调研简报.md](./第三阶段ReadFile业界实现调研简报.md)（业界对照表 + **新增 R-7/R-8/R-9** 建议）。
> **本轮只做勘察 + 生产实测，未改任何生产代码，未重启服务。**

---

## §0 结论摘要

**ReadFile 是四件里语义最复杂的一件**（窗口/截断/指纹/符号地图/二进制判定）。生产实测显示**核心语义已基本正确**（尤其 `complete` 判定，R6 修过），但有 **2 个已知缺陷 + 2 个本轮新发现**：

| 编号 | 事项 | 性质 | 建议 |
|---|---|---|---|
| **R-1** | 缺陷① 指纹与正文**分两次打开** | 已知缺陷 | **单句柄读尽**（选项 b）——**顺带修掉 R-2** |
| **R-2** | 第二次普通打开**抵消 O_NOATIME**（本轮新发现，实测） | 新缺陷 | 随 R-1 自动消除 |
| **R-3** | 缺失文件/目录/offset 越界**错误码不可归因**（本轮新发现，实测） | 新缺陷 | 逃逸→`INVALID_ARGUMENT`；缺失/目录/越界→`NOT_FOUND`/`INVALID_ARGUMENT` |
| **R-4** | `[FILE_HASH]`/`baseHash` 契约是否保留 | 设计选择 | **保留**（EditFile 乐观锁对称依赖） |
| **R-5** | 符号地图分支（默认关） | 设计选择 | **保留**（零回归闸门，不动） |
| **R-6** | `complete`/`truncationKind` 判定 | 复核 | **保持**（实测正确） |

---

## §1 现场事实（读码 + 生产实测）

### 1.1 U-10 哈希对照

| 文件 | sha256（stage3 ↔ 生产） |
|---|---|
| `tools/ReadFile.js` | `c3501ab7c4e4593f…` **SAME** |
| `runtime/adapters/readFile.js` | `5f6e88498e0344df…` **SAME**（**未声明 `resultKind`** → 默认 legacy） |
| `runtime/decode.js` | `052342b9978aae4c…` **SAME** |
| `Kernel/truncate.js` / `Kernel/path-utils.js` / `runtime/result.js` / `VCPToolkit.js` | 全 SAME |

### 1.2 生产实测（真实 runtime 路径，`/tmp` 夹具，13 用例）

| # | 场景 | 结果 |
|---|---|---|
| 1 | 普通小文件 | `success`、`complete=true`、`mode=644`、`baseHash` 正常 |
| 2 | 窗口未读完（`offset=2 limit=2`） | `complete=false`、`partialReason=limit`、`truncationKind=window` ✅ |
| 3 | 窗口恰好读到末尾（`offset=4 limit=5`） | `complete=true` ✅（不过度报截断） |
| 4 | 大文件（203KB > 50KB） | `complete=false`、`truncationKind=bytes`、截到 1275 行、带续读指针 ✅ |
| 5 | 空文件 | `success`、`complete=true`、`baseHash=d41d8cd98f00`（空文件归一口径）✅ |
| 6 | 含 NUL 二进制 | `error`/`UNSUPPORTED_CONTENT` + iconv 提示 ✅ |
| 7 | GBK（非 UTF-8） | `error`/`UNSUPPORTED_CONTENT` ✅ |
| 8 | 单行 60KB（超字节闸） | `complete=false`、给 `sed` 兜底指令 ✅ |
| 9 | 缺失文件 | `error`/`NOT_FOUND` ✅ |
| 10 | **offset 越界**（`offset=99`） | **`error`/`INTERNAL_ERROR`** ❌（见 R-3） |
| 11 | offset 非法（`0`） | `error`/`INVALID_ARGUMENT` ✅ |
| 12 | 沙箱逃逸 | `error`/`INVALID_ARGUMENT` ✅ |
| 13a | **path 是目录** | **`error`/`INTERNAL_ERROR`** ❌（见 R-3） |
| 13b | **绝对路径越出根**（`/etc/hostname`） | `success`（设计如此：绝对路径不做根约束，改走授权层） |

### 1.3 代码事实

- **两次打开**（缺陷①，`ReadFile.js:78-101`）：fd1 `openSync(...O_RDONLY|O_NOATIME)` → `fstatSync` + `computeQuickHash(fd1)` → `closeSync(fd1)` → **`fsp.readFile(abs)`（第二次、普通打开）**。
- **O_NOATIME 被抵消**（R-2，**本轮实测**）：第二次普通打开会**更新 atime**。实测 `before atime=…00.114` → `after atime=…00.211`。即：`O_NOATIME` 的性能优化**被后续普通打开完全抵消**（设计意图失效）。
- **错误码**（R-3）：`ReadFile.js:54/60/66/131/137` 均为**裸 `new Error`（无 `code`）** → 经框架归一为 `INTERNAL_ERROR`。
  - 其中 `:131`（offset 越界）、`:137`（offset 超出文件末尾）**是入参语义问题**，却报"内部故障"。
  - `:54`（path 缺失）虽在 `decode.js` 已被 stricter 拦下（走 `INVALID_ARGUMENT`），但直调路径仍会裸抛。**注意**：`decodeReadArgs` 已严格解码 `path/offset/limit`，故经 runtime 的 `offset='2.5'`/`0` 已被 decode 拦成 `INVALID_ARGUMENT`（实测 #11/#C/D）。

---

## §2 需要主审裁定的事项

### R-1（决策）缺陷① 双句柄：怎么修

**问题**：`[FILE_HASH]`/`baseHash`（fd1 读）与正文（第二次读）之间**存在窗口**，文件被改写则**指纹与正文来自不同版本**——而 EditFile 的乐观锁**正是拿这个指纹比对**，契约可信度受损。

| 选项 | 说明 | 代价 |
|---|---|---|
| (a) 原样迁移 | 缺陷留专项 | 已知不一致带入新工具 |
| **(b) 单句柄读尽** | 打开一次，用同一 fd 读 fstat+hash+正文 | 改动读路径核心；**内存不增加**（当前本就全量 `fsp.readFile` 进内存） |
| (c) 双句柄 + 读后复核 mtime/size | 窗口不消失但**可检测** | 需定义"不一致时重读 or 报错"，结果结构可能变 |

**建议 (b)**。理由：
1. **窗口彻底消失**（不是"可检测"，是"不存在"），比 (c) 更强；
2. **(b) 顺带修掉 R-2**（不再有第二次普通打开 → O_NOATIME 生效）——一刀两得；
3. **不新增内存风险**（现状已全量读入内存）；
4. (c) 保留窗口并把"是否重读"变成新决策，复杂度更高。

**边界**：单句柄读尽需按 `statSync().size` 预分配 buffer 或分块读；大文件（现上限未设）行为须与现 `fsp.readFile` 等价（全量）。**若主审要求对大文件设上限**，请一并明示（现状无上限）。

### R-2（随 R-1 自动修）O_NOATIME 被抵消

**说明**：这是 **R-1 的必然结果**——只要消除第二次打开，`O_NOATIME` 即真正生效。**无需单列决策**，仅作登记与验收项（验收：读后 `atime` 不变）。

### R-3（决策）错误码不可归因

**问题**（实测）：`offset` 越界（`offset=99`）与 `path` 指向**目录**均报 `INTERNAL_ERROR`（"内部故障"），实际是**入参/资源语义**问题。

**建议**：
| 情形 | 归属 | 码 |
|---|---|---|
| offset 越界 / 超出文件末尾 | 入参问题 | `INVALID_ARGUMENT` |
| offset/limit 非法（非正整数） | 入参问题 | `INVALID_ARGUMENT`（decode 已拦） |
| `path` 是目录 | 资源语义 | `NOT_FOUND`（"不是可读文件"） |
| 文件缺失 | 资源 | `NOT_FOUND`（已对） |
| 沙箱逃逸 | 入参 | `INVALID_ARGUMENT`（已对） |

> 备选：目录归 `UNSUPPORTED_CONTENT`。**建议 `NOT_FOUND`**（Agent 的合理动作是"换路径"，与缺失同源）。

### R-4（确认）指纹契约保留

`[FILE_HASH]` 注入正文尾 + `data.baseHash`，是 **EditFile 乐观锁的对称凭证**（README §4/§5）。**建议保留**（重造只改"形态"不改"语义"）。请确认。

### R-5（确认）符号地图分支

`VCPToolkitMapEnabled==='true'` 时才启用（默认关），且有"任一环不满足即走原正文"的零回归闸门。**建议原样保留**，不在本件动它。

### R-6（复核）`complete`/`truncationKind` 判定

生产实测与 R6 修复一致（窗口未读完→`false`；恰读末尾→`true`；字节/行截断→`false`+细分 kind）。**建议保持**，作为重造后的回归基线。

---

## §3 重造后的契约草案（供预览，非冻结）

- **对外不变**：工具名 `ReadFile`；参数 `path`/`offset`/`limit` 及语义不变。
- **对内**：出参 legacy → **protocol-v1**：
  - `runtime/adapters/readFile.js` 加 `resultKind:'protocol-v1'`（**decode 仍用 `runtime/decode.js`**，不重复造）。
  - `tools/ReadFile.js` 直产 `{protocolVersion,status,output,data,meta}`。
  - `data`：`{ totalLines, outputLines, truncated?, truncationKind?, size, mtime, mode, baseHash }`（沿用今值）+ 符号地图扩展字段（启用时）。
  - `meta`：`{ complete, partialReason?: 'limit' }`；`binary_blocked` → `status:'error'` + `error.code='UNSUPPORTED_CONTENT'`。
  - 错误码：`INVALID_ARGUMENT`（入参/逃逸/越界）、`NOT_FOUND`（缺失/目录）、`UNSUPPORTED_CONTENT`（二进制/非 UTF-8）、`CANCELLED`（runtime）。
- **指纹**：`[FILE_HASH: <hash> sample-at-read-time]` 尾注**保留**（绕过协议截断的既有手段）。

---

## §4 施工影响面（若获授权）

| 文件 | 动作 | 风险 |
|---|---|---|
| `tools/ReadFile.js` | 重造：单句柄读尽 + protocol-v1 + 错误码（R-1/R-3） | 中（核心读路径） |
| `runtime/adapters/readFile.js` | 加 `resultKind:'protocol-v1'` | 低 |
| `runtime/decode.js` | 不变（已严格） | — |
| `VCPToolkit.js` | ReadFile 登记保持（适配器同文件变更） | 低 |
| `tests/framework/readFile.test.js` | 扩充（现 5 项 → 加协议/错误码/单句柄/atime 专项） | 低 |

**退出标准**（沿 Search/WriteFile 范式）：全量回归全绿 + 生产端到端 + 残留 0 + 哈希 before/after 留档 + 生产 ↔ stage3 SAME。

---

## §5 待主审裁定清单

| # | 事项 | 建议 |
|---|---|---|
| **1** | **R-1** 缺陷① 修法 | **(b) 单句柄读尽**（顺带修 R-2）；如要设大文件上限请明示 |
| **2** | **R-3** 错误码归因 | 越界→`INVALID_ARGUMENT`；目录→`NOT_FOUND` |
| **3** | **R-4** 指纹契约 | **保留** |
| **4** | **R-5** 符号地图分支 | **保留** |
| **5** | 重造方案（§3）与顺序（ReadFile 继 WriteFile 后） | **采纳** |
| **6** | **R-7** 特殊文件（FIFO/设备）护栏（**已生产复现挂起**） | **做**（`stat` 前置，非普通文件即拒；低成本高收益） |
| **7** | **R-8** 截断标记位置（业界建议头部 banner） | **暂不改正文**（我方 `meta.complete` 已更结构化），仅补工具描述 |
| **8** | **R-9** 重复读护栏（弱模型死循环） | **本轮不做**，登记后续（可复用 Search N-1 经验） |

> R-7/R-8/R-9 详见配套《第三阶段ReadFile业界实现调研简报.md》。

---

## §6 声明

- 本建议书**不含任何已执行改动**；生产文件与哈希未变，服务未重启（MainPID 未变）。
- §1 实测为**生产/真实 runtime 路径实测**；夹具 `/tmp/rf-probe`、`/tmp/atime-check` 已清理。
- 未验证项如实登记：① 未做**真实并发改写**用例（缺陷①窗口未构造竞态复现）；② 未测超大文件（>1GB）；③ 未测 `VCPToolkitMapEnabled=true` 的符号地图路径（默认关）。
- **未自定案**：R-1/R-2/R-3/R-4/R-5 全部待主审裁定。

---

*勘察：2026-10-03 ｜ 对象：`tools/ReadFile.js`（第三件，R7 顺序）｜ 状态：待主审裁定*
