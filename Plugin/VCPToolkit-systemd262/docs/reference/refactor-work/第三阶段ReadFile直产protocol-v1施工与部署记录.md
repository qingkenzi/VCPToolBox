# 第三阶段 · ReadFile 补齐直产 protocol-v1：施工与部署记录

> 生成：2026-10-04 ｜ 授权：主审「**a**」（选《勘误》§4 方案 (a)：补齐直产）
> 依据：**裁定 B**（四工具"对内直产 protocol-v1"）—— 本件是其**最后一件**
> 性质：**已执行并部署生产**。**纯插件侧，未碰 VCPToolBox。**

---

## §0 为什么有这一件（勘误回顾）

**ReadFile 此前并未直产 protocol-v1**：

| 件 | 迁移前 |
|---|---|
| `tools/ReadFile.js` 出参 | **legacy `{output, details}`** |
| `runtime/adapters/readFile.js` | **未声明 `resultKind`** ⇒ 默认 legacy |
| 走的路径 | **`normalizeLegacy`**（框架**推导** protocol-v1 外壳） |

**生产出参"看起来是 protocol-v1"** ⇒ 掩盖了未直产这一事实。**裁定 B 在此件上未真正落实。**

---

## §1 改动清单（U-10 哈希 before/after）

| 文件 | 动作 |
|---|---|
| `tools/ReadFile.js` | **2 个 return 点**改为直产 protocol-v1（成功 / 二进制拒读） |
| `runtime/adapters/readFile.js` | 声明 `resultKind:'protocol-v1'`；返回形态与其余三件统一，**并保留裸 entry 兼容** |
| `阶段一验收包/contract.test.cjs` | **合同演进**：ReadFile 假执行器 legacy → protocol-v1（2 处） |

**回退**：`/root/vcptoolkit-refactor/readfile-pv1-backup-20261004-*` + `systemctl restart vcp-main`。

## §2 关键设计：**逐字段等价**，不改变对外行为

| 项 | 此前（normalizeLegacy 推导） | 现在（直产） |
|---|---|---|
| `status` | `success` / `error` | **相同** |
| 二进制 | `error.code='UNSUPPORTED_CONTENT'` + 固定安全文案 | **相同**（工具直接给出该 error 对象） |
| `data` | `details` 浅拷贝 | **相同内容**（工具直接给 `details`） |
| `meta.complete` | `truncated → false` 否则 `true` | **相同**（`isTruncated ? false : true`） |
| `meta.partialReason` | `truncated → 'limit'` | **相同** |

**⇒ 出参**形态与内容**逐一对应**；**未新增/删除任何字段**。

## §3 兼容性处理（**关键约束**）

**生产契约测试**（`阶段一验收包/contract.test.cjs`，**验收标准的一部分**）用：
```js
entries.ReadFile = createReadFileAdapter(...)   // 把返回值【直接当 entry 用】
```
⇒ 若 adapter 只返回封装形态（`{ReadFile:{...}}`），**会破坏该验收文件**。

**处置**：adapter **同时返回两种形态**（属性同源，非两份实现）：
```js
return { ReadFile: entry, ...entry };   // 封装形态 + 裸 entry 兼容
```
⇒ `...createReadFileAdapter(...)` 与 `ReadFile: createReadFileAdapter(...)` **都可用**。

## §4 合同演进申报（**纪律要求逐项说明**）

`阶段一验收包/contract.test.cjs` 改了 **2 处**：

| # | 改动 | 原因 | 是否放松断言 |
|---|---|---|---|
| 1 | ReadFile 假执行器：`{output,details}` → `{protocolVersion:1,status,output,data,meta}` | ReadFile 合同已变（直产 protocol-v1），legacy 假结果会被 protocol-v1 **严格校验拒收** | ❌ **未放松**（断言仍是"路由正确 / 可信上下文 / 不入 state"） |
| 2 | `makeRegistry` 的 ReadFile 默认假结果：同上 | 同上（其他用例若走到 ReadFile 兜底会得到 legacy 被拒） | ❌ 未放松 |

> **注**：该文件**只存在于生产插件目录**（`阶段一验收包/`，**stage3 无副本、git 未跟踪**）⇒ **直接在生产修改，特此申报**（与"worktree 为事实源"的惯例不同，因该文件本就不在工作区）。

## §5 验证证据

### 5.1 自动化
- 全量回归 → **396/396 pass, 0 fail**；
- **生产契约** → **CONTRACT 14/14 exit=0**、FRAMEWORK exit=0。

### 5.2 逐字段比对（改造前后）
| 场景 | 结果 |
|---|---|
| 正常文件 | `success`、`complete=true`、顶层键 `data,meta,output,protocolVersion,status,tool` ✅ |
| 二进制拒读 | `error`/`UNSUPPORTED_CONTENT`、`complete=true`、含 `error` 键 ✅ |
| **强制截断**（小预算） | `complete=false` + `partialReason='limit'` + `truncationKind` ✅ **与旧推导一致** |
| 90KB 纯中文 | ✅ 可读（UTF-8 修复仍有效） |
| `offset` 越界 | ✅ `INVALID_ARGUMENT` |

### 5.3 生产端到端（真实宿主 HTTP）
正常 / 二进制 / 纯中文 / 越界 —— **全部符合预期**；出参形态与改造前**一致**。

## §6 未做 / 待办

| # | 项 | 状态 |
|---|---|---|
| 1 | **其余三件 adapter 返回形态** | 本就是封装形态（统一目标已达成） |
| 2 | L2 / F-* | 需改 VCP（主审已定不动） |
| 3 | 验证卫生（多模型、>50 页、旧测试漏夹具、`package.json`） | 未做 |

> **⇒ 裁定 B（四工具直产 protocol-v1）至此【真正】落实完毕**：Search / WriteFile / ReadFile / EditFile **四件全部直产**。

## §7 声明

- 本次只做 ReadFile 直产补齐，**未碰 VCPToolBox**；未夹带其他项。
- **合同演进已逐项申报**（§4）；生产契约测试文件**只在生产目录**，已在生产修改并申报。
- 全程生产执行：备份 + 哈希 before/after + 生产 e2e + 全量回归。
- 未验证项已登记（§6），不外推。

---

*施工：2026-10-04 ｜ 对象：ReadFile 直产 protocol-v1 ｜ 状态：已部署生产并验证，待主审验收*
