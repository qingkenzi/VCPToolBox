# 阶段一验收包

本包是第一阶段的接口规格、候选代码骨架和独立契约测试，不是生产实现。

阅读顺序：第一阶段执行手册.md → 本包/实现规格.md → skeleton/runtime/*.js → contract.test.cjs。

1. 按执行手册建立生产目录以外的 baseline/work/evidence。
2. 仅把 skeleton/runtime 复制到 work/runtime，填充 TODO。不要覆盖插件 package.json。result/registry/adapters 已提供参考实现，decode/runtime 尚未完成；所有模块都必须验收。禁止将 skeleton 覆盖到生产插件目录。
3. 本包测试保持原样，另写候选实现自己的补充测试。
4. 在本包目录运行：

```bash
TOOLKIT_CANDIDATE=/实际绝对路径/work node --test contract.test.cjs
```

测试读取候选目录的 runtime 模块，使用假执行器，不加载真实旧入口或状态仓。测试应全部通过；没有设置候选路径会直接失败，不会偷偷改为测试生产源码。

本包只覆盖公共接口及关键行为。真实 ReadFile 临时文件集成、入口副作用、旧 Shell 兼容服务隔离、源码范围检查必须另做，见实现规格。不能把本包通过当成已完成全部验收。

验证测试本身时可让 TOOLKIT_CANDIDATE 指向本包 skeleton：此时必须失败，因为骨架尚未实现；这是预期的失败基线，不能当作实现完成。

本包完成时的验证记录：14 项契约测试，骨架通过 6 项、失败 8 项，退出码 1；没有 skip 或取消。失败来自 decode/runtime 的 NOT_IMPLEMENTED，是预期失败基线。日志：`/tmp/vcptoolkit-stage1-skeleton-test.log`（临时文件，不保证长期保留）。这只验证骨架拒绝冒充实现，不证明测试已在完整正确实现上全通过。

公共契约测试与主要骨架已做 Node 语法检查。父仓库 diff 检查发现既有 tools/Search.js:331-332 行尾空白，未修改该工具代码。

禁止删测试、skip 测试、减少断言或让候选实现识别测试路径后返回特殊值。若发现测试与用户要求冲突，记录具体证据并修正规格和测试，不能静默绕过。
