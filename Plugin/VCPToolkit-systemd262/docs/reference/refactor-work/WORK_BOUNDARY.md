# 阶段三施工区边界（stage3/work）

> 建立：2026-10-03（第三阶段开工就绪度核查）；**v2 修订：主审三项裁定后**
> 依据：《第三阶段开工就绪度核查与决策包.md》§0.5（主审裁定 A/B/C）
> 状态：**骨架已建，尚未开工**（待《第三阶段执行规格》冻结）

## 0. 主审裁定（2026-10-03，本区最高依据）

1. **裁定 A**：**不存在「不许动生产」纪律。** 纪律 = **「一切变更与测试必须在生产上运行」**。生产机 = 唯一验证环境。
2. **裁定 B**：**目的不是搬家，是造新工具。** 四工具（Search/WriteFile/ReadFile/EditFile）**按 `protocol-v1` 契约重造**；对外工具名与核心用途不变，对内直产 protocol-v1，不再经 `createLegacyAdapter`。
3. **裁定 C**：两个实测缺陷（**S-1** 字节截断续接死循环、**S-2** native 降级假 complete）**修**，归入新工具结果层设计。

## 1. 目录职责

- `work/` = 阶段三**施工与验证工作区**，与 `stage2/work` 隔离。
- 本目录可放：施工期测试、临时夹具、evidence 草稿、逐工具重造的分步记录。
- 源码施工对象见下 §5（`tools/` 与 `runtime/adapters/` 直改，生产即验证场）。

## 2. 边界纪律（v2，按裁定 A 修订）

1. **生产即验证场（裁定 A）**：一切变更与测试在生产环境运行。**不存在「不部署生产」纪律。**
   但仍须：**改动前备份 + 改动后哈希留档 + 重启 + 端到端验证**（这是既有既定做法，保留）。
2. **改动前必须哈希对照**：任何源码改动前，先比对 `stage3` 工作区 ↔ 生产目标文件 sha256（U-10 纪律）。**此纪律因两轨制曾致 R6 静默回退事故，必须保留。**
3. **唯一事实源**：错误码/结果归一化/Shell 工具集合等，只从既有唯一入口引用，不复制。
4. **对外契约稳定**：重造后**工具名、核心用途、输入参数（除主审裁定项）不变**；对内输出改为 protocol-v1。
5. **测试通过 ≠ 代码正确**：唯一可靠手段是哈希对照 + 生产端到端。
6. **未验证项如实登记**，不得外推为「已验证」。
7. **行为变更须留档**：重造会改变用户可见行为（`meta.complete` 判定、`nextAction`、错误码），须逐次记录变更说明。

## 3. 开工前置检查表（冻结规格前逐项确认）

- [ ] 《第三阶段执行规格》已成文并审定（建议书 P4）
- [ ] 建议书 §5 R3「迁移完成前不部署」表述已废除（裁定 A）
- [ ] 四工具新契约（protocol-v1）已逐工具定案（裁定 B）
- [ ] S-1/S-2 修法已定案（裁定 C）
- [ ] 旧文件操作缺陷（ReadFile 双句柄 / EditFile 非 CAS / O_TRUNC）在新契约下的处置已定
- [ ] 回退路径已确认（当前：`/root/vcptoolkit-refactor/*-backup-*`）
- [ ] 目标文件哈希对照已做

## 4. 当前状态

**未开工。** 本目录为占位骨架；首个任务应为**首个工具重造**（按 D3 顺序 Search 优先；若求快速验证新范式可先 WriteFile），待规格冻结后启动。

## 5. 施工对象（重造落点）

| 工具 | 重造落点 | 说明 |
|---|---|---|
| Search | `tools/Search.js` + 新 `runtime/adapters/search.js`；登记改 `VCPToolkit.js` | 直产 protocol-v1；落地 S-1/S-2 修法 |
| WriteFile | `tools/WriteFile.js` + 新 `runtime/adapters/writeFile.js` | 原子写 |
| ReadFile | `tools/ReadFile.js` + 改造 `runtime/adapters/readFile.js` | 指纹/正文一致性（旧缺陷①） |
| EditFile | `tools/EditFile.js` + 新 `runtime/adapters/editFile.js` | 写回原子性 + 版本语义（旧缺陷②③） |

> 范本：`runtime/adapters/shell.js` 的 `createShellAdapters`（`resultKind:'protocol-v1'`）。
> 四工具适配器一律照此范式：`decode` 只做入参解码，`execute` 直返 protocol-v1。
