# vitest-plugin-budget

面向 AI Agent 高频改码循环与本地 `pre-push` 快检的 **Vitest 预算裁剪与风险密度排序插件**。

> 当前状态：设计定稿与早期实验阶段（起源于 [TrapMap](https://github.com/pofossette/TrapMap-for-vibing) 仓库的 `test:impacted` 实践，正在抽离为通用 Vitest 插件）。

---

## 1. 根本目的与边界

### 根本目的

在**固定、可预期的时间预算内（如 10s~20s），最大化「单位时间的缺陷捕获率」**：

- 让 AI Agent 高频改码循环和开发者本地 `pre-push` 能以极低成本、每一次都运行高风险相关测试；
- 让最可能失败的测试在**第 1 秒优先执行（Fail-Fast）**，缩短从改动到发现第一个报错的时间。

### 明确边界

- **不替代 CI 全量门禁**：定位是本地与 Agent 快检加速器；CI 仍负责 100% 全量测试兜底与影子对账（Shadow Mode）。
- **不做云端 SaaS**：纯本地离线状态、毫秒级选测（目标选测开销 `< 30ms`），不依赖外部服务。
- **不做脆弱黑魔法**：仅使用 `vitest/node` 公开 API（`Plugin`、`BaseSequencer`、`Reporter`、`ctx.projects`），原生兼容单项目与多 `test.projects` Monorepo。

---

## 2. 三层解耦架构

```text
Git Diff / Staged / Pre-push Refs
        │
        ▼
[1. 纯算法内核 Core]（与 Vitest 解耦，可独立单测与回测）
  ├─ 多路召回：Barrel 符号级反向依赖图 + 同包/跨包路径亲和 + 声明式配置规则
  ├─ 噪音抑制：沿 export* / re-export 传播受影响符号 + 跳数上限 + 分项目轮询保底
  └─ 精排裁剪：多路融合打分 → Risk ÷ EMA耗时 降序 → 并发折算预算截断（必跑集保底）
        │
        ▼
[2. Vitest 插件接入层 Adapter]（仅依赖 vitest/node 公开 API）
  ├─ Plugin 入口：从 ctx.projects 自动读取各子项目 alias / root，零手工别名配置
  ├─ BaseSequencer.sort()：跨所有 test.projects 全局裁剪 + 按风险密度降序执行
  └─ Reporter：内存直采真实耗时与 importDurations 补边；CI 下输出 Shadow 对账
        │
        ▼
[3. 本地缓存与可观测层 State]（.gitignore 本地目录，如 .vitest-budget/）
  └─ durations.json（EMA 耗时） + graph.json（增量/运行时依赖缓存） + stats.jsonl（决策与漏检对账）
```

详细模块划分、数据结构与 Vitest 接入契约见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

> 可选加速：`crates/budget-core/` 提供 Rust 原生内核（NAPI-RS + gitoxide + oxc + rayon），覆盖 git diff、选测打分与预算裁剪等热路径；原生绑定缺失时自动回退到纯 TS 内核，行为完全一致。

---

## 3. 计划对外接口

### 插件配置（`vitest.config.ts`）

```ts
import { defineConfig } from 'vitest/config';
import { vitestBudget } from 'vitest-plugin-budget';

export default defineConfig({
  plugins: [
    vitestBudget({
      budget: '15s',
      // 可选：构建关键配置或自定义规则表
      // rules: [{ rule: 'deploy-config', match: /^k8s\//, action: 'recall', testMatch: /deploy/ }],

      // 以下全部可选，默认值与历史行为一致：
      // 召回通道开关（默认全部开启）
      // channels: { changedTest: true, nameMapping: true, dependency: true, configRules: true },
      // 通道打分权重
      // weights: {
      //   changedTest: 100, nameMappingSameDir: 85, nameMappingSamePkg: 70,
      //   nameMappingCrossPkg: 25, dependencyBase: 100, dependencyHopDecay: 20, configRule: 70,
      // },
      // 多通道证据融合：'sublinear'（默认，top + 0.25 × 次通道）| 'sum' | 'max'
      // fusion: { mode: 'sublinear', secondChannelFactor: 0.25 },
      // 预算领取顺序：'density'（默认，score/耗时）| 'score' | 'duration'
      // ranking: { strategy: 'density' },
      // 时间预算之外的柔性裁剪约束
      // pruning: {
      //   minTests: 5,           // 至少保留 top-N，允许超出预算
      //   maxTests: 50,          // 选中文件数硬上限（mandatory 豁免）
      //   minScore: 30,          // 低于该分的非 mandatory 测试直接丢弃
      //   guaranteedScore: 95,   // 达到该分即不可裁剪
      //   perProjectMin: 1,      // 每个受影响项目至少保留 N 个测试
      // },
    }),
  ],
});
```

### 环境变量与诊断开关

| 开关                    | 说明                                                     | 示例                                 |
| ----------------------- | -------------------------------------------------------- | ------------------------------------ |
| `VITEST_BUDGET`         | 启用预算裁剪模式并设置墙钟预算                           | `VITEST_BUDGET=15s vitest run`       |
| `VITEST_BUDGET_SHADOW`  | 影子模式：跑全量测试，同时输出裁剪集命中/漏检对账        | `VITEST_BUDGET_SHADOW=1 vitest run`  |
| `VITEST_BUDGET_EXPLAIN` | 输出任意测试文件被选中或被裁剪的完整召回/打分/耗时溯源链 | `VITEST_BUDGET_EXPLAIN=1 vitest run` |

### 独立 CLI（`vitest-budget`）

Vitest 自身的 CLI 会拒绝未知 flag，因此溯源链另提供独立入口——直接运行纯内核规划器，无需经过 Vitest：

```sh
npx vitest-budget --explain --budget 15s            # 工作区 diff（默认）
npx vitest-budget --explain --base origin/main      # 分支区间 diff
npx vitest-budget --explain --staged                # 暂存区 diff

# 可调召回/打分/排序/裁剪（与插件配置一一对应）：
npx vitest-budget --explain --disable-channel nameMapping --weight dependencyBase=120 \
  --fusion sum --ranking score --min-tests 5 --max-tests 50 --min-score 30 \
  --guaranteed-score 95 --per-project-min 1
```

CLI 只读不改：不会写入 `.vitest-budget/` 状态目录。

---

## 4. 四步推进路线（含阶段准出）

1. **阶段一：内核补漏 + CI 影子对账（在 TrapMap 现有脚本闭环，1~2 天）**
   - 补齐并验证 ① Barrel 重导出符号传播、② 删除文件（`D`）与 `pre-push` stdin 引用、③ 同包/跨包同名权重拆分，并在 CI 全量测试后挂上 **Shadow Mode**。
   - **准出**：历史提交回测 + CI 连续运行对账，确认在 15s~30s 预算下 Shadow Recall 稳定达到预期水位（如 `>= 95%`）。
2. **阶段二：去硬编码 + Vitest 插件化封装（3~5 天）**
   - 用 `oxc-parser` / `es-module-lexer` 替换手写正则，从 `ctx.projects` 自动接管 Vite `resolve.alias` 与 `tsconfig` `paths`；改为 `BaseSequencer` + `Reporter` 插件形态，支持按风险密度 Fail-Fast 排序。
   - **准出**：TrapMap（26 个 `test.projects`）与 Kimi Office 两个风格迥异的仓库，均可通过根 `vitest.config.ts` 一行插件配置跑通，零仓库路径硬编码。
3. **阶段三：运行时补边与可解释性打磨（2~3 天）**
   - 利用 Reporter 的 `importDurations` 将运行时真实加载边合入 `graph.json` 缓存（补齐动态 `import()` / `vi.importActual`）；提供 `VITEST_BUDGET`、`VITEST_BUDGET_SHADOW` 与 `--explain`。
   - **准出**：选测本身耗时 `< 30ms`；任意测试被选/被裁均可一行命令查看溯源链。
4. **阶段四：带实测基准开源发布（1~2 天）**
   - 整理双仓真实 Shadow Recall 数据、多 Project 启动与墙钟耗时对比表写入 README，发布 `0.1.0`。

完整推进清单见 [docs/ROADMAP.md](docs/ROADMAP.md)。

---

## 5. 核心衡量指标

项目只看以下 3 个核心指标：

1. **Shadow Recall（影子召回率）**：CI 真实失败的测试文件中，落在预算裁剪集 `run` 内的比例（核心生命线）。
2. **P50 / P90 墙钟耗时**：本地触发后实际等待秒数是否稳定受控在 `--budget` 内。
3. **Time-to-First-Failure**：存在失败用例时，从启动到第一个报错出现的时间（检验风险密度 Fail-Fast 排序效果）。
