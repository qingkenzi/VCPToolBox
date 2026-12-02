# 第三阶段 · WriteFile 重造设计建议书（待主审裁定）

> 生成：2026-10-03 ｜ 性质：**设计建议书，非施工规格，非施工授权**。施工须主审裁定后另行出规格。
> 依据：主审裁定 A/B/C、《第三阶段执行规格》§1 结果层总则、《框架协议》§迁移风险清单、《R6现状勘察报告》。
> 范围：按 R7 顺序 `… → Search → **WriteFile** → ReadFile → EditFile` 的第二件。
> 基线：`stage3` ↔ 生产（U-10 对照见 §1）。
> **本轮只做勘察 + 生产实测，未改任何生产代码，未重启服务。**

---

## §0 结论摘要（一句话）

**WriteFile 是四工具中最"干净"的一件**：现行为（生产实测）**语义基本正确**，无「假 complete」「死循环」类缺陷。**真正需要主审裁定的只有 3 件事**，且都是**设计选择**而非缺陷修复：

1. **W-1 覆写授权的配置路径**：现硬编码读 `/opt/VCPToolBox/config.env`，与插件目录/部署根解耦（《框架协议》已列为迁移风险）。
2. **W-3 原子写定案**：现为**就地 `O_TRUNC` 写**，覆写中途崩溃会**破坏既有好文件**；而《执行规格》§5 本就把「原子写语义定案」列为 WriteFile 的待决项，且已把 EditFile 的同款就地截断**登记为缺陷③**。**建议做**（与 EditFile 统一），理由见 §2/W-3。
3. **W-4 覆写授权语义**：HITL 人类验证码是既定安全设计，**建议保持不变**（仅确认）。

其余（W-2 无缺陷、W-5 错误码个别不理想）建议**最小改动或延后**，理由见 §3。

---

## §1 现场事实（读码 + 生产实测，均可复核）

### 1.1 U-10 哈希对照（改动前基线）

| 文件 | sha256（stage3 ↔ 生产） |
|---|---|
| `tools/WriteFile.js` | `ed3696ff715d…`（**SAME**，与决策包 §2.1 登记一致） |
| `Kernel/path-utils.js` | `c770d8b6ade0b7e2…`（Search 阶段已升为公共设施，SAME） |
| `Kernel/file-mutation-queue.js` | SAME |
| `Kernel/errors.js` | SAME |

### 1.2 现行为实测（经真实 runtime 路径，非读码推测）

用 `createRuntime` + 真实 `tools/WriteFile.js`，在 `/tmp` 沙箱内跑 13 个用例（结果原样）：

| # | 场景 | 结果 |
|---|---|---|
| 1 | 新建文件 | `success`、`complete=true`、`data={bytes,path,overwritten:false}`、mode `644` |
| 2 | 已存在、无 `overwrite` | `INVALID_ARGUMENT`（提示改用 EditFile） |
| 3 | `overwrite:'true'` 无 `requireAdmin` | `PERMISSION_DENIED` |
| 4 | `overwrite:'true'` + 错误码 | `PERMISSION_DENIED` |
| 5 | `overwrite:'true'` + `Key`（`258456`） | `success`、`overwritten:true` |
| 6 | 多级父目录不存在 | **自动创建**、`success` |
| 7 | 缺 `content` | `INVALID_ARGUMENT` |
| 8 | 相对路径逃逸沙箱（`../escape.txt`） | `INVALID_ARGUMENT`（Search 阶段 S-4 已修，四工具共享） |
| 9 | `path` 非字符串 | `INVALID_ARGUMENT` |
| 10 | `path` 指向已存在**目录** | `INVALID_ARGUMENT`（措辞"already exists"不精确，见 W-5） |
| 11 | `path` 位于**普通文件**之下（`a.txt/sub.txt`） | **`INTERNAL_ERROR`**（`ENOTDIR` 未翻译，见 W-5） |
| 12 | 写入只读 fs（`/proc/...`） | `NOT_FOUND` |
| 13 | 写入只读 fs（`/sys/...`） | `PERMISSION_DENIED` |

> **跨工具一致性结论**：覆写保护（3/4/5）与错误码（2/7/8）**与 Search 阶段确立的框架口径完全一致**——说明 WriteFile 的错误码纪律（R6 修复）**已生效且未漂移**。

### 1.3 代码事实（`tools/WriteFile.js:1-49`）

- 写路径：`mkdir(dir,{recursive})` → `writeFile(abs, content, {encoding:'utf-8', flag: isOverwrite?'w':'wx'})`。
- **非原子**：没有 temp 文件、没有 `fsync`、没有 `rename`。`'w'` 先 `O_TRUNC` 再写——**写入中途崩溃会留下截断/半截文件**。
- 默认 **不覆盖**（`'wx'`），覆写须 `overwrite=true` **且** `requireAdmin` 等于配置里的 `AdminCode` 或 `Key`。
- 覆写授权读：`readFileSync('/opt/VCPToolBox/config.env')` —— **硬编码绝对路径**（《框架协议》§266/§357 已登记）。
- `overwrite`/`requireAdmin` 均从**字符串**判定（`String(overwrite).toLowerCase()==='true'`），与 VCP 文本入口的字符串形态一致。
- **完成语义**：写操作无"部分完成"语义 → `complete=true` 恒成立（《R6现状勘察报告》已判定"语义正确"）。

### 1.4 配置解析事实

- `/opt/VCPToolBox/config.env`（宿主全局，`0600 vcptoolbox`）含 `Key=258456`；**无 `AdminCode`**。
  → 故当前**唯一可通过的授权码 = `Key`**。
- 插件目录另有 `config.env`（`0644 root`，14 行，**不含** `AdminCode/Key`），是宿主读取的**插件级**配置——**与覆写授权无关**（当前代码不读它）。

---

## §2 需要主审裁定的事项

### W-1（决策）覆写授权的配置路径

**现状**：`readFileSync('/opt/VCPToolBox/config.env')` 硬编码。
**问题**（《框架协议》§448 已列为迁移必须核对项）：与"部署根 / 插件目录 / `VCP_TOOLKIT_CWD`"**解耦**；换部署位置即失效。缺失时 `realCode=''` → 任何 `requireAdmin` 都被拒（**fail-closed**，安全但不可用）。
**建议（方案 a）**：改为**按部署根解析**——优先读宿主配置根（可由 `VCP_TOOLKIT_CWD`/环境变量给出），回退到既定绝对路径；**保持等价校验语义与 fail-closed**。
**备选（方案 b）**：维持现状（记录为已知约束）。
> **请裁定 a 或 b。**

### W-3（决策）原子写定案（temp + fsync + rename）

**现状**：就地 `O_TRUNC`（`flag:'w'`）覆盖写 → 写入中途崩溃/断电/磁盘满会**截断既有好文件**。
**为什么建议做**：
1. **纲领支持**：「下沉物理细节、上浮意图接口」——原子性正是**该沉下去的物理细节**：把「写入中途的半状态」这层复杂度**从 Agent 的推理负担里拿掉**，对 Agent 暴露的意图接口就是干净的「**要么写成、要么原样不动**」。崩溃留半截文件，Agent 与人类都无从判断，反而**增加认知循环 n**。
2. **规格已期待此定案**：《执行规格》§5 把 WriteFile 骨架写作「protocol-v1 直产；**原子写语义定案**」——即明确要求在此件给出结论。
3. **与既有缺陷登记一致**：《执行规格》§5 已把 EditFile 的 `O_TRUNC` 就地写列为**缺陷③**待修；WriteFile 同款问题**不应留下两套语义**。
4. **覆写路径风险最大**：`overwrite=true` 时目标已存在且是好文件，非原子写一旦失败即**不可逆破坏**（新建路径只可能留下半个新文件，风险次之）。

**代价（如实）**：需新增共享设施（写同目录 `.tmp` → `fsync` → `rename`）；临时文件需在**目标同目录**创建以避免跨设备 `EXDEV`；须与 `withFileMutationQueue` 正确交互；失败路径须清理 `.tmp`。

**建议**：**做**。落点 = **`Kernel/` 新增共享「原子写」设施**，WriteFile 立即采用；EditFile 待按 R7 重造时**改用同一设施**（避免两套）。
> **请裁定：做（是否确认与 EditFile 统一到同一设施）/ 不做。**

### W-4（确认）覆写授权 HITL 语义

**现状**：覆写须人类验证码（`AdminCode` 或 `Key`）；AI 无法自主覆写。这是**有意设计**（`WriteFile.js:20` 注释 + `框架协议.md:357`）。
**建议**：**保持不变**（重造只改"怎么产出结果"，不改安全语义）。**请确认。**

---

## §3 建议**不改**或**最小改**的事项（附理由）

### W-2（非缺陷）无"假 complete""死循环"类问题
写操作无部分语义；生产实测 1/6 均为 `complete=true`，正确。**无需处理**。

### W-5（小改）错误码边缘映射不理想

| 子项 | 现状 | 建议 |
|---|---|---|
| `ENOTDIR`（父路径是文件） | 抹成 `INTERNAL_ERROR` | 可选：`NATIVE_CODE_TRANSLATION` 补 `ENOTDIR→INVALID_ARGUMENT`（与 `EISDIR` 对称）。**属框架公共设施改动，须一并裁定** |
| `EISDIR` 措辞 | 归了 `INVALID_ARGUMENT`，但消息说"already exists"（实为目录） | 可选：区分目录/文件 |
| 消息含"Use EditFile" | Search/ReadFile 触发时该提示无意义 | 低优先，可不改 |

**建议**：**可延后**——这些是边缘输入，不影响正常路径；若主审希望"错误可归因"彻底，则随 W-1 一并处理（都属"改一处、四工具共享"）。

---

## §4 重造后的契约草案（供主审预览，非冻结）

- **对外不变**：工具名 `WriteFile`；参数 `path` / `content` / `overwrite` / `requireAdmin` 及语义**不变**。
- **对内**：出参由 legacy `{output,details}` 改为 **protocol-v1**（范式同 Search）：
  - 新增 `runtime/adapters/writeFile.js`（`resultKind:'protocol-v1'`，照 `runtime/adapters/search.js` 范本）。
  - `VCPToolkit.js:buildRegistry` 的 WriteFile 登记改为新适配器（不再 `createLegacyAdapter`）。
  - `data`：`{ bytes, path, overwritten }`（沿用今值）。
  - `meta`：`{ complete:true }`（写操作恒完备，**无 `partialReason`**）。
  - 错误码：`INVALID_ARGUMENT`（参数/已存在/逃逸）、`PERMISSION_DENIED`（覆写未授权）、`IO_ERROR`/`NOT_FOUND`（I/O）。
- **不涉及**：`nextAction`（写操作无"续接"语义）、`truncationKind`、`degraded`。

---

## §5 施工影响面（若获授权）

| 文件 | 动作 | 风险 |
|---|---|---|
| `runtime/adapters/writeFile.js` | 新增 | 低（照范本） |
| `tools/WriteFile.js` | 出参改 protocol-v1（+ 若裁 W-1/W-3/W-5） | 中（核心写路径） |
| `VCPToolkit.js` | 登记改新适配器 | 低 |
| `Kernel/config-root.js`（若裁 W-1-a） | 新增配置根解析 | 中（安全相关） |
| `Kernel/atomic-write.js`（若裁 W-3 做） | 新增共享原子写设施 | 中（核心写路径） |
| `runtime/result.js`（若裁 W-5） | `NATIVE_CODE_TRANSLATION` 补 `ENOTDIR` | 低（框架公共） |
| `tests/framework/writeFile-protocol.test.js` | 新增专项 | 低 |

**退出标准**（沿 Search 范式）：全量回归全绿 + 生产端到端 + 残留 0 + 哈希 before/after 留档 + 生产 ↔ stage3 SAME。

---

## §6 待主审裁定清单

| # | 事项 | 建议 |
|---|---|---|
| **1** | **W-1** 覆写授权配置路径 | **a：按部署根解析**（保留等价校验 + fail-closed） |
| **2** | **W-3** 原子写定案 | **做**（WriteFile 即采用；EditFile 重造时统一到同一设施） |
| **3** | **W-4** 覆写授权 HITL 语义 | **保持** |
| **4** | **W-5** `ENOTDIR` 等边缘错误码 | **可延后**（若做，随 W-1 一并） |
| **5** | 重造方案（§4 契约草案）与顺序（WriteFile 继 Search 之后） | **采纳** |

---

## §7 声明

- 本建议书**不含任何已执行改动**；生产文件与哈希未变，服务未重启。
- §1 实测为**生产/真实 runtime 路径实测**（非读码推测）；夹具 `/tmp/wf-probe` 已清理。
- 未验证项如实声明：仅在 `/tmp` 沙箱与本地文件系统实测；**未在生产真实业务文件上做覆写破坏性测试**（覆写用例仅用 `/tmp` 临时文件）。
- **未自定案**：W-1/W-3/W-4/W-5 全部待主审裁定。

---

*勘察：2026-10-03 ｜ 对象：`tools/WriteFile.js`（第二件，R7 顺序）｜ 状态：待主审裁定*
