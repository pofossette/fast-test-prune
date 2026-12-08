# 推进路线图（Roadmap）

`fast-test-prune`（原 `vitest-plugin-budget`）采用“先在真实大型 Monorepo 闭环验证算法有效性，再抽离通用插件与 Rust 原生内核”的演进策略。

---

## 已完成里程碑（v0.1 基础能力）

- **阶段一：内核补漏 + Shadow Mode 对账** — 完成 Barrel 符号传播、删除文件虚拟节点、`pre-push` stdin 引用与 Shadow Recall 离线回测体系（TrapMap 28.0 万行 Monorepo）。
- **阶段二：Vitest 插件化封装** — `ctx.projects` 自动读取 `resolve.alias` 与 `tsconfig` `paths`、`BaseSequencer` 跨项目全局预算裁剪与 Fail-Fast 排序、`BudgetReporter` 内存直采耗时；零硬编码接入 26 个 `test.projects`。
- **阶段三：性能压榨、P0 修复与 7 路召回升级（`feat/rust-napi`）** —
  - 选测耗时压至 `< 30ms`（纯 TS 增量优化后 20~27ms；Rust NAPI-RS 内核 `gix` + `oxc_parser` + `rayon` 进一步消除子进程开销）；
  - 修复 BFS 符号格（Symbol-Lattice）多源剪枝、`importDurations` 运行时边隔离、单文件墙钟上界与 `perProjectMin` 配额漏洞；
  - 合入路径字面量弱边（非全局漏报 `~27% → ~14%`）、限流 Git Co-change（`~14% → ~6%~7%`）与 Noisy-OR 融合；
  - 完成全仓更名 `fast-test-prune` 与多平台 GitHub Actions CI/Release 流水线（`archive/ts-v0.1` 保留纯 TS 基线）。

---

## 后续演进规划（Post-Rust CI / v0.2+）

### 1. AI Agent 原生工作流（`--json` + `SKILL.md`）

- **结构化输出（`--json`）**：提供 `fast-test-prune --json`（及 `FAST_TEST_PRUNE_JSON=1`），输出稳定 Schema（`selected`、`pruned`、`estimatedWallMs`、`selectionDurationMs`、`firstFailure`、`timeToFirstFailureMs`），供 AI Agent 改码循环直接消费。
- **Agent 集成模板（`SKILL.md` / `AGENTS.md`）**：内置标准 `SKILL.md` 片段，指导 Agent 改码后优先跑裁剪快检、修复首个失败用例、再交由 `pre-push` 校验。

### 2. 跨 Runner 与高耗时场景扩圈

- **Playwright / E2E 裁剪**：基于路径字面量弱边（路由、页面组件、API 路径）与限流 Git Co-change 裁剪 `.spec.ts`，解决 E2E 动辄数分钟的痛点。
- **通用 Runner 适配协议（`--list` / `--exec`）**：
  - `fast-test-prune --list [--format json|lines|space]`：只输出裁剪且按风险密度排好序的文件列表；
  - `fast-test-prune --exec "<runner_cmd>"`：将筛选出的文件列表传给 Jest、`node --test`、`playwright test` 等任意外部 runner 执行。

### 3. 零配置接入与可观测闭环（`init` & `report`）

- **`npx fast-test-prune init` 一键脚手架**：自动探测 `vitest.config.*`、包管理器、Git Hooks（Husky / Lefthook / `.git/hooks`）与 `.gitignore`，一键写入配置与 `pre-push`。
- **`fast-test-prune report` 省时与漏检账本**：读取 `.fast-test-prune/stats.jsonl`，输出累计节省时长、Shadow Recall 趋势与高频漏检定位，辅助补充声明式 `rules` 或测试内注解。

### 4. 体验与去中心化召回增强（借鉴 `flaker` / `tiacore` / `sovra`）

- **上次失败自动 Pin（Last-Failure Pinning）**：持久化上一次本地运行 `failed` 的测试文件，下次运行时自动置为 `mandatory` 优先执行，直到通过后自动摘除 Pin，保证连续修 Bug 循环不断链。
- **测试文件内自声明注解**：支持在测试文件顶部声明 `// @prune-watch docs/** AGENTS.md`，在单遍 AST/文件头扫描时提取 glob 表达式缓存到 `graph`，彻底消除中心化规则表的手工维护成本，天然覆盖扫盘守卫与资产测试。

### 5. 内核精细化（借鉴 `sovra` / `flaker`）

- **`oxc_resolver` + `npm:<pkg>` 精确 lockfile diff**：当 `pnpm-lock.yaml` 仅升级单个第三方包时，只重跑实际 `import` 该包的测试，替代 lockfile 一刀切全量回退。
- **可选 `ignoreTypeImports` 开关**：允许排除纯 `import type` 依赖边，进一步降低纯类型重构导致的误触发。
- **EMA 失败率先验（Flaky / 回归感知）**：在 `durations.json` 中顺手记录测试的近期失败率，提升真实回归测试的 Fail-Fast 优先级，同时避免已知 Flaky 测试在紧预算下挤占正常测试配额。

### 6. 暂缓项（Deferred）

- **第二外部仓库实测矩阵与 Vitest 全版本兼容矩阵**：待上述 1~5 项稳固后，再推进多仓实测基准表与 Vitest 3.x/4.x/5.x 全版本兼容矩阵及 `0.1.0` 正式发包。
