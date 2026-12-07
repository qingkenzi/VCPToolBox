# 第三阶段 · EditFile 重造：施工与部署记录（R7 最后一件）

> 生成：2026-10-03 ｜ 授权：主审「**方案 1**」
> 依据：R7 顺序 + 主审裁定 B（四工具按 protocol-v1 重造）
> 性质：**已执行并部署生产**（裁定 A）。**未碰 VCPToolBox。**

---

## §0 至此四工具重造完成

`Kernel → Search → WriteFile → ReadFile → **EditFile**` —— **R7 顺序走完。**
`createLegacyAdapter` 现仅剩 **Shell** 三入口（其重造不在本轮范围）。

---

## §1 改动清单（U-10 哈希 before/after）

| 文件 | 动作 | before | after |
|---|---|---|---|
| `tools/EditFile.js` | 重造 | `2520243352d26469…` | 见提交 `be8c8dc` |
| `runtime/adapters/editFile.js` | **新增** | — | — |
| `VCPToolkit.js` | 登记切换 | — | — |
| `tests/framework/editFile-protocol.test.js` | **新增**（9 项） | — | — |

**回退**：`/root/vcptoolkit-refactor/editfile-backup-20261003-*`（两文件）+ `systemctl restart vcp-main`。

## §2 修了什么

### 2.1 缺陷③：`O_TRUNC` 非原子 → **原子替换**（**实测复现**）
```
写入前文件大小: 270
O_TRUNC 打开后（尚未写入）大小: 0   ← 原内容已丢失!
```
**⇒ 破坏窗口不在"写到一半"，而在"打开那一瞬"。** 此后任何失败（磁盘满/断电/被杀）⇒ **原文件永久损坏**。
**修法**：复用 `Kernel/atomic-write.js`（temp → fsync → rename）：「要么完整写成、要么原样不动」。

### 2.2 顺带修：**权限静默降权**
原写回硬编码 `0o644` ⇒ 一个 `0600` 文件编辑后**变成 0644**。
**修法**：`atomicReplace` 默认**继承既有 mode**。实测：编辑后仍为 **600**。

### 2.3 缺陷②：**维持"不宣传 CAS"**（不新增 `expectedHash`）
理由：① 新增入参是**工具合同变更**；② 不匹配所需的 `CONFLICT` **不在** `ALLOWED_ERROR_CODES`（协议 §4）⇒ 会**连带扩白名单**，不可在重造中夹带。
`preHash`/`postHash` 仍回传，**调用方（Agent）可比对** —— 能力在，只是不强制。

### 2.4 protocol-v1 出参（裁定 B）
`{protocolVersion:1, status, output, data:{editCount,path,preHash,postHash}, meta:{complete:true}}`

## §3 对外契约（**兼容**）

| 参数 | 变化 |
|---|---|
| `path` / `edits[{oldText,newText}]` | **不变** |
| `edits` 为 JSON 串 / 单对象 | **保留**（模型容错） |
| 顶层平铺 `oldText`/`newText` | **保留**（模型容错） |

## §4 验证证据

### 4.1 自动化
- `editFile-protocol.test.js` → **9/9**（协议形态 / 原子写 / rename 失败原文件不动 / 权限继承 / 容错三形态 / 预检错误码 / 重叠 / CRLF）；
- 全量回归 → **391/391 pass, 0 fail**；生产契约 → **14/14 exit=0**。

### 4.2 生产端到端（真实宿主 HTTP）
| 场景 | 结果 |
|---|---|
| 正常编辑 | `success`、`protocolVersion:1`、`complete:true`、`data` 含 `preHash/postHash` |
| **权限** | 编辑后 **600 保持** ✅ |
| **临时残留** | **0** ✅ |
| 错误路径（oldText 找不到） | `INVALID_ARGUMENT`，**文件未被破坏** ✅ |
| CRLF / 三种入参形态 | ✅（单测覆盖） |

## §5 未做 / 待办

1. **Shell 三入口**仍走 `createLegacyAdapter`（本轮范围外）。
2. **S6 文件版本/提交层**（CAS 的正式立项）：未做，缺陷②维持现状。
3. **L2（循环累积超窗）**：需改 VCP ⇒ 搁置（已登记边界）。
4. **EditFile 大文件**：未实测（EditFile 的 `oldText` 匹配在大文件上的性能未验）。
5. **多模型真机**：未跑（本次为确定性 e2e + 单测）。

## §6 声明

- 本次只做 EditFile 重造；**未碰 VCPToolBox**；未夹带 CAS / S6。
- 缺陷③**先实测复现**（"打开即截断"）再修，再于生产复验。
- 全程生产执行：备份 + 哈希 before/after + 生产 e2e；夹具已清理；残留 0。
- 未验证项已登记（§5），不外推。

---

*施工：2026-10-03 ｜ 对象：EditFile（R7 最后一件）｜ 状态：已部署生产并验证，待主审验收*
