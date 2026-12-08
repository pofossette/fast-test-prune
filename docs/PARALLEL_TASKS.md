# 并行任务分解与多 Subagent 协同清单（v0.2+）

本文档将 [ROADMAP.md](ROADMAP.md) 中的 v0.2+ 演进项与当前 CI/宿主收尾项拆解为**可并行推进的独立工作流（Tracks）**，明确每个 Track 的**文件所有权（File Ownership）**、**依赖关系**、**Subagent 隔离策略**与**验收门禁**，避免多路并发改动同一热点文件产生冲突。

---

## 1. 并行编排总览

```text
Wave 1（可立即并行，Worktree 隔离）
  ├── Track A: CI x86_64-apple-darwin 修复       [.github/workflows/*]          (无冲突，优先合入)
  ├── Track B: AI Agent 工作流 (--json + SKILL)  [cli + explain + templates]    (worktree)
  ├── Track C: 跨 Runner 扩圈 (--list / --exec)  [cli + core/runner + diff]     (worktree)
  ├── Track D: 零配置接入与账本 (init / report)  [cli + commands/{init,report}] (worktree)
  └── Track G: TrapMap 宿主阶段三验证与提交      [../TrapMap-for-vibing]        (独立仓库)

Wave 2（内核与 Rust/TS 双端对拍，合入 Wave 1 后推进）
  ├── Track E: Last-Failure Pinning + @prune-watch   [parser + selection + state + rust] (worktree)
  └── Track F: npm:<pkg> lockfile + ignoreTypeImports + EMA 失败率 [lockfile + parser + state + rust] (worktree)
```

### 冲突边界与合并原则

1. **`src/cli.ts` 共享入口**：Track B、C、D 都会在 `src/cli.ts` 增加 flag 或子命令。各 Subagent 应把核心逻辑放在独立模块（如 `src/commands/init.ts`、`src/commands/report.ts`、`src/core/runner.ts`），`src/cli.ts` 只保留薄解析与路由，由主协调者按 B → C → D 顺序合入并解决简单路由冲突。
2. **`src/core/{parser,selection,state}.ts` 与 Rust 内核**：Track E 与 Track F 均涉及核心算法与 `crates/fast-test-prune-core/`。两路可在独立 `worktree` 并行开发，合入时由协调者统一对齐 `test/native.test.ts`（注意本地只跑 `cargo check`，全平台 `napi build` 交由 GitHub Actions）。
3. **统一验证门禁**（每个 Track 合入前必跑）：
   - `pnpm check`
   - `pnpm typecheck`
   - `pnpm test`
   - `pnpm check:docs`
   - `pnpm check:pack`
   - 涉及 Rust 改动时额外执行：`/opt/homebrew/opt/rustup/bin/cargo check --workspace --all-targets --no-default-features`

---

## 2. 各 Track 任务详情

### Track A：修复 CI `x86_64-apple-darwin` 调度超时（P0）

- **目标**：解决 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml` 中 `x86_64-apple-darwin` 因并发请求 2 台 `macos-latest` runner 导致 15 分钟排队超时的问题。
- **根因**：`aarch64-apple-darwin` 与 `x86_64-apple-darwin` 两条矩阵同时占用 `macos-latest`（arm64 runner 配额受限）。同一 `macos-latest` 实例已支持通过 `rustup target add` 交叉编译两个 macOS target。
- **文件所有权**：
  - `.github/workflows/ci.yml`
  - `.github/workflows/release.yml`
- **实施要点**：
  - 将 `aarch64-apple-darwin` 与 `x86_64-apple-darwin` 合并为单个 `macos-latest` 矩阵项（或单 job 串行执行两个 `rustup target add` + `napi build` + `upload-artifact`），使单次工作流仅申请 1 台 macOS runner。
  - 保留 `fail-fast: false` 与其余 3 个平台（Linux x64、Linux arm64、Windows x64）并行度。
- **验收标准**：推送后 `CI` 工作流全部 6/6（或合并后的全部）job 绿灯通过且产出完整 5 平台 `.node` artifact。

---

### Track B：AI Agent 原生工作流（`--json` + `SKILL.md`）

- **目标**：让 AI Agent 改码循环能直接消费机器可读的选测结果，并提供开箱即用的 `SKILL.md` 集成模板。
- **文件所有权**：
  - `src/core/types.ts`（新增 `JsonPlanOutput` 类型定义）
  - `src/core/explain.ts` 或新建 `src/core/json-output.ts`
  - `src/adapter/reporter.ts`（在 Vitest 模式下若开启 `FAST_TEST_PRUNE_JSON=1` 记录 `firstFailure` 与 `timeToFirstFailureMs`）
  - `src/cli.ts`（支持 `--json` 与 `FAST_TEST_PRUNE_JSON=1`）
  - `templates/SKILL.md`（标准 Agent 工作流模板）
  - `package.json`（确认 `templates` 纳入 `files` 字段）
  - `test/cli.test.ts`
- **实施要点**：
  - `--json` 输出稳定 Schema：`version`、`global`、`globalReasons`、`selectionDurationMs`、`estimatedWallMs`、`selected`（含 `file`、`score`、`estimatedMs`、`mandatory`、`reasons`）、`pruned`、`hints`、`firstFailure`、`timeToFirstFailureMs`。
  - CLI `--json` 模式必须保持只读（不写 `.fast-test-prune/`），且在 `global: true` 时仍输出合法 JSON（exit code 0）。
  - `templates/SKILL.md` 简明指导 Agent：改码后先跑 `VITEST_BUDGET=15s` 或 `npx fast-test-prune --json` → 优先修首个失败用例 → 最终交由 `pre-push` / CI 全量校验。
- **验收标准**：`test/cli.test.ts` 覆盖 `--json` 与 `FAST_TEST_PRUNE_JSON=1` 边界；`pnpm check:pack` 确认 `templates/SKILL.md` 被打入发布包。

---

### Track C：跨 Runner 扩圈（Playwright / E2E + `--list` / `--exec`）

- **目标**：打破仅限 Vitest 的边界，支持 Jest、`node --test`、Playwright 等外部 runner，并强化 `.spec.ts` / E2E 场景的召回能力。
- **文件所有权**：
  - `src/core/runner.ts`（新建：列表格式化与外部命令执行器）
  - `src/core/diff.ts`（确认 `isTestFile` 对 `.spec.ts` / `.e2e.ts` 等命名覆盖）
  - `src/core/parser.ts` / `src/core/selection.ts`（检查 `path-literal` 对路由/页面/API 路径字面量的 1 跳弱边召回）
  - `src/cli.ts`（`--list [--format json|lines|space]`、`--exec "<cmd>"`）
  - `test/runner.test.ts`（新建）
- **实施要点**：
  - `--list`：只输出按风险密度排好序的选中文件列表，支持 `lines`（默认）、`space`、`json` 三种格式；当 `global: true` 时提供明确标识或全量测试文件列表（不静默空输出）。
  - `--exec "<cmd>"`：将筛选出的文件列表追加到 `<cmd>` 参数后执行并透传子进程 exit code；`global: true` 时直接执行原始 `<cmd>` 跑全量兜底；选中 0 个文件时跳过执行并正常退出 0。
  - 为 Playwright `.spec.ts` 补充路径字面量弱边与 co-change 召回测试用例。
- **验收标准**：`test/runner.test.ts` 覆盖 `--list` 三种格式、`--exec` 透传/全量兜底/零命中跳过，以及 `.spec.ts` 召回用例。

---

### Track D：零配置接入与可观测闭环（`init` & `report`）

- **目标**：将新仓库接入成本降到一条命令，并提供本地省时与漏检统计账本。
- **文件所有权**：
  - `src/commands/init.ts`（新建）
  - `src/commands/report.ts`（新建）
  - `src/cli.ts`（子命令路由 `init` / `report`）
  - `test/init.test.ts`（新建）
  - `test/report.test.ts`（新建）
- **实施要点**：
  - `npx fast-test-prune init`：
    - 探测包管理器（`pnpm-lock.yaml` / `package-lock.json` / `yarn.lock` / `bun.lockb`）；
    - 探测 `vitest.config.{ts,mts,js,mjs}` 并安全提示或注入 `fastTestPrune()`；
    - 探测 Git Hook 工具（`.husky/pre-push`、`.lefthook.yml`、`.git/hooks/pre-push`）并幂等追加 `VITEST_BUDGET=15s ... || ...`；
    - 向 `.gitignore` 追加 `.fast-test-prune/`；
    - 支持 `--dry-run` 预览变更、不落盘。
  - `fast-test-prune report`：
    - 读取 `.fast-test-prune/stats.jsonl`（缺失时友好提示）；
    - 统计总运行次数、累计节省估算墙钟时长、Shadow Recall 平均/P50、以及高频漏检文件 Top-N（提示可补充 `rules` 或 `@prune-watch`）。
- **验收标准**：基于临时目录 fixtures 的 `test/init.test.ts` 与 `test/report.test.ts` 全绿，幂等性（重复执行 `init` 不重复写入）验证通过。

---

### Track E：体验与去中心化召回增强（Last-Failure Pinning + `// @prune-watch`）

- **目标**：保证连续修 Bug 循环不断链，并用测试文件内自声明注解取代中心化规则表的手工维护。
- **文件所有权**：
  - `src/core/state.ts`（持久化 `pinned` 失败测试集合）
  - `src/adapter/reporter.ts`（测试结束时写入本次 `failed` 文件、摘除本次 `passed` 文件的 Pin）
  - `src/core/parser.ts`（文件头扫描 `// @prune-watch <glob...>`）
  - `src/core/graph.ts` / `src/core/selection.ts`（将 Pin 置为 `mandatory`；将 `@prune-watch` glob 匹配 `changedFiles` 并召回）
  - `crates/fast-test-prune-core/src/{parser,selection,types,cache}.rs`（同步 Rust 侧 `@prune-watch` 与 Pin 输入支持）
  - `test/state.test.ts`、`test/parser.test.ts`、`test/selection.test.ts`、`test/native.test.ts`
- **实施要点**：
  - **Last-Failure Pinning**：状态存储在 `.fast-test-prune/pinned.json`（或 `durations.json` 兼容扩展）；被 Pin 的测试文件在下次选测时进入 `mandatory` 且在排序中优先执行；通过后自动移除，若文件已删除则自动清理。
  - **`// @prune-watch`**：支持文件顶部多行或逗号/空格分隔的 glob（如 `// @prune-watch docs/** AGENTS.md`），在单遍扫描时缓存到 `graph.json` / `graph.bin`，不依赖额外磁盘 I/O。
- **验收标准**：TS 与 Rust 在 `test/native.test.ts` 对拍一致；`cargo check` 无警告/错误；全套单测通过。

---

### Track F：内核精细化（`npm:<pkg>` lockfile diff + `ignoreTypeImports` + EMA 失败率）

- **目标**：进一步降低纯依赖升级、纯类型重构与已知 Flaky 测试带来的预算浪费。
- **文件所有权**：
  - `src/core/lockfile.ts`（新建：解析 `pnpm-lock.yaml` / `package-lock.json` 变更的第三方包名）
  - `src/core/parser.ts`（记录边是否为 `typeOnly`，支持 `ignoreTypeImports`）
  - `src/core/state.ts`（`durations.json` 新增 `failureRate` EMA 记录）
  - `src/core/selection.ts`（`npm:<pkg>` 虚拟节点召回、`ignoreTypeImports` 过滤、`failureRate` 参与排序先验）
  - `crates/fast-test-prune-core/src/*`（同步 `ignoreTypeImports` 与排序/虚拟节点语义）
  - `test/lockfile.test.ts`（新建）、`test/parser.test.ts`、`test/selection.test.ts`、`test/native.test.ts`
- **实施要点**：
  - **精确 lockfile diff**：当仅 lockfile 变更且能精确解析出变动包名集合时，沿 `npm:<pkg>` 边精确召回实际 `import` 该包的测试；若 lockfile 格式无法解析或根配置同时变更，仍严格 fail-open 退回 `global: true`。
  - **`ignoreTypeImports`**：默认 `false`（安全优先），开启后忽略 `import type` / `export type` 边。
  - **EMA 失败率先验**：在 `durations.json` 兼容字段记录近期失败率，提升真实回归测试优先级并抑制长期高 Flaky 测试挤占配额。
- **验收标准**：`test/lockfile.test.ts` 与 `test/native.test.ts` 全绿，fail-open 兜底边界完整测试。

---

### Track G：TrapMap 宿主阶段三验证与提交（独立仓库）

- **目标**：完成 `/Users/pofossette/workspace/TrapMap-for-vibing` 中插件化替换的本地验证、观测记录与暂存提交。
- **文件所有权**：仅限 `/Users/pofossette/workspace/TrapMap-for-vibing` 仓库内改动。
- **实施要点**：
  - 验证 `pnpm test:impacted:explain` 与 `VITEST_BUDGET=15s` 选测耗时 `< 30ms`；
  - 验证 `VITEST_BUDGET_SHADOW=1` 与 `importDurations` 运行时补边写入 `.vitest-budget/`（或 `.fast-test-prune/`）；
  - 按 TrapMap `AGENTS.md` 规范跑最小验证（`pnpm check:docs`、`pnpm typecheck` 等）并整理工作区提交。
- **验收标准**：TrapMap 阶段三准出达成，实验基线数据留存到 `docs/todos/vitest-budget-plugin-trial.md`。

---

## 3. 建议启动指令（Subagent 分派顺序）

1. **立即启动 Wave 1**：
   - 主线/Subagent-A 直接修改 `.github/workflows/{ci,release}.yml` 并推送验证 CI 绿灯；
   - 并行派发 3 个带 `worktree` 隔离的 Subagent 分别执行 **Track B**、**Track C**、**Track D**；
   - 可选并行派发 1 个 Subagent 在 `/Users/pofossette/workspace/TrapMap-for-vibing` 执行 **Track G**。
2. **合入 Wave 1 后启动 Wave 2**：
   - 在 `worktree` 隔离下并行派发 **Track E** 与 **Track F**，完成后由协调者统一合入 `src/core/` 与 `crates/fast-test-prune-core/` 并运行全套门禁。
