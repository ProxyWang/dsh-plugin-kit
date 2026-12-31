## 2.7.0 (2026-12-31) — 移除资料空间，修复窄栏与高风险交互

- **移除资料空间**：删除 `doc_save` 工具、`dataspace.*` 路由、资料空间侧栏面板、客户端入口、样式、文案、测试与文档；该功能无法拦截 Agent 的直接写入，约束力不足，不再保留半套实现。
- **窄栏可用性**：Database 与 gRPC 根容器接入 container queries；620px 以下把固定 rail 改为可滚动顶部区，DB 工具栏/表栏/结果头允许换行，RPC 超时输入不再截断。触屏下按钮、行、标签关闭、输入框提升到 32–36px，并让非激活标签关闭按钮在粗指针下可见。
- **对比度**：浅色主题下代码字符串/数字/关键字、DB 主键徽标、危险按钮与活动计数改为与前景色混合的语义色，避免仅依赖深色主题回退值。
- **高风险操作**：搜索替换框 Enter 现在与「全部替换」按钮共用两步确认和 `<2` 字符限制；保存进行中继续输入时保留新缓冲区而不是被旧快照覆盖；DB 删除保存连接需二次确认且检查 Host 响应；关闭未执行查询标签前提示；DB 弹窗支持 Esc/外点关闭并在弹窗打开时阻止快捷键执行后台 SQL。
- **交互边界**：API 历史抽屉打开时不再用快捷键后台发送；gRPC 在 proto 选择器/历史抽屉打开时不调用；Bearer/Basic 凭据默认密码态并提供显示切换，凭据库不可用时显示持久提示；gRPC 面板切回时重新读取 HTTP 侧环境变量；工作树仓库切换按请求序号丢弃过期结果；分支面板未提供动作时不渲染死的 Pull 按钮。
- **可发现性/文档**：工作台历史入口改名为「全部历史」以区别于协议内历史；修正 `ui-system` 中 DB 只读与命令中心工具栏入口的过时描述；Data Space 与 Browser 的旧文档引用清理。
- Verified: `node test-host.mjs`（720）与 `node test-client.mjs`（1498）全绿；新增搜索替换二次确认、分支面板无 Pull 回归；1100/430px fixture 重新渲染检查 DB/RPC 窄栏。

## 2.6.1 (2026-12-30) — 资料空间、分支提示与安全边界

### 围栏、资料空间与密钥边界加固

- **文件围栏按完整路径复检**：中间目录是 symlink 时，不再能经由 `fs.read/write/delete/list`、`collection.load` 或 LSP 文本读取逃出工作区；写入仍拒绝任何 symlink 组件。
- **资料空间保护 git 已跟踪文件**：`git ls-files` 按工作区子目录读取，修复仓库子目录里的路径错配；git 读取失败时整批拒绝（fail-closed）。`doc_save` / `dataspace.save` 现在也拒绝已跟踪文件，移动目标统一经过共享的新路径围栏，`dataspace.delete` 不再跟随 symlink 目录删除空间外文件。
- **技能根目录 symlink 拒绝**：`.agents` / `.agents/skills` 本身是 symlink 时，技能的读写、创建全部拒绝，列表跳过，不再把外部目录当成技能根。
- **API 面板密钥失败关闭**：Vault 不可用或读取失败时，不把 token/环境变量密钥写入 localStorage，也不以空 lookup 覆盖已有 `secret:` 引用；探测可在窗口重新聚焦或页面重新可见时重试，恢复后再加载并持久化。
- **数据库连接 profile 脱敏**：空 label 不再回退为含密码的原始 address；旧记录的 label 与 address 在读取时统一脱敏。
- **`db_query` 只读边界**：`EXPLAIN ANALYZE` 后接 DELETE/UPDATE/INSERT 等写语句时不再被判为只读；`EXPLAIN ANALYZE SELECT` 仍允许。
- Verified: `node test-host.mjs`（751，+21）覆盖中间目录 symlink、子目录 tracked、git index 失败 fail-closed、技能根 symlink、profile label 泄露与 `EXPLAIN ANALYZE DELETE`；`node test-client.mjs`（1511，+4）覆盖 Vault 不可用时明文不落盘、已有 secret 引用不被清空、不发起 vault set。

### 资料空间：文档产物不再污染仓库

Agent 产出的报告、演示文稿、表格、PDF 是交付物，不是源码。写进会话工作区会污染目录树、
出现在 `git status` 里，还可能被误提交。资料空间把这些文档收在工作区**之外**。

- **每个工作区一个资料空间**：`$DSH_HOME/data-space/<目录名>-<路径哈希>/`。哈希保证同名目录
  不共用空间，改名也不会悄悄继承旧空间的文档。相对路径原样保留，所以 `a/report.docx` 与
  `b/report.docx` 不会撞名。
- **`doc_save` agent 工具**：文档写完后调用它，把文件**移动**进资料空间并返回新路径。工具描述
  本身就是约定——插件拦不住 agent 往哪写，只能让它知道该放哪。
- **「收拢工作区文档」**：扫工作区（深度 4，跳过 `WALK_SKIP` 与点开头目录，不跟随 symlink），
  把 office 与 PDF 产物搬进资料空间。因为是破坏性操作，**第一次点击只做 dry-run 预览**
  （列出将移动的文件、哪些被 git 保护），确认后才真的移动。
- **三条安全规则**：① **git 已跟踪的文件绝不移动**（移动等于从仓库删除，只报告出来）；
  ② **不覆盖**（同名自动加计数后缀，`report.docx` → `report-2.docx`，旧文件保留）；
  ③ **资料空间有自己的围栏**（`..`、绝对路径、symlink 一律拒绝）。
- **左侧栏「资料空间」入口**：列出文件（名称 / 大小 / 时间，根目录可见）、逐个删除（两步确认）。
  文档**预览**暂未提供——资料空间在仓库外，宿主的文档预览读不到它。
- 产物类型：office、PDF 与纯文本交付物（`.docx .doc .xlsx .xls .pptx .ppt .odt .ods .odp .pdf`
  `.md .txt .csv`）——报告常是 Markdown、导出常是 CSV、笔记常是 TXT。文本格式比 office 更容易
  撞上仓库内容，**保护靠的是「git 已跟踪绝不移动」这条规则**：仓库自己的 README、docs、fixture
  原地不动，只有未跟踪的文本产物会被收走。源码与配置（`.go .js .json .yaml …`）仍不搬——
  移动它们会破坏工作区，也没有 agent 会把交付物写成源码。
- Verified: `node test-host.mjs`（730，+25）—— dry-run 不动盘、**tracked 的 README 也不动**、
  未跟踪文本产物被收走、源码不动、同名不覆盖、两次版本都在、围栏三种越界全拒、路由级 400/404；`node test-client.mjs`
  （1506，+16）—— 空态说明、根路径、条目渲染、收拢先预览后确认、删除两步、无会话不渲染。

### 会话输入框上方显示当前工作区与分支

- **分支徽标搬进 composer 工具行，对齐问题整体消失。** 之前它在卡片上方单独一行，为了和卡片左缘
  对齐试过：复刻卡片宽度公式（两种状态下宿主把它放在不同容器里，同一公式解析出 30px / 40px
  不同内缩）→ 运行时测量卡片（行在 `git.branch` 返回前不渲染，effect 空依赖只跑一次，
  内边距永远为 0）→ 改成测宿主 pill 行（那排 pill 居中，左缘随内容浮动，必然不对）。
  **连续三轮都靠猜宿主 DOM**。现在徽标注册到 `conversation.input.left`（和「完全权限」同排），
  位置由宿主决定，**没有任何对齐计算**；分支面板用 `createPortal` 挂到 body（卡片 `overflow:hidden`
  会裁掉它），按触发按钮的 rect 向上展开。面板的 `ignoreSelector` 可传，否则点徽标关面板时
  会被 dismiss 层先关、onClick 再开，永远关不掉。
- **工作区名不再重复。** 宿主已在两处显示（composer 上方的工作区选择器、左侧栏工作区列表），
  徽标只带宿主不显示的分支，完整路径在 title 里；非 git 工作区不渲染。
- 打字时最常问的是「我在哪个仓库、哪个分支上」。composer **上方**的环境行
  （`conversation.input.dock`）现在多了一行 `vas › ⎇ chore/ads-service-changelog-v1.0.241`
  面包屑：工作区名 + **完整**分支名（title 里另有完整路径）。选上方而不是下方 pill 行：
  下方与 token 用量挤在一起，长分支名会被截断成 `…changlog-v1.0.241`。对齐用卡片根的
  同一套宽度公式 + `margin:0 auto`（宿主 composerStack 是无对齐的 flex column，
  直接放会整行拉伸贴左缘）；视觉走无底色三级文字色 + 12px 描边文件夹图标，hover 提亮。
  复用侧栏徽标的同一套按 cwd 合并的轮询（同一工作区只有一路 `git.branch`），
  非 git 工作区只显示名字，无会话时整行不渲染。
- **分支可点，直接切换。** 分支段是按钮，点开复用变更页同一套分支选择面板
  （搜索 / 本地 / 远程 / fetch）；checkout 成功后**立即**重读分支，不等 4 秒轮询；
  被拒绝的 checkout（如本地改动会被覆盖）就地红字显示在面包屑上，下一次轮询
  发现分支真的动了才自动消失。pull/push 不在这行接——它们需要 status 上下文，
  变更页已有完整版。
- Verified: +7 `node test-client.mjs`（1484）—— 名字/**完整**分支名/完整路径 title/
  单次探测、非仓库只剩名字、恢复仓库后分支回来、Windows 反斜杠路径。

## 2.6.0 (2026-12-08) — 全量逻辑复核：修掉静默毁数据、恒失败与密钥外泄的路径

对 36k 行源码做了逐模块复核（Host 路由/围栏/LSP/DB/git/搜索/协议层 + 客户端编辑器/API/面板），
下面只列**行为变化**。每一条都有新增回归断言，且断言用的是生产同形输入。

### 数据完整性（这几条会静默毁文件）

- **改名/代码修复不再把大文件截短。** `fs.applyEdits` 读到的是被 `READ_CAP`(4 MiB) 截断的**前缀**，
  而 `WRITE_CAP`(8 MiB) 更宽，于是写回成功、文件在 4 MiB 处断掉（实测一次 rename 丢 29 万字节）。
  现在截断文件回 `413 too-large`；面板侧同一规则：`truncated` 文档禁止进入编辑、禁止替换、禁止保存
  （此前只有 `startEdit` 有守卫，⌘F 替换路径绕过去了）。
- **`fs.write` 缺 `content` 不再清空文件。** 之前 `String(body.content ?? "")` 把"漏传字段"变成一次
  合法的 0 字节写入（HTTP 200）。现在回 `400 bad-request`；`skills.write`、`fs.formatDraft`、
  `collection.save`（`text`）同样收紧。`baseMtime` 现在接受数字字符串形态，否则冲突检测会被静默关掉。
- **`parseCsv` 不再丢掉真实的空串行。** 尾部换行本来就不会产生多余行，那个"启发式"削掉的是数据：
  `SELECT '' AS c` 返回 0 行。同时补齐"最后一个字段是引号空串且无尾换行"的形态。
- **protobuf 往返不再改值。** `bytes` 解码给 base64、编码却按 utf8 解释（`deadbeef` 变成
  `3q2+7w==` 八个字符）；int64 经 `Number()` 中转（`9223372036854775807` 解成负数）；`sfixed64`
  负值直接抛 `ERR_OUT_OF_RANGE`；字段号 ≥ 2^28 因 `<<` 是 32 位运算而写成垃圾 tag。现在按位宽走
  BigInt、`bytes` 认得自己输出的 base64、定长字段越界给出明确错误。
- **`mysql` CLI 档位不再写错列名，psql 档位不再必崩。** module 档的 `filterClause` 收到的是
  `{name}` 行却按字符串引用，拼出 `CAST(\`[object Object]\` …)`，表格过滤 100% 失败（测试用字符串
  调用，所以一直没红）；`runPsql` 引用了一个只 re-export、没有本地绑定的名字，起进程就
  `ReferenceError`。同批：`explain()` 之前无视 module 档直接 `execFile("psql")`；PG 的
  `schema` 忽略请求的 database（MySQL 分支修过的漏改）；`query` 的 runner 分支报 `truncated:false`
  却确实丢了行；`db_query` 工具只匹配语句**首词**，`SELECT 1; DROP TABLE t` 能过——现在按语句分割
  + 注释剥离判定，写型 CTE 也一并拒绝。

### 恒失败 / 恒为空的功能

- **API Runner 恢复可用。** `collection.run` 判的是 `res.ok`，而 `ok` 是 HTTP 信封才有的字段——于是
  每个请求（哪怕 200）都记成 `send failed`，**而请求已经真发出去了**。现在按 `value.error` 判定。
- **集合的链式变量生效。** `.bru` 解析器根本没有 extracts 块，未知块被丢弃，于是 `extracts` 恒空、
  Runner 报告 `applied: []` 看起来正常却什么都不做。新增 `extracts { name: source: expr }` 双向序列化
  （`!` 前缀表示停用），实测第二个请求真的带上 `Bearer {{token}}`。
- **只读视图的快捷键恢复。** 和弦表存的是 `chord:`，`resolveKey` 读的是 `binding.combo`——于是
  F12 / ⇧F12 / ⌥⌘I / F2 / ⌥Enter / ⌥← / ⌥→ 在只读视图里**一个都不响**，而命令面板照常显示这些提示。
  现在 `resolveKey` 吃表里的字段，并且数据形态的 `when`（`doc` / `edit` / `none`）真正参与判定。
- **替换"当前这一处"不再改第一处。** 正则 + `$1` 分组引用的快捷分支两路代码写成一样，且无 `g` 的
  `String.replace` 永远命中第一个匹配；`words` 模式还漏了 `(?:…)` 包裹，与只读视图的查找给出两套答案。
- **搜索在 Windows 上不再恒空。** `path:line:text` 用第一个冒号切分，盘符冒号让每条结果解析成
  null（静默零结果）。rg 现在用 `--null` 分帧；`ls-files` 补 `-z`（否则中文文件名回显为八进制引号串
  且打不开）；每文件 40 条的硬上限与 grep 超时都如实标 `truncated`。
- **面板不再被自己的轮询打爆。** `createWatchLoop` 的默认 `schedule` 只收一个参数，退避与 30 秒
  重试间隔全部归零；配合 Host 不缓存"该平台不支持 watch"的结果，构成 0 延迟的请求自旋。

### 密钥与准入（红线 5 / 红线 4）

- **密码与 token 真的只进 vault。** `persistWithSecrets` 之前在校验成功后仍把**未脱敏**快照写进
  localStorage（失败时同样写明文回退）；现在唯一落盘出口写的是 ref 化快照，vault 不可用/未探明时
  不写。粘贴串 `postgres://user:pw@host/db` 之前整段存进连接 profile 并随 `db.profile.list` 回传前端
  ——客户端保存前脱敏，Host 侧再兜一层（含历史遗留记录的读取路径）。gRPC 面板此前不解析
  `secret:<id>`，把标记字面量当鉴权发上线，且把**已解析**的地址写进历史。
- **保存的连接不再丢掉 TLS 与跳板。** TLS 模式/证书/隧道/clientPath 存在 `profile.options` 里，
  而连接构造读的是顶层字段——填了 `verify-full` 的 profile 重连实际是未加密直连。现在解析前先摊平。
- **读围栏不再等于父目录整棵树。** 工作区直接位于 `$HOME` 下时，`~/Documents`、`~/Downloads` 全部
  进了可读范围（隐藏段规则只挡点开头目录）；现在这种父目录不注册，嵌套工作区仍保留兄弟仓库跳转。
- **ssh 隧道参数不再被当成选项**（`-oProxyCommand=` 注入），`collection.*` 改走围栏（此前 symlink
  目录可越界读写 `.bru`），无 `connection` 服务时跨站表单 POST 不再被 loopback 头放行。
- 两面板共用 history/saved 键却只有一侧按协议过滤：互相截断（cap 30 vs 60）、清历史清掉对方、
  同名收藏被静默删除。现在读写清全走协议切片，cap 统一。

### 崩溃与泄漏

- **语言服务器写stdin 不再能带崩 Host**（无监听器的 `error` 事件是未捕获异常）；意外退出时
  `semtok`/`cache`/`diagnostics`/能力登记全部作废——之前文档版本号从 1 重新起算，缓存会被判定为
  "当前版本"而回吐上一个进程的答案；删除文件同样清缓存（此前 `didClose` 只清 docs）。
- 同一根目录的并发首请求不再起两个 gopls（check-set 之间有 await）；`stop()` 与"正在启动"竞态不再
  复活一个无人管辖的僵尸服务；重启不再跳过之前的候选。
- API 事件流：客户端断开后轮询 waiter 既不摘除也不 settle（该流因此永不被 TTL 回收）；现在补上
  并加了周期清扫——之前一条被弃用的流会一直占着上游连接直到有 8 条新流把它挤掉。任务面板同修。
- `runCollection` 先整文件读进内存再判 256 KiB 上限（且按 UTF-16 单元计数）；改为先 `lstat`。
  任务 kill 之前只杀直接子进程（npm 的孙进程留着占端口），现在按进程组两段式 TERM→KILL；
  输出按块 `toString("utf8")` 把跨块的汉字切成 U+FFFD，现在每个流常驻一个 `StringDecoder`。
- 请求体超过 `BODY_CAP` 时先 `req.destroy()` 再写错误信封，客户端拿到的是 EPIPE 而不是 413；
  现在排水后由统一出口回 `413 too-large`。

### 右侧栏回归「每个会话各管各的」

- **移除跨会话的工具页镜像。** 之前插件会记住「你开着哪些工具」，切会话时替你在新会话
  里自动打开。这与 DSH 的设计初衷不符：右侧栏布局、undo 历史、资源 pin 都按会话独立。
  现在切会话只恢复该会话自己的布局，插件不代开任何页。`sidebarmirror.js` 删除，
  `sidebarintent.js` 只保留单次点击的判定（`planToolClick`），退役的偏好键
  `dsh-plugin-kit/sidebar-intent.v1` 由 orphan 清理一次性移除。
- **legacy RPC 迁移不再往未挂载会话写页。** 它此前遍历所有会话，用 `close(tab.id)`
  （宿主只认当前会话）+ `openTabIn(tab.sessionId)`（绕过 adopt 检查）。写进未 adopt
  会话的 layout 行永远拿不到 occurrence，正是让宿主 `TabSlot` 抛
  `tab "tabN" has no committed occurrence` 并使整个 `rightbar.session` 崩溃的幽灵行。
  现在只处理挂载会话、改用 `openTab`、并加重入锁。

### 本轮新增（逐功能实测发现）

- **右侧栏幽灵标签的总闸**：`sidebarRight.commandTarget()` 自己就会抛
  `tab "tabN" has no committed occurrence` —— 它把当前 pane 的 `activeTabId` 拿去查
  occurrence 表，而那一行只存在于持久化 layout 里。这是 rail 路由的**第一个**调用，
  所以之前给 `focus`/`openTabFromTarget` 加的兜底全都拦不住。新增 `currentTarget()`：
  遇到这种拒绝就用 `mounted` 快照给出一个不带 tabId 的 target，让宿主放一个新页面；
  其它失败照旧上报。
- **gopls 内联提示恒空**：gopls 声明了 `inlayHintProvider`，但七类 hint **默认全关**。
  于是面板 ℹ 开关显示"支持"、每次请求却返回空列表。现在在 `initializationOptions`
  里显式打开（含新版 gopls 的 `ui.` 前缀），实测 Go 文件返回真实参数名提示
  （`table:` / `columns...:` / `query:`）。

### 其他行为变化

- Worktree 检出目录同名时自动加计数后缀（`feat/login` 与 `feat.login` 规范化后同名）；此前提示
  "删掉它或换个分支名"，而那个目录是另一条分支的完好工作区。项目删除的自动回收此前拿着没有 `id`
  的快照调 `registry.delete(undefined)`，检出删了、Workspace 记录永久残留。
- Git：linked worktree 里 `.git` 是文件，sequeencer 标记探测恒为 false —— 分支会话中 cherry-pick
  冲突后 Continue/Abort 按钮永不出现；冲突码改按集合判定（add/add 的 `AA` 此前被当成成功，实测
  `--continue` 带冲突退出 128 但 stdout 非空 → 被判 ok）；多文件 diff 的 hunk 现在带自己文件的头
  （此前把 B 的改动按 A 的路径喂给 `git apply -R`）；staged/commit 视图补上字面量 pathspec。
- `timeoutMs` 一类的数字参数不再让 NaN 穿透：`"30s"` 之前经 `Math.min/max` 保持 NaN，
  `setTimeout(NaN)` 被 Node 归一为 1 ms，于是每个请求都在 2 ms 内报"超时"。
- 语义着色/inlay 提示的行缓存此前不在 `useMemo` 依赖里（拿到新数据也不重绘，要等别的状态变化
  才"顺带"刷出来）；后台刷新别的 tab 会劫持当前文档并丢掉刚写好的改名草稿；改名跨多处时光标
  偏移量丢失（落在 `bar|bb` 中间）；问题面板从"两段式显示标签"反推路径，两层以上目录点不开。
- 代码片段的 fetch 生成物只要有 header 就是**语法错误**（`headers: {,`）——测试只断言子串所以在，
  现在真正解析生成物；`{{constructor}}` 这类变量名此前从原型链插出原生函数源码；curl 导入修正
  `--data-urlencode` 二次切分、同名 `-H` 覆盖、双引号内反斜杠语义、未知带值选项吞掉 URL、`--next`
  合并两条请求；SSE 支持单 `\r` 分隔、`id:` 在无 data 帧时不再丢、流结束时补上未封口的最后一帧。
- 密钥/参数之外的错误出口收敛（红线 2）：`db.profile` 冲突回 409 带 `meta.revision`、未知 id 回 404；
  技能路由缺 `cwd` 回 400；zod 校验失败从 500 + 原始报错文本变成 400 带字段名。
- 只读视图里字符串/注释也画"可跳转"下划线但点击无效；`⌥⇧F` 声明是 format-document 实际翻转
  format-on-save 偏好；改名输入框里按 ⌥Z/⌘B/⌘G 会连输入一起丢；保存没有"在飞"门（连按两次 ⌘S
  第二次被自己的 mtime 守卫判成外部修改）；表格 tab 上那一组"上一页/下一页"调的是 `runQuery`
  （对 table tab 直接 return），是彻底死的按钮。
- 编辑态 `words` 查找与只读视图的查找语义统一；snippet 的 `${name|a,b|}` 不再把选项文本吞掉，
  空占位不再让 Tab 永久失效；draft-vs-disk 只差一个行尾换行时不再渲染出 `+0 −0` 的空 diff。
- 语言服务器的每个 token run 现在都带自己的起始列（此前只有标识符带，字符串/注释里的当前匹配
  高亮落在错误的词上、提示挤到行尾）；`fs.list` 目录项恰好等于上限时不再谎报截断。
- 保存的连接列表新增一条纪律：`db.profile.remove` 的返回值必须检查（面板此前删完即本地移除，
  磁盘上的记录与密码留到下次刷新才"复活"）。

- Verified: `pnpm check`（manifest 30 + contract 11）、`pnpm smoke`（pack → 一次性 profile 安装 → 组合）、
  `node scripts/build-client.mjs`、
  `node test-host.mjs`（705，含新增 58 条）、`node test-client.mjs`（1477，含新增 56 条、移除镜像的 30 条）、
  `node test-structure.mjs`（69）、`node test-search.mjs`（30）、`node test-browser.mjs`（35）。
  真实 socket 端到端断言：413 信封可达、302 改 GET 且同名 header 双值上线、Runner 链式变量上 wire；真实 linked-worktree 仓库断言：归档冲突可检出、AA 冲突不再被当成成功、解决后 continue 正常收敛。
  两处**测试契约本身**被修正而非绕过：module 档 `filterClause` 的测试改用生产的 `{name}` 行、
  和弦解析不再由测试自己把 `chord` 改名成 `combo`——它们正是上述两个 bug 能藏住的唯一原因。

### a vanished workspace says so instead of dumping errno

- The file tree now distinguishes **the workspace folder itself being gone** (a removed
  worktree, a cleaned checkout) from an ordinary listing failure: the root `fs.list` answering
  `not-found` renders a dedicated state — what happened, WHICH folder is missing, and a ↻
  re-check button — instead of the raw `无法读取目录: ENOENT: no such file or directory,
  realpath ...` line the user cannot act on. Sub-directory and permission failures keep the
  raw message, because "directory missing" would be a lie for a folder that exists.
- Verified: +7 `node test-client.mjs` (1432) — the classifier, and the exact screenshot
  replayed as a component test (ENOENT envelope in, dedicated state out, no errno string,
  path shown, re-check re-requests the root).

## 2.5.0 (2026-12-03)

This release turns the code panel into an IDE: unsaved edits reach the language server, so completion, rename, quick fixes, inlay hints and semantic colouring answer against the buffer you are typing in, for Go, Rust, TypeScript/JavaScript and Python. Run configurations come from the project itself (`go test`, `cargo test`, per package or per test, with clickable failure lines), the tab strip follows you across sessions and projects instead of the chat, the left rail toggles pages the way an activity bar does, and the whole editing surface now shares one chord table so a shortcut hint can no longer lie. Other plugins and the model can drive it through `ctx.pluginKit` v2 and two new agent tools. The audit trail for every step is in the sections below.

# Changelog

### visual system, branch conversations, self-provisioning language servers, readable API-client failures, shorter labels, no in-workspace terminal, buffer-aware language servers, Rust discovery, editing round trip (completion, rename, quick fixes, hints), run configurations for Go and Rust, semantic colouring, host-paned layout, one chord table, pluginKit v2, agent code tools
- **The right sidebar now follows you, not the chat.** The host scopes sidebar
  layout per Session (undo history and resource pins live there), and forking the
  harness for this is not a plugin's business — so the plugin keeps a **global intent**
  instead: which of its tool pages (代码 / 接口 / 技能 / 数据库) are open is remembered across
  sessions and projects and replayed into each newly mounted session
  ([src/client/sidebarmirror.js](src/client/sidebarmirror.js) + the pure
  [src/client/sidebarintent.js](src/client/sidebarintent.js)). Content follows the session
  naturally because every panel already reads the current session's cwd. Two rules:
  closing one of our tabs is a **global** preference (no ghost reopenings), and host
  pages (terminal, guide, other plugins) are never touched by the mirror.
- **The left rail toggles our pages, VS Code-style.** Clicking 代码 while its page is
  the visible tab closes it — the host's own close rule then reveals the next tab or
  collapses the column when nothing is left; a hidden or background page is simply
  revealed instead (never re-closed on a hidden column). Host kinds keep pure
  reach-semantics: this plugin does not decide another plugin's toggles.
- **Verification:** +16 `test-client.mjs` (intent storage round-trips incl. corrupt/quota
  hosts, replay ordering, close-as-preference, host tabs untouched, the five rail-click
  scenarios through the real router) and +5 `test-structure.mjs` guards pinning the
  three-point wiring (index installs, router receives kinds, both observables subscribed)
  — the chain where one missing link would silently kill the feature. Totals: host 638,
  client 1424, structure 70; live smoke unchanged at 29/29.

- **Full audit pass: 18 findings, all confirmed ones fixed.** Three independent reviews
  (Host, Client, cross-layer contracts) over the whole uncommitted tree. The ones that
  mattered most were silent or user-visible: `useNavPersistence` read `setSemOn` without
  destructuring it, so restoring **any** saved session threw `ReferenceError` and dropped
  the whole navigation restore; semantic tokens and inlay hints deduped on a window key
  that omitted the path, so switching between two equal-length files showed the first
  file's colours on the second one; `loadFile` bumped its sequence *after* awaiting the
  read, letting a slow earlier navigation overwrite a newer one; and rename / external
  WorkspaceEdit applied the local buffer first, so a rejected remote batch left a
  half-applied file that a retry replayed against stale ranges. All four now have tests.
- **Fence and contract hardening.** `task.start` now realpaths its `dir` (a symlink
  pointing outside could previously run `cargo fmt` beyond the workspace); `fs.applyEdits`
  rejects duplicate paths by resolved filename and throws on unusable edits instead of
  returning `ok:true` with an `error` field the caller ignored; jump targets from
  `lsp.workspaceSymbol` are localized like the other routes; a cached lookup result is no
  longer mutated in place; and the TLS override transport drops Authorization/Cookie on
  a cross-origin redirect. `api_request` now turns bearer/basic auth and form/multipart
  bodies into the wire shape the panel uses — previously a model-sent bearer token was
  silently never sent.
- **Smaller correctness fixes.** The three shortcuts the palette advertised but nothing
  handled (⌥⌘H hints, ⌥⇧F format-on-save, and the ⌥⌘O workspace-symbol chord which the
  table had as ⌘⇧#) now have handlers; the structural guard covers root-surface chords,
  not just view ones. Oversized-draft notes now propagate through codeActions/rename/
  hints/signatures; completion honours InsertReplaceEdit's replace half on explicit
  commits and maps offsets from only the edits that actually applied; preview tabs release
  their slot on bulk close and the one-shot preview flag no longer leaks into background
  reloads. Docs corrected: pluginKit is v2, atomic-write claims distinguish pre-check
  from write-stage races, and stale `fs.writeBatch` references are gone.
- **Verification:** `node test-host.mjs` (**638**, +3: bearer/form tool conversion,
  dropped-draft notes), `node test-client.mjs` (**1386**, +1: explicit replace commit),
  `node test-structure.mjs` (**65**, +1: root-chord handler guard); browser 35, search 30,
  nested 3, parent 9, remote 18, manifest 28, contract 11. Live HTTP smoke 29/29. The
  reviewers also ran the full suites against the pre-fix tree and found the same bugs
  with all tests green — every fix above has a regression test except the TLS redirect
  strip and the docs corrections.

- **The shell now borrows the host instead of faking one, and one key table rules them all.**
  `⧉` opens the file on screen **in a second pane** (`ctx.sidebarRight.split()` then
  `openTab(kind, {paneId, params})`), and `⧈` floats the panel into its own window — the pane
  budget, room rules and floating chrome stay the host's, because a second hand-rolled layout
  is a second thing to keep in sync. The second instance learns what to show from
  `tab.navigation.params` + `revision` (the same mechanism the host's own terminal and schedule
  pages use), so navigation no longer races across panes through the action bus. Verified
  against the declared `ISidebarRight` surface, and **one earlier claim was wrong**: I had
  written that `toggleFullscreen()` is exposed to plugins — it exists only on the
  implementation class (`service.ts:618`), not in the interface, so the panel does not call it
  and "IDE full screen" is limited to `toggleExpanded()` plus reading
  `tabInfo.sidebar.fullscreen`.
- **Command hints can no longer lie.** `src/client/keymap.js` holds 23 chords with the
  surface that owns each one; the palette prints `chordLabel(id)` and the view dispatches
  through `resolveKey(chordsFor("view"), event)`. `test-structure.mjs` fails the build on a
  hand-written hint, a chord id that is not in the table, or a view chord with no handler —
  the drift class where a label advertises `⇧⌘M` and nothing handles it.
- **pluginKit v2 (minor, additive)**: `openPreview` (one replaceable tab, as in VS Code),
  `applyWorkspaceEdit` (routes an edit list through the panel so an unsaved buffer is edited
  in place rather than overwritten from disk coordinates) and `capabilities()`.
- **The IDE feeds the model back**: two tools wrapping the same routes — `code_symbols`
  (document outline, workspace-wide symbol search) and `code_edit_preview` (which files a
  rename would touch, and the quick-fix / source-action menu at a position). Neither writes.
  They deliberately do **not** re-register definition/references/hover, which DSH already
  ships as the `lsp` tool.
- **Verification:** `node test-host.mjs` (632, +15 — the tools run against the **real gopls**:
  outline lists `main`, workspace search finds `Total` through the server index, a rename
  preview names both files and leaves the disk untouched), `node test-client.mjs` (1368,
  +29: chord parse/format/match including layout-independent `code` fallbacks, table
  uniqueness per surface, preview-tab slot rules, pluginKit v2 boundary rejection of 7 malformed
  edits, and a docking flow that drives the component against a stubbed host service
  covering refused-split, absent-service and absolute-path-param cases),
  `node test-structure.mjs` (64, +4 drift guards).

- **A jump now lands on the symbol, not just its line.** Two breaks, one visible
  symptom. The read view draws the 'where you are standing' highlight from
  `current.text`, which nothing in the panel ever set (the cursor carries `word`), so the
  extent was always zero-wide: after 'go to definition' the right line scrolled into view
  and nothing marked the name. It now derives from `word` and only paints when that text
  really sits at the recorded column, so a stale cursor cannot highlight the wrong span.
  Second: servers answer with absolute paths, and the client keyed tabs, dirty buffers and
  persisted state on workspace-relative ones  14 jumping into a file that was already open
  opened a duplicate tab and hid that file from the rename preview's unsaved-buffer rule.
  `lsp.request` now localizes targets and symbol rows (an out-of-workspace definition keeps
  its absolute path and is marked `outside: true`, because the fence will not read it and a
  tab that cannot be saved should not be opened). Verified against the real gopls: a
  definition of `pkg.Sum` answers `pkg/sum.go:3:6 139` (the name, not the `func` keyword),
  both reference rows are relative and column-precise, and `test-client.mjs` (1381, +6)
  covers the marker with and without semantic repainting, a stale cursor, and no cursor.
  `test-host.mjs` adds the relative-path assertions (635, +3).

- **Semantic colouring: the server's types, not our regex guesses.** `textDocument/semanticTokens`
  is now requested, decoded and painted. The decoder lives on its own
  ([lib/host/semtok.js](lib/host/semtok.js)) because the wire format is a relative 5-tuple stream
  indexed into a legend — one misread and the whole file is painted in the wrong places — and it is
  pure, so the cases that matter are pinned without a server: line/column deltas, the same-line
  versus new-line column rules, modifier bitmasks, an out-of-range legend index, a truncated
  trailing tuple, a negative delta (which stops the stream instead of scattering colour), the
  40 000-token cap, and clipping a span against the real line text including CJK columns. On the
  client, [src/client/semkit.js](src/client/semkit.js) turns legend names into classes
  (`macro`/`namespace`/`parameter`/`function`/…) and overlays them on the tokenizer's runs with a
  monotonic merge; its hard invariant — **the output must always be an exact partition of the
  line** — is tested against deliberately hostile input (spans past the end, inverted ranges,
  overlaps, unknown types, gaps the tokenizer missed) because a broken partition shifts every
  character after it. The regex pass never goes away: it paints on first open, and semantic
  detail arrives when the server catches up. Toggle `◐`, persisted per session, and a cached
  decode per buffer version — editing invalidates it, so colours cannot describe an older file.
  The first cut of the overlay rebuilt each run as `{cls, s}` and dropped the
  tokenizer's `startCol`/`word` — which is exactly what the click payload is made of, so with
  colouring on by default, clicking a function asked the server about column 1 and both jump
  and “find references” came back empty. Fixed by carrying the anchors through the merge
  (pieces are emitted un-merged so each keeps its own column), with tests for the pair nobody
  had covered before: semantic spans **and** the jump payload, at the cell level.
  Measured, and recorded because two guesses were wrong: **gopls answers an empty token stream
  unless `initializationOptions.semanticTokens = true` is sent** (before that it advertises no
  `semanticTokensProvider` at all), and `build.directoryFilters` — the planned large-repository
  lever — changed **nothing observable** in four spellings across restarts, since it scopes
  loading and watching rather than request resolution; that config knob was therefore **removed
  again** rather than shipped unverifiable, and the finding is written into
  [docs/references-performance.md](docs/references-performance.md) §4.
- **Verification:** `node test-host.mjs` (617, +17: the decoder vectors plus five checks against
  the **real gopls** — legend names arrive, the declaration's own span is covered, a window
  excludes lines it was not asked for, a second read of the same version is cached, and a
  two-line buffer shift moves every token with it), `node test-client.mjs` (1272, +13: partition
  and class invariants, plus the flow — opening an LSP file asks for tokens, the span repaints,
  an unknown type changes nothing, toggling off removes both the class and the requests,
  toggling on asks again), and `node scripts/smoke-editing.mjs` over live HTTP:
  **29 passed, 0 failed**, including the three new semantic checks.
- **A Go or Rust workspace now has things to run.** The task list used to be
  `package.json` scripts only, which meant an empty palette in exactly the two
  ecosystems this workspace targets. `task.scripts` now also returns configurations
  derived from the project markers (`go.mod` / `go.work` → build, vet, `go test ./...`,
  `go test -v`, `-cover`, `go run .`; `Cargo.toml` → check, build, test, clippy, and `fmt`
  flagged as `writes: true` because it rewrites sources), and `task.start` accepts one of
  those **ids** — the client never names a command, and the Host still refuses anything it
  did not generate. Two details that matter outside a terminal: the tool is spawned by the
  **absolute path** the Host resolved (a Desktop Host started from Finder has no `go` or
  `cargo` in PATH, so a bare name would fail with ENOENT), and a missing toolchain answers
  with the install command instead of a mystery error. From the editor, **Run the test at the
  caret** (command centre) reads the enclosing `func TestX` / `#[test] fn` out of the buffer,
  scopes Go by working directory and Rust with `cargo test -- name`, so one test does not
  compile the repository. The output header now carries a real tally (`3 passed · 1 failed ·
  exit 1`) parsed from the tool's own summary, and a run whose tally cannot be read says so
  rather than reporting success.
  New: [lib/host/taskdefs.js](lib/host/taskdefs.js), plus `enclosingTest` / `summarize` /
  `taskGroups` / `packageDirOf` in [src/client/tasks.js](src/client/tasks.js) and
  `allText` in [src/client/overlays.js](src/client/overlays.js) (panel + tally share one
  join, so the header cannot disagree with what is on screen). Contract:
  [docs/host-contracts.md](docs/host-contracts.md) §14.
- **Two new checks, because a linked plugin lags the tree by one restart.**
  `node scripts/serve-api.mjs --port N` mounts the current `index.js` on a real HTTP server
  (same route table, same envelope, same status mapping), and
  `node scripts/smoke-editing.mjs --base URL` drives the editing and run surface over the
  wire: it creates a scratch Go module, waits for gopls, proves the unsaved-buffer
  coordinates both ways, previews a rename, applies it, then runs a **real failing
  `go test`** and asserts the failure line, the exit code and the three refusal cases
  (flag-shaped filter, escaping directory, unknown id). 26/26 against the standalone
  server, 16/16 against the live Host before P2 landed. AGENTS.md now lists this as the
  gate for new routes.
- **Verification:** `node test-host.mjs` (575, +41: the configuration layer including the
  injection surface — every flag-shaped filter, `..`/absolute dirs, and a real `go test`
  run to completion with `--- FAIL:` visible), `node test-client.mjs` (1245, +26: test
  discovery from buffer lines for Go and Rust including `#[tokio::test]`, tallies from
  verbatim tool output — a build failure must not read as a pass, palette grouping),
  `node test-structure.mjs` (60), browser 35 / search 30 / nested 3 / parent 9 / remote 18
  unchanged, `pnpm check` (28 + 11), plus the live smoke above.

- **The editing round trip is open: complete → preview → apply.** Seven routes and four new
  client modules. `lsp.completion` returns the list in one shape that covers everything the wire
  can say — `itemDefaults.editRange` (single or per-document), `InsertReplaceEdit`,
  `insertTextFormat: 2` snippets, and the `additionalTextEdits` that carry an auto-import.
  `lsp.codeActions` answers with a menu plus a short-lived **token** the Host keeps, because
  `codeAction/resolve` must send the server's own object back and a re-queried menu can reorder
  itself; `lsp.edit` turns a rename or a chosen action into per-file `textEdits` and **never
  writes**; `fs.applyEdits` is the only writer, and it reads and validates every file's mtime
  before touching any of them, so a conflict leaves a rename fully unapplied rather than half
  landed. `lsp.inlayHints` / `lsp.signatures` / `lsp.resolveItem` fill in the rest. On screen:
  completion popup anchored to the caret through a mirror div (a textarea cannot report its caret),
  ↑↓ / Enter / Tab / Esc / ⌃Space, snippet expansion with walkable tab stops, **F2 rename** and
  **⌥↵ quick fixes** with a file list to confirm first, and an **ℹ** toggle for inline type hints.
  The open file is deliberately excluded from the batch — its part of the edit is applied to the
  buffer, so a rename can not stomp unsaved work and ⌘S still owns the write.
  New pure modules, each with its own suite: [lib/host/lspedit.js](docs/../lib/host/lspedit.js)
  (protocol translation), [src/client/snippet.js](src/client/snippet.js),
  [src/client/edits.js](src/client/edits.js) (verified case-by-case against the Host's applier —
  two implementations that disagree corrupt files quietly),
  [src/client/complete.js](src/client/complete.js) (geometry),
  [src/client/refactor.js](src/client/refactor.js) (preview split). Contract:
  [docs/host-contracts.md](docs/host-contracts.md) §13.
- **Two real bugs the flow tests caught, not the unit tests.** (1) Writing a file did not refresh
  the language server's view of it: an *open* document's content belongs to the client, so
  `didChangeWatchedFiles` alone left gopls answering from the pre-rename overlay and the symbol the
  rename had just written had no definition. Every write path now re-syncs open documents
  (`notifyPathsChanged` → `didChange`, `didClose` on delete/rename) — which also fixes the older
  symptom of a save leaving stale diagnostics behind. (2) The snippet parser looped forever on a
  nested placeholder (`${1:${2:x}}`) because one branch of the brace scanner did not advance, and it
  ate the character after a variable name (`$TM_SELECTED_TEXTy` → `x`): the scanner now always
  advances, is bounded, and only consumes a *known* snippet variable.
- **Verification:** `node test-host.mjs` (534, +88 over P0), `node test-client.mjs` (1219, +87),
  `node test-structure.mjs` (60), browser/search/nested/parent/remote unchanged and green,
  `pnpm check` (28 + 11). The editing routes are proven twice over: against
  `test-support/fake-rust-analyzer.mjs` (which now also plays completion/codeAction/rename/hints and
  the delayed-reply race), against the **real gopls** (a cross-file `Sum → Total` rename applied
  through `fs.applyEdits`, both files on disk verified, definition resolving right after), and
  behaviourally — the CodeBody component is driven through typing, ⌃Space, Enter, F2, ⌥↵ and the
  hint toggle, asserting which requests went out (with the draft), that accepting a completion
  never writes to disk, and that a confirmed rename batches only the files the editor is not
  holding.

- **The language server finally sees the editor's buffer, not just the file.** Until now
  `ensureDocument()` only ever synced disk content, so every semantic answer (definition,
  references, hover, formatting) was computed against the *saved* file while the user was looking
  at an unsaved one — inserting two lines above a call site moved the answer by two lines, or lost
  it. `lsp.request` and `lsp.diagnostics` now accept an optional whole-buffer `draft` (+
  `draftVersion` as a debug label): the Host fingerprints the text, sends one range-less
  `textDocument/didChange` (a legal full replacement for INCREMENTAL servers such as gopls and
  rust-analyzer), and stamps the result cache with the buffer identity instead of mtime, so a draft
  answer can never poison the saved-file answer or vice versa. A draft past `DRAFT_CAP` (2 MiB) is
  refused with an explicit `note` — a wrong position is never served silently. Without a `draft`
  the old behaviour is bit-for-bit intact. The client side got the matching pieces: `lineStarts` /
  `offsetToPosition` / `positionToOffset` (1-based, **UTF-16 units**, the same counting a textarea's
  `selectionStart` uses — bytes would break on CJK, code points on emoji), the caret in `✎` edit
  mode as the jump position, F12 / ⇧F12 wired inside the textarea, and the draft attached to
  jumps, the references peek and the diagnostics poll. Verified against the real gopls: a definition
  resolved at line 8 of a buffer that says line 6 on disk, and the same file still answers at line 6
  once the buffer is gone.
  Design: new [docs/ide-design.md](docs/ide-design.md) (P0 of the IDE plan, with the VS Code 1.148
  references each choice was taken from); contract: new
  [docs/host-contracts.md](docs/host-contracts.md#12-lsp-草稿契约draft--draftversion) §12.
- **Server→client requests are answered instead of stubbed away.** `lsp.js` used to reply `null`
  to everything a server asked us (`workspace/configuration` got `[]`), which reads as "registration
  failed" to rust-analyzer and silently costs features. Now `client/registerCapability` /
  `client/unregisterCapability` are recorded, `workspace/configuration` resolves dotted sections
  against the descriptor's namespaced settings (`null` = use server defaults),
  `workspace/workspaceFolders` and `window/workDoneProgress/create` answer properly, and
  `workspace/applyEdit` is *refused* on purpose — a language server does not get to write the disk
  behind the panel's mtime guard. Every server→client call is counted and visible through
  `lsp.stats`, which is how we will notice the next server wanting something we do not answer.
- **New route: `lsp.capabilities`.** Reports each language's live server with `features` flattened
  from `initialize` capabilities plus dynamic registrations (`completion`, `rename`, `codeAction`,
  `inlayHints`, `formatting`, `semanticTokens`, …), so the UI can hide a control the server would
  only reject, and the raw `registrations` / `calls` maps for debugging. A Rust row carries the
  toolchain readout, which turns "completion is empty" into the exact command to run.
- **Rust: detected, guided, never installed by us.** A fourth `LANGUAGE_SERVERS` entry
  (`.rs`, `Cargo.toml`/`Cargo.lock` markers) with a discovery chain that checks the plugin cache,
  the `CARGO_HOME/bin` rustup shim, every installed toolchain (default toolchain first, read from
  `~/.rustup/settings.toml` rather than shelling out to `rustup show`), then the usual per-user and
  Homebrew locations. `rustToolchain()` separates "no rust-analyzer" from "no cargo at all", because
  the second one means there is no project model to have — and unlike gopls, a plugin cannot fix it
  with a download, so `lsp.warmup` answers `state: "missing"` with the ordered install commands
  instead of a generic error. `.rs` joined the client's language gate and the "no server covers this
  file" strings in both locales.
- **Verification:** `node test-host.mjs` (446, +34: real-gopls buffer resolution and cache
  isolation, the fake `rust-analyzer` fixture in `test-support/` proving didChange sync, section
  configuration, dynamic registration and the oversized-draft refusal, plus the Rust discovery
  layer on a synthetic rustup layout), `node test-client.mjs` (1132, +9 UTF-16 position cases
  including CJK and an astral emoji), `node test-structure.mjs` (54, +11 guards that a jump call
  site cannot quietly stop sending its draft), `node test-browser.mjs` (30), `node test-search.mjs`
  (3), `node test-nested.mjs` (9), `node test-remote.mjs` (18), `node scripts/build-client.mjs`,
  `node scripts/check-manifest.mjs` (28) and `node scripts/check-contract.mjs` (11, and
  `lsp.workspaceDiagnostics` left the untested-route warning list).

- **Left navigation rows shortened: 接口 and skill.** `接口调试 / Request Workbench` → **接口 / API**
  and `技能管理 / Skills manager` → **skill / Skills**. Each row's label and the pane tab it opens come
  from the same key now (`workbench.title`, `skillsTab.label` / `apiGuide.title`, `skillsGuide.title`),
  so the rail and the opened tab can no longer disagree; the skills page keeps its own `技能管理` `<h2>`
  because there it describes what the view does. `新建终端` is **not** this plugin's string — it comes
  from `dsh-client-ui-sidebar-terminal` (`new: '新建终端'`) — but the row is rendered by our navigation,
  so `collectLeftTools` now aliases host rows by kind (`HOST_ROW_ALIASES.terminal` → `leftTools.terminal`
  = 终端 / Terminal): the row names the place, the action wording stays inside the terminal page. The
  browser row keeps the host's own title. Verification: `node test-client.mjs` (1123 passed, including
  the new alias assertion), `node scripts/build-client.mjs`, `node test-structure.mjs` (43).
- **The workspace stopped shipping a terminal.** Two entries existed: the plugin's own rendered tab
  (a VT emulator, damage-painted renderer, key/mouse/selection/copy-mode layers over DSH's
  `webTerminals` stream) and an External Terminal action that had the Host probe and launch
  iTerm/Terminal/warp. Both are gone, along with every way to reach them — the toolbar `>_`-adjacent
  terminal icon, the two Command Center entries, and the fallback chain between them. DSH's own
  terminal (left-rail row, `⌃ + 反引号`) is now the only one, which is what the toolbar button was
  reaching anyway: on this composition the built-in tab never came up, so the button silently opened
  a native window, and the feature's visible surface was a duplicate of the host's.
  Removed: `src/client/termtab.js`, `src/client/terminal.js`, `src/client/vt/*` (4134 lines),
  `lib/host/external-terminal.js`, the `terminal.open` route, the `terminalApp` config field,
  `bench:terminal`, `docs/terminal-design.md`, the terminal CSS block, and 31 locale keys per
  language. **Breaking**: a `cordis.patch.yml` that sets `terminalApp` now has an unknown key (zod
  ignores it, nothing fails), anything calling `terminal.open` gets `unknown route`, and the terminal
  tab kinds disappear from saved layouts. Escape/focus handling for the *host* terminal in
  `src/client/dismiss.js` and the left-nav terminal row stay deliberately — they belong to DSH.
  Verification: `node scripts/build-client.mjs` (no dangling imports), `node test-structure.mjs` (43),
  `node test-client.mjs` (1122 — the 923-line emulator/tab suite and the 29-line external-entry suite
  went with the feature), `node test-browser.mjs` (35), `node test-host.mjs` (412),
  `node scripts/check-manifest.mjs && node scripts/check-contract.mjs`.

- **The main pane is now called 代码 / Code.** "开发工作台 / Dev Workspace" was five characters
  beside siblings that are two (技能, 数据库, RPC), and "工作台" is what DSH calls the whole right
  column. "文件" was the other candidate and is unusable: DSH ships its own right-sidebar tab with
  exactly that label (`dsh-client-ui-sidebar-files`), so two "文件" panes would sit side by side, one
  of them read-only. The rename covers every user-visible place — the left navigation row
  (`launcher.code`), the pane title (`type.label`), the empty-state guide (`guide.title` and its
  sentence) — plus the `register.js` fallback and both READMEs. Note that the Host snapshots a tab's
  title when the tab is created, so a pane already open (or saved in a layout) keeps showing the old
  name until it is reopened. Verification: `node scripts/build-client.mjs`, `node test-structure.mjs`,
  `node test-client.mjs`, `node test-browser.mjs`.

- **The API client says why a request failed, and can reach internal certificates.** `api.send` ran on
  Node's `fetch`, which reports every transport failure as `TypeError: fetch failed` and buries the real
  reason in `error.cause`: a UAT endpoint served with the corporate CA answered "请求失败: fetch failed",
  with no hint that the TLS handshake never left the machine. The Host now lifts the cause chain into an
  actionable message plus `errorKind` (`tls | dns | unreachable | timeout | reset | network`) and
  `errorCause`; the panel badges the failure by kind, prints the sentence under it, and offers a
  one-click "跳过证书校验后重试" for a TLS failure. Because undici is not exposed to plugins and
  `NODE_EXTRA_CA_CERTS` / `--use-system-ca` only apply at process bootstrap, `api.send` accepts
  `insecureTls: true` (skip verification) and `caPem` (trust one more root, still verifying) and runs
  those requests through a node:http(s) transport normalized to the same response shape — redirects,
  content encodings and multipart included. The override belongs to the request: the Settings tab, the
  draft/history/favorites snapshots, and `.bru` as `settings { ignoreSSL: true }` all carry it, and the
  exports follow — `复制为 curl` emits `--insecure`, the Python snippet emits `verify=False`, and
  `导入 curl` reads `-k` back. The agent tool `api_request` shares the pipe: it declares `insecureTls`,
  forwards it, and returns `errorKind` / `errorCause` so a model can retry instead of reading
  `fetch failed`. Verification: `node test-host.mjs` (self-signed server: reason surfaced
  instead of `fetch failed`, skip and extra-CA paths, an unrelated `caPem` still failing, multipart /
  redirect / gzip over the override transport, timeout and DNS kinds), `node test-client.mjs` (curl `-k`
  and `.bru` round-trips, snippet flags, the settings checkbox and the retry send).

- **The Command Center went from a list to a finder.** It had become the thing you ignore: a
  substring filter over Chinese labels (`git`, `diff` and `终端` all returned nothing), a fixed order
  that opened with the two commands duplicating the tabs above them, and a labelled toolbar button
  turning a keyboard surface into a widget. Now: matching is the shared subsequence scorer
  ([src/client/fuzzy.js](src/client/fuzzy.js), extracted from the branch picker and the same one the
  host's Quick Open uses) over the label, per-command `keywords` aliases and the shortcut, with every
  typed word required to land somewhere; recently used commands (global `dsh.plugin-kit.command-recents`,
  capped at 6) lead an empty filter; 打开资源管理器 / 打开源码管理 are gone, because those are the two tabs;
  and the toolbar trigger is gone entirely: the
  box opens only from ⌘⇧P / Ctrl+Shift+P, which is what a keyboard surface is; the rail keeps its own
  Quick Open and search buttons, so touch still reaches the two things it needs without the list. The box is also the one place that reaches every picker — plain typing is Quick
  Open, `>` commands, `@` the open file's symbols, `#` workspace symbols, `:` a line number — rendering
  the same `FileRow` / `SymbolRow` / `WorkspaceSymbolRow` as the dedicated boxes, which stay bound to
  ⌘P / ⌘⇧O / ⌘⇧# / ⌘G as the fast path and hide themselves while the unified box owns their state.
  Verification: `node test-client.mjs` (1306 passed: mode/tail parsing, alias matching in both
  languages, recents ordering, choose → close/record/run order, each mode's rows and pick payload, the
  wiring of all four feeds), `node scripts/build-client.mjs`, `node test-structure.mjs` (43),
  `node test-browser.mjs` (35), `node test-host.mjs` (412).

- **Worktree checkouts are collected in one `.worktrees` pool.** A branch conversation now lands in
  `<parent>/.worktrees/<repo>-<branch>` (`~/orca/vas` + `feat/login` → `~/orca/.worktrees/vas-feat-login`)
  instead of dropping a `<repo>-<branch>` directory beside every repository in the project folder. The
  pool is created by the Host and refused when `.worktrees` exists as a symlink, and its dotted name
  keeps it out of Finder and out of the multi-repo picker. Checkouts from the two earlier layouts (the
  beside-the-repo siblings and the in-repo `.agents/worktrees` pool) stay recognized as managed
  (`legacy: true`), so their branches remain checkable-out and "Manage worktrees" and archive reclaim
  still sweep them. Verification: `node test-host.mjs` (pool placement, previous-layout regressions,
  symlinked-pool refusal), `node scripts/build-client.mjs`, `node test-client.mjs`.

- **Deleting a project takes its branch checkout with it.** Removing a project in DSH drops only the
  registration — the folder, the files, and the session histories stay, and it publishes no
  workspace-deleted event for a plugin to hook — so `.worktrees/<repo>-<branch>` gained one directory
  per finished conversation. The kit now watches the registry's durable writes as `domain/changed` (the
  delete frame carries no value, so each record's directory is tracked from `workspaceRegistry.list()`)
  and, when a record that pointed at a managed checkout disappears, finishes the job: the branch still
  survives, the checkout goes. Still never by force — a tree holding uncommitted or untracked content is
  kept and logged — and still never a foreign directory (the main checkout, an ordinary workspace, a
  checkout this feature did not create). Sessions the deleted record listed no longer hold the checkout,
  since removing that project is the user disowning exactly those conversations (their histories stay in
  DSH and their working directory falls back to the main checkout); any *other* live Session standing
  inside it does hold it. The empty `.worktrees` pool directory now goes with its last checkout, from
  "Manage worktrees" too. Verification: `node test-host.mjs` (reclaim of a real checkout on project
  removal, a foreign directory and a foreign Session refusing it, a dirty checkout surviving, the pool
  directory going with the last entry).

- **A record naming a pre-pool path still gets its checkout back.** The layout change moved existing
  checkouts into `.worktrees`, but Workspace records and Session headers keep the path they were created
  with: `/Users/proxy/orca/vas-release_vip_uat` no longer exists, and
  `vas/.agents/worktrees/feat-x` is an empty husk that resolves to the main checkout rather than to a
  worktree. Reclaim follows that one deterministic mapping into the pool — and only there: a path Git no
  longer registers is not a checkout at all, another live Workspace owning the pool entry stops the
  follow, and the rules above still hold (never force, branch survives, empty pool removed). Both
  triggers benefit, so archiving a session whose header still names the old sibling path reclaims the
  moved checkout too. Verification: `node test-host.mjs` (sibling and `.agents` mapping, a
  `git worktree move` drift reclaimed, an owned pool entry refused, a husk reported as not a checkout).

- **Follow-up fixes on the install path.** A branch checked out from a remote-only ref now tracks it
  (`--set-upstream-to` after `worktree add`), so pull/push work in the new conversation instead of
  reporting "no upstream". Disabling `provisionLanguageServers` stops the client from retrying an
  install the user turned off (warmup reports `missing`, not `provisioning`). A gopls install that
  fails because the local Go is older than the pinned release now names the required version.
  Conversation titles use the same slug as the checkout directory (`vas-feat-login`), so row and
  disk match for slashed branches too.
- **Known limitations.** Windows is untested end to end (pnpm `.cmd` shims, and workspace text
  search needs `rg` or `grep` — neither is provisioned yet); the warmup retry timer keeps its
  bounded schedule after the panel closes; the multi-repo probe scans two levels with a 2 000-entry
  budget, so an unusually wide parent can miss a repository; pre-existing contract warnings remain
  for `lsp.workspaceDiagnostics`, `api.streamStop` and `collection.run`.

- **Language servers are warm, pinned, and installed by the plugin itself.** Opening a file now
  warms the workspace's language server in the background instead of paying the cold load on the
  first definition (`lsp.warmup`), servers stay resident for 30 minutes instead of 5, and roots per
  language are capped with least-recently-used eviction so worktrees cannot multiply servers without
  bound. Symbol queries are cached by document version for 30 s with in-flight de-duplication, and
  reference snippets are read once per file in parallel instead of serially. The Go server is
  provisioned into `$DSH_HOME/cache/dsh-plugin-kit/gopls/<version>/` from the local Go toolchain on
  first use (`provisionLanguageServers`, `goplsCommand` to pin a different build) — the mechanism
  editors like Trae get by shipping their own gopls, without touching the user's PATH. TypeScript
  and Python servers now ship as package dependencies, so one install covers them. `lsp.stats`
  exposes residency, counters and cache hits for measurement. Installation is one command
  (`dsh plugin --profile desktop add github:ProxyWang/dsh-plugin-kit`): TypeScript/Python servers
  travel as npm dependencies, and gopls is provisioned from the local Go toolchain on first use.
  Verification: `node test-host.mjs` (warmup, result cache, stats, provisioning state, launcher
  ordering), `node scripts/build-client.mjs`, `node test-client.mjs`.


- **The workspace pane scrolls again after the style-module split.** The visual-system refactor
  moved every rule into `src/client/css/*` and left `.ce-root` with only its theme tokens: the
  pane root had no definite height, so the shell column grew to its content, `.ce-main` never
  received a bounded height, and every `.ce-scroll` inside it — the file tree first among them —
  became exactly as tall as its rows. The Host then clipped the bottom edge instead of scrolling
  it, and the status bar and the absolutely positioned palette/drop hints drifted out of the
  pane. `.ce-root` now restores `height:100%; min-height:0; display:flex; flex-direction:column;
  position:relative`.
- **The branch chip and the hover-card branch line are legible again.** Both render into
  Host-owned seats (`sidebar.session.row.trailing` / `.hover`), outside the kit's `.ce-root`
  surfaces, so `--ce-*` never resolved there: the row chip drew no pill, and the hover line
  inherited the page's dark label color while sitting on the Host's always-dark hover card —
  1.13:1 contrast, effectively invisible in the light theme. Chip and card now carry the token
  scope; the card takes the Host's `--dsw-alias-hovercard-label-*` ink and the card's own
  12 px/16 px type (falling back to `currentColor` when a Host predates those tokens), while the
  row chip stays on the page tokens.
- **Orphaned branch checkouts no longer hold a branch hostage.** Checkouts created by the earlier
  layout live in `<repository>/.agents/worktrees/<slug>`; the sibling layout that replaced it made
  them invisible — "Manage worktrees…" hid them, archive cleanup ignored them, and their branch
  was reported as "already checked out", so `git.worktreeCreate` refused forever. Deleting the
  Project removed the Workspace record but not the checkout, which is exactly how a branch gets
  stuck. Legacy pool entries are managed again (listed, removable, reclaimed on archive), and an
  occupied branch now offers **Open this checkout** in the create dialog: it adopts that directory
  as a Workspace and starts a blank Session instead of dead-ending. Occupied rows lay the branch
  name on its own line with the checkout path and the action below it; the long absolute path used
  to overflow the row, squeeze the name to zero width and clip the action out of sight. A checkout
  deleted by hand no longer blocks either — creation prunes its stale admin entry, and removing it
  prunes the registration instead of failing.
- **Branch-scoped conversations from the workspace menu.** The workspace "⋯" menu now carries
  `New conversation on a branch…` for Git checkouts. It creates a Git worktree **beside the
  repository**, named `<repository>-<branch>` (`~/Projects/vas` + `feat/login` →
  `~/Projects/vas-feat-login`) — a new branch from a chosen start point, or an existing local
  branch — then registers that directory as its own Workspace and opens a blank Session there. The
  Workspace is titled `<repository>-<branch>` (`vas` + `release_vip_uat` → `vas-release_vip_uat`),
  so the sidebar row and the directory on disk carry the same name, and a new row is inserted directly
  under the Workspace it was started from instead of at the top of the list (the registry prepends). One object database, one checkout per conversation: no more copying
  a repository per branch. Branches already checked out somewhere else are refused with the
  occupying path, and the Host routes (`git.worktrees`, `git.worktreeCreate`) validate names,
  refuse traversal, and stay inside the workspace fence. Branch picking is a filtered list with
  subsequence matching (`fads` → `feat/ads-fatigue-control`), arrow-key selection, and occupied
  branches shown struck through with their checkout path — repositories carry hundreds of branches,
  so a native `<select>` was the wrong control. The picker now names the repository it acts on,
  offers branches that exist only on a remote (checking one out creates the local tracking branch),
  hides branches already merged into the repository base behind a "show merged" switch, drops
  `origin/HEAD`, caps the drawn rows at 300 with a "keep typing" hint for repositories with
  thousands of refs, and paints the active mode with the accent fill instead of a subtle tint.
  A branch pushed since the last `git fetch` is invisible to every Git listing, so the picker
  carries a `Fetch from remote` action and explains it when a query matches nothing; an empty
  selection now says "pick a branch" instead of claiming the repository has no local branches, and
  the merged switch hides itself when the Host does not annotate merged branches. A page refresh only
  reloads the Client half: when the running Host is older than the page, the dialog now says so up
  front (remote-only checkout is refused with that explanation instead of a raw `no such local
  branch`), and the merged switch actually hides (its `hidden` attribute was losing to a flex rule).
- **Worktree management, archive cleanup, and multi-repo workspaces.** The same workspace menu gained
  `Manage worktrees…`: it lists the sibling `<repo>-…` checkouts (plus any leftover
  `<repo>/.agents/worktrees/` entry) with their branch, path, current/locked badges, and removes
  one on request (the branch always survives; a dirty
  checkout needs the explicit "discard uncommitted changes" switch, and the main checkout or the one
  the workspace stands in is not removable). Archiving a Session that lives in such a checkout
  reclaims it automatically — only when it is clean and no other non-archived Session points inside
  it, and an emptied Workspace record is dropped with it. A workspace that is a parent of several
  repositories (a multi-repo directory, not a checkout itself) now offers both menu entries with a
  repository selector instead of hiding them. The menu decides what to offer with a directory scan
  (`git.repos`), not a `git status`: the context menu aborts a provider after one second, and a cold
  `git status` on a large repository is slower than that — which silently dropped both entries. A
  Workspace record whose directory was renamed or moved away now gets one disabled explanatory row
  (`Workspace directory is missing: …`) instead of a silently empty menu.
  Verification: `node test-host.mjs` (new branch / existing branch / occupied branch / traversal /
  checkout reuse, remove route incl. dirty/force/self/foreign, archive-reclaim policy and a real
  checkout removal, repository pool detection, merged annotation, remote-only checkout),
  `node test-client.mjs` (branch-name validation, repository labels, merged/remote picker rows),
  `node scripts/build-client.mjs`.
- **The panel's chrome was redrawn as one system instead of two stacked skin passes.** The old
  monolith (`src/client/styles.js`, ~1.2k lines) mixed a pre-token layer with a later override
  layer, so the same control could be a boxed segment in one tab and a pill in another. The rules
  now live in `src/client/css/*` (tokens, shell, editor, api, data, skills, browser) and are
  composed by `styles.js`; every color, line and radius comes from one token block mapped to
  `--dsw-alias-*`, so light and dark stay in step by construction.
- **Shell.** A flat 44 px toolbar (mode labels with a filled active pill, a quiet command field,
  ghost branch and icon actions), 37 px pill tab strip with hover-only close buttons, 26 px tree
  rows with rounded selection and a 2 px accent bar, and a compact search field replace the
  bordered chips and tab boxes. The status bar is a 24 px hairline strip.
- **Files read like a file tree, not a monospace list.** Folders are amber, TypeScript/Go blue,
  JavaScript amber, JSON green, SQL amber, Markdown neutral; `EXT_TINT` now covers ts/tsx, css,
  py, rs, images, PDFs and archives as well. File tints come from `color-mix` over the semantic
  tokens and contain no fixed hex.
- **Shared control vocabulary.** Buttons (filled / ghost / primary / danger-ghost), fields
  (hairline + 3 px soft focus ring), chips, section labels, tables, popovers, dialogs and empty
  states are defined once and reused across API, Database, gRPC and Skills. HTTP verbs are tinted
  by method; SQL grids, key/value tables and diff rows use hairlines instead of grids.
- **Craft pass.** Decorative glyph labels (`⧉ curl`, `☆ 收藏`, `⤓ CSV`, `⟳`) were replaced with
  real words or the existing SVG icon set; the Skills refresh and Database refresh are now proper
  icons. The editor's empty state gained an icon tile, dialogs and popovers share one radius and
  shadow, and focus-visible rings, caret color and reduced-motion rules were added throughout.
- **Preview tooling.** `scripts/render-readme-previews.mjs` accepts `PREVIEW_WIDTH`,
  `PREVIEW_HEIGHT` and `PREVIEW_DIR`, so the same fixtures can be rendered at sidebar width
  (430 px) as well as the 1100 px README size.

验证：`pnpm test`（manifest、contract、构建、client 1259 项、host 365 项、browser、search、nested、parent、remote 全绿）；
README 预览在 1100×760 与 430×760 下按 light/dark 重新渲染并逐屏检查；
分支卡另按 Host 的 244 px 悬停卡复现：修复前文字对比度 1.13:1（`#202329` on `#2c2c2e`），修复后分支名 13.94:1、次要文字 6.53:1；
滚动修复另用 690×1372 与 400×800 的静态页复现：修复前 `.ce-rail` 的 `scrollHeight === clientHeight`、
`scrollTop` 恒为 0，修复后 `scrollHeight 1599 > clientHeight 1283` 且 `scrollTop` 可达 200 / 300；
另加一条根布局契约守卫（删掉 `.ce-root` 的那组声明即失败）。

### packaging is verified, not assumed

- **Nested runtime directories were missing from the published tarball.** `files` carried
  `lib/host/*.js` and `src/client/*.js`, which match only top-level files: `lib/host/db/**`,
  `lib/host/drivers/**`, `src/client/db/**`, `src/client/vt/**` and friends were dropped, so a
  packed install could not load the DB or terminal code. `files` now uses `lib/host/**` and
  `src/client/**`.
- **`pnpm smoke` packs the real tarball and installs it.** `scripts/smoke-mount.sh` runs
  `npm pack` (scripts skipped so the checkout stays clean), asserts the tarball carries the
  entry points, nested runtime modules and docs, installs it into a throwaway `DSH_HOME` profile
  with `dsh plugin add`, then requires the composed profile to contain the package and its row.
- **`check-manifest` walks runtime files against `files`.** A too-narrow glob now fails the gate
  with the uncovered paths listed (negative-tested by narrowing the globs again).
- **Plugin details for the manager page.** `locale/*.json` declares `meta.detail`
  (`docs/DETAIL.md` / `docs/DETAIL.zh.md`, one text-free illustration each), and `docs` ships.
- **Docs:** `docs/dsh-compat.md` (support matrix and the five-step baseline bump),
  `docs/settings.md` (the seven Config fields, where they persist, and the decision not to build
  a custom settings page).

### other plugins can drive the workspace

- **`ctx.pluginKit` (v1).** Browser-side plugins can now ask the workspace to open a file, jump to a
  line/column, or open one file's diff, instead of reimplementing the panel or guessing tab payloads. The
  service only queues a navigation request through a small action bus (a request emitted before the tab mounts
  is replayed once), so the editor keeps owning its navigation stack, dirty drafts and LSP state.
  `registerViewer` is deliberately absent until the panel owns a viewer pipeline. Contract:
  `docs/plugin-kit-service.md`.
- Tests: 12 checks for the bus (buffer, replay, unsubscribe) and the service (version, openFile/openDiff/navigate,
  empty-path rejection); client suite 1223 passed.

### one storage table for client state

- **Every client storage key now comes from `src/client/storage.js`.** The panel used to spell out its keys in a
  dozen modules under three different naming rules, so a new store could pick the wrong scope by accident. The
  table declares each family's scope explicitly — session (navigation, browser sub-tabs), workspace (API
  drafts/history/envs, keyed by cwd) and global (layout and provider preferences) — and keeps the historical key
  spellings, so existing installs keep reading the same data. `migrateKey`/`readJson`/`writeJson`/`readFlag`
  give the rest of the client one implementation for the try/catch dance.
- `apistore.js` keeps exporting `apiKey`/`legacyApiKey`/`workspaceScope` (now delegating), so its callers did not
  change. Tests: 14 storage checks (scope isolation, historical names, collision safety, migration).
  Verified with `node test-client.mjs` (1211 passed) and `node scripts/build-client.mjs`.

### the private API answers with codes and only its own page

- **Failures carry a stable code and an HTTP status.** The Host API used to answer HTTP 200 with a bare string
  for every failure, so callers could not tell a bad argument from a conflict or a missing file. Failures now
  map to a closed code set with the matching status (`bad-request` 400, `forbidden` 403, `not-found` 404,
  `method-error` 405, `conflict` 409, `too-large` 413, `unavailable` 503, `internal` 500), and file-system
  errno values map onto the same codes. The historical `error` string stays in the envelope, so existing
  client code (and older bundles) keep working while new callers branch on `code`. See `docs/host-contracts.md` §2–§3.
- **Every request is gated on the Host connection policy.** The route prefix now asks the Host's `connection`
  service first. A browser-shaped request (any of `Origin` / `Sec-Fetch-Site` / `Cookie`) that the policy rejects
  gets 403; a local CLI caller (none of those headers, loopback Host) still passes, so the documented `curl`
  workflow keeps working, and hosts without the service fall back to a loopback Host-header check. Contract §4.
- **Saves are atomic.** A file save writes a sibling dot-prefixed temp file, copies the target's mode,
  re-checks the editor's `baseMtime` when the rename lands, then renames over the target; failures unlink the
  temp. A kill or a full disk leaves either the old bytes or the new bytes, never a truncated source file. §6.
- **Two guards run before the suite.** `scripts/check-manifest.mjs` (exports/files entries exist, bundle patch
  name/id, patch config keys exist in `Config`, client bundle module id, zh/en key parity) and
  `scripts/check-contract.mjs` (API prefix parity across host/client/bundle, unique namespaced route keys, every
  `ApiError` code declared, no ad-hoc 200 failure envelope). Wired into `pnpm check` and `pnpm test`, plus the
  new `AGENTS.md` red lines and `docs/host-contracts.md`.
- **Tests:** 22 new host checks — error code/status table, caller fence (fallback and authoritative), atomic
  write (content, mode, no temp leftovers, conflict). Verified with `node test-host.mjs` (325 passed),
  `pnpm check`, and the full `pnpm test`.

### the database tab opens with a live connection

- **Fix: the panel went blank as soon as a connection existed.** The rail's live-connection branch read a
  `schemas` map it never received, so `renderRail` threw while rendering and the host showed an empty tab. The
  workbench now passes `schemas` through, and a regression test renders the rail with a live SQLite connection.
- The same split had left three action bindings out of the view/state surface: the SQL Explain button
  (`runExplain`), Add Row (`insertRow`), and Import (`importRows`) referenced names that were not in the
  destructured view object or the `useWorkbench` return. They are wired again, and the ER dialog's
  `openTableTab` now resolves the table from the active schema and calls `openTable` instead of throwing.
- `QUERY_PAGE` moved to `db/format.js` so the view and `useTabs` share one value; `tsc --checkJs` now reports no
  unresolved names across the client modules.
- **Schema errors are per connection, and success clears them.** The rail used one global `schemaError`, so a stale error from one connection was painted under whichever connection was active (and survived a successful table read). Errors are now keyed by connection id, shown only under that connection, cleared by a successful schema load, and cleared by a successful table/SQL read through `onConnectionOk`.
- **A closed MySQL socket reconnects once.** mysql2 reports `Can't add new command when connection is in closed
  state` after the server's `wait_timeout` or a cancelled statement. The module runner now watches the socket,
  rebuilds the session on the next schema/page/query call, and retries exactly once; user-requested close/cancel
  still keeps the connection closed. A host test simulates the closed error and asserts a fresh connection serves
  the read.

### the terminal keeps up with long output

- **The screen is a ring with stable row identities.** The old buffer used `Array.shift()` for every scrolled
  line and grew an object graph without a byte budget; 20k retained rows made scroll cost linear, and a
  200×50×1000 screen retained ~107 MiB. Rows now carry a monotonic `seq`, a full-screen scroll appends/evicts
  one row, and a 10 MiB byte budget keeps the primary buffer bounded (1622 rows at 200 columns in the benchmark).
- **Damage replaces `dirtyAll`.** Cell writes mark one row; a full-screen scroll records a scroll op instead of
  invalidating every row. The painter rotates the existing row elements (`stats.movedRows`) and repaints only
  the newly exposed rows, so `cat`/`yes` no longer rebuild the whole viewport.
- **Width changes reflow.** `Buffer.resize()` used to truncate each row and pad the rest, permanently losing the
  right-hand side when the sidebar moved. Logical lines are now rebuilt at the new width, wide glyphs stay
  intact, the cursor is mapped through the rewrap, and trailing padding is not pushed into scrollback.
- **Scrollback is readable while output continues.** `apply()` no longer forces `offset = 0` on every frame; the
  viewport anchors to a row `seq`, so new output extends the offset instead of yanking the reader to the bottom.
- **Reconnect is a clean baseline.** `screen.reset()` now clears a parser left mid-CSI/OSC/charset, so a snapshot
  cannot be swallowed as payload; alternate-screen entry resets DECSTBM margins and origin instead of inheriting the
  primary screen's. A shrink with full scrollback subtracts the evicted rows when restoring the cursor, and region
  scrolls keep `seq` addressable after inserting a fresh row in the middle.
- **Row identity is unique across both screens.** The alternate buffer starts in a disjoint seq namespace, and a
  body mode listener clears selection when `?1049` switches screens; a stale primary selection cannot retarget an
  alt row. Region scroll/IL/DL no longer rely on contiguous seq arithmetic.
- **Search and a real scrollbar.** `⌘F` (`Ctrl+Shift+F` on Windows/Linux) opens an in-terminal literal search with
  smart-case, all-match highlights, current-match emphasis and `Enter`/`Shift+Enter` navigation; the scrollbar
  overlay is draggable and does not change the column count. OSC 8 links are underlined and open on
  `Cmd/Ctrl+click` behind an http/https/mailto allowlist.
- **Protocol fixes:** `?2026` synchronized output defers paint (with a 150 ms escape hatch), IRM (`CSI 4h/l`)
  finally inserts, DECSCUSR keeps its steady/blink bit, `?1004` focus reports, `?1007` alternate scroll and
  `?9` X10 mouse are tracked, and OSC 7/8 are parsed. ZWJ emoji, flags and skin-tone modifiers use grapheme
  width; plain CJK still takes the fast path.
- **Light/dark ANSI palettes and a screen-reader mirror.** The renderer now resolves the 16-colour ANSI set
  against a Tango-flavoured light palette when the host theme reports `colorScheme: "light"`, while the default
  foreground/background follow the host CSS tokens. The pane publishes a visually hidden `<pre>` mirror of the
  visible screen (throttled to 600 ms) for screen readers, and reduced-motion preferences stop cursor/notice
  animations.
- **OSC 133/633 shell integration.** Prompt/command/output/exit marks now drive `⌘/Ctrl+Shift+↑/↓` prompt jumps and
  `⌘/Ctrl+Shift+Y` last-command-output copy; a failed or long command raises a notice. Marks are pruned with
  scrollback eviction and cleared on snapshots/alternate-screen switches. When the page is hidden and system
  notification permission was already granted, bells/OSC notices/command results also go to a native notification
  (permission is never requested automatically).
- **Copy mode and in-pane notifications.** `⌘/Ctrl+Shift+Space` enters a tmux-shaped copy mode with h/j/k/l, w/b/e,
  W/B/E, {/}, PageUp/PageDown, g/G, 0/$, v/Space selection and y/Enter copy; it never types into the shell, keeps
  working while output continues, and clamps to a stable row when history is evicted. BEL and OSC 9/777 now surface
  as a rate-limited in-pane notice instead of being counted silently.
- **Large paste no longer detaches the terminal.** Pastes are split into adaptive ~4 KiB chunks and paced so the Host's
  unacknowledged-input window can drain; bracketed-paste markers stay outside the chunks. The old path sent one
  write that the Host refused above 64 KiB, and a synchronous chunk loop could still exceed the cumulative budget.
- **React sees chrome only.** `termtab.js` derives a store that omits `render`, so output frames do not re-render
  the tab; hidden tabs parse but do not paint, and their damage collapses to one full repaint. The body consumes
  raw frames directly and acknowledges after parsing.
- **Tests and benchmark:** 67 new terminal checks (ring/damage/reflow, grapheme width, protocol modes, OSC 8/7,
  chunked paste, search geometry, renderer scroll stats, body search/paste/focus/scroll-anchor/hidden-tab) plus
  `scripts/bench-terminal.mjs` (`pnpm bench:terminal`) for the numbers in `docs/terminal-design.md`.

### the branch next to the workspace, live

- **Fix: the chip never appeared.** The real cause was mundane: `src/client/index.js` registered the chip but never
  imported it, so the slot component threw `ReferenceError` inside the host's error boundary and the feature
  vanished silently. The first version also read the workspace from `ctx.inject(["sessions"], …)`, a client service
  no installed package provides; the slot contract passes `useSessions` + `sessionId` instead, which is what the
  chip now uses. A new test calls the client entry's `apply` against a plugin context and asserts the registration
  exists and renders — that is the guard for this whole class of "registers but references a missing import". The slot contract passes every occupant
  `useSessions` plus `sessionId`; the chip now resolves the workspace from those props, and the client manifest
  declares `@deepseek-ai/dsh-client-ui-workspace` so the panel that declares the slot is loaded first.
- **A branch chip in the sidebar.** The Host's workspace list exposes per-session rows (`sidebar.session.row.trailing`)
  but no slot on the project header, so each session row of a repository now shows `⎇ branch`, resolved from that
  session's workspace. One shared poll per workspace means ten rows cost one probe, and the probe is a single
  `git rev-parse` (the new `git.branch` route) rather than a full `git.status`.
- The chip refreshes every 4 s and on window focus, so a checkout appears without a reload; a detached HEAD says so
  instead of printing `HEAD`; a non-repository workspace renders nothing.
- **The row cell is icon-sized, so the full name cannot live there.** The host's contract puts the leading seat in a
  16px cell and the trailing seat in a narrow icon strip (that is why the chip clipped even at `min(26em, 62%)`).
  The chip's font is 7.5px (it was 9.5px) so ~24 characters fit the host's ~110px icon strip without the CSS
  ellipsis cutting the tail; the chip sizes to its content instead of a percentage cap.
  The chip now keeps the **ending complete**: when the part after the last `/` fits it is shown alone
  (`feat/checkout-panel` → `checkout-panel`), otherwise the front is cut at a separator (`…match-api`), so two
  branches that differ in their tail never look identical. The **complete name moved to the session hover card** —
  `sidebar.session.row.hover`, the host's text area between the relative time and the status line.
- Tests: the route (branch + non-repo), the chip (branch shown, workspace-scoped request, live update after a
  switch, disappears outside a repo, detached label, unmount stops the poll, rows of one workspace share a poll).

### the last domain hook, and what the split now looks like

- `db/hooks/use-mutations.js` owns every grid write (cell update, row delete with its two-click confirm, row insert,
  pasted import) plus the execution-plan modal. They share one rule — "addressed by the primary key, then reload
  the page" — and one place now states it.
- **Unit tests**: primary key derived from the schema, UPDATE with the key, delete arming then deleting, insert
  closing the modal, empty insert reporting instead of running, pasted import counting rows, parser errors
  bubbling back, plan success and failure, and a query tab (no primary key) refusing edits.
- The panel's client side is now: `db.js` (54 lines, public face) + `db/view.js` (markup) + six domain hooks
  (`useWorkbench` composes them, 293 lines of glue) + three presentational modules (`rail`, `grid`, `dialogs`).
  Client checks: 1102.

### the connection dialog becomes a hook, and the workbench a composition

- `db/hooks/use-connect-wizard.js` owns the two-step dialog: form state, the pick-step filter, pasted-address
  parsing, the Test action and Connect. Its two world-effects are callbacks (`saveDraft`, `onConnected`), and the
  profile it edits is reported through `onEditProfile` — so the wizard never imports the profile store or the
  connection list.
- `editingProfileId` moved into `useProfiles` (it is a profile-write concern, and it was the reason the two hooks
  would have had a cycle). The wizard only announces which profile it filled.
- **Unit tests** (probe component, `fetch` stubbed): picker start, URL fill, unreadable paste, SQLite path,
  engine switch port default, failed and successful Test text, failed connect keeping the dialog open, success
  handing the connection over and saving the draft, and a saved profile filling the form plus marking the edit.
- `useWorkbench` is now 365 lines: a list of hook compositions and the cross-domain glue (DDL refresh, disconnect
  cleanup, mutations). The panel's behaviour is pinned by 1090 client checks.

### connection recovery and the driver catalog become hooks

- `db/hooks/use-connections.js` owns the live-connection list and **recovers it on mount** — that recovery had been
  lost in an earlier mechanical split, which is exactly the regression a hook test catches. Duplicates of one
  profile are folded by disconnecting the extras, and the first connection becomes active.
- `db/hooks/use-drivers.js` owns the catalog, the project-module permission (persisted), the install action and the
  CLI-command copy. The panel's dialogs read one `dbxState` object that merges import progress and install progress.
- **Unit tests per hook**: connections — recovery on mount, duplicate folding, active default, disconnect removing
  the row and clearing the active id; drivers — mount probe, permission carried into the probe, install posts the
  package and workspace, install re-probes with `refresh`, a failed install reports the error, copy uses the
  clipboard and says so.

### two more domain hooks, each with its own tests

- `db/hooks/use-profiles.js` owns the saved-connection list, the revision guard (a save carries the revision it
  read so two windows cannot clobber each other), per-row errors and the save/forget actions. It takes
  `onNotice` instead of touching the panel's notice, and `editingProfileId` so a save updates instead of duplicating.
- `db/hooks/use-tabs.js` owns the tab list: opening a table (one first-page fetch per tab), server-side paging and
  sorting, query tabs, running/paging SQL, cancellation (including the closed-connection case), history and export.
  It receives `refreshSchema`/`setConnections`/`onNotice`, so it never reaches into the other domains.
- **Unit tests per hook** (probe component, only `fetch` stubbed): profiles — mount load, revision on save,
  computed label/port, password inclusion, prepend, edit-in-place, failure keeps the list, absolute SQLite path;
  tabs — first page fetched once, paging offset, query binding, history dedupe, DDL refresh, failed query,
  cancel closing the connection.
- Writing the tab tests changed one behaviour for the better: a failed statement is now recorded in history (with
  `ok: false`) instead of vanishing, because the next attempt usually starts from what went wrong.

### first domain hook out of the workbench, with its own tests

- `db/hooks/use-schema-cache.js` owns the rail's tree data: the per-connection schema map, expansion, the last
  load error and the table-name filter. It takes `onSelect`/`onNotice` callbacks instead of touching `activeConn`
  or the notice, so it is testable on its own. `useWorkbench` composes it and re-exposes the same names, so no
  view changed.
- **Unit tests for the hook** (through a probe component, with only `fetch` stubbed): a load stores the tree and
  expands the instance, the active schema is exposed, a database with no tables is loaded when selected, the
  selection moves the workbench target, PostgreSQL refuses with its explanation and no request, the filter narrows
  names and hides empty databases, and a failed load keeps the previous tree and reports the error.
- Writing those tests found a real regression from the scripted split: `setDriver` had its whole form replaced by
  the hook's state map (switching engines wiped host/name). Fixed, with a regression test that switches the engine
  through the picker and asserts the other fields survive and the port follows.

### migration and install leave the facade

- `db/migrate.js` (dbx import) and `db/install.js` (`npm install --no-save` of a whitelisted driver) are their own
  modules; `db/profile-source.js` holds the injected saved-connection service so both the routes and the migration
  can reach it without an import cycle. `lib/host/db.js` is 524 → 460 lines and is now only routes, wiring and
  re-exports.
- The structure guard covers the new modules (no upward imports, doc comment first line).

### the layering is now enforced, not just documented

- **`test-structure.mjs`** (wired into `pnpm test` and CI) asserts the module map: views never import the Host
  API, the layout modules hold no hook state, the Host package never imports its own facade, every split module
  starts with a doc comment, and `db.js` keeps exporting the public surface.
- Writing the guard found a real leak: the database view called `api("db.explain")` and ran two inserts inline.
  Those became `runExplain` / `insertRow` / `importRows` actions on the state owner, so the view is markup again.
- Hoisted `serverTarget` out of `connect` (it had been a nested helper since the TLS/tunnel change).

### the database panel, split along its seams

No behaviour change; the files now match the responsibilities.

- **Host**: `lib/host/db.js` (970 → 534 lines) keeps the facade — connect ladder, profiles, routes — and delegates to
  `db/registry.js` (the live-connection map), `db/operations.js` (schema/rows/query/columns/explain),
  `db/cli.js` (the mysql/psql adapters) and `db/sql.js` (pure quoting and parsing). Imports only point downwards;
  adding an engine no longer means editing the workbench.
- **Client**: the 1763-line `db.js` is now a 54-line facade plus six modules —
  `db/state.js` (`useWorkbench()`: every hook, effect and action, the single state owner),
  `db/view.js` (`renderWorkbench(wb)`: pure markup), `db/rail.js` (`renderRail`),
  `db/grid.js` (`ResultGrid` + virtualization/editing), `db/dialogs.js` (the five modal
  surfaces), `db/format.js` (formatters and SQL text) and `db/meta.js` (categories, colours, ports).
  `DbView` is now `renderWorkbench(useWorkbench(props))`, so rendering is a pure function of the
  state object and every caller still imports from `db.js`.
- `docs/database-panel.md` records the module map, the dependency direction and the extension points (new engine,
  new SQL helper, new saved-connection field).

### Run returns a page, not the whole table

`select * from chat_telemetry` shipped **12.3 MB** of JSON and took ~3.5 s on the Host before the panel could draw anything: 2584 rows × 30 wide columns.

- **SELECTs are paged on the server**: the statement is wrapped as `SELECT * FROM (<sql>) AS __ce_page LIMIT n OFFSET m`, one page (200 rows) per Run, with `hasMore` telling the panel there is a next one. Measured on the same table: 12.3 MB → ~1 MB for a page.
- **A pager under the result** (上一页 / 下一页 with the current row range) replaces "give me everything and hope".
- **Writes are untouched**: only statements that start with `select`/`with` and contain no `;` are wrapped, so `INSERT`/`UPDATE`/`DELETE` still run as written.
- The result header no longer squeezes the 导出 button into a vertical `导 出`.
- Regressions: a 300-row table pages 200 + 100 with the right offsets, and a `DELETE` is not wrapped.

### the table page is editable

The grid could only read. It now edits, inserts and deletes, with the primary key as the safety rail.

- **Edit a cell**: double-click it, type, Enter to save, Esc to cancel. The statement is `UPDATE <db>.<table> SET col = … WHERE pk = …` — a table without a primary key refuses the edit instead of rewriting every row, and says so next to the toolbar.
- **Insert a row**: 「＋ 新增行」 opens one field per column; empty fields are omitted so the database's defaults apply.
- **Delete a row**: the ✕ in the row gutter arms on the first click and deletes on the second, again addressed by the primary key.
- **A new query tab can pick a saved connection**: the selector used to list only *open* connections, so with none open it was an empty menu that did nothing. It now lists saved connections beneath the open ones, connecting (or asking for a password) when chosen.
- Regressions: the three SQL builders (quoting, per-driver identifiers, primary-key addressing, empty inserts), inline edit via double-click + Enter, the delete button's row index, and the insert dialog's per-column fields.

### the host refuses to open a second connection for one profile

- `db.connect({profileId})` is now **idempotent**: if a live connection already belongs to that profile it is returned as-is (`reused: true`) instead of creating another. The client-side focus/dedupe stays, but correctness no longer depends on the client being current.
- The SQLite branch had lost its `profileId` on the record during the worker refactor; it is back, which is what made the reuse check miss local databases.
- Regressions: connecting the same profile twice returns the same id and leaves exactly one live connection.

### one live connection per saved connection

The rail showed ten rows for four databases. Every click on a saved connection opened a *new* host connection, the client appended it, and a page refresh forgot the ones it had opened — so they piled up invisibly and reappeared on the next click.

- **A connection remembers its profile** (`profileId` in `db.connect`'s result and in `db.connections`); clicking a saved connection that is already open now focuses it instead of opening a second one.
- **The client rebuilds the list from the Host on mount** (`db.connections`), so a refresh shows the live connections rather than an empty rail, and folds duplicates of the same profile by disconnecting the extras.
- Cleared the accumulated state on the running Host: 23 live connections → 4.

### the blank tab and the database that would not switch

Two real defects, both found after the previous "fix" did not change what the screenshot showed:

- **The database tab had no label because its title component returned `null`.** A registered `sidebar.right.pane.tab.title` slot *replaces* the host's fallback (`tab.title`), so `DbTitle() => null` produced a tab with an icon-less, text-less label and only a ✕. It now renders the database glyph plus the tab title (falling back to 数据库).
- **Clicking another MySQL database did nothing because only the current one was ever introspected.** Databases other than the connection's own were listed with `tables: []` and no handler loaded them. `db.schema` now accepts `{database}` and introspects that schema on demand, the rail loads it when the database is clicked, and table pages qualify their queries (`\`db\`.\`table\``) so a table from another database is actually read from that database. PostgreSQL cannot switch databases on an open connection, so that case now says so instead of silently doing nothing.
- Regressions: the tab title renders a label for a resolved, empty and absent title; the rail's database row is a button.
d — a migrated connection asks for its password

- A saved connection with no stored secret (every dbx import) now **opens the dialog with its fields filled and a line explaining why**, instead of calling connect with an empty password and failing with "Access denied".
- Saving from that dialog **updates the same profile** rather than creating a near-duplicate: the dialog remembers which profile it is editing.

### installable drivers, selectable databases, a title that never empties

- **Driver manager can install**: a missing module implementation has **安装** (runs `npm install --no-save <pkg>` in the session workspace through the new `db.driver.install` route, whitelisted, then re-probes), and a missing CLI implementation has **复制命令** so the `brew install …` line is one paste away. Installing never rewrites the project's `package.json`.
- **Clicking a database switches to it**: the rail's database row used to be a label with no handler, so picking another database did nothing. It is now a button that selects the database for the connection (highlighted) and folds/unfolds its tables; a table click moves the selection to its database.
- **A tab title can no longer be empty**: the host snapshots `title(address)` when a tab is created, so a locale that had not loaded produced a blank tab label for the tab's whole life. Every definition now falls back to a literal name (`数据库`, `技能`, …) when the locale key is not available yet.
- Regressions: a saved connection keeps its label as the instance name; the database row is a selectable button.

### the rail is one tree: instance → database → table

The rail listed live connections in one section and the objects of *whichever* connection was active in another, so the instance you just connected appeared twice (as a saved name and as `host:port`) and only one database tree existed at a time.

- **Instances are the tree**: each connection is an expandable node containing its databases and tables; the separate 对象 section is gone. Expanding an instance loads its schema on demand, and the search box filters table names across every expanded instance.
- **A saved connection keeps its name**: connecting by profile id now labels the instance with the saved label instead of `host:port`; the address stays in the tooltip.
- The table state (active tab, expanded columns) is keyed by connection, so two instances with a table of the same name no longer collide.
- Regressions: a profile-backed connection reports its saved label as the instance label.

## 2.4.0 (2026-11-23)

The database panel stops needing anything installed: the plugin now ships `mysql2` and `pg` as its own dependencies, so a fresh install connects to MySQL and PostgreSQL without a system client. The connection dialog becomes dbx-shaped (engine picker, four tabs, TLS, SSH tunnels, colours, notes), and existing dbx connections can be migrated in one click. The editor opens references on click.

### bundled drivers: install the plugin, get the driver

- `mysql2` and `pg` are now real dependencies (`package.json`), resolved from the plugin's own `node_modules`. A server driver is **ready out of the box**; the CLI client becomes an explicit choice (`clientPath`) and the project's own copy still needs permission.
- The adapter loads `mysql2/promise` rather than the callback build — using the wrong entry made every `await connection.query(...)` fail with the "you have tried to call .then()" error.
- Verified on this machine: `db.drivers` reports `mysql2@3.24.6` / `pg@8.23.1` as ready modules, and connecting to a dead port surfaces the driver's own `ECONNREFUSED` instead of "install a client".

# Changelog

### migrate the connections from dbx

Nobody wants to retype five hostnames. The 驱动 dialog now has **从 dbx 迁移连接**: it scans dbx's own `dbx.db`, shows what it found, and imports on a second click.

- **Read-only, preview first**: `db.import.dbx` opens `~/Library/Application Support/com.dbx.app/dbx.db` (or the platform equivalent, or a path you pass) with `readOnly`, lists every connection, and writes nothing until `apply: true`.
- **What moves**: name, driver (mysql/mariadb/postgres/sqlite), host, port, user, database, colour, SSL flag (→ `sslMode: required`) and URL parameters (stored in the profile's `options`, so the connection reopens with them).
- **What cannot**: the password. dbx encrypts secrets with a key its own app owns; the import reports how many connections had one instead of silently importing them password-less.
- **Re-import is safe**: a connection already present (same label, host, port, database) is skipped, so running it twice does not double the list.
- **Unsupported engines are reported, not dropped silently** (redis, mongodb, …), and a corrupt row says "unreadable config" rather than failing the whole import.
- Regressions: a fixture dbx database with four rows (two importable, one redis, one broken), field mapping, SSL/colour/URL-parameter carry-over, the password count, apply creating exactly two profiles, the second apply importing zero, and the dialog's preview strip.

### the wizard's chrome, fixed

The first pass reused the panel's tab-strip class names, so the connection tabs inherited the query-tab styling (boxed, cramped) and every wizard rule I wrote was skipped by a name guard. Three other things read as broken in the same screenshot.

- **The four tabs are their own component** (`.cedb-wtabs` / `.cedb-wtab`): a quiet segmented bar with a hover state and an accent underline for the active one, plus a dot when TLS or a tunnel is configured.
- **The header no longer wraps**: title, engine chip and close stay on one row, and the chip truncates instead of pushing the ✕ to a second line.
- **The colour swatches are uniform**, with the "no colour" option drawn as a slashed ring rather than an oversized empty circle.
- **One reason, not a pile of them**: the driver catalog used to join every implementation's complaint (`mysql2 is not resolvable here · mysql client not found — …`). It now picks the actionable sentence, and the dialog shows it on one ellipsized line instead of a red paragraph.

### TLS, tunnels and the engine picker: the dbx dialog, made real

- **Engine picker with search and categories**: the first step filters like dbx's — a search box plus 全部 / 关系型 / 文件 chips — and every card says which implementation will run or why it cannot.
- **Four tabs on the connection step**: 连接信息 (name, colour, host/port, user, password with reveal, database, URL parameters, note), **TLS/SSL** (mode: default/disabled/preferred/required/verify-ca/verify-full, plus CA/cert/key paths), **隧道/代理** (jump host, port, user, key path, local port), and 高级 (client binary, project driver).
- **TLS is wired, not decorative**: the CLI drivers get `--ssl-mode` / `--ssl-ca|cert|key` and `PGSSLMODE` / `PGSSLROOTCERT|CERT|KEY`; the JS drivers get a real `ssl` option with the CA/cert/key files read for them.
- **SSH tunnels are real** ([lib/host/tunnel.js](<lib/host/tunnel.js>)): a free loopback port, `ssh -N -L … -o ExitOnForwardFailure=yes -o BatchMode=yes`, a readiness probe, and a clear error when it does not come up. The plugin never reads the private key; `ssh` does. The tunnel is torn down with its connection.
- **Profiles keep the new fields** (colour, note, and an `options` bag for TLS/tunnel/client settings), so a saved connection reopens with everything it was created with.
- URL parameters are honoured by the module drivers (`charset`, `application_name`); the CLI path ignores them, which the field's hint says.
- Regressions: tab content, TLS mode + tunnel reaching the connect payload, tunnel validation without a jump host/target/port, an unreachable tunnel reporting the ssh reason, and a profile round-tripping colour, note and options.

### the new-connection dialog is a wizard

The single address field made the user type a scheme the dialog already knew, and put every field behind an "advanced" disclosure. It now follows dbx's shape.

- **Step one picks the engine**: one card per driver, with the implementation that will run and the reason when it cannot. No fields until an engine exists.
- **Step two is the connection**: an optional URL field that *fills* the fields below (a paste is a shortcut, not the only input), plus name, colour tag, host/port (the port follows the engine), user, password with a show/hide toggle, database, note, and the client-binary / project-driver options. `保存并连接` and `上一步` replace the single ambiguous action.
- **Names, colours and notes persist** with the saved connection (`db.profile.save` gained `color` and `note`), so two servers called "prod" are distinguishable in the rail.
- The scheme (`postgres://`, `mysql://`) is implied by the engine — typing it is no longer required anywhere.
- Regressions rewritten for the flow: three cards with reasons, fields hidden until chosen, the port following the engine, a paste filling the fields, a bad paste explaining itself, and the connect payload carrying what was typed.

### clicking a symbol opens its references

The reference-count chip was one click too many: clicking a function asked "where is this used?" and the answer was a number you then had to click.

- **A plain click on an identifier opens the reference list directly** (definition + references in one request pair). ⌘/Ctrl-click still goes to the definition, and a click on blank space closes the list.
- The list opened by a click **does not take focus**, so the caret stays in the editor and typing keeps working; a deliberate open (⇧F12, the toolbar ⌖, the palette) focuses it so the arrow keys and Enter work.
- The intermediate "N 个引用" chip and its CSS are gone.
- Regressions: a plain click asks for definition and references and opens the list with every returned row; the click-opened list reports `focus: false`; blank space still dismisses.

### the inline create row has a way out

Clicking "+" in the file tree by accident left a name field with no visible escape: Escape only worked while that input held focus, and clicking elsewhere did nothing.

- The row now carries **✓ and × buttons** with real labels (`创建（Enter）` / `取消`), so the way out is visible, not memorised.
- It is a **transient layer**: clicking anywhere outside, or pressing Escape with focus elsewhere, cancels it — the same dismissal every other popup in the plugin uses.
- `TreeInputRow` is exported so the contract is tested directly: both buttons render with labels, × and Escape cancel, ✓ and Enter confirm with the typed value, and typing is reported.

### the module rung is real

The driver ladder described a project-local `mysql2` / `pg` but only the catalog knew about it: a connection always went through the CLI. Now it connects through the module when the user allows it.

- **`lib/host/drivers/module-runner.js`** implements the same `Runner` contract as SQLite: `query` (rows as arrays, writes report affected rows), `rows` (paged, ordered, filtered, with a total), `columns`, `schema` (databases, tables, columns, foreign keys) for both `mysql2` and `pg`. Values arrive as their real types and the connection is a single session, so `BEGIN … COMMIT` spans statements.
- **It runs in the connection's worker** (`db-worker.js` now takes `kind: "module"`), so a driver that blocks or crashes costs one connection, not the Host. Cancelling ends the connection, same as SQLite.
- **Opt-in, per design**: the dialog's "use the project's own mysql2 / pg" checkbox (remembered) sets `allowModule`; without it the catalog reports the module as *found but not permitted* and connect uses the CLI.
- **Every operation now dispatches on the runner, not on the driver id** — that was a real bug the new path exposed: a module-backed MySQL connection still took the CLI branch and tried to spawn `mysql`.
- Verified with a fake `mysql2` package in a scratch workspace: `impl: "module"`, reads, affected rows, schema with PK, and the CLI fallback when permission is off.

### The 驱动 button no longer white-screens

`DriverManager` had one parenthesis too many: the card's header closed a level early, so `driver` was referenced outside its map callback and the render threw `ReferenceError: driver is not defined`. A render throw blanks the whole plugin panel, which is exactly what "点击驱动就白屏" was. The component is now built from plain locals instead of nested expressions, and **all four dialogs are rendered in tests** (driver manager, ER, plan, import) so a crash in any of them fails the suite instead of the UI.

## 2.3.0 (2026-11-20)

The database panel reaches dbx parity on everything except its embedded AI chat — data transfer, a driver manager, an ER diagram and execution plans — the agent gets read-only database tools, and the gRPC pane stops clipping its own invoke button.

### the invoke button stays put, and the database panel gains transfer, drivers, ER and plans

### gRPC: invoke disappeared after the first call

The request pane was rendered as a plain `.cerpc-pane`, so the CSS that makes it content-sized (`.cerpc-request{flex:0 1 auto}`) never applied. It shared the body 50/50 with the response and clipped its own overflow — the metadata row and the **调用** button were the part that fell off once a response arrived. The pane now carries the class, is capped at 62% with only the body shrinking, and its actions are `flex:none`, so the button is always reachable.

### Data transfer (`.cedb-export` menu + Import)

- **JSON / SQL INSERT / CSV**: the result menu exports rows as objects, as driver-correct `INSERT` statements (backticks for MySQL, `''` escaping, chunked every 100 rows) or CSV; JSON and SQL go straight to the clipboard.
- **Import** takes pasted CSV (first line is the header, quoting honoured) or a JSON array, previews `N columns · M rows`, and inserts through the ordinary query path — so a write is still visible to the user and still reports its error.

### Driver manager (`db.driversButton`)

A dialog listing every logical driver with the implementation that will actually run, its **capability chips** (`transactions`, `changes`, `typedValues`, `streaming`, `cancel`), and each implementation's location or install note — plus the existing re-detect.

### ER diagram and execution plans

- The schema now carries **foreign keys** for all three drivers (`PRAGMA foreign_key_list`, `information_schema` for MySQL and PostgreSQL), so the ER dialog draws real edges: tables as boxes on a grid, foreign keys as curves, a box opens its table.
- **执行计划** runs `EXPLAIN QUERY PLAN` on SQLite and renders the parent/child tree, or a tabular `EXPLAIN` on MySQL/PostgreSQL. The statement is never executed.
- Regressions: schema foreign keys, a plan that returns a tree without running anything, export formats and quoting, CSV/JSON parsing, the ER graph dropping an edge to a missing table, layout edges, plan nesting, and the request pane class.

### the database panel gets the agent, and the tab says what it points at

dbx's window has a tree, a data workspace with context chips, and an assistant. The first two are layout; the third is where a plugin inside DSH must not copy: dbx ships its own model client and key, while DSH already *is* the assistant.

- **Two read-only agent tools**: `db_describe` (open connections, databases, tables, columns with PK/NOT NULL) and `db_query` (a single `SELECT`/`WITH`/`SHOW`/`DESCRIBE`/`EXPLAIN`/`PRAGMA` against an open connection, default 200 rows). Writes are refused with that reason, and both explain "no connection is open" instead of failing obscurely. So the AI column becomes the conversation you already have: ask it in plain language, it describes the schema first and then queries — same session, same provider, no second chat window.
- **Context chips above the editor** say what the tab is pointed at: connection, database, table, column count, row count.
- **Empty results are actionable**: a table page offers "table data needs a reload" with a Refresh button (the dbx message), and a query tab offers Run instead of a bare sentence.
- Regressions: the tools are registered, describe reports real columns with PK, query reads rows, a write is refused and leaves the data untouched, and no-connection is explained.

### the chooser floats instead of shoving the workspace sideways

Opening the `.proto` list shifted the whole app: a 560px absolutely-positioned panel inside a ~280px toolbar cell made the workspace overflow horizontally, and the layout scrolled to reveal it.

- The list is now **fixed to the viewport**, measured from the field's rectangle when it opens and clamped so its right edge stays inside the window (`width = min(560, viewport - left - 16)`).
- It closes on scroll or resize, so it can never drift away from the field it belongs to.
- The "no `.proto` files here" state now says what to do instead: paste a path, or use Discover to ask the server for its schema.
- Regressions: the panel carries the floating class with the computed geometry, and the empty state names both alternatives.

### the dialog stops shouting, and the empty gRPC pane becomes one card

Two interaction problems, both visible in one screenshot: a connection dialog that displayed every field and an error before anything was typed, and a gRPC pane that spent a whole screen showing three separate "nothing here" messages.

### Connect dialog

- **Half-typed addresses are not errors.** The verdict ("unrecognised address") now appears when the field is left, not on the first keystroke — typing `postgres://` character by character used to flash an error the whole way.
- **Manual fields are progressive again.** They appear when "fill the fields by hand" is chosen, instead of expanding because the address was momentarily unparseable.
- **Opening the dialog starts clean**: a stale error or test result from a previous attempt no longer greets you.
- **Saved connections are offered at the top** as chips; picking one fills the form, so reconnecting is one click instead of retyping an address.
- **Three labels were rendering as raw keys** (`db.clientPath`, `db.testAction`, `db.testOk`) because the strings were never added to the locale; both languages are back to 728 keys with exact parity.

### gRPC pane

- **One onboarding card replaces the empty rail, the empty request box and the empty response pane**: what to do, two buttons (choose a file / discover the schema) and the `.proto` files this session already called.
- The response pane's own empty state is an inline note instead of a paragraph floating at the bottom of a blank area.
- Regressions: the onboarding card replaces the panes, offers both entry points, opens the chooser, and the dialog keeps manual fields hidden until asked for while delaying the address verdict to blur.

## 2.2.0 (2026-11-20)

The gRPC field becomes something you can use without knowing its syntax — pick the scheme, pick the `.proto` file — the editors grow with their content, and the driver layer gains the catalog that makes a project-local `mysql2`/`pg` the preferred implementation.

### the chooser only offers `.proto` files

The list was showing `.gitignore`, `README.md` and every other file, because the running Host predates the `suffix` parameter — the panel asked, the Host ignored it.

- **The filter is applied on both sides.** The Host still filters before its limit (so 200 `.proto` files are not lost to unrelated matches), and the panel filters what it receives as well: an older Host can no longer fill the list with the wrong files.
- **Directory paths render correctly again**: the right-to-left truncation trick mangled the separators (`/docs/assets/…` came out as `/docsassets…`); the directory is now truncated on the right, with the file name always intact.
- With no query the list is sorted (walk order looked random); a real query keeps the host's relevance ranking, so path-fuzzy search behaves as before.
- Regressions: non-`.proto` rows never reach the list even when the host returns them, and the footer counts the filtered matches.


### the proto chooser is readable

The picker inherited the width of the field it hung from (about 280px), so every path was clipped and the list read as noise.

- The panel is now **wider than its anchor** (`min(600px, 100vw - 40px)`), rows are 12.5px with a 26px minimum, and the list is 340px tall.
- A row splits into **dimmed directory + full-strength file name**: truncation eats the directory (from the left, via `direction: rtl`), never the name — the name is the only part that identifies the choice.
- A footer reports how many `.proto` files matched, so an empty or short list is explained rather than just short.
- Regressions: a deep path splits with the name intact, and a bare file name has no directory part.

### the gRPC address is a host and two schemes, not a URL to type

`grpc://` had to be typed (or was silently missing) before the call would work, so a person who knows `10.150.136.155:9000` still had to know the field's syntax.

- The field now holds **only `host:port`**, with a scheme selector beside it (`grpc://` plaintext, `grpcs://` TLS). The full address is still what the panel stores, so the call path, history rows and environment interpolation are unchanged.
- Pasting a full address still works: `grpcs://host:443` switches the selector and leaves the host part in the field. An empty field stays empty instead of becoming a lone scheme.
- Regressions: split/join for bare and explicit forms, a pasted scheme winning over the selected one, an empty host, and the pane showing the plaintext scheme for a host typed with none.

### the `.proto` field can be browsed

Typing a path only works when you already know it; finding one is what a file tree is for.

- **A chooser next to the field** opens a fuzzy list of the workspace's `.proto` files, keyboard-driven (↑/↓, Enter, Esc) and dismissed by clicking outside. Choosing one loads it immediately — the method list appears without a second click on Load.
- The host's `search.files` gained an optional `suffix` filter, applied **before** the limit: a picker that only wants `.proto` files must not lose them to 200 unrelated matches.
- Typing a path still works for a file outside the workspace or a pasted directory.
- Regressions: the suffix filter keeps only matching files and leaves the unfiltered list alone; the field offers a chooser, the chooser asks for `.proto` only, every match is clickable, and choosing one calls `rpc.proto` with that exact path.

### editors grow with their content

The RPC request body was a fixed 70px box: a forty-line JSON message was read four lines at a time while most of the pane sat empty, and the metadata/actions were pushed around by nothing in particular.

- **`useAutoHeight`** ([src/client/autosize.js](<src/client/autosize.js>)) measures the textarea and sets its height from `scrollHeight` after every change, with a floor (96px for a message, 88px for SQL) and the ceiling left to CSS (`max-height:52vh`), so the pane below keeps its space. `resize: vertical` still works for a manual adjustment.
- The RPC pane is now content-sized (`flex:0 0 auto`) and the response takes the remainder, so a long message pushes results down instead of being clipped.
- The database SQL editor gets the same treatment — it had the same fixed-slot problem.
- Regressions: a long message grows past the floor, a short one keeps it.

### driver architecture: a catalog, and the module ladder it implies

[The design](<docs/driver-architecture.md>) answers the question "why not just copy dbx": its drivers are Rust crates compiled into a Tauri binary, ours is a JS plugin that must ship as one npm package. The answer is a three-rung ladder per logical driver — **embedded (node:sqlite) → project module (mysql2/pg) → CLI client** — with one contract and a capability table the panel reads.

The first slice is in, and changes no behaviour:

- **`lib/host/drivers.js`** — the catalog: every logical driver with its ordered implementations, each probed independently, each carrying `capabilities` (`transactions`, `changes`, `typedValues`, `streaming`, `cancel`). `db.drivers` now reports `impl`, `version`, `alternatives` and the capabilities of the implementation that will actually run; `ready`/`note`/`bin` stay for older callers.
- **`lib/host/modresolve.js`** — optional driver modules resolve from the session workspace the same way `binpath.js` finds language servers, with three guards: a package whitelist (`mysql2`, `pg`, `better-sqlite3`, `sqlite3`), an explicit `allowWorkspace` flag (loading JS runs code in the Host, which is stronger than spawning a binary), and the Host's own tree always allowed.
- **The dialog names the implementation**: `MySQL · mysql2@3.11` or `MySQL · CLI 客户端`, so "which binary/module will run" is never a guess.
- Regressions: whitelist enforcement, workspace resolution denied without permission and granted with it, the catalog listing both implementations of a driver, module preferred over CLI, capabilities following the chosen implementation, the old response shape preserved, and the chip suffix.
- Not yet wired: actually opening a connection through `mysql2`/`pg` (P1/P2 in the design), which is where transactions and typed values arrive.


## 2.1.1 (2026-11-20) — the backlog from the review

Every item the previous review listed as "known, not fixed" is now fixed, plus one defect the work uncovered.

- **CLI statements were not cancellable at all.** The token never reached the child process for MySQL/PostgreSQL queries, so Stop looked for a token nobody had registered and answered "not running". It is passed now, and a cancellation kills exactly that child.
- **MySQL writes report their affected rows.** Batch mode prints nothing, so writes now run with `--verbose` and the `Query OK, N rows affected` tag is parsed (reads are untouched, since `--verbose` decorates their output too).
- **Binary gRPC metadata stops double-encoding.** `-bin` values are base64-encoded as the protocol requires, and a value written as `base64:<payload>` passes through unchanged — copying one from another client used to encode the base64 again.
- **Reflection says which services it skipped**, so a server that advertises a service without descriptors no longer looks like a panel that lost half its methods.
- **A connection can be tested without being kept** (`db.test` + the dialog's "Test connection"), which is how you find out a password is wrong before committing the connection to the rail.
- **A saved connection that last failed is marked** with a warning on its row, cleared by the next success.
- **The workbench history drawer dismisses on an outside click**, like every other transient layer in the plugin.
- **The published package is minified**: `prepack` runs `build:min`, so `npm pack`/`npm publish` ship a 524 KB `client.js` instead of 808 KB (the repository keeps the readable build, and the bundle-shape test runs against both).


## 2.1.0 (2026-11-19)

The database workbench and gRPC debugging arrive, with saved connections, a virtualized result grid, server reflection, and the language-server fixes that make "find references" work at all.

### review fixes: discovery, relative database paths, address inference

A pass over the unreleased work found four defects worth fixing and two non-defects worth recording.

- **Discovery no longer dies on one undescribable service.** `file_containing_symbol` failing for a single advertised service (a health check, a plugin-registered service) aborted the whole reflection call, so a server that could be described was reported as "reflection failed". A failed service is now recorded in `skipped` and the rest of the server is returned.
- **A relative SQLite path means "in this workspace".** `data/app.db` was resolved against the Host process's own working directory — the app bundle, for a Desktop launch — so it silently opened a different file (or failed with "cannot open"). It now resolves against the session workspace, `~` expands, an absolute path is untouched, and a relative path with no workspace is refused with that reason. Saved profiles store the absolute form, and connecting a profile passes the workspace too.
- **`localhost:5432/app` is no longer mistaken for a file.** The address parser treated any `scheme:` that was really a host as a path, so a missing `postgres://` produced a bogus SQLite target named after the whole string. A `host:port/…` shape is now rejected as an unrecognised address, which is what the dialog already knows how to explain.
- **Saved-connection writes carry their revision.** The Host has always refused a save against a stale list, but the panel never sent `baseRevision`, so the guard could not fire. It is sent now, and the returned revision is remembered.
- **Recorded, not fixed:** a MySQL write statement reports no affected-row count (the CLI prints nothing in batch mode and `ROW_COUNT()` belongs to a different process than the next query); the result grid still renders every returned row as DOM; cancelling a query on a connection shared by two tabs kills whichever child was last registered; and a worker thread inherits the Host's `execArgv`, so a Node-only flag such as `--input-type` breaks SQLite connections (tooling only — the Desktop runtime passes none).
- Also recorded: the earlier suspicion that a language server installed mid-session stays "not installed" is **not** a bug — the candidate list holds paths, so a server dropped into `node_modules/.bin` is picked up on the next retry (verified).
- Regressions: a relative SQLite path resolving into the workspace and the refusal without one, `skipped` reported by discovery, a `host:port` address rejected while `app.db` still reads as SQLite.

### language servers are found where they actually are

References and definition jumps still failed on files whose server was installed, because the launcher only knew a short list of absolute paths and a bare name resolved against the Host's PATH — and a Desktop Host started from Finder has neither `node` nor an npm bin directory on it:

- **Project-local servers win** ([lib/host/binpath.js](<lib/host/binpath.js>)): the lookup now walks up from the project root through `node_modules/.bin`, `.venv/bin`, `venv/bin` and `.bin`, then PATH, then the per-user install locations (npm/nvm/pnpm/bun/volta/asdf, pyenv/conda, Homebrew, `/usr/local/bin`). `DSH_<NAME>_BIN` overrides everything, and Go keeps its own `GOBIN`/`GOPATH` precedence. The result is memoised.
- **A shebang script is started with a real Node.** An npm server is a `#!…node` script; spawning it directly needs `env node`, which the Host's PATH does not have, so the spawn failed with ENOENT on a file that plainly exists. Such a target is now run as `<node> <script>`, with the Node resolved by the same lookup.
- **The failure that gets reported is the informative one.** A candidate that could not spawn is just "not this path"; a server that started and then refused (a missing `typescript`, an unsupported version) is the real answer. The loop used to overwrite that with the last ENOENT and print "not installed".
- **A missing server says how to install it**, per language (`go install …gopls@latest`, `npm i -g typescript-language-server typescript`, `pip install pyright`).
- Verified end to end in a scratch TypeScript project whose server lived only in its own `node_modules`: references at a call site returned the declaration and both uses, with `status.state === "ready"`. The database panel's CLI detection now uses the same lookup instead of its own copy.
- Regressions: project-local wins over PATH, PATH is searched when the project has none, a project virtualenv is searched for Python servers, `DSH_*_BIN` wins, candidate order, every-name lookup, the TypeScript launcher prefers the project binary, the install hint, and a fake node-shebang server that only answers if the plugin starts it with a real Node (hover + references through the route).

### find references is reachable, and says why it cannot run

"View references" looked broken because there was almost no way to ask for it and no answer when it could not work:

- **One action, three entry points.** ⇧F12 was the only door, and it needed a click first. The editor toolbar now carries a **⌖** button (LSP-backed files only), the Command Centre gains **Find references** (⇧F12) and **Go to definition** (F12), and ⇧F12 routes through the same action — a single `findReferences` callback computes the position (snapping to the identifier under it, so a click that lands on the space beside a symbol still means the symbol) and opens the peek.
- **No more silent no-ops.** Opening a `.md`/`.json`/`.rs` file and asking for references used to return without a word; it now says this file type has no language server. A jump without a cursor says to click an identifier first — including the definition path, which used to return silently too.
- **A route that answers "no server covers this file" is surfaced.** The peek used to render "defs 0 · refs 0" for that case, which reads as "nothing here" rather than "nothing ran"; the route's `note` now becomes the panel's message.
- **The peek is keyboard-usable and stays on screen.** It took focus on open (it never did, so ArrowUp/Down and Enter went to the editor instead), and its position is clamped to the visible code area — a peek opened near the bottom of a file used to hang below the viewport where nothing could be clicked.
- Verified against real gopls on a two-file module: references at a call site return the declaration and every use, across files.
- Regressions: the toolbar exposes the action, the palette lists it, running it issues exactly one `references` request at the cursor and opens the peek with the returned rows, and a note-only answer is shown as a message.

### 空白页签：旧的 gRPC 页没有标题，也没搬进工作台

合并后截图里出现了一个**没有标题的页签**。原因是合并只改了入口，没有处理**合并前保存的布局**：旧会话里还存着一个 `code-rpc` 页，宿主照旧把它恢复出来，而它的标题槽 `RpcTitle` 返回 `null`——一个渲染空的标题槽不会回退到页签自带的标题，于是只剩一个空白 chip。

- **标题不再可能为空**（[src/client/rpc.js](<src/client/rpc.js>)）：`RpcTitle` 渲染 `>_ 标题`，标题缺失时用 "gRPC" 兜底。任何标题槽都不该渲染 `null`：宿主把槽的产物当作标题本身，空就是空。
- **旧页一次性搬进工作台**（[src/client/migrate.js](<src/client/migrate.js>)、[src/client/index.js](<src/client/index.js>)）：插件启动时订阅打开的页签列表，遇到 `code-rpc` 就 —— 先把协议偏好设为 gRPC（工作台因此直接落在 gRPC 上）、关闭旧页、在同一个会话里打开工作台。每个页签只搬一次（`session:tab` 去重，且在动作前登记，避免关闭回调重入成环）；工作台还没注册时不动手；关闭被拒绝时保留旧页并停止本次搬迁，绝不丢页面。
- Regressions：9 项——替换类型、搬迁顺序（偏好先于打开）、其他类型不受影响、同页只搬一次、同 id 跨会话各搬一次、工作台未注册时不动、关闭被拒时不打开且计数为 0、缺列表容错、标题槽在空标题/有标题/无 hook 三种情况下都有文字。

### 一套历史、一套收藏：gRPC 接入工作台的存储

上一轮只合并了外壳：HTTP 的历史/收藏/环境在 `apistore` 里，gRPC 的地址与 `.proto` 路径还只是组件内状态，切过去仍是"另一个人"的表单。这一轮把 gRPC 接进同一套存储。

- **记录增加协议字段**（[src/client/apientries.js](<src/client/apientries.js>)）：形状仍是 `{ id, ts, request }`，多一个 `protocol`。合并前写下的行没有这个字段，读取时按 HTTP 处理——**迁移是"缺省即 http"，不需要重写历史**；写 HTTP 行时也不加字段，存储保持逐字节兼容。`filterByProtocol` / `mergeProtocols` 负责分拣与合并，`entryLabel` 给出统一列表里的可读标题（HTTP: `GET url`；gRPC: `/svc.Method → host`）。
- **gRPC 会写历史**（[src/client/rpc.js](<src/client/rpc.js>)）：每次调用落一条 `protocol: "grpc"` 记录（地址、`.proto`、方法、消息、metadata、状态、耗时）。写入走"**合并**而不是覆盖"——先读整份存储，按 id 去重后前插再截断，所以 HTTP 的行不会被 gRPC 冲掉（这个 bug 是测试当场抓到的：第一次实现直接用自己的过滤结果覆盖了整份存储）。
- **gRPC 有了自己的历史/收藏抽屉**：工具栏多了「历史 N」与「保存」，抽屉里按协议过滤（只显示 gRPC 行），点一行恢复到编辑器；收藏用 `方法 → 地址` 自动命名并去重。
- **工作台有了合并历史**（[src/client/workbench.js](<src/client/workbench.js>)）：顶部条上「历史 N」列出**两个协议**的记录，按时间倒序、带 `HTTP`/`gRPC` 徽标；点一行会**自动切到对应协议**并把记录交给那个面板加载（`incoming` + nonce 的一次性交接，两个面板各自忽略不是自己的协议）。列表每 4 秒重读一次存储（另一个面板或另一个窗口刚写入的行会出现），并用 id 指纹挡住无变化时的重渲染。
- **环境变量对 gRPC 生效**：地址、metadata 名与值、消息体里的 `{{var}}` 都按**当前激活环境**替换；未定义的变量**原样保留**（而不是变成空串把目标改错），与 HTTP 面板同一套环境存储，所以在 HTTP 面板里改环境，gRPC 侧立刻用上。
- Regressions：21 项——协议缺省与打标、两种过滤、跨协议合并排序、空列表容错、历史上限、两种标题、变量替换（含未知变量、嵌套值、只取激活环境的启用项、无环境）、工作台合并抽屉（计数、排序、徽标、点击切协议并交接、抽屉关闭）、gRPC 面板（只统计自己的协议、抽屉只列自己的行、调用写入共享存储、HTTP 行不被覆盖、环境变量替换进地址、合并历史的交接填充编辑器）。

### 数据库连接：填地址就够，驱动自动识别

「新建连接」先问"用哪个驱动"，而且那个下拉框可能**是空的**——截图里就是这个状态：Host 的 `db.drivers` 探测没回来时 `drivers` 为空，`<select>` 一个 `option` 都没有，于是驱动框一片空白，人根本不知道该选什么。DB 客户端不该这样：你只需要知道**目标**，协议由客户端读出来。

- **一个地址字段**（[src/client/dbconnect.js](<src/client/dbconnect.js>)）：`postgres://` / `postgresql://` → PostgreSQL（默认 5432），`mysql://` / `mariadb://` → MySQL（默认 3306），`sqlite://` / `file:` / 任何路径（含 `C:\…`、`./app.db`、`app.sqlite`）→ SQLite。URL 里的用户名/密码做百分号解码，query 与 hash 丢弃；端口缺省按驱动补齐。识别结果以「自动识别：PostgreSQL」显示，**填地址就能点连接**。
- **不猜**：`notes.txt`、`http://…` 这类"看起来像但不是"的输入报「无法识别」并禁用连接，而不是当 SQLite 打开后在使用中才炸。空地址只是"还没填"，不报错。
- **手动覆盖仍在，但不会空**：识别不了、或想自己指定驱动时才展开「手动填写字段（高级）」，其中的驱动菜单**永远有三项**（SQLite / MySQL / PostgreSQL），探测不到的命令行驱动带原因显示（如 `MySQL — mysql CLI not on PATH`）并置灰，不会再出现空白下拉框。
- **可用性前置**：探测说当前部署打不开的驱动（本机没有 `psql`/`mysql` CLI）直接禁用「连接」并显示原因，而不是点了之后由 Host 报错。
- **相对路径按会话工作区解析**（[lib/host/db.js](<lib/host/db.js>)）：`db.connect` 接受 `cwd`，SQLite 的相对路径以会话目录为基准，和人在面板里看到的路径一致；绝对路径原样使用。
- Regressions：12 项地址解析（URL/凭据解码/默认端口/两种 sqlite scheme/Windows 路径/裸文件名/无法识别/畸形 URL/路径判定/格式化与往返）+ 10 项对话框行为（先问地址、不先问驱动、空地址的提示、驱动菜单永不为空、不可用驱动带原因、URL 与路径的识别文案、不可用驱动禁用连接、就绪驱动启用、连接请求携带解析后的驱动与工作区）。

### 接口调试与 gRPC 合并为一个工作台

HTTP 调试和 gRPC 调试本来就是同一件事——"给服务发点东西，看它回什么"——却占了两条导航、两个页签。现在是一个 **接口调试（Request Workbench）** 页签，顶部一条细栏切换协议：

- **合并方式**（[src/client/workbench.js](<src/client/workbench.js>)）：工作台复用原 API 页签的身份（`code-api`），所以已保存的布局重开就是工作台；两个面板**首次访问后保持挂载**，切换协议不会丢草稿、响应或日志滚动位置，非活动面板用 `hidden` 隐藏而不是卸载。gRPC 面板**首次切过去才挂载**——它要解析 `.proto`，只调 HTTP 的人不必付这份成本。
- **协议选择记一次就够**（`dsh.plugin-kit.workbench.protocol`）：只记"上次用哪个"，不是每页签状态；整天写 gRPC 的人不用每次重选。存储被拒或值是垃圾时退回 HTTP。
- **导航只留一个入口**：左侧原来的 "RPC 调试" 行折叠进工作台（`LEFT_TOOL_HIDDEN_KINDS = ["code-rpc"]`，规则仍是"只有已具备同等能力的工作区入口才能折叠"）。旧的 `code-rpc` 页签类型**继续注册**，早先保存的布局照常打开，只是不再出现在任何入口。
- **文案**：zh/en 同步为「接口调试 / Request Workbench」，提示语分别说明 HTTP（curl 导入、环境变量、集合、SSE）与 gRPC（工作区 .proto、方法选择、流式）。
- Regressions：11 项——工作台标题即页签名、旧 RPC 类型仍可解析、左侧列表不再出现 RPC 行、协议记忆的读写与三种降级（未知值、存储拒绝、垃圾值）、默认 HTTP、gRPC 延迟挂载、切换后两侧都保持挂载、点击当前协议无副作用、`aria-selected` 与提示语跟随。

### terminal: mouse reporting, selection and copy

The plugin's terminal could run a shell and a full-screen TUI, but it could not be *clicked at* or *copied from*: mouse modes were parsed and discarded, and there was no selection at all. Both now work, and both are decided per event rather than per mode.

- **Mouse reporting** ([src/client/vt/mouse.js](<src/client/vt/mouse.js>)): DECSET 1000/1002/1003 plus SGR (?1006). Press, release, drag and hover are encoded with the modifier bits and the motion offset, in the SGR form (`ESC [ < b ; x ; y M/m`) when the program asked for it and in the X10 form otherwise — including X10's 223-column ceiling, which is refused rather than silently mis-encoded. A wheel turn becomes button 64/65 and goes to the program while it owns the pointer, because `less` and `vim` scroll themselves. Holding **Shift** keeps selection working anyway, which is the escape hatch every terminal offers.
- **Selection** ([src/client/vt/selection.js](<src/client/vt/selection.js>)): an anchor and a head in **buffer** coordinates, so a selection survives scrolling. A drag sets the head (and scrolls the viewport when it leaves the grid), a double click takes the word under the pointer, a triple click the whole row, and `⌘A`/`Ctrl+A` the retained buffer. Copying emits the text between the cells — wide characters once, wrapped rows joined without a newline, trailing padding dropped — and clears the highlight.
- **Painting** ([src/client/vt/render.js](<src/client/vt/render.js>)): the selection is an overlay of one rectangle per row segment between the rows and the cursor. It never invalidates row markup, so highlighting does not cost a repaint of the grid. Hit-testing uses the rows' own bounding box, so padded or scaled layouts stay aligned.
- **Keys**: `⌘C` and `Ctrl+Shift+C` copy, `⌘A` selects all, `Shift+PageUp/PageDown/Home/End` walk the scrollback, and any input returns to the live viewport. Only keys that would otherwise be swallowed are intercepted — everything else still becomes VT bytes.
- **Right click** copies the selection; with none, it focuses the input so the platform paste shortcut applies. Reading the clipboard proactively would need a permission prompt, so it is not done.
- Regressions: 21 selection/mouse cases (normalisation in both drag directions, per-row spans, multi-row and wrapped-row text, padding, word and line and select-all ranges, ownership and motion modes, SGR press/release/drag/modifiers/right button/wheel, X10 offset bytes and its ceiling, unreported hover and drag) and 6 interaction cases driven through the real component with a DOM shim (drag paints one rect, ⌘C copies exactly the dragged cells and clears the highlight, double click takes the word, Ctrl+Shift+C with no selection copies nothing, Shift+PageUp scrolls without writing to the shell, and a program that owns the pointer receives press/drag/release/wheel). Two defects the tests caught on the way: the selection overlay kept a captured child list (a live collection never shrank, hanging the paint loop) and a stale test fixture selected the wrong row.

### a real database workbench, and gRPC debugging

The first database panel was a connection list, one SQL box and a result table. It did the three things a database tool has to do and none of the things that make one usable: no schema columns, no way to browse a table, no paging, no history, nothing to click. This replaces it, and adds the RPC half the request workbench was missing.

#### Choosing a driver that is not on PATH

The connect dialog greyed out MySQL and PostgreSQL whenever their CLI was not found, which made the option look broken on any machine where the client exists but PATH does not know it — and keg-only installs are exactly that case.

- **Keg-only layouts are searched** ([lib/host/binpath.js](<lib/host/binpath.js>)): Homebrew keeps `mysql-client` and `postgresql@N` out of `/opt/homebrew/bin`, so `opt/<formula>/bin`, `Cellar/<formula>/<version>/bin` and `/Applications/Postgres.app/Contents/Versions/*/bin` are now candidates, alongside the per-user dirs and PATH.
- **A driver can be chosen even when its client is missing.** The note stays as a warning (with the install command), the Connect button is no longer disabled for it, and the attempt reports the real reason.
- **A connection can name its own client binary** (`clientPath`, an "Advanced" field). `connect` then uses that path instead of a PATH lookup, which also covers containers and custom builds; the host-side probe is skipped because the user is asserting the location.
- **The dialog shows which binary will run**, and can **re-detect** without being reopened: `db.drivers` now reports the resolved path and accepts `{refresh:true}` to drop the lookup memo. This is the part of dbx's driver manager that actually applies here — dbx compiles its drivers in, so it can *install* from the dialog; a plugin that shells out to a system client cannot, and the honest equivalent is "here is the exact command, and here is what I will run once it exists".
- Regressions: keg-only discovery and its place in the candidate order, `kegOnlyBins` tolerating missing prefixes, a fake `mysql` at an explicit path answering `connect` and `query`, a missing client refused with the install hint, every driver note offering either an install command or the client-path escape hatch, and the dialog exposing both the re-detect control and the resolved client line.

#### Database batch ([lib/host/db.js](<lib/host/db.js>), [src/client/db.js](<src/client/db.js>))

- **Schema, not a table list**: `db.schema` reports every database, table and view with its columns (type, NOT NULL, primary key, default) and its indexes; the rail renders that as an expandable tree with a name filter and `PK` / `NN` badges. SQLite reads `sqlite_master` + `PRAGMA table_info` / `index_list` / `index_info`; MySQL and PostgreSQL read `information_schema` through the CLI adapters and introspect the current database (other databases list by name only, so a server with fifty schemas does not spawn fifty queries on connect).
- **Table browsing with a server-side page**: `db.rows` runs one ordered, filtered `LIMIT/OFFSET` page plus the matching `COUNT(*)`, capped at 500 rows. Clicking a table opens a grid tab; clicking a column header sorts (ascending, then descending); the filter box searches every column through `CAST(col AS TEXT) LIKE`, with the needle escaped as data — a filter of `O'Reilly` matches nothing rather than breaking the statement; the pager walks the total.
- **Multiple query tabs with history**: every tab owns its editor, result, timing and truncation flag; ⌘/Ctrl+Enter runs the active one; the last 40 statements are recallable from the history drawer with one click. A `CREATE` / `DROP` / `ALTER` refreshes the tree automatically, so a migration run in the panel is visible without a manual reload.
- **A grid you can read**: sticky headers, row numbers, NULL rendered distinctly from an empty string, long cells ellipsized with the full value in a click-through detail panel, and CSV export with RFC 4180 quoting.
- **Connection dialog that adapts**: SQLite asks for a file path; MySQL/PostgreSQL ask for host, port, database, user and password, disable drivers this machine cannot reach (`mysql` / `psql` missing from PATH), and **prove the connection at connect time** with a `SELECT 1` so a wrong password fails where the user is looking instead of on the first query.
- Regressions (host, SQLite): connect/close, schema with columns and indexes, PK/NOT NULL flags, a paged table with its total, the following page, descending order, a cross-column filter with its count, a quote-bearing filter treated as data, `SELECT` columns and rows, `UPDATE` change count, limit truncation, empty-statement refusal, a closed connection refusing queries. (client) `toCsv` quoting, `tableSql` paging/order/quoting/escaping, `formatCell` NULL-vs-empty, `truncateCell`.

#### gRPC / RPC panel ([lib/host/proto.js](<lib/host/proto.js>), [lib/host/protobuf.js](<lib/host/protobuf.js>), [lib/host/grpc.js](<lib/host/grpc.js>), [src/client/rpc.js](<src/client/rpc.js>))

Ports the gRPC request model Bruno ships, against DSH's own runtime instead of a grpc/protobuf dependency tree — the plugin still has no runtime dependencies:

- **`.proto` parsing** (`proto.js`): proto3 messages (nested, `repeated`, `optional`, `map<>`, `oneof`), enums, and services with their `rpc` methods including `stream` on either side; comments, `reserved`, `option` and unknown blocks are skipped rather than rejected. Type names resolve against the enclosing message scopes, then the package, so a field referencing a sibling nested type works. Imports are followed (depth- and count-bounded) with the requested file mandatory and missing imports tolerated — `google/protobuf/*.proto` lives outside most repositories.
- **Protobuf wire codec** (`protobuf.js`): every proto3 scalar, embedded messages, enums by name, repeated fields written packed, and `map<>` entries; decoding skips unknown fields so a newer server cannot break the client, keeps 64-bit values beyond `Number.MAX_SAFE_INTEGER` as strings, and returns enums by name. `sampleMessage` produces the zero-value skeleton the panel seeds the editor with (an empty gRPC body is a protocol error).
- **gRPC over Node's HTTP/2** (`grpc.js`): `POST /<service>/<method>`, `content-type: application/grpc`, the 5-byte length-prefixed framing, `grpc-timeout`, `-bin` metadata base64-encoded, replies decoded per frame with a bounded stream cap, status and trailers surfaced by name. `grpc://` is plaintext HTTP/2 and `grpcs://` uses TLS (with an explicit skip-verify switch). A refused connection is reported as an error instead of crashing the host on an unhandled session event.
- **Panel** (`rpc.js`): address + `.proto` + Load in the toolbar, methods grouped by service in the rail with a `→` / `|→` / `→|` / `↔` streaming glyph, a JSON request editor seeded from the message schema, an editable metadata table, timeout and certificate switches, and a response pane showing the status code and name, every returned message, trailers, and the round-trip time.
- Regressions: proto parsing (package, nested messages, enums, field numbers/repeated/map flags, nested type resolution, method paths and streaming flags), protobuf round-trips (strings/ints/bools/repeats, packed scalars, maps, nested messages, enum names, unknown-field skip, sample skeleton, exact negative varints), `parseTarget` accept/refuse, status names, `parseJsonText`, `methodArrows`, `groupMethods`; host: `rpc.proto` method listing and sample body, a missing proto refused, **a real in-process HTTP/2 gRPC server** answering a unary call end to end (status 0, decoded reply, trailers, timing), an unknown method refused, and a dead port surfaced as an error.

#### Saved connections ([lib/host/dbprofiles.js](<lib/host/dbprofiles.js>))

- **A connection can be remembered.** The profile list is storage-backed (DSH `storageDomain`), so it survives a restart and is shared by every window on the profile; a saved entry appears in the rail under "Saved" and one click reopens it.
- **The password never leaves the Host.** It is written to the plugin's secret vault — the same one the API workbench uses — and the profile record holds only its id. `db.connect` resolves the secret host-side, so neither the list, the client state nor any response ever carries it; `db.connect({profileId})` is the only path that needs it.
- Writes are revision-checked (a stale window cannot drop a newer profile), an empty password means "keep the stored one", and deleting a profile deletes its secret too.
- Regressions: profile round-trip, password absent from the record and resolvable host-side, keep-secret on update, keep-untouched fields, stale-revision refusal, delete removing both profile and secret, `db.connect` by id on a real SQLite file, and a profile id refused when the service is absent.

#### gRPC reflection: no `.proto` required ([lib/host/grpc-reflect.js](<lib/host/grpc-reflect.js>))

- **Discover** asks the server for its own schema. The panel sends `list_services`, then `file_containing_symbol` per service, decodes the returned `FileDescriptorProto` set with a hand-written descriptor schema, and folds it into the same shape `proto.js` produces — so samples, the codec and the call path need no special case. `grpc.reflection.v1` is tried first and `v1alpha` second (what most servers still expose); a server without reflection reports that as a state instead of failing the call.
- The discovered schema is cached host-side and addressed by an id the panel passes back on invoke, so a reflection-based call needs no file on disk; an expired id answers "run Discover again" rather than guessing.
- Descriptor folding covers nested messages, enums, `repeated`, `map<>` entries (a repeated message with `map_entry` becomes a real map) and both streaming flags.
- Regressions: an in-process HTTP/2 server answering reflection end to end (service list, descriptor set, v1/v1alpha label, method list, sample body, schema id, expired id), and descriptor folding for nested types, maps, repetition, enums and streaming.

#### Responsiveness and cancellation ([lib/host/db-worker.js](<lib/host/db-worker.js>), [lib/host/sqlite-ops.js](<lib/host/sqlite-ops.js>))

- **SQLite no longer blocks the Host.** `node:sqlite` is synchronous, so a slow statement used to freeze every other panel, tool call and session request for its whole duration. Each SQLite connection now lives in its own worker thread: the Host posts `{id, op, args}` and stays free while the query runs. The operations themselves live in `sqlite-ops.js`, shared by the worker and an inline fallback for runtimes without `worker_threads`.
- **A running statement can be stopped** (`db.cancel`, and the Stop button that replaces Run while a query is in flight). A CLI-backed connection survives (the child process is killed); a SQLite statement cannot be interrupted in place, so cancelling ends that connection and the panel says so instead of pretending the handle survived.
- **Driver detection actually finds the CLI**: `fs.access("mysql")` resolves against the current directory, never PATH, so MySQL/PostgreSQL were permanently reported as unavailable. Each PATH entry is now probed (with `PATHEXT` on Windows) and the answer cached.
- **CLI result parsing is faithful**: mysql's batch escaping is undone instead of `--raw` splitting rows on a newline cell, and psql runs with `--csv` plus an explicit NULL marker so a value holding a tab, a comma, a newline or an empty string keeps its meaning; a write statement's command tag becomes a change count.
- Regressions: worker mode reported, a long query leaves the event loop ticking, cancel ends both the statement and (for SQLite) the connection, `parseCsv` handles quoted commas, embedded newlines, doubled quotes and the NULL marker.

#### Statement-scoped cancellation

Cancelling used to mean "stop whatever this connection is running", which is wrong the moment two tabs share a connection: the panel cancelled the most recently spawned child, or nothing at all.

- Every request now carries a token (`db.query` / `db.rows` accept `token`, `db.cancel` accepts it back). A CLI-backed connection kills exactly that child, and cancelling a statement that already finished answers "that statement is not running" instead of killing an innocent one.
- A SQLite statement runs in a worker that cannot be interrupted in place, so its cancel still ends the connection — but only when the token names the statement that is actually running.
- The panel mints a token per run, keeps it on the tab while the request is in flight, and sends it with the Stop button.

#### The left rail reveals a tool instead of closing it

"Sometimes switching to a tool does not work and the page is just not there" was exact: the rail was wired as a **toggle**. Clicking a tool whose page was already open closed that page (and if it was the last one, collapsed the workspace), so asking to switch to the tab you were just on made it disappear.

- The rail now reveals and focuses: an open page is brought back (and the workspace expanded if it was collapsed), nothing is closed, and several instances of one kind resolve to the active tab, otherwise the most recent.
- Closing stays where it belongs: the tab's own ✕, which keeps the host's unsaved-document guards.
- Regressions rewritten around the reported case: open A, open B, click A → A is focused and both tabs survive; a second click on the active tool keeps it; a collapsed workspace is revealed; a close veto is unreachable from the rail.

#### Grid height, scroll reset, and the packaging/docs audit

- The virtual window assumes a 24px row, but `.cedb-grid-td`'s padding overrode the row rule (same specificity, later in the sheet), so every row was a few pixels taller than the math assumed. The height is now stated with a specificity that wins, and `line-height` is pinned too.
- A shorter result kept the previous scroll offset: the window started past the last row and rendered an empty grid under a spacer. A new result resets the scroll.
- Stop on a statement that had already finished reported "cancelled" over a result that had actually arrived; it now says the statement finished.
- `npm pack` carries every new host module (`lib/host/*.js` matches them), verified rather than assumed.
- CI gained a **Node 24 job**: the main job runs on Node 20, where `node:sqlite` does not exist, so the database assertions and the SQLite worker path never executed there. The README's "6 suites" line is also now accurate (7).
- The changelog had 31 sections labelled "Unreleased" from an era that shipped before 1.6.0; they are grouped under one historical heading instead of reading as pending work.

#### Virtualized result grid

A query may return up to 10 000 rows, and all of them used to become `<tr>` elements. The grid now renders only the window the viewport shows (plus a little overscan) with proportional spacers above and below, measured against a `ResizeObserver` so resizing the panel re-windows it. `gridWindow` is pure and covered by regressions, including the empty result and a scroll past the end.

The tests caught a real default bug while this was written: `Number(undefined) ?? 8` is `NaN`, not `8`, so every unset window option silently produced a `NaN` window.

#### Docs

- README (both languages) gains the two new panels in the entry table and two new screenshot rows; the preview script renders both from fictional fixtures (`readme-db-*.png`, `readme-rpc-*.png`) and now serializes `<textarea>` values so a static preview shows the SQL/message the panel really holds.

## 2.0.0 (2026-11-18) — Phase 2 & 3: Agent tools, DB panel, platform hardening

### Phase 2: Agent collaboration surface

- **Agent tools** ([lib/host/tools.js](<lib/host/tools.js>)): three new model-facing tools registered via `ctx.tools.register`. `api_request` sends HTTP requests through the same `api.send` pipe the UI uses (env-var substitution, auth folding, body truncation at 4 KiB for the model). `git_review` exposes read-only status/diff/branches/log/blame. `skills_manage` covers list/read/create/write/delete. All share the Host route table with the UI — one operation, two callers. Regressions: tool count and names, git_review status/diff/branches, skills_manage list, api_request with mock fetch.
- **.bru collection runner** ([lib/host/runner.js](<lib/host/runner.js>), [lib/host/routes.js](<lib/host/routes.js>)): `collection.run` reads every `.bru` file from the workspace collection directory in sorted order, resolves `{{var}}` from the active environment, sends each request sequentially, and applies post-response extracts to chain variables between requests. Skips hidden files and non-.bru entries; caps at 200 files / 256 KiB each. Regressions: sorted execution, skip non-bru/hidden, env-var resolution, per-request status/timing, total time.
- **Workspace-wide Problems panel** ([src/client/overlays.js](<src/client/overlays.js>), [src/client/code.js](<src/client/code.js>), [lib/host/routes.js](<lib/host/routes.js>)): ⇧⌘M now fetches `lsp.workspaceDiagnostics` which aggregates diagnostics across all open documents for every ready LSP server. The panel shows file paths alongside line:col and jumps to the correct file on click. Falls back to the current file's diagnostics when no servers are ready.
- **watch → LSP pipe** ([lib/host/watch.js](<lib/host/watch.js>), [lib/host/lsp.js](<lib/host/lsp.js>)): when the watch hub flushes a batch of file changes, it forwards `workspace/didChangeWatchedFiles` notifications to every ready LSP server on that root. gopls and typescript-language-server refresh their internal caches so diagnostics and symbols reflect Agent or terminal edits without waiting for the next manual file open.
- **AI commit message** ([src/client/changes.js](<src/client/changes.js>), [src/client/code.js](<src/client/code.js>)): the commit box gains a ✦ AI button that reads the staged diff and generates a conventional-commit summary. Currently uses a heuristic (file list + add/del counts); the `agent.inject` path is wired for phase 2.1 when the host exposes per-session agent handles to plugins.

### Database panel

- **Host driver layer** ([lib/host/db.js](<lib/host/db.js>)): SQLite via Node 24's built-in `node:sqlite` (zero dependencies); MySQL and PostgreSQL via their CLI clients (`mysql`/`psql`) when present on PATH. Routes: `db.drivers`, `db.connect`, `db.disconnect`, `db.list`, `db.query`, `db.connections`. SQLite connections use `DatabaseSync`; CLI adapters spawn per-query with tab-separated output parsing. All handles close on plugin unload. Regressions (Node 24): connect/disconnect, list tables/columns, SELECT/INSERT, limit/truncation, timing.
- **Client UI** ([src/client/db.js](<src/client/db.js>)): left rail for connections + schema tree (tables with column counts), centre SQL textarea with ⌘/Ctrl+Enter execution, bottom result grid with sticky headers, cell truncation, timing and truncation indicators. Connect dialog adapts fields per driver (SQLite: file path; MySQL/PostgreSQL: host/port/user/password/database). Registered as a left-navigation entry with a database-cylinder icon. Regressions: formatCell/truncateCell pure helpers.

### Phase 3: Platform hardening

- **Config schema** ([index.js](<index.js>), [cordis.patch.yml](<cordis.patch.yml>)): exported `Config` object declares six tunable fields (formatOnSave, liveRefresh, lspIdleMs, apiTimeoutMs, collectionDir, dbDefaultDriver) with types, defaults and descriptions. Users override via `cordis.patch.yml`; the schema validates at activation.
- **Host contract probes** ([test-contract.mjs](<test-contract.mjs>)): 14 assertions against the installed DSH app.asar verifying that sidebarRight.openTab/openTabFromTarget/isTargetCurrent/navigate-with-params, layout.setRightbar, desktop WebContentsView/shell.openExternal/will-attach-webview, and storageDomain package directory still exist. Run with `pnpm test:contract`. Catches silent seam breaks after DSH upgrades.
- **Optional minified build** ([scripts/build-client.mjs](<scripts/build-client.mjs>)): `DSH_MINIFY=1 node scripts/build-client.mjs` produces a 434 KB bundle (34% smaller than the 656 KB unminified default). Sourcemaps disabled in both modes to keep the single-file DSH module format clean. `pnpm build:min` shortcut added.
- **Persistence audit**: remaining localStorage keys are user preferences (formatOnSave, liveRefresh, side-by-side diff toggle) — small, global, and appropriate for localStorage. Session-scoped data (nav state, browser tabs, API drafts/history/favorites/envs) already uses per-workspace keys or the Host vault. No further migration needed.

### Test totals

All eight suites green: 226 host + 756 client + 35 browser + 30 search + 3 nested + 9 parent + 18 remote + 14 contract = **1091 assertions**.

## 1.6.0 (2026-11-18) — Phase 1: logic debt, edit-mode P0, and a real hover

This release closes the eight logic-layer defects identified in the architecture review, adds the three editor P0 pieces that were missing from the "IDE" claim, and converges 22 Unreleased sections into one tagged version. Every change ships with regression tests; all seven suites pass (206 host + 752 client + 35 browser + 30 search + 3 nested + 9 parent + 18 remote = 1053 assertions).

### Logic fixes

- **Keep-editing is no longer a dead end** ([src/client/code.js](<src/client/code.js>), [src/client/draftdiff.js](<src/client/draftdiff.js>)): when a file changed on disk while a draft was open, "keep editing" dismissed the banner but every subsequent save was refused by the `baseMtime` guard — the only exit discarded the draft. The conflict banner now offers **Compare with disk** (a pure LCS line diff of draft vs disk, rendered through the existing DiffView) and **Overwrite disk with draft** (two-step confirmation that drops the `baseMtime` guard). A refused guarded save re-raises the banner instead of looping on a toast. Regressions: identical texts report identical, single-line change counts correctly, distant changes split into separate hunks, huge pairs fall back to whole-replace without throwing, empty sides are pure add/delete, compare reads disk without writing, overwrite writes without baseMtime, refused save keeps the draft.
- **Hover is reachable** ([src/client/code.js](<src/client/code.js>)): the `doJump("hover")` branch, `hover` state, `.ce-hover` style and `hover.loading` locale key all existed but nothing triggered them. Resting on an LSP-backed identifier for 350 ms now asks the server for its hover document; moving to another token restarts the delay, leaving the code area cancels, and a nonce drops late answers. Keywords are not hovered. Empty answers render nothing. Regressions: no request before delay, request after 350 ms, tooltip renders server text, moving tokens hides stale tooltip, mouseleave cancels pending request, keywords skipped, empty answer shows nothing.
- **Plain click no longer fires LSP or pops a peek** ([src/client/code.js](<src/client/code.js>)): a plain click on any identifier used to concurrently fire definition + references requests and open a 720 px peek panel — selecting text to copy would trigger it. Now plain click only places the cursor (VS Code model); ⌘/Ctrl+click jumps to definition; the refs peek lives on ⇧F12 / hover / palette. Regressions: plain click fires no LSP request, plain click opens no peek, cmd-click still jumps.
- **API state is per-workspace** ([src/client/apiclient.js](<src/client/apiclient.js>), [src/client/apistore.js](<src/client/apistore.js>)): drafts, history, favorites, environments and collection directory were stored under five global localStorage keys — debugging project A's internal API left its URLs and Bearer tokens visible in project B's session. Keys are now scoped by session workspace (`cwd`), with a one-time migration from the legacy global keys into the first workspace that opens. Regressions: workspaceScope encodes safely, apiKey produces scoped keys, migration moves legacy stores once, second workspace does not re-migrate.
- **Secrets live in a Host vault** ([lib/host/vault.js](<lib/host/vault.js>), [src/client/apistore.js](<src/client/apistore.js>)): auth tokens/passwords and environment variable values were stored as plaintext in localStorage snapshots. They now live in a DSH `storageDomain` vault addressed by opaque `secret:<id>` markers; the client resolves them for display/send and writes new values back through the vault route. When the vault is unavailable the workbench degrades to inline values rather than losing data. Regressions: vault.set mints ids, vault.get returns plaintext, update-in-place works, delete removes entry, get-after-delete returns nothing, vault refuses after close.
- **In-fence symlinks are visible** ([lib/host/fence.js](<lib/host/fence.js>)): directory listing and read paths silently skipped all symlinks, making pnpm workspaces and monorepo package links invisible in the file tree. Symlinks whose real target stays inside the fence are now followed for listing and reading; escaping symlinks are still refused for write/delete. Regressions: fs.list shows in-fence symlinked directory, fs.read follows in-fence symlink, fs.write refuses any symlink, fs.delete refuses escaping symlink.
- **Skill roots align with the host** ([lib/host/skills.js](<lib/host/skills.js>)): the plugin used the session `cwd` directly for project skill roots, while the host's `dsh-skill-filesystem` provider resolves to the nearest git repo top-level. A session opened in a subdirectory saw different skills than the Agent. Project roots now resolve via `git rev-parse --show-toplevel`, matching the host. `owningRoot` also accepts `/private/tmp` ↔ `/tmp` equivalence on macOS. Regressions: skills.delete on symlink removes link only (macOS path fix).
- **Orphan localStorage keys are pruned** ([src/client/orphans.js](<src/client/orphans.js>), [src/client/index.js](<src/client/index.js>)): per-session navigation keys (`dsh.plugin-kit.v1.<sessionId>`) and browser sub-tab keys were never cleaned up when sessions were deleted, accumulating toward the ~5 MB quota. On startup the plugin reads the host's current session list and removes keys for sessions that no longer exist. Regressions: removes dead nav/browser keys, keeps live keys, leaves unrelated keys untouched, reports correct count, sets flag so it never runs again, empty live set prunes all.

### Editor P0

- **Edit-mode line gutter** ([src/client/editmode.js](<src/client/editmode.js>), [src/client/code.js](<src/client/code.js>)): the edit textarea had no line numbers. A synced gutter now renders one row per line at the same ROW height as the read-only view, scrolling in lockstep with the textarea.
- **Tab / Shift-Tab indentation** ([src/client/editmode.js](<src/client/editmode.js>)): Tab inserts a leading tab on every line touched by the selection; Shift-Tab removes a leading tab or up to four spaces. Selection range is preserved. Regressions: single-line indent/outdent, multi-line indent, space-to-tab fallback.
- **Find & replace in the textarea** ([src/client/editmode.js](<src/client/editmode.js>), [src/client/code.js](<src/client/code.js>)): ⌘F / ⌘⌥F opens an inline find bar with match count, next/prev, single replace and replace-all. Supports regex, case-sensitive and whole-word modes (same flags as the read-only find widget). Regex group references ($1, $&) use the native engine. Regressions: find all occurrences, case sensitivity, whole-word, regex mode, empty query, single replace, replace all, no-match passthrough, regex group refs.

### Build & docs

- **Single-instance README screenshots** ([scripts/render-readme-previews.mjs](<scripts/render-readme-previews.mjs>)): six Chrome processes → one headless instance over CDP; ~5.9 s total, no Dock flicker. Requires Node ≥ 22 (global WebSocket).
- **CHANGELOG convergence**: 22 Unreleased sections archived under this 1.6.0 tag.

## Pre-1.6.0 — features that shipped without a version line

These landed before 1.6.0 and were recorded as "Unreleased" at the time; they are kept here, in one place, rather than pretending to be pending work.

### the workspace runs its **own** terminal

The embedded terminal this workspace used to open was DSH's, and its host renderer dropped row repaints while the pane was off-viewport: backspace left the deleted word painted on screen, and a powerlevel10k prompt redrew in half-finished frames. Two rounds of compensation (a synthetic-blur repaint, then a periodic one) were shipped and removed — they fought the renderer and made typing worse. The fix is to stop borrowing the screen: the plugin renders the terminal itself, over the process and stream DSH already provides.

- **Emulator, written here** ([src/client/vt/screen.js](<src/client/vt/screen.js>), [src/client/vt/width.js](<src/client/vt/width.js>)): primary and alternate buffers, scrollback, and the ANSI/VT parser the toolchain actually emits — cursor addressing and movement, erase/insert/delete, scroll regions, SGR (16/256/truecolor, bold/dim/italic/underline/inverse/strike), DEC line-drawing charsets, bracketed paste, cursor visibility and style, OSC titles, DECAWM wrap, DECSTBM. Sequences the parser does not know are consumed and ignored, which is the safe direction. Cell width follows East Asian Width, so Chinese, emoji and combining marks occupy the right number of cells. No dependencies.
- **Painter, written here** ([src/client/vt/render.js](<src/client/vt/render.js>), [src/client/vt/body.js](<src/client/vt/body.js>)): one element per row painted from a per-row version counter, one span per attribute run (not per cell), and a single positioned cursor element. Frames are fed to the emulator immediately and painted **at most once per animation frame**, so a burst of prompt-redraw chunks produces one diff instead of a half-drawn prompt. Measured in headless Chrome over CDP: 7.83 px cells at 13 px, an 81×13 grid, a coloured/wide-glyph row rendered correctly, and a typed command erased by six real backspaces with no leftover glyphs.
- **Input, written here** ([src/client/vt/keys.js](<src/client/vt/keys.js>)): keys become the bytes a VT sends (CSI/SS3 arrows with modifier parameters, function keys, editing keys, Ctrl+letter), characters come from a hidden textarea's `input` event so IME, dead keys and AltGr work, and pastes are newline-normalised and wrapped in bracketed-paste markers when the shell asked for them.
- **Process and stream stay DSH's** ([src/client/termtab.js](<src/client/termtab.js>)): a `kit-terminal` tab type (`multiple`, `keepMounted`) resolves a view from `ctx.webTerminals`, so the Host still spawns the shell, enforces the sandbox policy and quota, keeps the headless screen and serves the snapshot on reconnect. Close handlers release the process; `retainTabs` holds it while a tab exists — and because the product's own terminal package filters holds by its own kind, this module passes every terminal-like kind, so the last subscriber never drops the other's holds.
- **The system terminal remains** as a second action ([src/client/terminal.js](<src/client/terminal.js>), [lib/host/external-terminal.js](<lib/host/external-terminal.js>)): "Open in System Terminal" launches iTerm/Terminal (or the platform equivalent) detached in the session directory, for a remote shell or a GPU TUI.
- **Removed**: the host-repaint guard (`refreshHostTerminalScreen`, `installTerminalRefreshGuard`) — there is no borrowed screen left to repair — and the focus handoff that existed only for the borrowed terminal.
- Regressions: 30 emulator cases (text/CR/LF, backspace+EL, wrap, scrollback, SGR 16/256/truecolor, CUP, ED/EL, DCH/ICH, alternate screen, wide glyphs, combining marks, split sequences, snapshot replay, DEC graphics, resize, CR overwrite), 9 key-encoding cases, 8 renderer cases (span coalescing, trailing blanks, inverse video, escaping, palette, colour resolution), 4 frame-application cases, 8 component cases against a DOM shim (frame→rows, acknowledgement, erase repaint, key bytes, IME input, paste, focus, teardown) and 13 tab-registration cases (definition, capability probe, seats, close handler, hold union, hand-back).

### fix: the built-in terminal could not be typed into

Opening DSH's own terminal beside the workspace left the keyboard in the editor: the host focuses a terminal's xterm textarea only when its `visible`/`writable` state flips, and an open beside an already-focused pane can leave both unchanged — so keystrokes went to the workspace (or nowhere) instead of the shell. Three focus paths conspired, all fixed on the plugin side; the host terminal package is untouched.

- **Focus handoff on open** (`src/client/terminal.js`): after `openTab('terminal', {preferNewPane:true})` succeeds, `scheduleTerminalFocus` retries (120 ms, 3 s deadline, cancellable) until the newest live `[data-sidebar-terminal]` screen has a mounted `.xterm` and focuses its textarea. Hidden/detached/inert screens, read-only textareas and not-yet-connected shells are skipped, never forced; a failed open schedules nothing.
- **Escape belongs to the shell** (`src/client/dismiss.js`): the shared dismiss registry's document-level capture used to swallow every Escape while any transient layer (peek, palette, tab menu…) was open — including Escape typed into the terminal — and then restored focus to the editor. An Escape whose target sits in `[data-sidebar-terminal]`/`.xterm` now closes the layer as an *outside* dismissal without `preventDefault`/`stopPropagation`, so vim/fzf receive it and focus stays put.
- **No focus yank-back**: Escape dismissal restores the opener only while focus is still inside the closed layer (or orphaned on body/documentElement after its input unmounted). If an outside click already moved focus into the terminal, a later dismissal leaves it there.
- **Hidden tabs stay quiet** (`src/client/code.js`): `revealPosition` (Problems ⌘⇧M row, symbol-palette pick) returns early while the kept-mounted Code tab is not visible, so a background jump can no longer steal keyboard focus from the terminal pane; visible tabs keep the exact VS Code behavior.
- Regressions: focus handoff targets/skips (hidden, detached, no-xterm, disabled, missing doc), retry-until-connected, deadline stop, cancel, open-schedules/failed-open-does-not; terminal Escape reaches the shell while the layer closes, non-terminal Escape keeps guard + editor restore, outside-pointer and late-Escape never refocus the workspace; hidden-tab reveal jumps grab no focus while visible ones still do; favorite-dialog Escape restore updated to model the real autoFocus caret.

### Changes: delete untracked files (and stop the misleading revert error)

Reverting an untracked file was impossible, but the UI offered no alternative and a folder-level revert sent `U` entries into `git checkout HEAD --`, which answers with git's pathspec error — the banner users saw was `pathspec ':(literal)…' did not match any file(s) known to git`. Two separate problems: a missing destructive action, and a folder action silently mixing it in.

- **Per-row delete for untracked files** (`🗑` in Changes, tree and flat views) with its own two-step confirmation — a delete must never be one stray click, and its confirmation state is deliberately separate from revert's so the two cannot arm each other. Tracked rows keep `⟲` revert and still never show a delete control. An all-untracked folder gets a folder-level delete; a mixed folder does not (it keeps folder revert, while its untracked files stay individually deletable).
- Deletion goes through the existing fenced `fs.delete` route (the same one the Explorer uses), with git-status paths re-anchored on the repo root first; a deleted file's tab and buffer are dropped through one shared `forgetPath`, so no phantom editor survives to fail on the next save.
- `git.discard` now refuses `ch:"U"` up front with `untracked: true` and a reason that says why, instead of leaking a git pathspec error that reads like a plugin bug. Folder revert skips untracked entries and reports the skipped count (`{n} 个未跟踪文件无法回退——请用删除按钮`).
- Regressions: host — untracked discard refused with its explicit reason and the file left intact, tracked revert still works, `fs.delete` removes the untracked file through the fence; client — delete only on untracked rows, revert kept on tracked rows, all-untracked folder offers folder delete while a mixed folder does not, arming deletes nothing, the confirm control appears after arming, and confirming deletes exactly the armed file.

### API: collections live on disk (a folder of .bru files)

- The request workbench gains a **collection folder** (workspace-relative, remembered per profile): two host routes make it real. `collection.load` walks the directory recursively (≤200 entries), keeps only `*.bru` outside hidden path segments, caps reads at 256 KiB, and refuses escaping the workspace; `collection.save` writes `<name>.bru` — names with `/`, `..` or leading dots refused, existing directory required (no silent mkdir), fence-checked, optional `baseMtime` for reload-before-overwrite honesty.
- Loading parses every file with the same brucol reader the import dialog uses and lands the entries **into favorites** (deduped by name); saving a favorite can mirror it to the folder with one checkbox (serialized BEFORE the write, so a serializer failure cannot leave favorite and disk out of sync; the write error blocks the favorite row rather than diverging the two stores). The settings tab holds the folder field + ⇪ load action; without a session workspace the affordances disable with an explanation.
- Bugs the regression earned its keep for: `readFile` was never imported in routes.js (a swallowed ReferenceError made the walk return an empty list); `requestToBru` was called from the workbench without being imported; and load auto-opening the saved panel made the import row unreachable — load now answers with a quiet count note in the import dialog instead.
- Regressions: host — recursive walk with nested paths, hidden/non-bru skipping, escape refusal, save creates/round-trips through load, path-shaped names refused, missing directory refused; client — settings-folder → load → favorites rows with their .bru meta names, checkbox-gated write carrying cwd/dir/name/text, favorite row added alongside.

### API: live SSE/EventStream responses

- `api.send` no longer buffers forever on `text/event-stream`: when the response announces an event stream, the live body is handed to a new host capture (`lib/host/streams.js`) and the send answers immediately with `{streaming:true, id, status, headers, ...}`. The capture keeps a bounded 1 MiB retained tail with a byte cursor and the same long-poll protocol as watch/tasks (`api.streamPoll`, `api.streamStop`); a dead client's closed response releases its waiter, finished captures expire after ten minutes, the job cap evicts finished streams before ever clobbering a live one, and everything aborts on plugin unload.
- Client `src/client/sse.js` (pure): WHATWG-shaped incremental frame parser — partial frames held across deltas, multi-line `data:` joined, `event`/`id`/`retry` carried, comment keep-alives skipped, CRLF tolerated, `id` persists across frames; `foldStream` folds poll snapshots into the view model with reset-on-evicted-cursor semantics and a 2000-event window.
- The response pane grows an **Events tab** while a stream is live: one row per event (kind glyph-color chip, `#id`, retry, first-line data with 120-char trim), auto-scrolling, "waiting for server events…" while idle, drop-marker when early events were evicted, a Stop button in the status row, and the tab count live-updating (`事件流 · 5 ●`). A subsequent normal send stops the old capture first. Extracts and timeline still run for non-streaming responses; a streaming send records history without a body.
- Fixes caught by the own-suite on the way: the first payload object used to be assembled with a spread order that let the snapshot's empty `done:false` mask the real status fields, `trimStreams` counted the just-created stream against its own cap, `stream.snap` was assembled in three inconsistent ways (closure/call/this), the timeout beat returned a bare `beat:true` without current state, and the pump's `!reader` fallback assumed `response.text()` exists.
- Regressions: host — real-HTTP server end-to-end (switch to capture, frames streamed until close, unknown-stream refusal); client — parser partial/complete/multi-line/CRLF/comment/id-persistence, fold hold/emit/reset, ApiView streaming send tab switch and per-event rows with kind and data.

### API: post-response extracts, OpenAPI & Postman collection import

- **Extracts tab**: each request carries rules `{name, source, expr, enabled}` with six sources — JSON path (`$.data.items[0].id`, a dot/bracket walker with quoted-key support, no wildcard engine on purpose), response header (case-insensitive), status code, full body, regex capture (group 1 else group 0), and the resolved request's own query. After every settled send `applyExtracts` writes hits into the ACTIVE environment (creating/overwriting rows by name) and reports misses in the tab footer (`uid · gone not found`); an all-miss run never half-writes empty variables, and with no active environment the tab says so instead of silently dropping. Rules ride drafts, history and favorites through the existing v2 snapshot (legacy snapshots normalize to no rules).
- **Collection import in the same dialog that already eats curl and .bru**: `openimp.js` detects pasted JSON as OpenAPI 3 (`paths × methods` → one request per operation: servers[0] + `{param}` → `:param` path rows + query params with examples, first-content-type bodies sampled from `example ?? schema` one property per type, names from summary/operationId) or Postman v2 (`{info.schema collection}`, folders flattened recursively, raw/urlencoded/formdata bodies, query-object URLs). Imports land as **favorites in bulk** (deduped by name against existing favorites, capped) with the first operation applied to the editor; malformed or empty collections surface through a real in-dialog error line (`setImportError` now actually declared and cleared on retype).
- Two correctness bugs caught by the own-suite: `runExtract` no longer demands an expression for the status source, and `postmanUrl` referenced an undeclared binding on object-shaped URLs.
- Regressions: jsonPath walk/miss/quoted-key, every source of runExtract including broken-regex and non-JSON refusal, applyExtracts write+miss+disabled-rule+all-miss-no-write (host-store level), OpenAPI three-operation spec (path-param syntax, query examples, sampled JSON body, form path), Postman folder flatten + urlencoded mapping, shape-detection refusals, the extracts tab render/round-trip (add → name/expr hold → remove empties), OpenAPI import applying the first operation and storing every favorite.

### task runner: run package.json scripts, click a failure, land in the file

- Host `lib/host/tasks.js`: jobs launch `npm run <script>` with no shell, gated twice — the name must be shape-clean AND present in the workspace's own package.json `scripts`, so a hand-built request cannot smuggle a command. Output streams into a per-job ring buffer (1 MiB tail, `dropped` + byte `baseSeq` when the head is evicted); `task.poll` long-polls new bytes with the same cursor protocol as `watch.poll` (response-close drops waiters, `beat` empty answers keep the pipeline warm), `task.kill` SIGTERMs then SIGKILLs after a 3 s grace, jobs are capped at 12 with a 10-minute TTL once finished, and everything dies with the plugin effect. `task.scripts` also reports which scripts are currently running so the palette shows live dots.
- Client: the Command Center's **Run Tasks…** opens a script palette (name + command + running marker), starting one swaps to an output panel that streams the tail auto-scrolled, distinguishes stdout from stderr, and reports running / exit-code / failure status. `failureAt` recognises go-test, tsc, eslint-colon, pytest-frame and rustc-arrow shapes and renders those lines as jump buttons into the editor; `foldTaskOutput` (pure) folds a poll snapshot into the panel state, honouring `reset` (buffer head evicted → replace the window) and byte cursors otherwise.
- Correctness caught in its own regression: two poll answers can land before a repaint, so folding happens INSIDE the state updater (prev is the truth, not a render-time ref) — and the fold must carry the job identity fields (script, pollSeq) through, or the next answer is silently rejected as stale.
- Regressions: host — scripts listing, absent-script and flag-shaped refusal, a real npm run streamed across polls with stdout/stderr split, exit code 3 surfaced, kill-on-finished reporting already, unknown-job refusal, SIGTERM path on a live job (npm-gated, skips cleanly where npm is absent). Client — every failure grammar plus noise refusal, fold append/reset/lineCount, palette rows and running dot, jump button wiring, stop affordance and its disappearance on completion, dropped-tail badge, and a CodeBody end-to-end: command → scripts → run → start → pump folds streamed chunks then stops at done with the exit code.

### Git deepening: compare refs, cherry-pick, conflict sides

- **Compare References** (Command Center `≷`): a dialog with base/head fields fed by the live branch list (local then remote, click-to-fill); submitting runs a new read-side `git.compare` route that verifies both refs through `rev-parse --verify --end-of-options` (flag-shaped and unknown refs refused before any git process spawns), diffs the two trees (`--name-status -z`, renames threaded through as `{from,to}`), and reports shortstat + commit count. Results land as a dismissible group on the Changes panel; each row opens a per-file diff through the new `scope:"compare"` of `git.diff`, and live watch refreshes an open compare diff exactly like a working diff.
- **Cherry-pick from history**: each commit row in the branch-commits list gains a `⤵` control with the repo's established two-step confirmation (first click arms to ✓, second picks). The write-side `git.cherryPick` route refuses non-hex shas before spawning, requires a clean tree with a human-readable reason, and treats the sequencer state — not git's exit code (conflict text on stdout defeats the ok heuristic) — as the authority: conflicts come back as `{conflicted:true}` with the updated status.
- **Conflict resolution UI**: when the host reports `inProgress` (cheap `.git` marker probes for CHERRY_PICK_HEAD / MERGE_HEAD / rebase-merge / REVERT_HEAD added to gitStatusAt), the Changes panel opens a sequencer banner listing the UU files, each with **ours / theirs** buttons routed through `git.resolve` (checkout --side + auto-stage, fenced like every git write), plus **Continue** (`--continue --no-edit`) and **Abort** for the whole sequencer. Busy state disables all sequencer controls to stop double-submits.
- `parseNameStatusZ` matches git's real `-z` layout — status and path are SEPARATE NUL fields (`R100\0from\0to\0`), caught by its regression on day one.
- Regressions: host — compare file list with rename status, merge-base/shortstat/count, unknown-ref and flag-injection refusal, compare-scope file diff, conflicting pick opening the sequencer, non-hex refusal, resolve-theirs content + staging, unknown side refusal, continue producing the cherry-picked commit with the original subject, re-conflict + abort cleaning the tree, sequencer kind whitelist, name-status NUL layout. Client — banner with both side buttons wired to callbacks, pick arm/confirm two-step, compare group rows with refs threaded to `onOpenDiff`, dismiss control, and the full CodeBody flow command→dialog→branches→compare→panel→diff→DiffView.

### editor productivity: workspace symbols and format-on-save

- **Search Symbols in Workspace** (`⌥⌘O` or Command Center): a new palette queries `workspace/symbol` through the existing per-root language servers (gopls / typescript-language-server / pyright) with a 220 ms debounce and a local seq guard so slow answers can never land over a newer query. Rows show the kind glyph, `name · container`, and the workspace-relative file:line; picking a row opens the definition with the normal navigation stack and match flash. Without an open document the route probes the workspace root for the first language marker (`go.mod`, `package.json`, `pyproject.toml`…), so the command works before the first file is opened. The client declares `workspace.symbol` (incl. `resolveSupport.properties: ["location.range"]`) in the initialize capabilities; symbols without a resolvable location are dropped rather than shown dead.
- **Format On Save** (default on, toggle persisted): saving a Go/TS/JS/Python draft now routes through `fs.formatDraft` — the draft is written through the existing `baseMtime` conflict guard first, the server formats what is on disk, and the formatted text is re-written and adopted into the editor buffer. The save notice distinguishes *Saved and formatted* from *Saved (formatter did not run)*; a formatter crash or timeout NEVER loses the save — the draft is already on disk and the reply carries `formatted:false` with the reason. A plain `fs.write` path stays untouched for non-LSP files and when the toggle is off.
- `applyTextEdits` (host, exported and unit-tested) converts LSP UTF-16 ranges to absolute offsets and applies right-to-left, clamping ends past EOF and defensively skipping overlapping edits; `textDocument/formatting` capability declared in initialize.
- Regressions: right-to-left multi-edit application, overlap skip, EOF clamp; workspace-symbol fuzzy query through the real gopls, marker probing without a document hint; `fs.formatDraft` writes-then-formats (disk content equals the returned text), advances mtime, refuses blind overwrite via `baseMtime`, and leaves the file intact on a refused format; client palette open→debounce→request→state rows→pick opens the definition; save routes a `.go` draft through `fs.formatDraft` with the guard and adopts the server-formatted text.

### live refresh: the workspace follows the disk

The Dev Workspace used to show the disk only as of the moment it loaded a file — an Agent editing in the background, a `go fmt` from the terminal, or a `git checkout` left the editor, tree and Git badges frozen until the manual ⟳. Now the host watches the workspace and streams coalesced change batches to every open workspace tab.

- Host `lib/host/watch.js`: one recursive `fs.watch` hub per resolved workspace root (shared by all sessions on it), events coalesced per path into monotonic batches on a 250 ms debounce; everything under `.git/` collapses into a single git tick because consumers only need "status changed". A retained log answers each client cursor; cursors older than what the log keeps get `reset:true` instead of a misleading partial list. New route `watch.poll` delivers batches by HTTP long-poll over the existing private-prefix JSON API — no new transport, bounded wait beats back so dead clients self-heal; response-close drops waiters, idle hubs are swept after five minutes, everything closes on plugin unload. Platforms without recursive watching (or with exhausted descriptors) degrade to `supported:false` rather than pretending.
- Client `src/client/watch.js`: `parentDirs`/`docAction` are pure folding helpers; `createWatchLoop` is the poll state machine — one baseline cursor per mount, capped error backoff, slow retry so a transient watcher failure heals itself. CodeBody folds batches into every surface: clean documents reload in place with cursor and scroll preserved (one merged `fs.read` per change, mtime-equal touches are dropped), the file tree refetches only the directories whose listings are actually shown without collapsing anything, an open working/index diff refetches its text, and git status refreshes through a debounce timer.
- **A dirty draft is never auto-discarded.** When the changed path is the open document and an unsaved edit exists, the banner offers the VS Code choice instead: Reload (discard draft) or Keep editing — the ⌘S `baseMtime` guard keeps blocking blind writes throughout, and live refresh never issues a host write on its own.
- Command Center gains **Toggle Live Refresh** (persisted, default on) and the panel warns once when the platform cannot watch, so manual ⟳ stays the honest fallback.
- Regressions added: host — baseline cursor, missing-cwd and missing-workspace errors, created-file delivery, per-path coalescing, `.git` ticks staying out of file paths, settled-cursor empty beats, and the pure `snapshotFor` cursor math (retention reset, per-path slicing, git flag, not-ready, unsupported). Client — loop state machine (baseline, streams, backoff, unsupported retry, stop), plus a full CodeBody lifecycle: exactly one baseline per mount, clean reload in place with cursor/scroll preserved, stale-dir invalidation, debounced git refresh, banner-without-buffer-touch for dirty drafts, no extra read on the conflict path, both banner round-trips (keep editing / reload discarding), and "live never writes".

### right sidebar opens at its maximum width

- The host seeds the right column's width preference at **45% of the frame** on its first opening (`RIGHTBAR_DEFAULT_RATIO` in `@deepseek-ai/dsh-client-ui-layout`), which is too narrow for an editor, an embedded browser and a request workbench. `rightbarwidth.js` now writes the preference once before any opening, so the **first opening takes the widest the frame allows** — the same ceiling the drag handle stops at (`[300px, 70%]` plus the frame's 400px centre reservation). The request is deliberately above the ceiling rather than a copied ratio, so the host keeps ownership of its own maximum.
- Dragging is unchanged and still wins: the handle writes the host store directly, and once a gesture settles the rendered track is measured and remembered (the host preference is in-memory only), so a later opening — including after a reload — restores the width the user chose instead of jumping back to the maximum. The ceiling is a fraction of the frame, so widening the window before that first choice moves the pending maximum with it; a panel already on screen is never re-widened under the user.
- The width action lives on the layout service's internal store delegation, not on the published `ILayout` face, so the whole feature is a probe: without a callable `setRightbar` it installs nothing and the host's stock behavior is left untouched.
- Added regressions: seam probing without assuming the seam exists, ceiling request landing on the host's clamped maximum, a remembered width restoring the first opening, junk/below-floor stored values ignored, a settled drag remembered only for the rightbar handle and only when a track is rendered, the measurement deferred until the gesture settles, the ceiling tracking a wider window before any choice, an already-chosen or already-visible panel left alone, and unload unhooks both listeners.

### copy-path feedback at the click site

- Copying a path from Changes (tree and flat views, including deleted files) or the Explorer row actions now flips the button glyph to a green check for ~1.4 s, with the title swapping to "Path copied". The previous success notice only reached the Code view's status bar and was easy to miss next to the rows — the click site itself stayed silent. Explorer context-menu copies flash the same row glyph after the menu closes.
- Failures keep reporting through the error notice and never show the check, so the feedback cannot fake success. The button clears its timer on unmount.
- Added regressions: success flips glyph/class/title and writes the expected absolute/relative text, failure keeps the copy glyph, and the Explorer row action flashes ✓ plus notifies.

### source-studied refinements from the Bruno and VS Code repositories

Both upstream repositories were cloned locally and read at the source level; the following behaviors are ported from their actual implementations rather than from documentation summaries.

- **Bruno path params**: `:name` segments in the URL path become rows in a second Path Params table inside the Params tab. The editor URL keeps them literal; enabled values substitute (URL-encoded) into the wire URL at send time, exactly like Bruno's `interpolateUrlPathParams` (`packages/bruno-app/src/utils/url`). Unresolved segments stay literal.
- **Bruno sync fidelity**: `syncParamsFromUrl` now follows the collections reducer (`ReduxStore/slices/collections`): disabled query rows survive URL edits (re-joining when re-enabled), path rows keep their values across URL changes, and vanished `:name` segments drop their rows.
- **Bruno `.bru` collection interop**: new `brucol.js` speaks a compatible subset of the v2 grammar (`packages/bruno-lang`: `meta{}`, method block, `params:query`/`params:path` with `~` disabled prefixes and quoted keys, `headers{}`, `auth:basic`/`auth:bearer{}`, indented `body:<mode>{}` blocks with column-0 `}` terminators, unknown blocks skipped). The import dialog auto-detects `.bru` documents next to curl, and the Code menu gains a **Bruno · .bru** entry that exports the request with `{{var}}` templates verbatim — the property that makes Bruno collections Git-friendly.
- **VS Code preserve-case replace**: the replace row gains the `AB` toggle; the replacement case pattern is ported from `base/common/search.ts buildReplaceStringWithCasePreserved` (ALL-CAPS / all-lower / capitalized / mirrored, per hyphen- and underscore-segment). Like VS Code it only applies to static replacement text, not `$`-group patterns.
- **VS Code current-match highlight**: while the find widget is open, the active match gets a solid highlight (token runs are split at the match range) and a distinct gutter color, separating it from the other matches.
- **VS Code sticky tabs**: the tab context menu pins/unpins; pinned tabs move to the front of the strip and survive Close Others / Close to the Right / Close All (`excludeSticky` in `editorActions.ts`), while an explicit single close still closes them. Pins persist with the session navigation state.
- **VS Code problems filters**: the Problems panel header shows per-severity counts with error/warning/info toggles (markers view filter model), reporting shown/total while filtered.
- Regressions added for all of the above: preserve-case matrix and per-match application, path-param sync/substitution/wire resolution, disabled-row retention, `.bru` round-trips (raw/form/multipart/auth/quoted keys/unknown blocks), pin ordering and bulk-close exclusion, current-match highlighting, and severity filtering.

### Bruno-style API request workbench

- The curl tool now follows [Bruno](https://github.com/usebruno/bruno)'s request model: **URL ↔ Query-params two-way sync** (typing `?a=1` in the URL fills the Params table; editing the table rebuilds the URL, disabled rows leave it but keep their values), **named environments** with a tool-row selector and Bruno's "No Environment" state (the legacy flat variable list migrates into one active *Default* environment on load), a dedicated **Auth section** (None / Bearer / Basic) that generates the `Authorization` header at send time and overrides a same-named manual header, a response **Timeline** tab showing the exact resolved wire request (post-substitution URL, final headers, body/multipart, timeout) next to Body and Headers, and a **</> Code** menu generating runnable **curl / JavaScript fetch / Python requests** snippets from the resolved request.
- curl import hardened toward curlconverter (the parser Bruno uses): `$'ANSI-C'` quoting, attached short-flag values (`-XPOST`, `-H'K: V'`, `-d'{}'`), `--flag=value` long forms, `--form-string`, `--url-query`, curl's empty-header form (`-H 'Name;'`), `-u` and `Authorization: Bearer/Basic` headers folding into the Auth section (undecodable values stay headers), and consecutive `k=v` data chunks without a non-form Content-Type importing as **form-urlencoded pairs** instead of a raw body. Imported raw bodies pick their language (json/xml/html/text) from the Content-Type or a shape probe. Export emits `-u` for basic auth and an `Authorization` header for bearer, so `toCurl → parseCurl` round-trips the auth section.
- Architecture: request-data logic moved out of the 571-line component into two pure modules — `reqmodel.js` (sync, environments, auth, `resolveRequest` as the single builder shared by wire/Timeline/codegen, history helpers) and `codegen.js` (snippet serializers) — leaving `apiclient.js` as UI wiring only; drafts and history/favorite snapshots carry `v: 2` and legacy snapshots are normalized (old send-time param merge) on restore.
- Added regressions for tokenizer/quoting/attached flags, form & auth import, export round-trips, both sync directions and their stability, environment migration/selection/rename/delete, auth override semantics, resolveRequest substitution, all three generators, and component flows (query sync, environment switching driving `{{host}}`, Timeline content, bearer/basic wire headers, codegen clipboard, curl import mapping); updated the `-u` and `-d k=v` parser expectations to the new Bruno-style shapes.

### VS Code editor ergonomics

- Dev Workspace adopts three [VS Code](https://github.com/microsoft/vscode) editor workflows: an **editor-tab context menu** (Close / Close Others / Close to the Right / Close All, with disabled states and the existing dirty guard), **Reopen Closed Editor** (`⌘/Ctrl+Shift+T`, a bounded most-recently-closed stack restoring cursor position), **find & replace** (`⌘/Ctrl+Alt+F` or the find widget's ⇄ toggle: Replace / Replace All with regex `$1`/`$&` expansion; results land in the edit buffer for review and save through the existing ⌘S mtime conflict guard — never written blindly), and a **Problems panel** (`⇧⌘M` or the diagnostics chip: severity-sorted diagnostics, click to jump to the line).
- The Command Center gains Find and Replace, Toggle Problems, Reopen Closed Editor and Close All Editors entries, keeping keyboard and pointer workflows equivalent.
- Architecture: tab-list transitions (`tabs.js`) and the replace splice (`codeview.js applyReplace`, right-to-left per line with stale-match refusal) are pure functions; `ProblemsPanel` joins the shared overlays and dismissal registry.
- Added regressions for close-others/right/all through the real menu, MRU reopen ordering, replace-one/replace-all/regex-group replacement, edit-buffer-only writes, problems open/jump/Escape, and command-center contents, running the workbench with effects enabled.

### terminal entry beside the workspace

- Dev Workspace now opens DSH's own terminal beside itself: a **New Terminal** button in the toolbar tool group and a Command Center entry of the same name call `ctx.sidebarRight.openTab('terminal', { preferNewPane: true })`, so the terminal splits the current docked pane under the host's two-pane and room rules and falls back to a tab in that pane. A successful open also clears a stale error banner.
- The plugin renders no terminal of its own. xterm.js, input ownership, window holds, reload bindings, theme and the permission model stay with `@deepseek-ai/dsh-client-ui-sidebar-terminal` and `@deepseek-ai/dsh-api-terminal-controller`, so a DSH upgrade cannot strand a second terminal implementation here.
- Availability is a registry probe, not a guess: profiles without the `terminal` tab type hide both entry points instead of showing a control that fails. Missing session, missing capability and a failed open each report their own banner text. The result is trusted from the host rather than inferred by diffing the tab list, because the `terminal` type is `multiple: true` and every open is a new instance.
- The host's **New terminal** row is folded out of the left navigation (`LEFT_TOOL_HIDDEN_KINDS`), following the one-primary-entry rule already applied to file browsing: Dev Workspace owns the terminal entry. The global `⌃` shortcut is untouched, so a terminal stays reachable without opening the workspace. A restored selection for a folded-away tool hands the main panel back to Conversation instead of stranding a blank page. README documents that terminal commands run with system-user permissions, outside the Agent's sandbox and approval policy.
- Added terminal-entry regressions for the registry probe, hidden/unavailable path, split preference, trusted success, missing session, open failure, hostile registry, inert fallback, and zh/en dictionary parity; added left-navigation regressions for the folded terminal row and stale-selection recovery, and moved the multi-instance close semantics onto the remaining multi-instance tool.
- Verified syntax, full regressions and the host contract (`preferNewPane`, `openTab`, `mounted`). Authenticated live visual inspection remains unavailable in this environment.

### refined browser chrome

- The browser tab is now a window with its own sub-tab strip: every sub-tab owns a carrier (Desktop webview guest / Web iframe), address history and title; the strip switches, closes per tab and adds tabs with + (new tabs follow the configured start page). Desktop keeps every guest resident; Web keeps only the foreground page alive and restores the others from the per-window checkpoint. Page popups (`window.open` / `target=_blank`) open as background sub-tabs; the host strip keeps the fixed browser label while page titles live on the sub-tab chips. Legacy single-page checkpoints migrate into a one-tab window; up to 10 sub-tabs per window.
- Grouped back/forward/reload controls and secondary tools around a prominent address field, with bookmark and Go actions inside the field.
- Replaced character glyphs with consistent SVG icons, added selected tool states and local Cmd/Ctrl+L address focus, and replaced the loading text row with a reduced-motion-aware progress line.
- Refined bookmark/settings hierarchy and empty states; narrow panels use a predictable two-row toolbar. Rendering remains owned by the existing DSH carrier.
- Verified syntax, full regressions and UI rule scan. Authenticated live visual inspection remains unavailable.

### copy paths from Changes

- Added accessible copy-path actions to file and directory rows in Changes tree and flat views, covering staged, working and branch changes, including deleted files. Click copies an absolute path; Alt-click copies the repository-relative path.
- Paths resolve against the Git repository root for nested/multiple repositories. Clipboard errors surface instead of reporting false success.
- Split Changes row navigation and actions into sibling controls, preserving drag handles without nesting buttons.

### reliable file-tree deletion

- Split Explorer row navigation and action buttons into sibling controls, removing nested interactive buttons.
- Deleting a file or folder now shows a named confirmation below the row, independent of hover actions. Confirming shows progress and refuses duplicate requests; failures remain visible for retry.
- Added file/folder cancellation, confirmed deletion, duplicate prevention, failure feedback and editor notification regressions.

### Explorer and Changes file dragging

- Added typed internal drag data for Explorer, Changes tree/list and editor tabs, scoped to the workspace and Session.
- Drop Explorer files into the editor to open source, or Changes files to view their captured repository/scope diff, including deleted files. Editor tab drags reorder views without moving files.
- Explorer folder moves retain their existing disk-move behavior. Plain text, OS files, directory-to-editor and foreign-session drops are not accepted; unsaved edits remain protected.

### embedded browser bookmarks and settings

- Added an enhanced Browser page using the DSH lease-scoped Desktop browser bridge (restricted iframe fallback on Web), without bundling another browser engine. Native history, approved popups, Workspace storage isolation, explicit page restore and system-browser escape remain available.
- Added profile-persistent bookmarks, favorites bar, folders, search, edit/delete, home URL and new-tab start settings. Host persistence serializes writes and rejects stale revisions; UI and `browser_bookmarks` use the same service.
- Settings accurately explain that DSH currently exposes no Chrome extension install/enable/configuration API.
- Added browser regressions for URL policy, durable data, conflict/retry behavior, guest acquisition/disposal/crash recovery, requested URL preservation, Workspace partitioning and UI settings flows.
- Verified real Host browser-data initialization; live authenticated Electron page rendering and extension support remain outside automated verification.

### left tool entries toggle workspace tabs

- Left entries now close an already open matching tool tab. The last real tool tab also collapses the right workspace; retained guide tabs do not keep it open. Other tools and other sessions remain untouched.
- A manually collapsed workspace is revealed before any close. With multiple matching instances (such as terminals), the active matching instance is closed first. Browser pages can reopen immediately after a toggle close.
- Registered native close cleanup guards for unsaved Code IDE and Skills edits, protecting both left-entry closes and native tab closes.
- Added toggle, final-tab, session-isolation, multi-instance, immediate-reopen and unsaved-close regressions.

### left navigation, right workspace

- Moved all toolbox entry points into native left panel rows alongside Plugins and Automations. Selecting a tool restores Conversation and opens the current session’s right workspace through public layout/sidebar services.
- Removed owned right guide entries and replaced the duplicate right launcher with a workspace hint. Browser/terminal and other registered tool entries follow the live registry; browser reuse now reveals a collapsed workspace.
- Added regressions for global-panel navigation, current-session targeting, no-session feedback without delayed cross-session opens, dynamic tools and unload cleanup.

### consistent transient-layer dismissal

- Added one shared, non-modal pointer/Escape dismissal registry for API dialogs, IDE palettes, file menus, skills forms and temporary destructive confirmations. Outside pointer events continue to their destination; Escape affects only the top visible layer, with IME protection and listener cleanup.
- Favorites and curl import retain drafts when dismissed. Tool-page hiding closes transient UI without cancelling document edits. Trigger buttons toggle without reopening accidentally.
- Fixed duplicate input/palette keyboard handling in quick open and symbol lists, and duplicate trailing insert rows in legacy request drafts.
- Added listener-lifecycle and component regressions plus 9 Chrome fixture checks using actual DOM pointer/keyboard events. See [interaction audit](docs/interaction-audit.md) for coverage and verification limits.

### API request builder layout

- Reorganized API debugging around a method/URL/Send row followed by configuration tabs; import/export, favorites and history remain in a compact utility row.
- Added a shared request-fields table for query parameters, headers, form/multipart bodies and environment variables, with Name/Value/Description columns, enable checkboxes, row deletion and a trailing insert row. Variables are now a configuration tab.
- Disabled fields remain in drafts/history/favorites but are excluded from HTTP requests and curl exports. Old rows without an enabled flag stay enabled.
- Verified 452 assertions across all suites; checked light/dark component previews at 1100px and 390px container widths. These previews use fixture data and do not represent a live authenticated DSH session.

### consistent editor navigation

- Opening files, Git diffs, commits and chat diffs dismisses transient panels so search cannot cover the selected document. Clicking the current editor tab also dismisses panels without reloading the file.
- Search, quick open and the command center replace each other. Search inputs survive dismissal; Escape closes navigation panels before cancelling an editor draft.
- Centralized unsaved-edit checks protect file navigation and refresh. Added regression coverage for file clicks, retained queries, panel switching, Git navigation and draft protection.

### unified Dev Workspace

- Merged the primary file browsing and code editing entry into **Dev Workspace / 开发工作台**. The existing Code IDE `TreePanel` is now the launcher’s single primary workspace explorer, with file operations, previews, search, editing, LSP and Git review in one context.
- The Start launcher filters the host’s redundant `files` guide entry to avoid presenting two competing workspace file browsers. The host file page remains available through host capabilities for compatibility.
- Renamed the in-workspace Files control to **Explorer / 资源管理器**, clarified launcher grouping, and added a regression test that prevents the duplicate file entry from returning.

### Code IDE command center

- Renamed the Code Explorer surface to **Code IDE / 代码 IDE** across the launcher, tab metadata, locale and package documentation.
- Added a keyboard-first Command Center (`⌘/Ctrl+Shift+P`) that unifies file browsing, source control, workspace search, quick open, current-file symbols, word wrap, side-panel visibility and refresh. Actions reuse existing handlers so navigation state and concurrency guards remain consistent.
- The interaction direction follows the continuous workbench model documented by [VS Code’s user interface](https://code.visualstudio.com/docs/editing/getting-started/userinterface) and [code navigation](https://code.visualstudio.com/docs/editing/editingevolved): one editor context, discoverable commands, breadcrumbs/symbols and source control close to the file.

### browser launcher reuse

- The toolbox Browser launcher now focuses an existing browser in the on-screen session, including older UUID-backed tabs, instead of always creating another page. Existing navigation is preserved; Doubao is only the initial URL when creating a new page.
- Repeated clicks before the sidebar inventory updates are suppressed. Reuse does not cross sessions or close existing pages.
- This change belongs to the plugin launcher; links that explicitly open a new browser page and Chromium renderer processes retain their host behavior.

### scoped code search

- Files search the workspace by default, with an explicit directory field and a folder context-menu action.
- Changes keep filename/path filtering separate from code-content search. Content search derives staged, unstaged and untracked files on the Host; empty changes do not widen to the workspace, deleted files skip, and glob filters only narrow the set.
- Literal Git filenames, nested selected repositories, result batching, and stale scope response handling have regression coverage. Search labels show the active scope.

### task-oriented layouts

- Code: full-width list/editor navigation below 620 px, retained document state on Back, search and quick-open grouped in the rail.
- Changes: review files before expanding the commit composer; branch history becomes a disclosure and expands for filtering.
- API: independently scrolling request/response panes with a draggable, keyboard-accessible separator and reset.
- Skills: descriptions and installation paths are disclosed on demand so instructions appear sooner.
- Added layout interaction regression coverage and light/dark, narrow/wide component preview checks; details and examples are in `docs/ui-system.md`.

## 1.5.0 (2026-11-11)

### Changed — unified UI system

- Added a cohesive visual foundation across Code Explorer, Changes, API Tester, Skills Manager and the Start launcher: three surface levels, consistent border/radius/spacing tokens, clearer foreground hierarchy, one interaction accent, and semantic success/warning/error colors.
- Standardized toolbar, segmented controls, inputs, tabs, chips, primary buttons, focus rings, empty states, overlays and response/code surfaces for both light and dark DSH themes.
- Improved the Code and Changes rails with clearer active states, section rhythm, branch metadata and search/filter grouping.
- Improved API request/response hierarchy, Skills list/detail/editor hierarchy and launcher rows without changing their existing behavior.
- Added responsive container rules and checked wide and narrow sidebar layouts for horizontal overflow.

### Verification

- 386 assertions green across host, client, search, nested, parent and remote suites.
- Chrome component previews checked API, Skills, Changes, launcher and references peek at 360 px and 1000 px in both actual DSH themes (20 states); no horizontal control overflow. Enabled primary button contrast exceeded 4.5:1. This is not an authenticated end-to-end GUI test.
- Corrected primary button text to the actual `label-primary-foreground` token, supplied the launcher with its own local aliases, preserved editor monospace fonts, and let narrow peek headers wrap the shortcut hint.

## 1.4.2 (2026-11-11)

### Fixed

- **Branch-changes baseline used a stale LOCAL default branch.** `detectBase` stripped the `origin/` prefix from the `origin/HEAD` target, so `merge-base` ran against local `master`/`main`: whenever the local copy lagged behind the remote, the "branch committed changes" list inflated with the remote's own history (e.g. 141 files / 159 commits for a small feature branch). The baseline is now the remote-tracking ref (`origin/master` / `origin/main`); local branch names remain the fallback only when no remote ref exists.
- **"变更行 0" chip on files the changes list insists are modified.** Diffs without content hunks — mode/permission-only changes, binaries, rename/copy metadata, empty additions — now carry an explanatory `note` from `git.diff`, and the whole-file view shows it as a chip instead of the baffling zero count.

### Tests

- Regression: mode-only diff returns the explanatory note; a feature branch's base resolves to `origin/main` (remote-tracking default), while a checkout of the default branch itself still reports no base.

## 1.4.1 (2026-11-11)

Quality review round: an independent audit (separate agent, read-only, all findings reproduced in sandboxes) found 1 critical + 6 major + 10 minor issues; every one is fixed with regression tests (suite now 353 assertions).

### Fixed — data loss

- **Workspace replace could permanently truncate files >4 MiB**: `fs.read` returns a capped prefix and the replace flow wrote it back over the original. Replaces now skip truncated files with a per-file error.
- **Skills editor could truncate SKILL.md >1 MiB on save**: `skills.read` now reports `truncated:true` and the editor blocks saving truncated content (warning chip + toast).
- `readFencedText` / `skills.readCapped` read only the capped prefix of oversize files instead of buffering multi-GB files into the host process (OOM risk).

### Fixed — fences & git safety

- **Symlinked skill directories** (e.g. `.agents/skills/evil -> $HOME` carried by a cloned repo) could smuggle reads/writes/deletes outside the skill roots — all four skill routes now do a realpath containment re-check.
- **`fs.create` / `fs.rename` destinations** resolved lexically — a symlinked dir inside the workspace could redirect creates/moves outside. Both now realpath the nearest existing ancestor and re-fence (`resolveFencedNewPath`).
- **Parent-tree reads exposed hidden directories**: when the workspace sits directly under `$HOME`, `fs.read ../.ssh/...` was allowed. Extra read roots now refuse any path with a dot segment.
- **Cross-session cache leak**: `extraReadRoots` cached the first workspace's roots process-wide; later sessions inherited them. Roots are now computed per call (only the workspace-independent Go roots are cached).
- **Git write routes on enclosing repos**: with the session cwd inside a larger repo, `commit`/`push`/`stash`/`checkout`/`pull`/`fetch` silently mutated the repo beyond the workspace while `stage`/`discard` refused it. All write routes now share one fence (`fencedRepoRoot`) and refuse with a clear error; reads (status/diff/log/blame/branches) stay lenient.
- **`git.revertHunk` race**: the client now sends the rendered hunk header and the host refuses on range mismatch ("diff has changed; refresh") instead of reverting a shifted hunk — previously an agent editing the same file alongside could cause an unrecoverable wrong-hunk revert.
- **Glob metacharacters in filenames** (`a*.txt`) swept sibling files in stage/discard/diff/log/restore — all git pathspecs are now `:(literal)` (blame excluded: it doesn't parse the magic and is read-only).
- `runGit`: maxBuffer overflow no longer counts as success (truncated diffs were returned as complete); timeouts now SIGTERM first and SIGKILL after a 3 s grace so a killed git can clean up `index.lock`.

### Fixed — UI behavior

- Tree refresh/reveal no longer flickers loaded subtrees away (previous listing stays visible while refetching; a failed refresh keeps stale entries).
- Dragging a file onto another **file** row moves it into that file's folder (VSCode behavior) instead of falling through to the workspace root; root-drop only triggers on the bare panel background.
- Switching files clears stale floating UI (file history 🕘, go-to-line, symbol palette).
- Hunk revert is two-step (⟲ arms an inline danger confirm), consistent with every other destructive action.
- Active editor tab auto-scrolls into view; go-to-line clamps to the wrap render cap in wrap mode.
- Auto gutter marks are debounced (220 ms) — rapid tab switching no longer spawns a git process per passthrough file.
- Workspace replace invalidates the search context cache (stale previews) and the cache is bounded to 30 files.
- ripgrep timeouts return partial results with `timedOut:true` instead of burning another 15 s on grep and misreporting "grep could not run".
- `parseCurl`: line continuations are handled in the tokenizer — single-quoted bodies keep literal backslash+newline (multi-line bodies survive roundtrips), double-quoted fold per POSIX; `-c/--cookie-jar`, `-T/--upload-file` & co no longer leak their values into the URL.
- NaN `limit` falls back to the default instead of silently returning empty results.
- LSP servers no longer idle out while the user is reading code (diagnostics/status calls touch the idle timer); `didOpen` sends correct languageIds for `.pyi/.mjs/.cjs/.mts/.cts`.
- `api.send` streams responses and aborts at the 2 MiB cap instead of buffering unbounded bodies.

### Changed — structure

- `curl.js` split out of `apiclient.js` (pure curl wire format: parse/serialize/quote); `searchpanel.js` split out of `overlays.js` (search UI + match highlighting). `apiclient.js` 800→553, `overlays.js` ~750→355 lines.

## 1.4.0 (2026-11-11)

Second competitor-parity round: the remaining VSCode / GitLens / Postman gaps.

### Added

- **Find widget (⌘F)**: `Aa` match-case, `ab|` whole-word and `.*` regex toggles (VSCode parity); invalid patterns show a hint instead of silently matching nothing; matches flash their actual matched text; options persist per session.
- **Workspace replace**: ▸ toggle in the search panel reveals a replace row — per-file ⇄ action and Replace All with a two-step confirm showing the file count; literal replacements keep `$` literal while regex mode honors `$1`/`$&`; every write goes through the `baseMtime` guard so external edits are never clobbered; capped at 200 files per run with a summary toast.
- **Staged diff scope**: `git.diff scope:"staged"` (index vs HEAD); staged-section rows open it, with its own chip label.
- **Git stash suite**: `git.stash.list/save/apply/pop/drop` routes (ref-validated, deterministic nothing-to-stash pre-check incl. the untracked-only case, conflict-tolerant apply/pop); collapsible 贮藏 section in the Changes panel with inline message input, include-untracked checkbox, and Apply/Pop/Drop (two-step) per row.
- **File history (GitLens-style)**: `git.history` route (`log --follow`, relative dates); 🕘 head button opens the history overlay; clicking a commit shows that commit's diff **scoped to the file** (`git.diff` commit scope gained an optional path filter).
- **Hunk-level revert**: `git.revertHunk` re-derives the patch fresh and reverse-applies it via `git apply -R -` (stdin; worktree-only, index untouched); ⟲ button on every hunk row in both diff views, working scope only.
- **Editor tabs**: open files join a tab strip (dedup, capped 15, persisted); switching restores per-tab cursor+scroll; middle-click or ✕ closes with neighbor fallback; unsaved-edit guard; file/folder deletion evicts tabs.
- **File tree**: drag-to-move (files and folders, root drop included) with canDropInto guards and drop-target highlight; auto-reveal expands ancestors and scrolls to the file opened from search/quick-open/LSP jumps; type-tinted file glyphs shared with the changes tree.
- **API tester**: collapsible Query Params table (merged into the URL at send and in copy-as-curl, same-name override, fragment preserved) and a per-request timeout input (clamped 1–120 s); both persist in drafts, history and favorites.

### Changed

- `openDiffSource` always reloads from the host (mtime LRU keeps it cheap) — the source view can no longer show stale content after a hunk revert or external edit.
- `parseDiff` drops the trailing empty segment, removing the phantom context row at every diff tail.

### Tests

- 45+ new assertions across the round: find matcher (smart-case/words/regex/zero-length), replace engine ($-escaping, capture refs, multiline anchors), staged scope, stash flow (incl. untracked sweep + pop restore), history + scoped commit diff, revertHunk (two-hunk selectivity, range/fence errors), tab list algebra, mergeParams, tree drag/reveal helpers, DiffView revert wiring.

## 1.3.0 (2026-11-11)

Competitor-parity round: every module benchmarked against VSCode / GitLens / Postman and closed to the gap.

### Added

- **Diff view (VSCode parity)**: side-by-side mode (▥ toggle, persisted) with aligned mod rows, wrapped cells and empty-side fillers; word-level intra-line highlight in **both** views (token prefix/suffix trim, zero-width caret for pure insertions); ↑↓ change navigation with centered scroll and outline highlight.
- **SCM (VSCode/GitLens parity)**: `git.push` route — pushes to the exact upstream refspec, publishes with `-u` when no upstream exists, refuses detached HEAD, never force; push button in the branch palette; **amend** toggle in the commit box (`git commit --amend -m`); opening any file with uncommitted changes now loads gutter diff marks automatically (untracked files skipped).
- **Search (VSCode parity)**: results grouped under collapsible sticky file headers with counts; every match occurrence highlighted in result rows and context lines with the engine's smart-case rule (regex-aware, invalid patterns degrade safely).
- **API tester (Postman parity)**: **Copy as curl** (`⧉ curl`, POSIX-quoted, one flag per line, re-importable by the curl parser — roundtrip tested); **environment variables** (`{{}}` table persisted in localStorage, substituted in URL/headers/body/form values at send time, unknown names stay literal).
- **File tree**: 📋 hover action on every row — click copies the absolute path, ⌥/Alt-click copies the workspace-relative path.
- **Save-conflict guard (VSCode parity)**: `fs.read` returns `mtimeMs`; `fs.write` accepts `baseMtime` and refuses the write when the file changed on disk since load — external edits are never silently clobbered; the editor surfaces a localized conflict notice and refreshes its mtime after each save.

### Fixed

- `parseDiff` dropped a phantom trailing context row (git diff text ends with `\n`), which consumed a line number at the tail of every diff.
- `toCurl` initially split flag names and values across continuation lines; logical units (`-X POST`) now stay on one line.

### Tests

- 27 new assertions: push round-trips against a real bare remote (publish, tracking, diverged refusal, detached refusal), amend semantics (replaces instead of adding, folds staged content), mtime guard (stale refusal, untouched file, compatibility), toCurl/substituteVars/buildEnvMap/shellQuote incl. parseCurl roundtrips, pairRows/intraLineDelta/intraMarks, matchRanges/highlightText.

## 1.2.0 (2026-11-11)

### Added

- **Git commit flow**: `git.stage` / `git.unstage` / `git.commit` host routes; the Changes panel splits into Staged/Changes sections with per-row and per-directory +/− actions, section-level stage-all/unstage-all, and a commit box (Enter commits the staged set; with an empty index the button explicitly becomes "Stage All & Commit").
- **Image preview**: `fs.read` returns base64 data URLs for png/jpg/gif/webp/avif/bmp/ico (10 MiB cap, oversize reports kind without payload); the editor renders them on a checkerboard backdrop. SVG joins the default-preview set (rendered via charset-safe data URL, toggle to raw).
- **Search enhancements**: `search.text` accepts `regex` and `words` options; include filters support comma/semicolon-separated multi-globs with `!` exclusion; engine errors (e.g. invalid patterns) surface inline instead of silently falling back. Result rows expand ±3 context lines on demand (click any context line to jump to it).
- **API tester**: automatic request history (localStorage, newest first, capped 30, full request snapshot, one-click restore, per-row delete/clear), named favorites (☆ Save, same-name replaces), and multipart/form-data sending (host builds FormData so fetch sets the boundary; curl `-F` imports as multipart fields).
- **Editor**: word-wrap mode (↩ button / ⌥Z, persisted per session, flow layout with inline line numbers, capped at 5000 lines) and a go-to-line palette (⌘G / clickable Ln-Col chip).
- **Multi-language LSP**: server descriptor table — Go (gopls), TS/JS (typescript-language-server), Python (pyright-langserver or pylsp); one server per language per project root; `lsp.status` reports the active server label; missing binaries degrade gracefully. Token click-jump extended to TS/JS/Python.
- **Syntax highlighting**: json (with distinct property names), yaml, sh, toml, rust, java, c/cpp, sql (case-insensitive keywords), css; hash-comment languages no longer mis-tokenize `//` inside values.
- **CI**: GitHub Actions workflow (Node 20 + pnpm + gopls); host LSP assertions skip instead of failing when gopls is absent.
- English README (`README.en.md`); fence regression tests (symlink refusal, escape refusal for create/rename/stage).

### Fixed

- `git.discard` failed with ENOENT on deleted files (lstat-based resolution required the file to exist); it now resolves repo-relative paths without touching disk.
- Git working-tree paths in multi-repo workspaces resolved against the session cwd instead of the selected repo root (discard/stage/unstage hit the wrong tree or threw).
- Unborn-HEAD repos: unstaging now falls back to `git rm --cached --ignore-unmatch` (restore/reset need a HEAD commit); localized git messages no longer break the empty-index no-op.
- Dropped the dead `IconBolt` import; commit-list rows and the new commit box no longer share the `ce-commit` class name.

### Changed

- **Refactor**: `components.js` (2033 lines) split into `pathtools.js`, `tree.js`, `changes.js`, `overlays.js`, `codeview.js` (pure row builders `computeVisible` / `computeGutter` / `computeWrapRows` / `buildTokenCells`) and `code.js` (stateful orchestrator); `findModuleRoot` generalized to `findProjectRoot` with per-language markers.
- gopls-specific UI copy generalized to "language server"; the head chip shows the detected language instead of a Go-only badge.

## 1.1.0 (2026-11-10)

- Renamed `@local/dsh-code-explorer` → `dsh-plugin-kit`; MIT license + README.
- File tree create/rename/delete, editor save, blame column, branch switcher, whole-file diff marks + change rail, folder discard, tree/list toggle, md/html preview, skills manager (incl. bundled read-only group), Postman-style API tester with curl import, grouped sidebar launcher.
- Host split into `lib/host/*` modules (behavior unchanged).

## 1.0.0

- Initial bundle: Code tab (file tree, virtual-scroll editor with gopls jumps, git changes + diffs), chat call-diff rows, host HTTP API.
