# 第三阶段 · WriteFile 重造施工与生产部署记录

> 生成：2026-10-03 ｜ 授权：主审「**按你的建议来**」（即《WriteFile 重造设计建议书》§6 全采纳）
> 依据：《第三阶段WriteFile执行规格》v1（W-1a / W-3做 / W-4保 / W-5延后）+ 裁定 A/B/C
> 基线：`stage3`（施工提交 `632b1e5`，修正 `aac4f48`）｜ 生产 `/opt/VCPToolBox/Plugin/VCPToolkit-Ubuntu24`
> 性质：**施工已执行并部署生产**（裁定 A：生产即唯一验证场）。本文为逐项留档，不含未验证外推。

---

## §0 授权与范围

- **对外稳定**：工具名 `WriteFile`、参数名/核心用途不变。
- **对内重造**：出参 legacy `{output,details}` → **protocol-v1**（裁定 B）。
- **三项定案落实**：W-1(a) 部署根解析授权；W-3 原子写；W-4 HITL 语义保持。
- **不做**：W-5 边缘错误码（`ENOTDIR` 等）；EditFile 改原子写（待其 R7 重造时统一）；S6 版本层。

## §1 改动清单（6 文件；U-10 哈希 before/after）

| 文件 | 动作 | before sha256 | after sha256 |
|---|---|---|---|
| `Kernel/config-root.js` | **新增** | （无） | `d479895f33d15ac6…` |
| `Kernel/atomic-write.js` | **新增** | （无） | `c9f6c47956215038…` |
| `runtime/adapters/writeFile.js` | **新增** | （无） | `679f39dbad2ab69d…` |
| `tools/WriteFile.js` | **重造** | `ed3696ff715d27bf…` | `756016995b9677fb…` |
| `VCPToolkit.js` | 登记改新适配器 | `f085253e2e3025cf…` | `57100197ff0d269f…` |
| `tests/framework/writeFile-protocol.test.js` | **新增** | （无） | 14 项全绿 |

> 备份：`/root/vcptoolkit-refactor/writefile-backup-20261003-152013`（含 before 的 `WriteFile.js` / `VCPToolkit.js`）。
> **回退**：`cp -p` 备份两文件 + 删三个新文件 + `systemctl restart vcp-main`。

## §2 三项定案的实现与判定

| # | 定案 | 实现 | 判定 |
|---|---|---|---|
| **W-1(a)** | 覆写授权按部署根解析 | `Kernel/config-root.js`：`resolveConfigRoot()` 自相对 `../../../`（= 部署根）+ `VCP_TOOLKIT_CONFIG_ROOT` 覆盖；`readAdminCode()` 读 `<root>/config.env` 的首个 `AdminCode\|Key`，缺失返回 `''` | **fail-closed 等价**：读不到 → 空码 → 覆写被拒 |
| **W-3** | 原子写 | `Kernel/atomic-write.js`：同目录 temp → 写 → `fsync` → 继承既有 mode → `rename` → `fsync` 目录；失败清理 temp 且**不动目标**。仅覆写路径用；新建保持 `wx` + `fsync` | 「要么完整写成、要么原样不动」；`EEXIST → INVALID_ARGUMENT` 语义不变 |
| **W-4** | HITL 保持 | 覆写须 `requireAdmin === AdminCode\|Key`，逐字保留 | 不变 |

**行为变更（有意，已登记）**：`overwrite` 由旧的宽容判定改为**严格布尔**（boolean 或 `"true"`/`"false"`；`"TRUE"`/`1`/`""` → `INVALID_ARGUMENT`）。属**安全相关**标志，拒绝歧义输入。

## §3 结果层形态

```js
// 成功
{ protocolVersion:1, status:'success', output:'Successfully wrote <N> bytes to <abs>',
  data:{ bytes, path, overwritten }, meta:{ complete:true } }   // 写操作无「部分完成」语义
// 失败：status:'error' + error:{code,...}（INVALID_ARGUMENT / PERMISSION_DENIED / IO_ERROR / NOT_FOUND）
```

无 `partialReason` / `nextAction` / `truncationKind` / `degraded`（写操作不适用）。

## §4 验证证据

1. **全量回归**：`tests/framework/*` → **355/355 pass, 0 fail**（341 基线 + 14 WriteFile 专项）。
2. **生产契约**：`scripts/framework-test.cjs`（`TOOLKIT_CANDIDATE=WORK`）→ CONTRACT **14/14 exit=0**、FRAMEWORK exit=0。
3. **生产端到端（真实宿主 HTTP `:6005`）七态全绿**：

| # | 场景 | 结果 |
|---|---|---|
| 1 | 新建 | `success`、`complete=true`、`overwritten:false`、落盘正确 |
| 2 | 已存在无 flag | `INVALID_ARGUMENT`、文件未被改动 |
| 3 | 授权覆写（`requireAdmin=Key`） | `success`、`overwritten:true`、内容替换 |
| 4 | 错误/缺失授权 | `PERMISSION_DENIED` |
| 5 | 沙箱逃逸（`../`） | `INVALID_ARGUMENT`、**未创建**逃逸文件 |
| 6 | 多级父目录不存在 | 自动创建、落盘正确 |
| 7 | `overwrite:"TRUE"` | `INVALID_ARGUMENT`（严格布尔生效） |

4. **原子性**：单测断言「rename 阶段失败 → 原文件原样不动 + 无 `.vcp-tmp` 残留」；「覆写保持既有 mode（`0600`）」；「目标不存在时 `0644`」。
5. **残留 0 + 一键核验**：A1' 禁改集（Search 冻结四件）**零漂移**；A2' 本件 git 增量恰 6 文件 ⊆ 允许集；`/tmp/vcp-*` 残留 0；失败 unit 0；无未追踪临时文件。
6. **生产 ↔ stage3**：五文件逐字节 **SAME**；服务 `active`（MainPID `93436`，含 `aac4f48` 层级修正后的重启；`NRestarts=0`，journal 无异常）。

## §5 施工中发现并修正的缺陷（第一阶段 e2e 拦下）

- **现象**：首轮生产 e2e 授权覆写被误拒（`PERMISSION_DENIED`）。
- **根因**：`config-root.js` 初始写成自相对**两级**（`../..`），实际落在 `<root>/Plugin`（应为**三级** `../../../` = 部署根）；且当时的单测以同一错误假设「自证」，未暴露。
- **修正**：层级改为三级；**单测改为断言"解析结果必须命中真实部署根且含 `config.env`"**（防再次自证式误判）。修正后生产 e2e 全绿。
- 教训留档：**"自相对解析"类改动，必须有"解析结果确实存在"的独立断言**，不能与被测实现共用同一假设。

## §6 待主审登记 / 后续项（如实，不外推）

1. **EditFile 的原子写统一**：本轮为 WriteFile 新建了 `Kernel/atomic-write.js`（**设计为共用**）；EditFile 待按 R7 重造时改用，避免两套语义。**本轮未改 EditFile。**
2. **W-5 边缘错误码**（`ENOTDIR` → 现 `INTERNAL_ERROR`）：未做，登记待办（框架公共设施小改）。
3. **跨部署路径**：未做"部署根回退探测"；当前布局解析正确。若未来非常规布局，用 `VCP_TOOLKIT_CONFIG_ROOT` 显式覆盖。
4. **覆写保护的实际强度**：本轮仅验证「按部署根读到码即通过 / 读不到即拒绝」；未做对抗性绕过测试（密钥不在本插件内，属宿主层）。

## §7 声明

- 本次已**改生产并重启**（裁定 A），全程有备份 + 哈希 before/after + 生产端到端。
- 已按纪律**逐次留档**；§6 未决项**未自行定案**。
- 无未声明的行为变更（唯一行为变更 `overwrite` 严格布尔已在 §2 明列）。
- `createLegacyAdapter` 仍保留（Shell / EditFile 路径），WriteFile 已迁出。

---

*施工：2026-10-03 ｜ 对象：WriteFile（R7 第二件）｜ 状态：已执行并部署生产，待主审验收*
