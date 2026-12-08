# fast-test-prune

[![CI](https://github.com/pofossette/fast-test-prune/actions/workflows/ci.yml/badge.svg)](https://github.com/pofossette/fast-test-prune/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Vitest >=3](https://img.shields.io/badge/vitest-%3E%3D3.0-brightgreen.svg)](https://vitest.dev/)

**通过多路召回漏斗裁剪实际运行的测试数量，让测试本身变快——快到可以直接放进 `pre-push` hook 与 AI Agent 改码循环。**

> 原 `vitest-plugin-budget`，已更名为 `fast-test-prune`。`vitestBudget` 导出别名、`vitest-budget` CLI 别名与 `VITEST_BUDGET_*` 环境变量全部保留，平滑过渡（见「命名与兼容」）。

---

## 工作原理：多路召回漏斗

```text
Git diff（worktree / staged / base...head / pre-push refs）
                    │
                    ▼
   ┌─ 多路召回（changed file 驱动的 8 路信号）─────────────┐
   │ ① changed-test      改动测试文件自召回（mandatory）    │
   │ ② name-mapping      src/foo/bar.ts ↔ bar.test.ts      │
   │ ③ dependency        反向依赖图遍历（符号随桶传播）      │
   │ ④ config-rules      声明式规则（build 关键配置→全量）  │
   │ ⑤ runtime-only      importDurations 隔离低权重通道    │
   │ ⑥ path-literal      测试内路径字面量弱边（限 1 跳）    │
   │ ⑦ co-change         git 共变更限流召回（topK=4）       │
   │ ⑧ lockfile          npm:<pkg> 虚拟节点精确召回         │
   └──────────────────────────────────────────────────────┘
                    │
                    ▼
   符号 / 跳数 / 轮询去噪（barrel 符号格合并、高扇出分桶截断）
                    │
                    ▼
   Noisy-OR 通道融合 + 风险密度精排（score / 历史耗时）
                    │
                    ▼
   柔性预算裁剪（mandatory 豁免、perProjectMin 配额、
                单文件 wall cap、minTests/maxTests 约束）
                    │
                    ▼
        run（预算内、按失败概率/秒排序）+ pruned
```

关键点：

- **符号格（symbol-lattice）BFS**：多源改动命中同一 barrel 时按「更短跳数 或 未见过符号」的格语义合并扩展，而不是只记 `minHops`——`{Foo}` 与 `'*'`、`{Foo}` 与 `{Bar}` 命中同一 barrel 都不会漏。
- **runtime 边隔离**：`importDurations` 是传递闭包，只记录静态图不可达的目标，进隔离低权重通道（默认 40 分），每个测试每次运行整组覆写，绝不污染依赖通道的 barrel 符号去噪。
- **co-change 限流**：跳过 mega-commit（>25 文件）与 merge commit，时间衰减置信度 `Σexp(-λΔd)/|files| ÷ (Σₛexp(-λΔd) + 1.5)`，每个源文件 topK=4，按 `HEAD` sha 缓存在 `.fast-test-prune/cochange.json`。
- **Noisy-OR 融合**（默认）：`100 × (1 - ∏(1 - min(0.99, s/100)))`，独立证据通道概率合并；`sublinear` / `sum` / `max` 可配置。
- **lockfile 精确召回**：仅 `pnpm-lock.yaml` / `package-lock.json` 变更时，对比前后内容提取变动包名，沿 `npm:<pkg>` 虚拟边精确召回传递依赖该包的测试；解析不出包名或 `package.json` 同步变更时严格 fail-open 退回全量。
- **失败率先验**：`durations.json` 额外记录每个测试的 EMA 失败率（pass=0 / fail=1，α=0.3），`planWithinBudget` 以 `score × (1 + 0.5 × rate)` 温和提升近期回归的排序，不挤占正常测试配额。

---

## 30 秒上手

```sh
pnpm add -D fast-test-prune
```

`vitest.config.ts`：

```ts
import { defineConfig } from 'vitest/config';
import { fastTestPrune } from 'fast-test-prune';

export default defineConfig({
  plugins: [fastTestPrune()],
});
```

`.husky/pre-push`：

```sh
VITEST_BUDGET=15s pnpm vitest run || pnpm vitest run
```

查看「为什么选/不选某个测试」的解释轨迹：

```sh
npx fast-test-prune --explain
```

不装 Vitest 配置也能跑：CLI 直接对当前仓库执行选测规划器并打印漏斗轨迹（只读，不写状态目录）。

---

## 配置

`fastTestPrune(options)` 常用项（全部可选）：

| 选项                       | 默认                     | 说明                                                        |
| -------------------------- | ------------------------ | ----------------------------------------------------------- |
| `budget`                   | 环境变量 `VITEST_BUDGET` | 墙钟预算 `'15s'` / `'15000ms'`                              |
| `stateDir`                 | `.fast-test-prune`       | 本地状态目录（durations / graph / stats）                   |
| `fusion`                   | `{ mode: 'noisy-or' }`   | 通道融合方式                                                |
| `channels`                 | 全开                     | 八路召回开关                                                |
| `weights`                  | 内置                     | 各通道分值覆盖                                              |
| `ignoreTypeImports`        | `false`                  | 依赖遍历忽略 `import type` / `export type` 边               |
| `failurePriorWeight`       | `0.5`                    | 失败率排序先验强度（0 = 关闭）                              |
| `coChange`                 | `{ enabled: true }`      | 共变更窗口/topK/λ 等调参                                    |
| `pruning`                  | —                        | `minTests` `maxTests` `minScore` `perProjectMin` 等柔性约束 |
| `base` / `head` / `staged` | worktree diff            | diff 范围（env `VITEST_BUDGET_BASE/HEAD` 优先）             |

环境变量（沿用原名）：

- `VITEST_BUDGET`：预算；未设置则插件不激活。
- `VITEST_BUDGET_SHADOW=1`：影子模式，全量运行并对账预算集（Shadow Recall）。
- `VITEST_BUDGET_SKIP=1`：完全跳过插件（透传 sequencer）。
- `VITEST_BUDGET_EXPLAIN=1`：运行后打印漏斗解释轨迹。
- `VITEST_BUDGET_NO_NATIVE=1`：强制 TS 兜底实现（调试/对拍）。

---

## 为什么不是 `vitest --changed` / Nx / `sovra` / Launchable？

| 方案                             | 怎么做的                           | 核心短板                                                                           | `fast-test-prune` 的差异化                                               |
| -------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **`vitest --changed` / `sovra`** | 纯静态 `import` 图反查受影响测试   | 无时间预算与排序（改公共 Barrel 仍全量爆炸）；对扫盘测试、动态加载等静态盲区易漏检 | **AST 符号格去噪 + 7 路信号冗余 + 风险密度 Fail-Fast + 柔性预算截断**    |
| **Turborepo / Nx `affected`**    | 按包或文件图决定跑哪些 Package     | 粒度偏粗（单包变动即触发该包全量）；无运行时耗时感知                               | 精确裁剪到具体高风险测试文件，跨所有 `test.projects` 统一控时            |
| **Launchable / `flaker`**        | 云端 ML 预测排序或偏重历史概率统计 | 云端 SaaS 代码元信息外传、不可解释（黑盒）；或冷启动依赖长期历史积累               | **纯本地离线毫秒级**、零历史冷启动高召回、**`--explain` 完整可解释溯源** |

简言之：**底层保留确定性的 AST 符号格因果图（可解释），上层用搜推多路召回漏斗解决“爆炸、盲区与预算排序”问题。**

---

## 实证数据

### 1. 内部大型 Monorepo 回测（TrapMap）

约 **28.0 万行** TS/TSX（**1,602** 个文件，业务 17.1 万行 : 测试 10.9 万行 ≈ **1.57 : 1**）、**26 个 Vitest projects** 的真实仓库上：

- **选测开销 < 30ms**（含 git diff + 增量图缓存 + 符号归因 + 预算裁剪）。
- 21 个历史 `fix` 提交回测（屏蔽 changed-test 信号，15s~30s 预算）：
  - 基线（名称映射 + 依赖图 + 规则）漏报率 **~27%**；
  - 加入**路径字面量弱边**后降至 **~14%**；
  - 再加入**限流 Co-change** 压至 **~6%~7%**。
- 漏报由 CI 全量运行（100%）兜底；本插件只负责本地与 Agent 循环的快速反馈。

### 2. 10 个知名开源仓库离线回测（零历史冷启动）

通过 [scripts/benchmark-replay.mjs](scripts/benchmark-replay.mjs)（[OSS Benchmark Replay](.github/workflows/benchmark-oss.yml)）在无历史 `durations.json`、无 `node_modules` 的浅克隆上，各取最近 **15 个 `fix` 提交**并**刻意屏蔽 `changed-test` 自召回信号**（10s 紧预算，对比线性耗时 `exp=1.0` 与默认阻尼 `exp=0.2`）：

| 仓库                | 有效提交 | 线性 (`exp=1.0`) | 默认阻尼 (`exp=0.2`) | 纯分数 (`score`) | 选测 P50 |
| ------------------- | -------: | ---------------: | -------------------: | ---------------: | -------: |
| `pmndrs/zustand`    |     8/15 |       **100.0%** |           **100.0%** |       **100.0%** |   0.09ms |
| `sveltejs/svelte`   |     3/15 |       **100.0%** |           **100.0%** |       **100.0%** |   6.43ms |
| `honojs/hono`       |    14/15 |            79.8% |            **85.7%** |        **95.2%** |   0.30ms |
| `nestjs/nest`       |    15/15 |            39.4% |            **84.4%** |        **84.4%** |   0.60ms |
| `vuejs/core`        |    15/15 |            33.3% |            **73.3%** |        **86.7%** |   0.34ms |
| `tanstack/router`   |    11/15 |            63.6% |                63.6% |            63.6% |   1.17ms |
| `trpc/trpc`         |    13/15 |            46.2% |            **53.8%** |        **53.8%** |   0.51ms |
| `vitest-dev/vitest` |    13/15 |            40.4% |                40.4% |            40.4% |   0.98ms |
| `facebook/react`    |    13/15 |            34.6% |                34.6% |            34.6% |   0.31ms |
| `colinhacks/zod`    |    15/15 |            13.3% |            **28.9%** |        **35.6%** |   0.52ms |

> 注：`vitest`、`react` 等仓库存在大量通过字符串/fixture 目录拉起子进程或 Haste 隐式模块名的测试，在完全屏蔽 `changed-test` 信号下静态图不可达；真实开发中配合 `changed-test`、`importDurations` 运行时补边与 `// @prune-watch` 注解可进一步覆盖。

---

## 命名与兼容

| 旧名                           | 新名                  | 状态                 |
| ------------------------------ | --------------------- | -------------------- |
| `vitest-plugin-budget`（包名） | `fast-test-prune`     | 仅新名发布           |
| `vitestBudget()` 导出          | `fastTestPrune()`     | 两者都导出，行为一致 |
| `vitest-budget` bin            | `fast-test-prune` bin | 两者都可执行         |
| `.vitest-budget/` 状态目录     | `.fast-test-prune/`   | 默认新目录           |
| `VITEST_BUDGET_*` 环境变量     | 不变                  | 长期保留             |

---

## 更多

- 架构与算法契约：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 路线图：[docs/ROADMAP.md](docs/ROADMAP.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
- Agent 入口：[AGENTS.md](AGENTS.md)
