# 第三阶段 · WriteFile 重造执行规格（v1 · 主审已授权）

> 生成：2026-10-03 ｜ **性质：施工规格（执行依据）**。
> 授权：主审「**按你的建议来**」→ 即《第三阶段WriteFile重造设计建议书》§6 清单**全采纳**：
> **W-1(a)** 覆写授权按部署根解析（保留等价校验 + fail-closed）；**W-3** 原子写**做**；**W-4** 覆写授权语义**保持**；**W-5** 边缘错误码**延后**；重造方案与顺序采纳。
> 依据：裁定 A/B/C、《第三阶段执行规格》§1 结果层总则、《第三阶段WriteFile重造设计建议书》§1（生产实测）、《框架协议》§266/§357/§448。
> 顺序：R7 第二件（`… → Search → **WriteFile** → ReadFile → EditFile`）。
> 基线：`stage3` ↔ 生产 `tools/WriteFile.js` sha256 `ed3696ff715d27bf…`（SAME）。

---

## §0 范围与纪律

- **对外稳定**：工具名 `WriteFile`、参数名 `path`/`content`/`overwrite`/`requireAdmin` 与核心用途**不变**。
- **对内重造**：出参由 legacy `{output,details}` 改为 **protocol-v1**（裁定 B；范式同 `runtime/adapters/search.js`）。
- **不做**：W-5 边缘错误码（`ENOTDIR` 等）；S6 版本/提交层；`createLegacyAdapter` 物理删除。
- 遵 §0.2 纪律：U-10 哈希对照、唯一事实源、生产改动留档（备份+哈希 before/after+重启+e2e）、未验证项如实登记。

---

## §1 契约

### 1.1 输入（对外不变）

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `path` | string | ✅ | 相对路径按 `ctx.cwd` 解析；逃逸沙箱 → `INVALID_ARGUMENT`（公共设施已修） |
| `content` | string | ✅ | 写入内容（UTF-8） |
| `overwrite` | bool/`"true"`/`"false"` | ✖ | **默认 false**；true 才允许覆盖已存在文件 |
| `requireAdmin` | string | ✖ | 覆写时的人类验证码（须等于部署根 `config.env` 的 `AdminCode` 或 `Key`） |

> **行为变更（有意，已登记）**：`overwrite` 由旧的「`String(x).toLowerCase()==='true'` 宽容判定」改为**严格布尔解码**（boolean 或 `"true"`/`"false"`，其余 `INVALID_ARGUMENT`）。理由：`overwrite` 是**安全相关**标志，绝不接受有歧义输入（与 Shell/Search 的严格布尔同口径）。**`requireAdmin` 仍按字符串原样比对**（不做真值转换）。

### 1.2 输出（protocol-v1，对内）

```js
{
  protocolVersion: 1,
  status: 'success',
  output: 'Successfully wrote <N> bytes to <abs>',
  data: { bytes: <n>, path: '<abs>', overwritten: <bool> },
  meta: { complete: true }        // 写操作无「部分完成」语义，恒完备（R6 勘察已判定）
}
```

**错误**（工具 `throw` 带规范码的 Error，由 runtime 归一）：
| 情形 | 码 |
|---|---|
| 参数缺失/类型错/逃逸/已存在且未授权覆写 | `INVALID_ARGUMENT` |
| 覆写未提供或错误的 `requireAdmin` | `PERMISSION_DENIED` |
| 路径不存在 / I/O / 只读 fs | `NOT_FOUND` / `IO_ERROR` / `PERMISSION_DENIED`（沿用现有 errno 翻译） |

> 无 `partialReason`、无 `nextAction`、无 `truncationKind`、无 `degraded`（写操作不适用）。

---

## §2 三项定案的实现规格

### 2.1 W-1(a) 覆写授权的配置根解析

- **新增** `Kernel/config-root.js`：
  - `resolveConfigRoot()`：`process.env.VCP_TOOLKIT_CONFIG_ROOT`（显式覆盖）→ **自相对部署根** `path.resolve(__dirname,'..','..')`。
    > 标准布局 `<root>/Plugin/<name>/Kernel/` 下，`../..` 即部署根，与旧硬编码 `/opt/VCPToolBox` **当前等价**；迁移后**自动跟随**，不再写死。
  - `readAdminCode(root)`：读 `<root>/config.env`，`match(/^(?:AdminCode|Key)\s*=\s*(.*)$/m)` 取**首个**匹配并 `trim`；读不到 → 返回 `''`（**fail-closed 保持**：空码永不匹配任何输入）。
- **`tools/WriteFile.js` 改用它**，删除硬编码 `/opt/VCPToolBox/config.env`。
- **不做**跨部署回退（避免读到别的部署的密钥）；当前部署解析结果不变，行为等价。

### 2.2 W-3 原子写（新增共享设施）

- **新增** `Kernel/atomic-write.js`：
  - `atomicReplace(filePath, data, { mode })`：在**目标同目录**建临时文件 `<name>.vcp-tmp-<pid>-<rand>` → 写入 → `fsync` → **继承既有目标 mode**（若目标存在）→ `rename(tmp, target)` 覆盖 → 尽力 `fsync` 目录。任一步失败：`unlink` 临时文件后原样上抛（**原文件不动**）。
  - 仅用于**覆写**路径（`overwrite=true`）。
- **新建路径（默认 `wx`）保持原样**：`open(target,'wx')` + 写 + `fsync`。
  - 理由：新建不会破坏既有好数据（最坏留下一个**新**的半截文件）；且 `wx` 提供调用方依赖的 **EEXIST 创建互斥**语义，`rename` 无此保证。
  - 故 **`EEXIST` → `INVALID_ARGUMENT`** 的现有行为**不变**。
- **共享性**：本设施设计为 WriteFile/EditFile **共用**；EditFile 待 R7 重造时改用（避免两套语义；本轮不改 EditFile）。

### 2.3 W-4 覆写授权语义（保持）

- HITL 人类验证码校验**逐字保留**：覆写须 `requireAdmin === AdminCode|Key`；AI 不能自主覆写。重造**只改结果形态**，不改安全语义。

---

## §3 施工步骤（U-10 纪律；每步先哈希对照）

| 步 | 动作 | 落点 |
|---|---|---|
| **S0** | 哈希对照（**已完成**）：`WriteFile.js` `ed3696ff715d…` SAME | — |
| **S1** | 新增配置根解析 + 原子写设施 | `Kernel/config-root.js`、`Kernel/atomic-write.js` |
| **S2** | 新增 protocol-v1 适配器（照 `search.js` 范本） | `runtime/adapters/writeFile.js` |
| **S3** | 重造 `tools/WriteFile.js`：出参 protocol-v1；接入 W-1/W-3 | `tools/WriteFile.js` |
| **S4** | 改登记：WriteFile 从 `createLegacyAdapter` 改新适配器 | `VCPToolkit.js:buildRegistry` |
| **S5** | 新增专项测试 | `tests/framework/writeFile-protocol.test.js` |
| **S6** | 全量回归 + 生产同步（备份+哈希）+ 重启 + 生产 e2e + 残留 0 | — |
| **S7** | 交付记录（哈希 before/after、行为变更说明）+ 索引回填 | 工作区 + 插件目录 |

**回退**：改动前备份至 `/root/vcptoolkit-refactor/writefile-backup-<ts>/`；哈希不符即回退。

---

## §4 验证标准（每步出口）

1. **全量回归**：`tests/framework/*` 全绿（基线 341，+WriteFile 专项）。
2. **协议一致性**：`complete=true`、`data.{bytes,path,overwritten}` 逐字段断言。
3. **W-1 专项**：以临时配置根（env）验证「正确码通过 / 错误码拒绝 / 缺失码拒绝 / 无配置 fail-closed」。
4. **W-3 专项**：覆写成功后**无 `.vcp-tmp-*` 残留**；**既有文件 mode 保持**；临时写失败时**原文件内容不变**。
5. **W-4 专项**：无 `overwrite` 时已存在文件 → `INVALID_ARGUMENT`（建议改用 EditFile）。
6. **严格布尔**：`overwrite:'TRUE'`/`1` → `INVALID_ARGUMENT`。
7. **生产端到端**：经**真实宿主 HTTP 路径**实测（新建 / 已存在拒绝 / 授权覆写 / 逃逸拒绝 / 多级建目录）。
8. **残留 0 + 一键核验**。

---

## §5 交付物

- 源码：`Kernel/config-root.js`（新）、`Kernel/atomic-write.js`（新）、`runtime/adapters/writeFile.js`（新）、`tools/WriteFile.js`（重造）、`VCPToolkit.js`（登记）。
- 测试：`tests/framework/writeFile-protocol.test.js`。
- 文档：施工与部署记录（哈希 before/after + 行为变更）、索引回填、`第三阶段执行规格.md` §5 指针回填。

---

## §6 声明

- 本规格据主审「按你的建议来」授权施工；不改 W-5 范围外事项。
- **未验证项如实登记**，不外推；生产改动全程留档可回退。

---

*规格形成：2026-10-03 ｜ 首件之外第二件（R7）｜ 状态：已授权，据以施工*
