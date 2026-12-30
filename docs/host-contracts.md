# Host contracts

本文件是 `dsh-plugin-kit` Host 半边对内的契约。条目编号保持稳定（代码与测试引用"§N"），改契约必须同批改本文件。

## §1 入口与路由

- 一个 prefix 路由：`/code-explorer/api`（`lib/host/constants.js` 的 `API_PREFIX`，客户端 `src/client/constants.js` 的 `API` 必须一致，`check-contract` 守护）。
- 路由表三个所有者：`lib/host/routes.js`、`lib/host/db.js` 的 `dbRoutes`、以及 `index.js` 里的两个存储端点 `browser.data` / `vault`。
- 未登记的路由回 `404 not-found`；前缀下只接受 POST，其它方法回 `405 method-error`。

## §2 响应信封

成功：

```json
{ "ok": true, "value": <any> }
```

失败：

```json
{ "ok": false, "error": "human readable", "code": "conflict", "meta": { } }
```

- `error` 是历史字段，保留给旧客户端；`code` 是稳定机器码，调用方按它分支。
- 路由内部的"业务性失败"（如 `git.status` 不是仓库、`lsp.status` 未启动）仍以 `value.error` 成功返回，这是既有路由表语义；**抛异常**只用于调用方错误或宿主错误，由统一出口映射。
- **替面板打一次外部请求的路由**（`api.send`、`rpc.call`）把交换失败也放进 `value`：`value.error` 是给人读的句子，`value.errorKind` ∈ `tls | dns | unreachable | timeout | reset | network` 给客户端分支，`value.errorCause` 是 Node 的 errno/undici 码。`fetch` 把真实原因埋在 `error.cause` 里（表面只剩 `fetch failed`），抬出消息与分类由 `lib/host/httpsend.js` 负责。`api.send` 另接受两个 TLS 姿态参数——`insecureTls: true`（跳过证书校验）与 `caPem`（在内置根之外追加一个内网根证书，仍然做校验）；两者都改走 node:http(s) 通道，因为 undici 不暴露给插件、`NODE_EXTRA_CA_CERTS`/`--use-system-ca` 只在进程启动时生效。Agent 工具 `api_request` 是同一条管道的另一个调用方：参数与返回字段（`errorKind`/`errorCause`）保持一致。

## §3 错误码与 HTTP 状态

| code | HTTP | 含义 |
|---|---|---|
| `bad-request` | 400 | 参数缺失/类型错/JSON 解析失败/不是普通文件 |
| `forbidden` | 403 | 调用方被拒、路径逃出围栏、写 symlink |
| `not-found` | 404 | 未知路由、路径不存在 |
| `method-error` | 405 | 非 POST |
| `conflict` | 409 | `baseMtime` 过期、目标已存在、资料空间拒绝移动 git 已跟踪文件 |
| `too-large` | 413 | 请求体或写入内容超限 |
| `unavailable` | 503 | 当前 profile 缺能力（browser storage、vault、LSP 未就绪） |
| `internal` | 500 | 未预期异常（bug、依赖异常），消息原样回传 |

errno 映射：`ENOENT/ENOTDIR→not-found`、`EEXIST/ENOTEMPTY→conflict`、`EACCES/EPERM→forbidden`、`EINVAL/EISDIR/ENAMETOOLONG→bad-request`。

写入类路由的输入契约（缺字段**不得**被解释成"写空内容"）：

- `fs.write` / `fs.formatDraft` / `skills.write` 要求 `content` 是字符串，`collection.save` 要求 `text` 是字符串，否则 `400 bad-request`。把缺失的 `content` 当成空串会用一次"成功"响应把文件清成 0 字节。
- `baseMtime` 接受数字或数字字符串；两种形态都要参与冲突判定（读不懂就不加守卫）；冲突回 `409 conflict`。
- `fs.applyEdits` 对**被读上限截断**的文件（> `READ_CAP`）回 `413 too-large` 而不是应用编辑：客户端拿到的是前缀，而 `WRITE_CAP > READ_CAP`，写回会把文件静默截短。同理，面板在截断文档上禁止进入编辑与替换。
- `db.profile.save` 的乐观并发冲突回 `409 conflict` 并在 `meta.revision` 给出当前修订号（消息是给人读的句子，不再是裸 locale key）；`db.profile.remove` 对未知 id 回 `404 not-found`，面板不能假定"没有异常就是删掉了"。
- 技能四个路由与 `collection.*` 一样要求 `cwd`，缺失回 `400 bad-request`——绝不退化成 Host 进程的工作目录。

## §4 调用方准入

- 每个请求先问 Host 的 `connection.requestRejection(req)`；服务接受即放行（面板带着浏览器会话，走这条路）。
- 服务拒绝时区分调用方形状：
  - **浏览器形状**（带 `Origin` / `Sec-Fetch-Site` / `Cookie` 任一）→ `403 forbidden`，完全交给 Host 策略；这是 DNS rebinding 与跨站 confused-deputy 的防线。
  - **本地 CLI 形状**（三者都没有）且 Host 是 loopback → 放行。这是文档化的 `curl` 工作流（技能 `dsh-code-explorer` 依赖它），本机进程本来就有同样的文件权限，不构成新增边界。
- 该服务缺失时（旧宿主、测试 harness）退化为：loopback Host 头 **且** 不带任何浏览器标记（`Origin` / `Sec-Fetch-Site` / `Cookie` 全无）才放行；无 Host 头（非浏览器调用）放行。跨站表单 POST 不能因为服务缺失就拿到围栏读写能力。不得因为服务缺失而完全放开。
- 不要从启动参数或复制的信任列表推断准入策略。

## §5 路径围栏

- 所有 Host 侧路径解析经 `lib/host/fence.js`：`realpath(cwd)` 为根，先做词法 containment，再对完整 `realpath` 复检；`..` 逃逸、逃出围栏的 symlink（包括中间目录是 symlink 的情况）一律拒绝；写入拒绝路径中任何 symlink 组件（即使解析后仍在围栏内）。
- 读路径额外允许"兄弟仓库 + Go 工具链根"（`extraReadRoots`），但这些根不提供隐藏（点开头）路径，且**写入永不使用额外根**。父目录根只在它是真正的"若干兄弟仓库"时注册：工作区直接位于 `$HOME` 之下或父目录就是文件系统根时**不注册**（否则整个用户目录的非隐藏文件都进了读围栏），此时仍然保留 Go 工具链根。
- `cwd` 必须是绝对路径的工作区根；路由把相对 `path` 解析到 `cwd` 下。
- `collection.load` / `collection.save` 的目录同样过 `fence.js`（`resolveFencedTarget` / `resolveFencedNewPath` + 拒绝 symlink 条目），不再只做 `relative()` 词法判断：`.bru` 里常有 URL 与内联凭据，工作区内一个指向外部的目录链接不能把它们读出来，也不能把保存写穿到链接目标。两个路由都报告 `truncated`（条目数与单文件 256 KiB 两处上限），面板据此而不是静默丢数据。
- 资料空间的 `dataspace.save` / `dataspace.delete` 复用同一套围栏与 symlink 拒绝；`collectArtifacts` 在工作区是仓库子目录时按工作区相对路径匹配 `git ls-files`，且 git 读取失败时回 `503 unavailable`、不移动任何文件。`dataspace.save` 对 git 已跟踪文件回 `409 conflict`。
- 技能根目录（`.agents/skills`、`.dsh/skills`，含用户目录）从项目/家目录到根之间不得出现 symlink；否则读、写、创建与删除拒绝，列表跳过。
- 数据库隧道（`openTunnel`）把跳板主机与用户视为不可信输入：两者必须是主机名/地址形态且不以 `-` 开头，argv 以 `--` 终止选项解析——否则 `-oProxyCommand=…` 会被 ssh 当成选项执行。
- worktree 写入（`git.worktreeCreate`）是围栏的一条**窄例外**：检出统一落在仓库上级目录的隐藏池 `<仓库上级目录>/.worktrees/` 下，名为 `<仓库名>-<分支slug>`（`~/orca/vas` + `feat/login` → `~/orca/.worktrees/vas-feat-login`）。目标路径完全由 Host 生成（调用方只给分支名），必须是 `<上级>/.worktrees/` 的直接子项、以 `<仓库名>-` 开头，且已存在路径一律不复用——落在同一池里时自动追加 `-2`、`-3` 计数后缀（`feat/login` 与 `feat.login` 规范化后同名，让用户去删另一条完好检出是不可接受的提示）。分支名不接受 `..` 或 flag 形态。池目录由 Host 以 `mkdir -p` 创建，若 `.worktrees` 已被占为 symlink 则回 `400` 拒绝（防止检出逃逸出上级目录）；池以 `.` 开头，`git.repos` 的多仓库扫描天然跳过，不会混进仓库选择器。上一代布局（兄弟目录 `<仓库名>-<slug>`）与更早的 `<仓库名>/.agents/worktrees/<slug>` 池仍然被识别为“本插件创建的检出”（`git.worktrees` 行带 `legacy: true`），但新建一律落在 `.worktrees` 池；分支已被别处检出时回 `409` 并给出检出路径，若该目录已被手工删除则先 `worktree prune` 再重试。
- worktree 删除（`git.worktreeRemove`）只接受本插件创建的检出：`.worktrees/<仓库名>-…` 池条目，或旧版布局的兄弟目录 `<仓库名>-…`、`<仓库名>/.agents/worktrees/…` 条目。不符合命名/位置的回 `403`，工作区自身所在的检出回 `409`，未登记路径回 `404`，目录已不存在的登记会被 prune 并回成功；不带 `force` 时不丢弃未提交改动；检出清空后的 `.worktrees` 池目录本身一并删除（`rmdir` 只在目录空时成功）。两个自动回收时机复用同一函数（策略在 `reclaimArchivedCheckout` / `reclaimRemovedCheckout`，依赖注入、可单测，一律不带 `force`）：**会话归档**（`workspace/session-archived`，该工作区记录只剩归档会话时连记录一起删），以及**项目删除**（DSH 只删登记、不发删除事件，插件听 `domain/changed` 的 `workspace/workspaces` 删除帧；被删项目自己列出的会话不再占用检出，其他项目的活会话仍然占用）。记录/会话头里的路径可能还是布局搬家前的旧位置（兄弟目录或 `<仓库>/.agents/worktrees/…`）：回收按同一命名规则跟到 `.worktrees` 池里的对应条目，但仅当该条目**在 Git 里登记在册**、且没有别的工作区记录指向它时；未登记的路径（搬家留下的空壳）一律视为"不是检出"。旧版布局条目同样会被回收。

## §6 写入语义

- 只写已存在的普通文件；创建走 `fs.create`，重命名走 `fs.rename`，删除走 `fs.delete`，都过同一套围栏。
- 写入是原子的：同目录临时文件（`.` 开头）→ 继承目标 mode → 二次校验 `baseMtime` → `rename` 覆盖；失败清理临时文件。
- `baseMtime`（编辑器加载时的 mtimeMs）不匹配回 `409 conflict`，绝不覆盖磁盘上更新的编辑；不带 `baseMtime` 的写入是显式"盲写"，仅限内部/API 客户端使用。

## §7 可选能力

`webServer` 是唯一必需服务；`storageDomain`（browser/vault）、`skills`（技能注册表）、`connection`、`tools`（模型工具）均按需 `ctx.inject`，缺失时相关路由回 `503 unavailable` 或返回空集合，import 阶段不得因此崩溃。

## §8 资源生命周期

- 所有注册都包在 `ctx.effect` 里并返回清理：路由、LSP 进程、watch hub、任务子进程、流、DB 连接。
- 插件卸载时按注册逆序清理；`servers.clear()`、`stopAllWatchers()`、`stopAllTasks()`、`stopAllStreams()` 必须幂等。

## §9 上限

`BODY_CAP 1 MiB`、`READ_CAP 4 MiB`、`WRITE_CAP 8 MiB`、`DIFF_CAP 2 MiB`、`LIST_CAP 4000`、LSP 首次 90s / 常规 30s（`lib/host/constants.js`）。改上限要同步本文件与 `docs/` 说明。

## §10 测试与守护

- `scripts/check-manifest.mjs`：`exports`/`files` 指向的文件存在、patch 名称与 id 正确、patch 的 config 键在 `Config` 里、client bundle 注册了包名模块 id、zh/en 词典键一致。
- `scripts/check-contract.mjs`：前缀两半一致、路由键唯一且命名空间化、`ApiError` 码都已声明、API 走 `sendOk/sendError`。
- `test-host.mjs` 覆盖每条路由与错误码路径；`tests with no mention` 会在 `check-contract` 里以警告列名。
- 全部门禁：`pnpm check && pnpm test`。

## §11 版本与兼容

- 宿主版本基线：DSH 0.2.2-rc.5（`package.json` 的 `dsh.client` 与 CI 钉住）。
- 行为变更（错误码、信封、路由增删）视为契约变更：同批更新本文件、`CHANGELOG.md` 与相关测试。
- 客户端与 Host 同包发布，但 HMR 期间可能短暂新旧混跑；客户端遇到未知 `code` 应回退到展示 `error` 字符串。

## §12 LSP 草稿契约（`draft` / `draftVersion`）

设计出处：`docs/ide-design.md` §G1。一句话——**语言服务器看到的必须是编辑器正在显示的那份文本**。

- `lsp.request`、`lsp.diagnostics` 接受可选 `draft: string`（整个未保存缓冲）与 `draftVersion: number`（仅作日志/调试标签，**不参与正确性判断**：Host 用内容指纹判定是否需要重新同步，两个会话从 1 开始编号不会互相欺骗）。
- 不带 `draft` 时行为与历史完全一致：按磁盘内容、mtime 相同就不重发。
- 带 `draft` 时 Host 发一次不带 range 的 `textDocument/didChange`（LSP 语义即"整文档替换"，对声明 INCREMENTAL 的 gopls / rust-analyzer 都合法）；相同内容重复请求不会重发。
- 结果缓存的键包含草稿指纹（`d<fp>`）或 mtime（`m<ms>`），因此未保存缓冲的答案不会污染已存盘答案，反之亦然。
- `draft` 超过 `DRAFT_CAP`（2 MiB，`lib/host/constants.js`）时被忽略，回包带 `note` 说明"结果来自已保存文件"——绝不静默给错位置。
- 位置单位与客户端一致：`line` / `col` 均 1 基，`col` 是 **UTF-16 code unit**（与 textarea `selectionStart` 同源）。

### server → client 请求

`initialize` 之后服务器可能反过来请求我们（`lib/host/lsp.js` 的 `answerClientRequest`）：

| 方法 | 应答 |
|---|---|
| `client/registerCapability` / `client/unregisterCapability` | `{}`，并记录到 `registrations`（决定 `lsp.capabilities` 的能力位） |
| `workspace/configuration` | 按 `items[].section` 从 descriptor 的 `settings` 命名空间取值；未知 section 回 `null`（= 用服务器默认） |
| `workspace/workspaceFolders` | 当前根目录 |
| `window/workDoneProgress/create` | `{}`（`$/progress` 已在采集） |
| `workspace/applyEdit` | `{ applied: false, … }`：**服务器不得绕过面板写盘**，编辑一律走 `lsp.*` 返回 + `fs.write` 的 mtime 守护 |
| 其它 | `null`（合法 void），并在 `clientCalls` 计数里留下痕迹，`lsp.stats` / `lsp.capabilities` 可见 |

### 能力面

- `lsp.capabilities {cwd, path?}` → `{servers:[{id,label,state,root,command,features,registrations,calls,…}]}`。`features` 由 `featureFlags(initialize caps, registrations)` 摊平成 `completion/rename/codeAction/inlayHints/formatting/…` 布尔位，UI 据此**隐藏服务器不支持的按钮**，而不是点了再报错。
- `path` 给出时只看该文件的语言；省略时遍历 `LANGUAGE_SERVERS`。Rust 行额外带 `toolchain`（`rustToolchain()` 的只读探测），用来解释"没有 rust-analyzer / 没有 cargo 该敲哪条命令"。
- 语言服务器进程退出（`stop()`）会清空 `serverCapabilities` / `registrations` / `clientCalls`，能力位不会跨进程存活。

## §13 编辑事务（补全 / 改名 / 代码操作 / 批量落盘）

P1 的路由面，设计出处 `docs/ide-design.md` §G2。**共同点：这些路由只回答"改成什么"，不写盘。**

| 路由 | body | value |
|---|---|---|
| `lsp.completion` | `cwd,path,line,col[,triggerKind,draft,draftVersion]` | `{items:[{label,kind,detail,doc,sortText,filterText,preselect,deprecated,range?,insert?,replace?,text,format,extra?,command?,data?}],isIncomplete,cancelled?,draft,note?}` |
| `lsp.codeActions` | `cwd,path,line,col[,endLine,endCol,draft]` | `{actions:[{title,kind,preferred,disabled,hasEdit,needsResolve,command,files?}],token}` |
| `lsp.edit` | `cwd,kind:"rename"\|"codeAction",path,line,col[,newName,token,index,draft]` | `{files:[{path,textEdits,hits}],unsupported[],range?,notRenameable?,note?}` |
| `lsp.inlayHints` | `cwd,path,startLine,endLine[,draft]` | `{hints:[{line,col,label,kind,padLeft,padRight,tooltip}]}` |
| `lsp.signatures` | `cwd,path,line,col[,draft]` | `{signatures:[{label,documentation,parameters:[{text,start,end}]}],active,parameter}` |
| `lsp.resolveItem` | `cwd,path,item` | 合并后的 item（`doc` / `extra` 常在这里才出现） |
| `fs.applyEdits` | `cwd,files:[{path,textEdits[,baseMtime]}]` | `{applied:[{path,size,mtimeMs,edits}],conflict?,skipped[],note?}` |

规则：

- **位置形状统一**：编辑相关返回一律 `{line,col,endLine,endCol}`（1 基、UTF-16 列），文本字段叫 `text`（不是 LSP 的 `newText`）；翻译集中在 `lib/host/lspedit.js`。Host 与客户端各有一份应用实现，但**逐例对等**（`test-host.mjs` 用同一批语料比对 `applyFlatEdits` 与 `edits.applyTextEdits`）。
- **`textEdits` 只能由 `fs.applyEdits` 落盘**：两遍执行（先读、算、校验 mtime，再写）：**预检阶段**任何冲突 → `applied: []` 且一个字节都不改；写入阶段若另一个进程恰好在预检之后改动了某个文件，则已完成的文件已落盘、返回 `applied: [已写文件]` + `conflict`，调用方必须按清单处理（不能当成整批成功）。带 `baseMtime` 时按"预览时的版本"判定；客户端据此把用户正在编辑的文件留在缓冲区里自己应用（`refactor.js` 的 `splitTargets`），避免改名覆盖未保存工作。
- **action token 是短期缓存**：`lsp.codeActions` 把服务器原样对象存在 Host（上限 24 条、10 分钟），`lsp.edit` 用 `token+index` 指回它——`codeAction/resolve` 要求把原对象发回去，重新查询可能给出不同顺序。
- **`$/cancelRequest`**：同一 `(method, document)` 的新请求取消上一个未决请求并本地以 `null` 结算（返回 `cancelled: true`），避免连打补全时排队计算。交互式请求超时 6s（`LSP_INTERACTIVE_TIMEOUT_MS`），改名/命令沿用 30s。
- **写完必须回喂服务器**：`notifyPathsChanged()` 在 `fs.write` / `fs.formatDraft` / `fs.applyEdits` / `fs.rename` / `fs.delete` 之后对相关文档补 `didChange`（或 `didClose`）。已打开文档的内容归客户端所有，只发 `didChangeWatchedFiles` 不会让 gopls / rust-analyzer 重读——实测会让刚改名的符号查不到定义。

## §14 运行面（task.scripts / task.start / task.poll / task.kill）

出处 `docs/ide-design.md` §P2。**客户端只能点名 id，不能点名命令。**

- `task.scripts {cwd}` → `{scripts, configs, groups, tools, missing, note?, running}`。
  `scripts` 仍是 `package.json` 的原文映射（历史形状不变）；`configs` 是 `lib/host/taskdefs.js` 按工程标记生成的配置：
  `{id, label, group, tool, argv[], dir?, arg?, writes?}`。`dir: true` 表示"可只在某个包目录里跑"，
  `arg` 表示接受哪种过滤器（`run` = go test -run，`filter` = cargo test -- ），
  `writes: true` 表示该任务会改源码（`cargo fmt`），面板必须说明。
  `note` 是 `package.json` 缺失/损坏的说明——**不再因此整条失败**（Go-only 仓库也要有任务）。
- `task.start {cwd, script, arg?, dir?}` → `{id, script}` 或 `{error}`。解析顺序：先匹配 `configs[].id`，
  再匹配 npm 脚本名；都不中即拒绝（`no script or task named …`），**绝不 spawn 未登记命令**。
  - 工具以 Host 解析出的**绝对路径**启动（`findBinary`），因为 Desktop 宿主从 Finder 起来时 PATH 里没有 go/cargo；
    解析不到时回显式错误 + 安装指引，而不是 ENOENT。
  - `dir` 必须落在工作区内（`relative` 后拒绝 `..` / 绝对路径）；`arg` 走 `ARG_RE`，**不允许以 `-` 开头**，
    Cargo 侧再补一层 `--`。
  - `go test` 的包范围由工作目录决定，argv 里不再追加 `./dir`（追加会变成 `pkg/pkg` → setup failed）。
- `task.poll {id, since, waitMs}` → 字节游标快照，新增 `label` / `dir` / `writes` 字段（面板头部用它显示"在跑什么、在哪个目录"）。
  `since` 落后于保留窗口时回 `reset: true` + 尾部全量，客户端整段重画。
- `task.kill {id}` → `{ok, already?}`；SIGTERM，3 秒宽限后 SIGKILL。

活体验证：`node scripts/serve-api.mjs --port 49999`（把当前工作树的 `index.js` 挂到真实 HTTP 服务器，
绕开"插件行没重启"的滞后）+ `node scripts/smoke-editing.mjs --base http://127.0.0.1:49999`。
后者会在临时 Go 模块里跑真 `go test`：断言失败行 `--- FAIL:`、非零退出码、单测过滤器只跑被点名的那个，
并确认三种越权请求（flag 形过滤器、越界目录、未知 id）都被拒。

## §15 谁写盘（路由与客户端服务的分界）

`fs.write` / `fs.formatDraft` / `fs.applyEdits` 是**仅有的三个按 `baseMtime` 守卫写用户源码的路由**。其它写入者：`fs.create`/`fs.rename`/`fs.delete` 走围栏但用存在性检查代替 mtime；`collection.save`/`skills.write` 走各自的 rooted 围栏；`task.start` 可运行带 `writes:true` 的 `cargo fmt`（会改源码）。语言服务器一律不能写盘（`workspace/applyEdit` 被显式拒绝，见 §12），其它插件也不能绕道：`ctx.pluginKit.applyWorkspaceEdit`（`docs/plugin-kit-service.md`）把编辑交回面板，由面板区分「正在编辑的脏缓冲」与「其余文件」，因此不存在第二个写入者。
