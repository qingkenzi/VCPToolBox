# 第三阶段 · `DistributeFileOperator` 是怎么做的（对照结论）

> 生成：2026-10-03 ｜ 性质：**对照分析（决策输入）**，非施工授权。
> 起因：主审提问「VCP 插件 `DistributeFileOperator` 是如何解决这个问题的呢」。
> **本件不改动任何生产代码。**

---

## §0 结论：**它没有解决这个问题——它走的是相反方向**

| 维度 | `DistributeFileOperator` | 我们的 `VCPToolkit-Ubuntu24` |
|---|---|---|
| `ReadFile` 有无**分页**（`lines` 参数） | ❌ **无** | — |
| `ReadFile` 有无 **`offset`/`limit`** | ❌ **无** | ✅ 有 |
| 读取方式 | **整读**（`fs.readFile` 全文进内存） | 分页（默认 224KB/页）+ 导航 |
| 超限行为 | **直接报错**（`File too large: X exceeds limit`） | `complete=false` + 继续坐标 |
| `MAX_FILE_SIZE` | **20MB 硬上限**（超过即拒） | 不设整文件硬错；按页给 |
| 完整性信号 | ❌ 无 | ✅ `meta.complete` / `truncationKind` |
| 同文件内的行级定位 | ❌ 无 | ✅ `offset`/`limit` |
| 备注 | **与 `FileOperator`(ServerFileOperator) 是不同版本**（`FileOperator.js` 哈希不同；`Distribute` 是**更旧的**一份，**无** `parseLineSelection`） | — |

**⇒ 它对"大文件读不完"的处理是：`if (size > MAX_FILE_SIZE) throw`。**
即 **"超过 20MB 就拒绝读"** —— **不是解决，是回避**。

---

## §1 两个插件的代码对照（实测哈希）

| 文件 | `DistributeFileOperator` | `FileOperator`(ServerFileOperator) | |
|---|---|---|---|
| `FileOperator.js` | `3794414044063ed4…` | `8f76f4bcc130b51d…` | **不同** |
| `CodeValidator.js` | `9385168624fde156…` | `32ffacac483ec6a4…` | **不同** |
| `parseLineSelection`（分页能力） | **0 处** | **2 处** | **Distribute 缺** |
| manifest 里 `ReadFile` 的 `lines` 参数 | **无** | **有** | **Distribute 缺** |

> **注**：`FileOperator`（插件名 `ServerFileOperator`）**有** `lines` 分页语法（`head:N`/`tail:N`/`M-N`），
> 即**它比 `DistributeFileOperator` 更完备**。但**两者都没有**解决"超出模型窗口"的根本问题。

---

## §2 "Distribute"体现在哪

`DistributeFileOperator` 的"分布式"**不在读取策略**上，而在**插件可被分发到远端节点执行**（宿主侧概念）。对**读取语义**而言，它与我方/`FileOperator` 是同一类：**整读 + 大小上限**。

⇒ **它的架构位置与"解决 224KB 上限"无关。**

---

## §3 那 VCP 生态里到底有没有解决"读全文"的插件？

**没有。** 逐个核对的结果：

| 插件 | 读取策略 | 解决超窗口？ |
|---|---|---|
| `ServerFileOperator`（`FileOperator/`） | 整读 + `lines` 分页语法 + 20MB 上限 | ❌ |
| `DistributeFileOperator` | 整读 + 20MB 上限（**无分页**） | ❌ |
| 我们的 `VCPToolkit-Ubuntu24` | **分页 + 导航 + 完整性 + 护栏**（本阶段成果） | ❌（但**最完备**） |

**共同原因**：它们**都把正文回灌给模型** ⇒ 一律受**同一条注入管线 + 窗口上限**约束（前一份《读全文插件-可行性分析》§1 已证）。

---

## §4 对主审问题的三层回答

| 问题层次 | 答复 |
|---|---|
| **1. 它怎么做的？** | **整读 + `MAX_FILE_SIZE` 20MB 硬上限；超限直接 `throw`。无分页、无偏移、无完整性信号。** |
| **2. 它解决了吗？** | **没有。** 它是**回避**（超过就拒绝读），不是解法。 |
| **3. 它对我们有借鉴吗？** | **一条**：它的 **`MAX_FILE_SIZE` 硬上限**印证了"**必须有界**"——但**用"报错"实现界，不如我们用"分页 + 诚实的坐标"实现界**（我们能在界内**读更多、且可继续**）。 |

---

## §5 由此强化的结论（与既有推导一致）

- **生态里没有一个"读全文"的解法** —— 与我们第一性原理推导的结论一致：**该问题在"正文回灌"模型下不可解**；
- 差异只在**如何面对这个界**：
  - `DistributeFileOperator`/`ServerFileOperator`：**拒绝**（`File too large`）；
  - 我们：**分页读到界 + 诚实告知未读完 + 给出坐标**（**更优**）；
- **唯一能真正越界的，仍是"把工作搬进插件"**（不注入正文）——**生态已有先例**（`ContextFoldingV2` 自行调模型），**但那不是"读全文"，是"读完给结论"**。

---

## §6 声明

- §1 哈希与 `grep` 计数均为**实测**；§3 为**逐个插件核对**（非推测）。
- **未验证**：`DistributeFileOperator` 是否在**分布式远端**有额外策略（本机未见其分发实现）。
- 本件为**对照分析**，不含已执行改动；生产未变。

---

*对照：2026-10-03 ｜ 对象：DistributeFileOperator ｜ 状态：分析完成*
