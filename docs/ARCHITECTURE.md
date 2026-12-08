# 架构设计（Architecture）

本文档定义 `fast-test-prune` 的三层解耦架构、数据流、算法契约与 Vitest 公开 API 接入边界。

---

## 1. 设计原则

1. **算法与宿主解耦**：`Core` 不引入 `vitest` 或 `vite` 运行时对象，只处理标准化路径、AST 导出/导入边与耗时统计，便于纯函数单测与基于历史 Git 提交的离线回测。
2. **安全兜底优先于激进裁剪**：当构建关键配置（`package.json`、`tsconfig*`、`vitest.config.*`、lockfile）变更、diff 无法解析或触发用户声明的全局规则时，直接放行全量测试。
3. **仅依赖 Vitest 公开 API**：通过 `vitest/node` 的 `BaseSequencer`、`Reporter` 与 `ctx.projects` 接入，避免脆弱的内部私有字段或文件系统 monkey-patch。
4. **本地闭环可观测**：每次运行生成可解释的召回/排序原因与本地统计日志，支撑 Shadow Recall 与 Time-to-First-Failure 度量。

---

## 2. 三层架构详解

### 2.1 Core：纯算法内核

输入：`changedFiles`（含 `A`/`M`/`R`/`D` 状态及变更符号提示）、仓库文件列表、解析后的 alias/paths 映射、历史耗时表 `durations`、配置规则表。

输出：`SelectionPlan`（`global` 兜底标记、`run` 有序列表、`pruned` 被裁剪列表、`mandatory` 必跑集、每条目的 `reasons` 溯源链与预估耗时）。

#### 流水线阶段

1. **Diff 解析与变更符号提取**
   - 支持工作区未提交改动、`--staged`、`<base>...<head>` 以及 `pre-push` stdin 引用（跳过纯删分支/tag，新分支回退默认主分支）。
   - 对删除文件（`D`）保留为依赖图中的虚拟节点：任何残留 import 该路径的测试会被立即召回。
   - 基于 `oxc-parser`（或 `es-module-lexer`）替换正则解析，准确提取静态 `import`、动态 `import()`、`vi.mock`、`vi.importActual`、`export * from` 与 `export { a as b } from`。
2. **多路召回（Multi-channel Recall）**
   - **路径命名亲和**：`src/foo/bar.ts` 召回 `bar.test.ts(x)`，按「同包同相对目录 > 同包 > 跨包」分层赋分；跳过 `index`、`types` 等泛化文件名。变更的测试文件自身直接进入 `mandatory`。
   - **Barrel 符号级反向依赖图**：从变更文件沿反向边遍历，沿 `reexport` / `reexport-all` 传播受影响导出符号集；当某个 barrel/公共模块被大量无关测试引用时，仅放行命中受影响符号或 `*` 边（命名空间/动态/mock）的测试。
   - **声明式配置规则**：按规则表将构建配置（全局兜底）、部署资产（必跑冒烟集）、跨语言契约（如 Go/Rust 变更触发 TS 契约测试）映射到目标集。
   - **Last-Failure Pinning**：上次运行失败的测试文件持久化在 `.fast-test-prune/pinned.json`，下次选测时以 `mandatory` 召回（reason `pinned`）；通过后自动摘除，文件删除时自动清理。
   - **`// @prune-watch` 自声明注解**：测试文件头注释可声明 `// @prune-watch <glob...>`（多行、空格/逗号分隔），随 `graph.json` / `graph.bin` 缓存；变更文件命中任一 glob 即以 reason `prune-watch` 召回该测试（显式声明优先于 `docs` 等 ignore 规则）。
   - **lockfile 精确召回**：裸外部包导入在图中记录为 `npm:<pkg>` 虚拟节点；当仅 lockfile（`pnpm-lock.yaml` / `package-lock.json`）变更且能对比前后内容自信地提取变动包名时，沿虚拟边精确召回传递依赖这些包的测试，替代 build 关键配置的全量兜底；解析失败、`package.json` 同步变更或变更无法归因到包时严格 fail-open 退回 `global: true`。
   - **`ignoreTypeImports`**（默认 `false`）：解析器标记 `import type` / `export type … from`（含全部行内 `type` 说明符）的边；开启后这些 type-only 边不参与反向依赖遍历。
3. **噪音抑制（Denoise）**
   - 限制反向遍历跳数上限（如 `maxHops`）；
   - 对高扇出公共节点引入**分项目轮询保底（Project Round-Robin Cap）**，防止单一子项目占满预算。
4. **多路融合打分与风险密度排序**
   - 亚线性融合：`topScore + 0.25 * secondChannelScore`，避免单路重复计分，同时让多路交叉命中优于偶然同名；`fusion.mode` 可切换为 `sum`（全部相加）或 `max`（只取最高通道），`fusion.secondChannelFactor` 调整次通道系数。
   - 各通道打分可通过 `weights` 覆盖（`changedTest` / `nameMappingSameDir` / `nameMappingSamePkg` / `nameMappingCrossPkg` / `dependencyBase` / `dependencyHopDecay` / `configRule` / `runtimeOnly` / `pathLiteral` / `coChange` / `pinned` / `pruneWatch`）；整条召回通道可通过 `channels` 关闭（`changedTest` / `nameMapping` / `dependency` / `configRules` / `runtimeOnly` / `pathLiteral` / `coChange` / `pinned` / `pruneWatch`）。
   - 风险密度：`density = score / estimatedDurationMs`。
   - 失败率先验：`durations.json` 的 `failureRates` 记录每个测试文件的 EMA 失败率（pass=0 / fail=1，α=0.3）；`planWithinBudget` 以 `score × (1 + failurePriorWeight × rate)`（默认 weight 0.5）温和提升近期回归测试的排序，不挤占正常测试配额。
   - 冷启动耗时估算：无历史数据时按文件字节数做有界线性估算；有真实耗时后使用 EMA（指数移动平均）更新。
5. **并发折算与预算截断**
   - 将墙钟预算扣除 Vitest 启动/project 初始化固定开销后，按有效并发 worker 数折算为单文件耗时之和上限；
   - `mandatory` 测试优先保留（即使单独超出预算也不裁剪），其余按 `ranking.strategy` 排序贪心装入：`density`（默认，score/耗时）、`score`（纯分数优先）或 `duration`（最便宜优先）；
   - 时间预算之外支持柔性裁剪约束 `pruning`：`minScore`（低分丢弃）、`guaranteedScore`（高分不可裁剪）、`minTests`（至少 top-N，允许超预算）、`maxTests`（文件数硬上限，mandatory 豁免）、`perProjectMin`（每个受影响项目保底 N 个，先于全局预算分配）。

---

### 2.2 Adapter：Vitest 插件接入层

仅依赖 `vitest/node` 公开能力：

1. **Plugin 入口与配置接管**
   - 在配置/启动阶段遍历 `ctx.projects`，自动提取每个子项目的 `root`、`name`、`resolve.alias` 与对应 `tsconfig` `paths`，生成统一的模块解析器，消除仓库路径硬编码。
2. **`BaseSequencer.sort(files)`**
   - 在未设置 `VITEST_BUDGET` 且非预算模式时，直接透传 Vitest 默认排序，零侵入。
   - 在预算模式下，接收跨所有 `test.projects` 的完整 `TestSpecification[]`，调用 `Core` 完成全局裁剪与按 `density` 降序排列，直接返回有序的运行子集，实现跨项目统一预算控制与第 1 秒 Fail-Fast。
   - 在 `VITEST_BUDGET_SHADOW=1` 模式下，不裁剪 `files`（保留全量执行顺序或仅记录排序），在后台计算预算裁剪集 `run`，交由 `Reporter` 做事后对账。
3. **`Reporter` 运行时采集与对账**
   - 从内存中的测试模块结果直接读取每个测试文件的真实执行耗时，写入 `durations.json`（无需额外落盘并解析全量 JSON 报告）；同次运行以 pass=0 / fail=1 更新 `failureRates` EMA 失败率先验。
   - 读取 Vitest 提供的 `importDurations` 等模块加载观测数据，将静态解析难以覆盖的动态 `import()` / `vi.importActual` 边合入 `graph.json`。
   - 在 Shadow Mode 下，将「真实失败测试文件集合」与「预算裁剪集 `run`」比对，计算并输出本次 Shadow Recall，同时追加记录到 `stats.jsonl`。

---

### 2.3 State：本地缓存与可观测层

默认存放在项目根 `.fast-test-prune/`（需加入 `.gitignore`，不入库）：

- `durations.json`：按仓库相对路径索引的 EMA 耗时缓存。

  ```json
  {
    "version": 1,
    "updatedAt": "2026-12-08T00:00:00.000Z",
    "durations": {
      "packages/contracts/test/domain/task-queue.test.ts": 412
    },
    "failureRates": {
      "packages/contracts/test/domain/task-queue.test.ts": 0.3
    }
  }
  ```

  `failureRates`（可选，向后兼容）：按测试文件的 EMA 失败率先验（pass=0 / fail=1），供 `planWithinBudget` 温和提权近期回归。

- `graph.json`：基于文件 hash/mtime 的增量静态依赖图与运行时 `importDurations` 补边缓存，目标使热启动选测控制在 `< 30ms`。
- `stats.jsonl`：每次运行（含 Shadow Mode）的决策摘要与对账日志（预算、候选数、选中数、裁剪数、选测耗时、Shadow Recall、Time-to-First-Failure）。

---

## 3. 架构边界与不变量

- `Core` 必须保持零 `vitest` 依赖，可在纯 Node 环境中毫秒级跑完回测。
- 任何情况下，静态分析缓存损坏或缺失都必须安全退化为全量重建或全量测试，不得静默漏测。
- 多 `test.projects` 场景下，同一测试文件必须保留其所属 `TestProject` 上下文，确保各项目的 `environment`（如 `node` vs `jsdom`）与独立 `alias` 不丢失。

---

## 4. 可选 Rust 原生内核（NAPI-RS）

`crates/fast-test-prune-core/` 用 Rust 重写了选测热路径，通过 NAPI-RS 暴露给 Node；**TS 内核（`src/core/`）仍是参考实现与运行时兜底**——原生绑定缺失时（未安装平台包、平台不支持、`VITEST_BUDGET_NO_NATIVE=1`），所有调用点静默回退到 TS，行为完全一致（`test/native.test.ts` 是双向对拍门禁）。

### 导出面（`src/native/binding.ts` 加载，`src/native/bridge.ts` 适配）

- `planSelection` / `planWithinBudget`：多路召回、亚线性融合、风险密度排序与预算裁剪的完整移植，保留 `channels` / `weights` / `fusion` / `ranking` / `pruning` 全部输入。
- `getChangedFiles`：基于 `gix`（gitoxide）的零子进程 diff——worktree（含 untracked）、`--staged`、`<base>...<head>`（merge-base 语义，含 rename 跟踪）。
- `updateGraphCache` / `parseModule`：`oxc` AST 解析 + `rayon` 并行 stat/解析，解析结果以 `bincode` 持久化到 `.fast-test-prune/graph.bin`。

### 边界设计

- **规则匹配留在 JS 侧**：`AssociationRule.match` 可以是 RegExp 或函数，无法跨越 NAPI 边界；TS 侧按「首个命中规则」预匹配为 `RuleDecision`（global / ignore / recall + 已解析的目标测试集），Rust 只消费决策结果。
- **解析缓存按 specifier 存储**：模块解析（alias、tsconfig paths）保持单一份实现在 TS Adapter，Rust 缓存只存原始 specifier 边与导出符号，按 `mtime+size` 增量失效。
- **平台分发**：5 个平台包（`npm/darwin-arm64`、`darwin-x64`、`linux-x64-gnu`、`linux-arm64-gnu`、`win32-x64-msvc`）经 `optionalDependencies` 声明；构建产物 `.node` 也可直接落在包根供本地开发加载。主包不携带原生二进制，因此纯 JS 安装始终可用（TS 兜底）。
