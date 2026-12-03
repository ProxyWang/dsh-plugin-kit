# 代码功能 → IDE：设计方案

> 目标读者：本仓库维护者。范围：把「代码」面板现有的**文件 / 搜索 / Git / LSP 只读导航**升级成可以**改代码**的 IDE，语言上首先覆盖 **Go 与 Rust**。
> 参考实现：本机 `/Users/proxy/orca/vscode`（VS Code OSS 1.148，commit `9917ee5`）。它是**稀疏工作树**，磁盘上只有 `editor/browser/widget/codeEditor`、`editor/contrib/find`、`workbench/browser/parts/editor`、`workbench/contrib/markers`、`workbench/contrib/search`、`base/common/{diff,observableInternal,worker}`；其余文件用 `git show HEAD:<path>` 读取。本文所有 VS Code 引用都逐条验证过在该 commit 真实存在（行号同理），未验证的做法不写。

## 0. 结论

现有 64 条 Host 路由已经覆盖 IDE 的**外围**（文件系统、搜索、Git 全流程、任务、watch、DB、HTTP/gRPC）。真正缺的是中心那一块，而且它不是「功能少」，是**一条数据通路缺失**：

> **编辑器的未保存草稿从来没有进过语言服务器。**
> `lib/host/lsp.js:519 ensureDocument()` 只从磁盘读文件再 `didOpen`/`didChange`；`src/client/code.js:2270` 的编辑态是一个 `textarea`，其内容既不落到 Host，也不落到 server 的 doc 版本里。

后果是连锁的：所有依赖光标位置的交互（补全、悬停签名、改名、代码操作、inlay hints、格式化）在**有未保存改动时返回的位置就是错的**，而 Go 与 Rust 恰恰是这两类交互收益最高的语言（`use`/import 自动补全、跨文件 rename、`cargo` 的 assist）。所以本方案的次序是：

| 层 | 内容 | 为什么先做 |
|---|---|---|
| L1 草稿通路 | draft 随 `lsp.*` 请求下发；位置/编辑换算一致化 | 解锁一切语义交互的正确性，改动面最小 |
| L2 编辑事务 | completion / rename / codeAction / inlayHint 四条能力 + 预览后落盘 | IDE 与「代码浏览器」的分水岭 |
| L3 语言栈 | Go 已有；Rust 接入 descriptor + 发现 + 引导 + 诊断/格式化 | 需求硬指标 |
| L4 运行面 | 运行/测试配置（Go: `go test`，Rust: `cargo test`）+ 结果定位 | 编辑之后的闭环 |
| L5 外壳 | 分屏 / 浮窗 / 全屏复用宿主，命令表抽注册中心 | 体验整合，不动内核 |

**不做**：自研终端（本仓库刚删掉 4134 行 `src/client/vt/*`，见 CHANGELOG「The workspace stopped shipping a terminal」）、完整调试器（DAP）、VS Code 扩展兼容层。

---

## 1. 现状基线（对照 VS Code）

| IDE 能力 | dsh-plugin-kit 现状 | 位置 | 判定 |
|---|---|---|---|
| 文件树 / 快速打开 / 全文搜索 | 有：ripgrep、正则/整词、按文件分组、±3 行上下文、替换 | `lib/host/search.js`、`src/client/searchpanel.js` | 可用，缺「结果树状态机」沉淀（对照 `workbench/contrib/search/browser/searchView.ts` 2785 行） |
| 编辑器渲染 | 固定行高 22px 虚拟滚动 + 正则 tokenizer + 行内高亮 | `src/client/codeview.js computeVisible`、`constants.js:15 ROW` | 读侧够用；写侧是 `textarea` |
| 编辑 | textarea + 行号槽 + Tab 缩进 + 查找替换 | `src/client/editmode.js`、`code.js:2270` | **L1 缺口** |
| 保存 | 原子写 + `baseMtime` 冲突拒绝 | `lib/host/fence.js writeFencedText` | 已达到 VS Code「不覆盖外部修改」语义 |
| 保存时格式化 | `fs.formatDraft` = 写盘 + `textDocument/formatting` + `applyTextEdits` | `routes.js:335,354` | 可用，但只认「磁盘版」，草稿不可格式化 |
| 定义/引用/实现/类型定义/悬停/文档符号/工作区符号 | 有 | `lsp.js:629-661` | 只读导航 |
| 诊断（Problems） | 有：单文件 + 工作区，浮层面板 | `overlays.js:762 ProblemsPanel` | 可用（对照 `markers/browser/markersModel.ts` 263 行的做法） |
| 补全 / 改名 / 代码操作 / inlay hints / codeLens / 签名帮助 / 折叠 | **无**（`initialize` 的 capability 声明里就没有） | `lsp.js:346-370` | **L2 缺口** |
| Git 全流程 | 有：stage/commit/amend/push/stash/hunk 回退/blame/history/cherry-pick/冲突解决/worktree | `lib/host/git.js` 668 行、`routes.js` 24 条 git.* | 已超过多数轻量 IDE |
| 运行任务 | 有，但脚本源只读 `package.json` | `lib/host/tasks.js readScripts` | **L4 缺口**（Go/Rust 无 npm script） |
| 终端 | 无（用 DSH 原生终端，`lefttools.js:14` 注释写明） | — | 保持现状 |
| 布局 | 单面板内自绘 rail + tab strip + splitter | `code.js:2098`、`tabs.js` | 可复用宿主 dockkit（L5） |
| 跨插件 API | `ctx.pluginKit.openFile/openDiff` | `docs/plugin-kit-service.md` | 已有，可扩展为编辑事务入口 |

语言覆盖：`LANGUAGE_SERVERS`（`lsp.js:157`）= Go(gopls)、TS/JS(typescript-language-server)、Python(pyright/pylsp)。**没有 Rust**。空闲回收已是 30 分钟且可配（`lib/host/constants.js:21 LSP_IDLE_MS`、`lsp.js:42 idleMs()`），`docs/references-performance.md` R2 里写的「5 分钟」已过时。

---

## 2. 三个地基问题

### G1 · 草稿不进 LSP

- 证据：`ensureDocument()` 的条件是 `known.mtimeMs === target.stat.mtimeMs && !known.stale`，内容永远来自 `readFencedText()`；`docs` map 里的 `version` 只在磁盘变化时自增。
- 设计原则：**不引入「会话级 buffer 状态机」**。Host 现在是无请求间状态的 64 条 POST 路由，LSP 的 doc 版本是唯一跨请求状态。最省事、也最难写错的方案是：**每次请求把当前草稿带上**。
- 契约（加到所有 `lsp.*` 与 `fs.formatDraft` 的 body，全部可选）：

```jsonc
{ "cwd": "...", "path": "...", "line": 12, "col": 5,
  "draft": "整个文件的未保存文本", "draftVersion": 7 }
```

- `ensureDocument(path, { draft, draftVersion })` 的分支：
  1. 有 `draft`：若 server 已开过该 uri 且 `docs[uri].draftVersion === draftVersion` → 什么都不发（省一次全量 didChange）；否则 `didChange{contentChanges:[{text: draft}]}`（**整文档替换**：LSP 允许 contentChange 不带 range 表示全量替换，即使 server 声明 INCREMENTAL，gopls 与 rust-analyzer 都吃这一套），`version+1`，记录 `draftVersion`。
  2. 无 `draft`：走现有 mtime 路径（读侧行为不变，零回归）。
  3. 草稿与磁盘的 `mtimeMs` 不同 → 以草稿为准（IDE 语义：编辑器是真相）。
- 位置换算必须写清：`col` 一律 UTF-16 code unit（`lsp.js:555/647` 现在的 ±1 恰好成立，因为 JS 字符串就是 UTF-16、textarea `selectionStart` 也是 UTF-16），但**禁止**任何 `Array.from(line)[col]` 之类的码点写法混入；补一条 CJK + emoji 的回归用例（`test-client.mjs`）。
- 收益：补全/改名/代码操作的位置在无保存状态下即正确；顺带把「草稿格式化」变成真需求（现在只能格式化已存盘文件）。
- VS Code 的等价机制可作印证：内容变化推给扩展侧时**连脏标记一起推** —— `workbench/api/browser/mainThreadDocuments.ts:114` `this._proxy.$acceptModelChanged(uri, evt, this._textFileService.isDirty(uri))`（扩展侧镜像 `workbench/api/common/extHostDocuments.ts:180`）。我们的 HTTP 路由没有推送通道，所以把「脏」表达成请求参数：`draft` + `draftVersion`。
- 不做的事：不在 Host 常驻一份可写 buffer（会与 `fs.write` 的 `baseMtime` 语义打架，也会让「谁改了文件」变模糊）。

### G2 · LSP 只有「读」，没有「编辑事务」

`initialize` 声明的 client capabilities（`lsp.js:346`）只有 definition/typeDefinition/implementation/references/formatting/documentSymbol/hover/publishDiagnostics/synchronization。要加：

| 能力 | 请求 | 需要新增的客户端 capability | 返回后的动作 |
|---|---|---|---|
| 补全 | `textDocument/completion`（+`completionItem/resolve`） | `completion:{completionItem:{snippetSupport:true,resolveSupport:{properties:["detail","documentation"]}}}` | 插入 textEdit/snippet + `additionalTextEdits`（import 自动补齐在这里） |
| 改名 | `textDocument/rename`、`prepareRename` | `rename:{prepareSupport:true}` | **WorkspaceEdit 预览**，确认后落盘 |
| 代码操作 | `textDocument/codeAction` | `codeAction:{codeActionLiteralSupport:{...},isPreferredSupport:true,dataSupport:true}` | 同上，或 `workspace/executeCommand` |
| inlay hints | `textDocument/inlayHint` | `inlayHint:{resolveSupport:{properties:["textEdits","tooltip"]}}` | 渲染层附加，不改文本 |
| 签名帮助 | `textDocument/signatureHelp` | — | 浮层 |
| 折叠 | `textDocument/foldingRange` | — | 行号槽折叠 |
| codeLens | `textDocument/codeLens` | — | 测试「运行/调试」入口 |
| 语义高亮 | `textDocument/semanticTokens/full` | `semanticTokens:{requests:{full:{}},tokenTypes:[...],tokenModifiers:[...],formats:["relative"]}` | 替换正则 tokenizer（保留降级） |
| 服务端注册 | `client/registerCapability` | —（server→client） | **必须实现**：现在 `lsp.js:473` 对所有 server→client 请求兜底应答 `null`（`workspace/configuration` 应答 `[]`），server 会把这当作注册失败 → RA 的文件监听/语义 token 等静默缺失 |

设计约束（照本仓库红线来）：

1. **服务器永不直接改盘**。`lsp.edit` 只返回结构化编辑；落盘走 `fs.write` + `baseMtime`，一次 WorkspaceEdit 内所有文件用同一批 `baseMtime` 校验，任一冲突则整批不写并回报（对齐 `fence.js` 现有语义与 VS Code 的 `conflictCheck`）。已有 `applyTextEdits(text, edits)`（`lsp.js` 尾部，`routes.js:354` 在用）就是这套的原语。
2. 路由命名 `动词.名词`，进 `lib/host/routes.js`，每条都在 `test-host.mjs` 加断言（AGENTS.md 红线 3）。
3. 失败走 `sendOk`/`sendError`；业务性「服务器没这个能力」仍以 `value.error`/`value.note` 返回（与现有 `lsp.request` 一致，见 `docs/host-contracts.md` §2）。

新增路由表：

| 路由 | body | value |
|---|---|---|
| `lsp.completion` | `cwd,path,line,col[,draft,draftVersion,triggerKind]` | `{items:[{label,kind,detail,documentation,textEdit,additionalTextEdits,command}], isIncomplete}` |
| `lsp.edit` | `cwd,path,line,col,kind:"rename"\|"codeAction"\|"organizeImports",[,newName,actionIndex][,draft,draftVersion]` | `{edits:[{path,textEdits:[{range,newText}]}], note?}` —— **不落盘** |
| `lsp.inlayHints` | `cwd,path,startLine,endLine[,draft,draftVersion]` | `{hints:[{line,col,label,kind,padding}]}` |
| `lsp.codeActions` | `cwd,path,startLine,endLine[,contextOnly]` | `{actions:[{title,kind,isPreferred}]}` |
| `lsp.signatureHelp` | `cwd,path,line,col[,draft,draftVersion]` | `{signatures:[{label,parameters[]}],activeParameter}` |
| `lsp.command` | `cwd,command,args[,path]` | `{edits?,note?}`（gopls 的 `gopls.*` 与 RA 的 `rust-analyzer.*` 自定义命令） |
| `lsp.capabilities` | `cwd[,path]` | `{server,label,capabilities:{...},state}` —— UI 按能力显隐按钮 |
| `fs.applyEdits` | `cwd,files:[{path,textEdits,baseMtime?}]` | `{applied:[{path,size,mtimeMs,edits}],conflict?,skipped?}` |

UI 侧配套（都在 `src/client/`，`pnpm build` 重新生成 `client.js`）：补全浮层（锚点 = mirror 测得的 caret 坐标，见 P1）、改名行内输入 + 结果预览（复用 `draftdiff.js`/`changetree.js` 的行渲染）、inlay hints 叠加（`codeview.js buildTokenCells` 之后插一层 ghost span）、⌥↵ quick fix 菜单。

### G3 · Rust 接入，以及 Go/Rust 的 provisioning 语义不同

`LANGUAGE_SERVERS` 是一张纯表，加 Rust 是加一个 descriptor，但**两件事必须区别对待**：

| | Go / gopls | Rust / rust-analyzer |
|---|---|---|
| 服务器二进制来源 | 可用用户 Go 工具链自举：`go install golang.org/x/tools/gopls@latest`，已实现（`lib/host/provision.js`，pin `GOPLS_VERSION=v0.22.0`，缓存到 `$DSH_HOME/cache/dsh-plugin-kit/gopls/<version>/`） | **不能用 cargo 装 cargo**。RA 是预编译二进制：`rustup component add rust-analyzer` / `brew install rust-analyzer` / GitHub releases 下载 `rust-analyzer-<target-triple>.gz` 解压 |
| 没有工具链时 | gopls 装不上 → 提示装 Go | RA 装了也没用：它要 `cargo metadata` + `cargo check`（flycheck）+ `rust-src` 标准库源码 → 必须先有 Rust 工具链 |
| 首次索引 | 包图加载，冷查 references 实测 6–22 s（`docs/references-performance.md`） | 大 workspace 更慢（build scripts + proc-macro），必须显示 `$/progress`（`lsp.js:481` 已在采集，`progressLine()` 已能出文案，UI 要露出来） |
| 配置下发 | `initializationOptions` + `directoryFilters`（大仓裁剪） | `initializationOptions`：`cargo.buildScripts.enable`、`procMacro.enable`、`check.command:"clippy"`、`imports.granularity`；`RUSTUP_TOOLCHAIN` 环境变量可钉版本 |
| 客户端 `configuration:false` | 无碍（gopls 读 initializationOptions 即可） | **要处理**：RA 会发 `workspace/configuration`，现在被 `lsp.js:473` 兜底应答 `[]` → RA 只用默认设置（proc-macro/buildScripts 全默认）。第一版把设置塞进 `initializationOptions`，并实现 `workspace/configuration` 回读同一份设置 |
| 服务端能力注册 | 主要静态 | 大量 `client/registerCapability`，现在被兜底应答 `null`（同上）→ 需实现注册表，把 server 注册的能力映射到我们的开关（watch / semanticTokens / inlayHint） |
| 格式化 | gofmt（内建） | rustfmt（`rustup component add rustfmt`），失败要像 Go 一样「格式化失败绝不丢保存」 |
| 测试运行 | `go test ./...`，gopls codeLens 给 run/test lens | `cargo test`（可选 `cargo nextest`），RA codeLens + `rust-analyzer/runTest` 扩展 |

因此 Rust 的支持曲线是「**检测 → 引导 → 降级**」，而不是 gopls 那种「静默自举」：

1. descriptor：`exts: {".rs"}`，`rootMarkers: ["Cargo.toml","Cargo.lock"]`，`languageId: "rust"`；
2. 发现：`binaryCandidates("rust-analyzer", { root, extras: rustAnalyzerExtras() })`，extras 依次是 `$CARGO_HOME/bin`、`~/.cargo/bin`（rustup shim）、`~/.rustup/toolchains/<default>/bin`（读 `~/.rustup/settings.toml` 的 `default`，无配置则取 mtime 最新）、`/opt/homebrew/bin`、`/usr/local/bin`；
3. 探测 cargo：`findBinary("cargo")`。缺 cargo → `lsp.status` 返回 `{state:"missing", message:"需要 Rust 工具链", install:["rustup toolchain install stable","rustup component add rust-analyzer rust-src rustfmt"]}`；有 cargo 缺 RA → 给 `rustup component add rust-analyzer`，并可（在 config `autoProvision` 允许时）走「下载预编译 → gunzip → chmod → 放入 `$DSH_HOME/cache/dsh-plugin-kit/rust-analyzer/<version>/`」，与 gopls 缓存目录对称；
4. 本机现状（验证过）：`gopls=/Users/proxy/gopath/bin/gopls`、`go=/opt/homebrew/bin/go`，`cargo/rustc/rustup/rust-analyzer` 均**不存在** → Rust 侧在本机只能先做「发现 + 引导」，端到端验证需要一个 Rust 工程。

> 关于围栏边界（AGENTS.md 红线 4）：`fence.js` 保护的是**用户工作区文件**。provisioning 写的是插件自己的缓存目录 `$DSH_HOME/cache/...`，沿用 `provision.js` 现有的显式路径 + `mkdirSync`，不要把它塞进围栏语义里，也不要用 `writeFencedText` 写它。

---

## 3. 分阶段落地

### P0 · 草稿通路 + Rust 发现（1 周量级，低风险）— ✅ 已完成

- `lsp.js`：`ensureDocument(path, draft)`、`initialize` capabilities 扩充、把 `lsp.js:473` 的兜底应答（server→client 请求一律回 `null`，仅 `workspace/configuration` 回 `[]`）换成真实实现——capability 注册表 + `rust-analyzer` 设置回读；descriptor 加 Rust、`RUSTUP_TOOLCHAIN` 透传。顺手把 `clientInfo.version`（现在写死 `"1.0.0"`，`lsp.js:345`）改成真实版本号，server 侧日志与兼容判断都靠它。
- `routes.js`：`lsp.request`/`lsp.diagnostics`/`lsp.status`/`fs.formatDraft` 接受 `draft/draftVersion`；新增 `lsp.capabilities`；`lsp.warmup` 对 Rust 返回 missing+install 引导。
- `src/client/code.js`：编辑态 debounce（400ms）后把 draft 随下一次语义请求带出；`editmode.js` 增加 `offsetToPosition/positionToOffset`（行首偏移缓存，复用 `applyTextEdits` 的算法思路）。
- `provision.js`：`rustAnalyzerProvisionState()`，与 gopls 同构的状态机（`idle|downloading|ready|error`）。
- 测试：`test-host.mjs` 加「带 draft 的 definition 位置正确（在内存 buffer 里插一行后再查）」、「Rust descriptor 命中 .rs」、「cargo 缺失 → state=missing + install 列表」；`test-client.mjs` 加 offset/position 的 CJK/emoji 用例。
- 门禁：`node scripts/build-client.mjs && node test-client.mjs && node test-host.mjs`；改了 `routes.js`/`constants.js` 再跑 `node scripts/check-contract.mjs`。
- 验收：Go 文件里改一行不保存 → ⌘点击仍能跳对；打开 `.rs` 时状态条说清「缺 rust-analyzer / 缺 cargo，怎么装」。

交付实况（与上面的计划对照）：`ensureDocument(path, {text, version})` + 内容指纹、`client/registerCapability` 与 `workspace/configuration` 的真实应答、Rust descriptor 与 `rustToolchain()` 探测层（**没有** `rustAnalyzerProvisionState()` 这套状态机——本机验证表明"下载 RA"在缺 cargo 时无意义，改为纯探测）、`lsp.capabilities` 路由与 `featureFlags()` 摊平、客户端 `lineStarts/offsetToPosition/positionToOffset` 与 F12-in-edit-mode。改动清单与回归见 `CHANGELOG.md` 的 Unreleased 段。

### P1 · 编辑事务（2 周量级，中风险）— ✅ 已完成


- 路由：`lsp.completion`、`lsp.edit`、`lsp.codeActions`、`lsp.inlayHints`、`fs.applyEdits`。
- 客户端：补全浮层（textarea + hidden mirror 测 caret 坐标；键盘 ↑↓/Enter/Esc/⌃Space，与 `dismiss.js` 统一浮层机制一致）、rename 预览（复用 `changes.js` 的多文件列表 + `diff.js` 行渲染）、quick fix（`⌥↵`）、inlay hints 叠加、保存时格式化改走「草稿 → formatting → 写盘」一步（消灭「先落盘再格式化」）。
- 取消与超时：所有新请求带 `$/cancelRequest`（现在没有），补全 debounce 300ms + 客户端 LRU（同 doc+前缀）。保存参与者照 VS Code 的预算：`workbench/api/common/extHostDocumentSaveParticipant.ts:31` `{ timeout: 1500, errors: 3 }` —— 超时或连续 3 次失败的参与者（格式化 / organize imports）自动停用且**不阻断保存**，与本仓库「格式化失败绝不丢保存」的既有约定一致。
- 测试：Host 侧用假 server（现有测试里已有 LSP mock 的路子）断言 snippet/`additionalTextEdits`/WorkspaceEdit 的解析与「冲突整批不写」；client 侧纯函数测 snippet 展开、`editsByFile` 合并、inlay hint 行内偏移。
- 验收：Go 里 rename 一个跨 5 个文件的符号 → 预览 → 一次保存；Rust 里补全一个未 import 的类型 → import 自动出现。


交付实况：路由 `lsp.completion` / `lsp.codeActions` / `lsp.edit` / `lsp.inlayHints` / `lsp.signatures` / `lsp.resolveItem` / `fs.applyEdits` 全部落地并验证；`$/cancelRequest` 走「同 method+uri 一组，新请求作废旧请求」；协议翻译集中在 [lib/host/lspedit.js](../lib/host/lspedit.js)（纯函数，33 条用例钉住 itemDefaults / InsertReplaceEdit / additionalTextEdits / codeAction 三态 / WorkspaceEdit 双形状）；客户端纯层是 [src/client/snippet.js](../src/client/snippet.js)（snippet 语法）+ [src/client/edits.js](../src/client/edits.js)（缓冲编辑，与 Host 的 `applyFlatEdits` 逐例对等）+ [src/client/complete.js](../src/client/complete.js)（浮层几何）+ [src/client/refactor.js](../src/client/refactor.js)（预览拆分与本地施加）。

计划里没做、也不该偷偷做的两件事：

- **`fs.writeBatch` 换成了 `fs.applyEdits`**：客户端不必把整份文件内容传回去再写，服务器/Agent 并发写由 Host 端统一以 mtime 拦截，路径只有一条。
- **写完必须回头喂服务器**：`notifyPathsChanged()` 在 `fs.write` / `fs.formatDraft` / `fs.applyEdits` / `fs.rename` / `fs.delete` 之后对**已打开的文档补发 `didChange` / `didClose`**。原因不是理论：gopls 实测在改名落盘后仍按旧 overlay 回答，`didChangeWatchedFiles` 对"编辑器持有的文档"无效——不补这一步，刚改名的符号会查不到定义。

`workspace/applyEdit` 明确不应付编辑（`{applied:false}`），所以服务器永远不会绕过预览写盘。

### P2 · 运行面（1 周量级）— ✅ 已完成

- `tasks.js readScripts` 换成「按工程语言生成运行配置」：`package.json` scripts（现状）、`go.mod` → `go build ./...` / `go test ./...` / `go vet ./...`、`Cargo.toml` → `cargo check` / `cargo build` / `cargo test`；每条输出可解析（`go test` 的 `--- FAIL:`、`cargo test` 的 `test result:` + `panicked at src/…rs:12:5`）→ 失败行可点击直达文件行。
- codeLens 接入（gopls run/test lens、RA test lens）→ 编辑器行上方「▶ run test」。
- 输出面板：复用 `api.streamPoll`/长轮询，不新建 WS。
- 测试：失败输出解析的纯函数用例（两种格式各 3 例）；`task.start` 对无脚本仓库仍能列出 Go/Rust 配置。


交付实况：新增 [lib/host/taskdefs.js](../lib/host/taskdefs.js)（按 `go.mod` / `go.work` / `Cargo.toml` 生成运行配置 + argv 组装 + 目录/过滤器守卫），`tasks.js` 的 `resolveJob()` 让 **id 白名单**同时覆盖 npm 脚本与派生配置（工具用 Host 解析出的**绝对路径**启动，绕开 GUI 短 PATH），`task.scripts` 回 `{scripts, configs, groups, tools, missing, note}`，输出侧在客户端 `tasks.js` 加了 `enclosingTest` / `summarize` / `taskGroups` / `packageDirOf` 四个纯函数；面板按 test/build/vet/lint/run/format/npm 分组，命令中心新增「运行光标处的测试」（Go 走 `-run` + 包目录，Rust 走 `cargo test -- 名字`）。

一处设计修正：原计划"由 dir 推导 `./pkg` 位置参数"是错的——`go test` 的包范围已经由工作目录决定，再追加 `./pkg` 会变成 `pkg/pkg` 并 setup failed（这条被真跑 `go test` 的用例当场抓到）。

计划里没做的部分：**codeLens**。gopls / rust-analyzer 确实会发 run/test lens，但那需要 `workspace/executeCommand` 回执行 + `applyEdit`（我们故意不声明）才能闭环；`enclosingTest` + 过滤器把同一件事做成了确定性的一条命令，等 P3 一起再评估。

### P3 · 语义与性能（1–2 周，可并行）

- `textDocument/semanticTokens/full` 解码 + legend 映射，Go/Rust 优先，正则 tokenizer 保留为降级；
- `docs/references-performance.md` R1–R6 的余项：`directoryFilters`（Go 大仓裁剪，正好治 R3）、引用结果缓存与单飞（R4）、片段按文件去重并行读（R6，实测 86→49 ms）、跨根复用（gopls `-remote` daemon）。空闲回收别再当问题：`LSP_IDLE_MS` 现为 30 分钟且已可配（`constants.js:21`、`lsp.js:42`）。
- 长行/大文件护栏（现在 `WRAP_LINE_CAP` 5000 行）：>10MB 只读 + 提示。

### P3 · 语义与性能（1–2 周，可并行）— ◐ 部分完成

**已完成**：`textDocument/semanticTokens/full` 全链路（声明能力 → 解码 → 按行窗口 → 客户端叠加），
拆成 [lib/host/semtok.js](../lib/host/semtok.js)（协议解码，纯）与
[src/client/semkit.js](../src/client/semkit.js)（类名映射 + 覆盖合并，纯），
`lsp.stats` 里加了 `{legend, docs}` 便于诊断；正则着色保留为第一遍与降级路径。

**没做，且有原因**：

- `build.directoryFilters`（R3）：四种写法 × 重启实测**无可观测差异**——它管加载与监听范围，
  不管请求解析，所以"跳不动了"这种断言根本做不出来。要么用计时基准证明它值得（成本 = 一次
  大仓基准），要么不做；**不保留无法验证的配置项**，结论落在
  [docs/references-performance.md](../docs/references-performance.md) §4。
- `semanticTokens` 的 `delta` 增量协议：gopls 静态给全量、一次解码按版本缓存后，增量的收益
  只在超长文件上出现；等 P3 剩余项（R1 常驻/R4 取消已有）之后按需再评估。

### P4 · 外壳整合（1 周）— ✅ 已完成（一处计划被证伪）

**已完成**：

- **分屏 / 浮窗交给宿主**：`ctx.sidebarRight`（`ISidebarRight`）在契约里暴露
  `openTab/openResource/close/active/focus/toggleExpanded/split/float/dock`，
  面板据此把「在新分栏打开当前文件」做成 `split(panel.id)` + `openTab(kind,{paneId,params})`，
  浮窗做成 `float(tab.id)`；第二个实例靠 `tab.navigation.params` + `revision` 认领自己要显示的文件
  （与宿主 terminal/schedule 页签同一套机制，见 `src/client/navparams.js`）。
- **命令与快捷键同源**：`src/client/keymap.js` 的 `EDITOR_CHORDS`（23 条，带 `surface: view|root|edit`）
  是唯一事实来源——面板 hint 由 `chordLabel(id)` 生成，view 面的按键由 `resolveKey(chordsFor("view"))` 分派。
  `test-structure.mjs` 现在会拒绝任何手写 hint、拒绝表里不存在的 chord、并要求每条 view 弦都有 handler。
- **pluginKit v2**：`openPreview` / `applyWorkspaceEdit` / `capabilities`（minor 升级，旧方法语义不变）；
  预览标签走 `placePreview/commitPreview/releasePreview`。
- **回灌给 Agent**：新增 `code_symbols`（文件大纲 / 工作区符号）与 `code_edit_preview`
  （改名与源码动作的影响面预览，明确不写盘）。**不重复** DSH 自带 `ctx.lsp` 的 definition/references/hover。

**计划被证伪的一条**：原计划写「`toggleFullscreen()` 宿主已暴露」——查证后确认它只在
`SidebarRightService` **实现类**上（`service.ts:618`），不在 `ISidebarRight` 接口里
（接口到 259 行的 `dock` 结束）。按红线「只使用宿主公开服务面」，面板**不**调它；
「IDE 全屏」退化为 `toggleExpanded()` + 只读 `tabInfo.sidebar.fullscreen`。

**没做**：`ctx.sidebarRight.registerViewer`（宿主侧还没有预览管线扩展点）、以及把 root 面的
15 条 handler 也改成 resolveKey 驱动（它们的 hint 已同源，行为仍走原分支，改动风险大于收益）。

- 分屏/浮窗/全屏：`ctx.sidebarRight.split()` / `.float()` / `toggleFullscreen()`（宿主 `packages/client/ui-sidebar-right/src/client/service.ts:247/253/258/618` 已暴露），把「对照 diff」「两个文件并排」交给宿主，不再自绘第二套 layout；
- 命令中心改成 action 注册表（一处定义 → 命令面板 / 右键 / 快捷键三处生效），借鉴 `workbench/browser/parts/editor/editorCommands.ts`（1766 行）的「命令元数据集中 + 面板自动枚举」，把 `code.js` 里散落的 30+ 个 `if (event.key === …)` 收进去；
- `ctx.pluginKit` 扩到编辑事务：`applyWorkspaceEdit(edit)`、`openFile(path,{line,preview:true})`（VS Code 的 preview 标签语义：单斜体 tab，被再次打开即固化）。

---

## 4. 差异化：这是 agent 时代的 IDE，不是 VS Code 复刻

| 点子 | 依托的现有资产 |
|---|---|
| Agent 正在改的文件，编辑器里实时出现 gutter 改动 + 「接受/撤销本次改动」 | `watch.js`（`didChangeWatchedFiles` 已回灌 server，`lsp.js:407`）、`git.revertHunk`、`calldiff.js` |
| 改名/代码操作以 WorkspaceEdit 预览呈现，等价于一次 agent 工具调用的 diff | P1 的 `lsp.edit` + `fs.applyEdits` |
| 把 IDE 的语义能力回灌给模型 | 现在 5 个工具（`api_request`/`db_*`/`git_review`/`skills_manage`）；新增 `code_edit_preview`（返回会碰哪些文件）、`code_symbols`。**注意** DSH 自带 `packages/lsp`（`ctx.lsp` 只有 4 个只读导航操作），别重复注册读导航 |
| 冲突不覆盖 | `fs.write` 的 `baseMtime` + P1 的批量版本 |

---

## 5. 明确不做

1. **自研终端**：已删；需要 shell 时用 DSH 原生终端（`⌃ + \``）。
2. **DAP 调试器**：delve/codelldb 的进程与断点 UI 成本远超收益，P2 只做到「跑测试 + 点失败」。
3. **VS Code 扩展兼容层 / extension host**：不做。
4. **引入 monaco 作为默认编辑器**：先走 textarea+mirror。判据写在这里，P1 末复评：若「多光标 / snippet 浮层 / minimap / 大文件」任一项在自研路线上超过 2 周仍未达可用，则改为引入 monaco，并把 `lsp.*` 路由包成 monaco 的 provider（此时 L1–L3 的全部设计不变，只换渲染与选择内核）。
5. **WebSocket 通道**：localhost 上 POST 往返 <5ms，补全可接受；真出现瓶颈再说。

---

## 6. 风险登记

| 风险 | 处置 |
|---|---|
| RA 依赖 `client/registerCapability`，漏实现 → 功能静默缺失 | `lsp.js:473` 现在对所有 server→client 请求回 `null`，先把它换成真实注册表 + 一条「未处理请求」日志，跑一次 RA 看清单 |
| 全量 `didChange` 在大文件上放大延迟（几 MB × 每次输入） | draft 只在**有语义请求时**带；输入本身不推 LSP；>2MB 的草稿不带上并提示「保存后语义生效」 |
| 一次批量写与 Agent 并发写竞争 | `fs.applyEdits` 用 `baseMtime` 全批预检；预检冲突整批不写，写入阶段竞态则返回已落盘清单 + conflict |
| Go/Rust 各一套坑，测试环境没有 Rust 工具链 | CI 只装 gopls（现状）；Rust 侧先测「发现/引导/降级」，端到端用例用可注入的假 server |
| `col` 编码不一致导致错位 | 单测锁死 UTF-16；任何新代码用 `positionToOffset/offsetToPosition`，不手搓 ±1 |

---

## 7. VS Code 对照：可直接搬的做法与出处

> 出处均为本机 `/Users/proxy/orca/vscode`（1.148，commit `9917ee5`）里真实存在的文件：稀疏工作树未检出的部分用 `git show HEAD:<path>` 读取并逐条核对过。

| # | 要搬的做法 | VS Code 出处 | 落到本仓库 |
|---|---|---|---|
| 1 | **带版本戳的编辑应用**：发编辑时带上 model 的 `versionId`，接收侧用它校验 | `workbench/api/browser/mainThreadEditors.ts:347` `editor.applyEdits(modelVersionId, edits, opts)`；`workbench/api/common/extHostDocumentsAndEditors.ts:97` `data.versionId`；`editor/common/model/textModel.ts:262` `_versionId` | L1 的 `draft/draftVersion` 与 `fs.applyEdits` 的 `baseMtime`（同一思想的两侧） |
| 2 | **跨文件编辑事务 + 一次撤销**：多资源 undo 元素可 `split()`，bulk edit 有 previewHandler 与 `needsConfirmation` | `platform/undoRedo/common/undoRedo.ts:17,42,63`；`workbench/contrib/bulkEdit/browser/bulkEditService.ts:182,223` | P1 的 `lsp.edit` 预览 + `fs.applyEdits`（改名一次撤销、预检冲突整批不写） |
| 3 | **补全落笔 = 一个事务**：textEdit/snippet、`additionalTextEdits`、后续 command 一次应用 | `editor/contrib/suggest/browser/suggestController.ts:1057-1097`；失败静默清空 `suggest/browser/suggestModel.ts:75` | completion 的「插入 + 补 import」合并成一批编辑，禁止两次写盘 |
| 4 | **provider 契约形状**（无论是否引入 monaco，字段名照它定） | `monaco.d.ts:6821` rename、`:6876` codeAction、`:6901` completion、`:6949` inlayHints；`:7406` `CompletionItem`、`:7554` `provideCompletionItems(model, position, context, token)` | 新路由 `lsp.*` 的返回结构 |
| 5 | **脏文档不被程序化写盘覆盖** | `workbench/api/browser/mainThreadDocuments.ts:147-152`（有 dirty editor 时拒绝 `fs.writeFile`）、`:309-324`（带版本的全量/增量更新） | Agent 改盘与用户草稿冲突时的提示与合并入口 |
| 6 | **查找替换三段状态机**：选项态 / 匹配态 / 装饰态分离，选项可被 override | `editor/contrib/find/browser/findState.ts:67`；`findModel.ts:84,200-230`；`matchDecorations.ts:52-125` | `searchpanel.js` + `code.js` 里散落的查找态拆分 |
| 7 | **搜索结果树惰性取内容**：文件匹配带 `maxResults`，内容按需 `findMatches`，可 `clearCache()` | `workbench/contrib/search/browser/searchTreeModel/fileMatch.ts:172,193`；`folderMatch.ts:486`；`searchView.ts:1670` | `references-performance.md` R6：先建树、片段惰性并行读 |
| 8 | **Problems 面板的模型层**：按 resource 分组，过滤作用在 model 上 | `workbench/contrib/markers/browser/markersModel.ts:148,184`；`markersView.ts:93 filterMarkers` | `overlays.js:762 ProblemsPanel` 现在把展平/过滤写在组件里 |
| 9 | **标签的 preview / pinned / sticky 三态** | `workbench/browser/parts/editor/multiEditorTabsControl.ts:455,1321-1411`；`editorTabsControl.ts:87,651` | `tabs.js` 只有「打开序 + 关闭栈」，缺 preview（单 tab 复用）与 pinned |
| 10 | **结构化 diff 内核**：LCS + 可中断谓词 + 行比较跳过 EOL + 词级 Levenshtein | `base/common/diff/diff.ts:68,301,359-366`、`:129 IContinueProcessingPredicate`、`:31-34`；`diffChange.ts:9`；`:1372` | `diff.js`/`draftdiff.js` 的 +N −M 与词级高亮换成这套模型 |
| 11 | **worker 包装** | `base/common/worker/webWorker.ts`（仓库内唯一通用 Web Worker 包装；重活优先进程内 `worker_threads`，见 `base/node/{diskFile,workingCopy}.ts`） | tokenize/diff 若外移，接口照 `webWorker.ts` |

明确**不抄**：`workbench/api/common/extHost.protocol.ts` 的 `$` 前缀双向往返（那是多进程隔离税，我们是同进程 cordis）；`platform/terminal` + xterm 与 `workbench/contrib/debug`（DSH 已有终端；按需求不做调试器）。

## 8. 待宿主确认的三件事（插件侧不擅自做）

1. 右侧栏 pane 的最小/最大宽度与 `split()` 预算（`splitBlock` 会返回 `'budget' | 'width'`）→ 决定能否「两个编辑器并排」。
2. `ctx.sidebarRight.float()` 是否可用于 diff 预览；不可用则 P4 退回自有浮层。
3. 是否支持插件间共享 provider（决定 `ctx.pluginKit` 能否扩成「宿主预览管线」，而不只是驱动我们的 tab）。

## 9. 验证清单

```sh
pnpm check && pnpm test          # 提交前
pnpm smoke                       # 发版前
# gopls 能力自查（本机已装）
gopls help features              # 列出 definition/rename/codeaction/codelens/semtok/signature/folding/…
# Rust 侧（装好后）
rust-analyzer --version
rustup component list --installed | grep -E 'rust-analyzer|rust-src|rustfmt'
# 路由冒烟（改 lib/host/** 后需重新 mount 插件才生效）
curl -s -X POST "$BASE/code-explorer/api/lsp.capabilities" -H 'content-type: application/json' \
  -d '{"cwd":"/abs/project","path":"src/main.rs"}'
```
