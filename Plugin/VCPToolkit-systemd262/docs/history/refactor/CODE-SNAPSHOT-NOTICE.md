# stage3 代码副本性质说明（B-9，2026-10-10）

## 结论：本目录内的代码是**历史只读快照**，不是施工对象

- 现行协议：`/root/vcptoolkit-refactor/stage3/框架协议.md`
- **事实源代码树**：`/mnt/backup/VCPToolBox/Plugin/VCPToolkit-systemd262`
  （与 `/opt/VCPToolBox/Plugin/VCPToolkit-systemd262` 同一 inode；宿主 unit `vcp-main` 实际加载的即此树）

## 为什么必须写明

本目录（stage3）内带有 `VCPToolkit.js`、`runtime/`、`tools/`、`tests/` 等代码副本，但它们停留在 2026-10-03 前后，与事实源代码树已显著分叉，例如：

- 本目录**没有** `runtime/tasks/results.js`（事实源代码树已有，`exitFactsFor` 等位于此处）；
- 本目录 `runtime/tasks/controller.js` 未按职责拆分，也**没有** `exitFactsFor` / AGENTS 数据面过滤；
- 本目录 `runtime/result.js` 为旧版（无 `CONFLICT` 白名单、无 §4 旁挂字段透传）。

`work/WORK_BOUNDARY.md` §2.2 记录过因“新旧两轨并存”导致的**静默回退事故**。为避免重演：

## 镜像策略（本文件即策略文本，待主审追认）

1. **事实源代码树唯一**：一切代码施工、测试、部署判定均以上述 `/mnt/backup/.../VCPToolkit-systemd262` 为准。
2. **stage3 代码副本只读**：不得在 stage3 内修改 `VCPToolkit.js` / `runtime/` / `tools/` / `tests/` 等副本；它们只作历史留痕与差异比对。
3. **禁止双轨同步**：不做“双向同步”。若将来需要把事实源代码树归档进本目录，只允许**单向覆盖归档**（source → stage3），并在归档提交信息中写明清源哈希与时间。
4. **协议文档例外**：本目录的 `框架协议.md` 与 `work/` 下文档是现行文档，可正常编辑；只有**代码副本**受只读约束。
5. **验证判据**：任何“本地测试通过”的结论，必须附带事实源代码树的文件 sha256，避免用旧副本结论冒充生产结论。
