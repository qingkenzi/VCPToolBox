# 第三阶段 · 勘误：ReadFile **并未**直产 protocol-v1（附 adapter 一致性分析）

> 生成：2026-10-04 ｜ 起因：主审「② adapter 形态统一」
> 性质：**勘误 + 一致性分析**。**本件不改动任何生产代码。**

---

## §0 勘误（先说结论）

**我此前的叙述有误**：我说 ReadFile 已"重造为 protocol-v1 原生工具" —— **不准确**。

**事实**：

| 件 | 实际 |
|---|---|
| `tools/ReadFile.js` 出参 | **仍是 legacy `{ output, details }`**（`:415`） |
| `runtime/adapters/readFile.js` `resultKind` | **未声明 ⇒ 默认 legacy** |
| 它走的路径 | **`normalizeLegacy`**（框架**推导** protocol-v1 外壳） |
| 生产出参**看起来**是 protocol-v1 | ✅ 是 —— 但那是**框架推导的**，**不是 ReadFile 直产** |

**对照其余三件**（**真** protocol-v1 直产）：
| 件 | 出参 | adapter `resultKind` |
|---|---|---|
| `tools/Search.js` | `{protocolVersion:1, status, output, data, meta}` | `'protocol-v1'` |
| `tools/WriteFile.js` | 同上 | `'protocol-v1'` |
| `tools/EditFile.js` | 同上 | `'protocol-v1'` |
| **`tools/ReadFile.js`** | **`{output, details}`（legacy）** | **未声明（默认 legacy）** |

---

## §1 这是"缺陷"还是"可接受"？

**两者都**：

| 视角 | 判定 |
|---|---|
| **功能** | ✅ **可接受**。`normalizeLegacy` 会把 `details` 原样搬到 `data`，并推导 `meta.complete`/`status`。生产实测形态正确（含 `baseHash`/`pageOffsets`） |
| **一致性** | ❌ **不一致**。四件里唯一没搬完的一件；且 `readFile.js` 还**返回裸 entry**（`{decode, execute}`），其余三件返回**按工具名封装**（`{Search:{...}}`） |
| **裁定 B** | ⚠️ **未完全落实**。裁定 B 要求四工具"**对内直产 protocol-v1**"；ReadFile 仍靠框架推导 |

**⇒ 这是本轮范围内的**遗留**：ReadFile 的"重造"**只改了语义（L0/A4/导航/口径/UTF-8），没改出参形态**。

---

## §2 那"看起来对"为什么没被发现？

`normalizeLegacy` 的设计**恰好**能把 legacy 形态**完整**映射成 protocol-v1：
- `output` → `output`
- `details` → `data`（**浅拷贝**，故 `baseHash`/`pageOffsets` 等全在）
- `details.truncated` → `meta.complete = false` + `partialReason='limit'`

**⇒ 输出长得一样，掩盖了"未直产"这一事实。**
**⇒ 我的错误源于此**：我看到生产出参是 protocol-v1，就**推断**了工具已直产，**没有核对 `resultKind` 与工具内 `return`**。

---

## §3 adapter 形态差异全貌

| adapter | 返回形态 | 工具出参 | resultKind |
|---|---|---|---|
| `readFile.js` | **裸 entry** `{decode, execute}` | **legacy** | **未声明** |
| `search.js` | 封装 `{Search:{...}}` | protocol-v1 | `'protocol-v1'` |
| `writeFile.js` | 封装 `{WriteFile:{...}}` | protocol-v1 | `'protocol-v1'` |
| `editFile.js` | 封装 `{EditFile:{...}}` | protocol-v1 | `'protocol-v1'` |

**⇒ 两处不一致**：① 返回形态；② 出参形态/`resultKind`。

---

## §3A 处置结果（2026-10-04：**主审选定 (a) 并已施工**）

✅ **方案 (a) 已实施**（提交 `0fac05b` + `109c91e`）：
- `tools/ReadFile.js` **两个 return 点改为直产 protocol-v1**（出参**逐字段等价**，未增删字段）；
- `runtime/adapters/readFile.js` **声明 `resultKind:'protocol-v1'`**，返回形态与其余三件统一，**并保留裸 entry 兼容**（生产契约测试依赖它）；
- `VCPToolkit.js` 登记统一为 `...createReadFileAdapter(...)`（spread）；
- **合同演进**：`阶段一验收包/contract.test.cjs` 的 ReadFile 假执行器 legacy → protocol-v1（2 处，**未放松断言**）。

**⇒ 裁定 B 四件（Search/WriteFile/ReadFile/EditFile）至此【全部真正直产 protocol-v1】。**
验证：全量 **396/396**、契约 **14/14 exit=0**、生产 e2e 通过。
详见《第三阶段ReadFile直产protocol-v1施工与部署记录.md》。

## §4 处置建议（**已由主审选定 (a)**）

| 方案 | 内容 | 影响 |
|---|---|---|
| **(a) 统一为直产 protocol-v1** | 改 `tools/ReadFile.js` 出参 + `readFile.js` 声明 `resultKind` + 返回封装形态 | 真落实裁定 B；**改动面中等**（ReadFile 有 14 条测试的 `r.result.data.*` 断言**不受影响**，因 `data` 内容不变） |
| **(b) 只统一 adapter 返回形态** | 把 `readFile.js` 改为 `{ReadFile:{...}}`（**仍 legacy 出参**） | 仅消除"易误用"；**不落实**裁定 B |
| **(c) 不做** | 保持现状 | 功能正确；但**不一致**，且裁定 B 未完全落实 |

**建议 (a)** —— 它才是"四工具重造"的完整形态。**风险可控**：`data` 内容不变（只是从 `normalizeLegacy` 的浅拷贝变为工具**直接给出**），生产 e2e 可逐字段比对。

---

## §5 声明

- §0/§3 均为**读码 + 生产实测**核实（含 `resultKind` 检查、生产出参样本）。
- **重大勘误**：更正"ReadFile 已直产 protocol-v1"的叙述 —— 它**仍是 legacy**，靠框架推导。
- 不含已执行改动；生产未变。
- **§4 三项未自定案**，待主审裁定。

---

*勘误：2026-10-04 ｜ 对象：ReadFile 出参形态 / adapter 一致性 ｜ 状态：待主审裁定*
