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
   ┌─ 多路召回（changed file 驱动的 6 路信号）─────────────┐
   │ ① changed-test      改动测试文件自召回（mandatory）    │
   │ ② name-mapping      src/foo/bar.ts ↔ bar.test.ts      │
   │ ③ dependency        反向依赖图遍历（符号随桶传播）      │
   │ ④ config-rules      声明式规则（build 关键配置→全量）  │
   │ ⑤ runtime-only      importDurations 隔离低权重通道    │
   │ ⑥ path-literal      测试内路径字面量弱边（限 1 跳）    │
   │ ⑦ co-change         git 共变更限流召回（topK=4）       │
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
| `channels`                 | 全开                     | 七路召回开关                                                |
| `weights`                  | 内置                     | 各通道分值覆盖                                              |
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

## 实证数据（大型 Monorepo 回测）

约 **28.0 万行** TS/TSX（**1,602** 个文件，业务 17.1 万行 : 测试 10.9 万行 ≈ **1.57 : 1**）、**26 个 Vitest projects** 的真实仓库上：

- **选测开销 < 30ms**（含 git diff + 增量图缓存 + 符号归因 + 预算裁剪）。
- 21 个历史 `fix` 提交回测（屏蔽 changed-test 信号，15s~30s 预算）：
  - 基线（名称映射 + 依赖图 + 规则）漏报率 **~27%**；
  - 加入**路径字面量弱边**后降至 **~14%**；
  - 再加入**限流 Co-change** 压至 **~6%~7%**。
- 漏报由 CI 全量运行（100%）兜底；本插件只负责本地与 Agent 循环的快速反馈。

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
