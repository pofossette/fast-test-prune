# 推进路线图（Roadmap）

`vitest-plugin-budget` 采用“先在真实大型 Monorepo 闭环验证算法有效性，再抽离通用插件并双仓验证”的四阶段推进策略。

---

## 阶段一：内核补漏 + CI 影子对账（TrapMap 现有脚本闭环，1~2 天）

### 目标

在 TrapMap 现有的 `scripts/test-impact-select.ts` 与 `scripts/test-impact/` 基础上完成算法补漏，并在 CI 全量测试后接入 Shadow Mode，用真实失败样本验证召回率。

### 关键动作

- [ ] 核对并补全静态图与召回边界：
  - Barrel 重导出符号传播（`export * from` / `export { a as b } from`）的边界测试与修复；
  - 删除文件（`D`）作为虚拟节点及 `pre-push` stdin 引用的边界验证；
  - 同包同目录 / 同包跨目录 / 跨包同名权重拆分验证。
- [ ] 在 TrapMap CI 全量测试后挂载 Shadow Mode：
  - 不拦截任何构建，仅对比「CI 真实失败测试集」与「15s~30s 预算下裁剪集 `run`」；
  - 记录 `stats.jsonl` / CI 报告中的漏检文件与漏检原因。
- [ ] 使用 TrapMap 历史提交（含真实失败修复提交）做离线回测。

### 准出标准

- 在 15s~30s 预算下，历史回测与 CI 连续对账的 **Shadow Recall 稳定在预期水位（如 `>= 95%`）**；
- 所有主要漏检模式均有明确归因（动态加载、配置未覆盖、或预算过紧）并进入阶段二/三修复清单。

---

## 阶段二：去硬编码 + Vitest 插件化封装（3~5 天）

### 目标

在 `vitest-plugin-budget` 仓库完成插件主体开发，消除所有 TrapMap 硬编码。

### 关键动作

- [ ] 将阶段一验证通过的 `Core` 迁移为独立纯 TS 模块，建立完整单测与回测套件。
- [ ] 使用 `oxc-parser` / `es-module-lexer` 替换正则 AST 掩码解析。
- [ ] 实现 Vitest Adapter：
  - 从 `ctx.projects` 自动读取各子项目 `root`、`resolve.alias` 与 `tsconfig` `paths`；
  - 实现 `BaseSequencer.sort()` 跨所有 `test.projects` 全局预算裁剪与按 `density` 降序 Fail-Fast 排序；
  - 实现 `Reporter` 内存直采真实耗时写回 `durations.json`。
- [ ] 双仓集成验证：
  - **TrapMap**（26 个 `test.projects`，含 `node` 与 `jsdom` 环境）；
  - **Kimi Office**（不同目录组织与依赖风格）。

### 准出标准

- TrapMap 与 Kimi Office 均可在根 `vitest.config.ts` 中通过**一行插件配置**跑通；
- 仓库内零项目路径硬编码、零手写别名映射。

---

## 阶段三：运行时补边与可解释性打磨（2~3 天）

### 目标

补齐静态分析盲区，并把选测性能与可解释性打磨到生产可用水平。

### 关键动作

- [ ] 利用 `Reporter` 采集的 `importDurations` 将运行时真实加载边合入 `graph.json` 缓存（覆盖动态 `import()` 与 `vi.importActual`）。
- [ ] 实现增量 `graph.json` 缓存（按文件 hash/mtime 增量更新）。
- [ ] 完善交互开关与诊断体验：
  - `VITEST_BUDGET=15s`（支持 `s`/`ms` 单位解析）；
  - `VITEST_BUDGET_SHADOW=1`（CI 影子对账模式）；
  - `--explain`（输出任意测试文件被选/被裁的完整溯源链与耗时/得分明细）。

### 准出标准

- 热缓存状态下，选测本身耗时 **`< 30ms`**；
- 任意测试文件被选中或被裁剪，均可通过一行命令查看完整原因链。

---

## 阶段四：带实测基准开源发布（1~2 天）

### 目标

整理真实多仓基准数据，完成 `0.1.0` 发布。

### 关键动作

- [ ] 汇总 TrapMap 与 Kimi Office 的真实观测数据：
  - Shadow Recall（15s / 20s / 30s 档位）；
  - P50 / P90 墙钟耗时对比（全量 vs 预算裁剪）；
  - Time-to-First-Failure 对比（默认顺序 vs 风险密度 Fail-Fast 排序）。
- [ ] 完善 `README.md` 基准表、快速上手与配置文档。
- [ ] 发布 `vitest-plugin-budget@0.1.0`。

### 准出标准

- 双仓基准数据真实可复现；
- `0.1.0` 包构建、类型声明与基础文档齐全。
