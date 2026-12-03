# `ctx.pluginKit`（Client 服务 v2）

其他浏览器侧插件不必自行实现"打开文件/看 diff"，通过这个服务驱动本插件的代码工作台。服务只排队一个导航请求，编辑器状态（导航栈、草稿、LSP）仍由工作台独占，调用方无法破坏它。

## 用法

```js
export const inject = ["pluginKit"];

export function apply(ctx) {
  // 打开并定位（行/列从 1 开始）
  ctx.pluginKit.openFile("app/main.go", { line: 42, column: 3 });
  // 等价写法
  ctx.pluginKit.navigate({ path: "app/main.go", line: 42 });
  // 打开某个文件的 diff：scope = working | staged | branch | commit
  ctx.pluginKit.openDiff("app/main.go", { scope: "staged" });
  // 用可替换的预览标签连续跳转（不堆 tab）
  ctx.pluginKit.openPreview("app/main.go", { line: 42 });
  // 提交一次语言服务器算好的编辑：位置 1 基、UTF-16 列，路径相对工作区
  ctx.pluginKit.applyWorkspaceEdit([
    { path: "app/main.go", textEdits: [{ line: 42, col: 6, endLine: 42, endCol: 11, text: "Total" }] },
  ]);
  // 特性探测（v2）
  ctx.pluginKit.capabilities(); // { version: 2, methods: [...] }
}
```

## 契约

| 成员 | 说明 |
|---|---|
| `version` | 当前为 `2`；新增方法升 minor，改签名/语义升 major |
| `openFile(path, {line, column})` | 打开 Code 标签并载入文件；路径为空抛 `TypeError`；返回 `true` |
| `navigate({path, line, column})` | `openFile` 的别名，语义更直观 |
| `openDiff(path, {scope})` | 打开该文件的 diff，默认 `working` |
| `openPreview(path, {line, column})` | 用**可替换的预览标签**打开（连续跳转不留一堆 tab），v2 新增 |
| `applyWorkspaceEdit(edit)` | 提交 `[{path, textEdits}]`；面板按自己的规则落地——**正在编辑且未保存的文件只在缓冲区里改**，其余走 `fs.applyEdits`（任一文件磁盘变动则整批不写）。v2 新增 |
| `capabilities()` | `{version, methods[]}`，供调用方特性探测，v2 新增 |
| `registerViewer` | **尚未提供**：面板自己决定图片/Markdown/文本的呈现，等有独立 viewer 管线再加 |

## 实现要点

- 服务在 `src/client/plugin-service.js`，由 `src/client/index.js` 注册到 `ctx.pluginKit`。
- 请求走 `src/client/actions.js` 的 action bus：标签未挂载时缓冲一条，120ms 内重放到第一个订阅者，保证"先请求后开标签"也能生效。
- 调用方只传路径与位置；相对路径按工作区解析，围栏与保存冲突仍由 Host 侧负责（见 `docs/host-contracts.md`）。

## v2 的变化

- 版本 1 → 2 是 **minor**（只加方法，`openFile/navigate/openDiff` 语义未变），现有调用方无需改。
- `applyWorkspaceEdit` 刻意不暴露成「直接调 `fs.applyEdits`」：面板知道哪个文件正被编辑且未保存，这是「改名不吞掉未保存工作」这条保证的唯一持有者。
- 预览标签走 `tabs.js` 的 `placePreview/commitPreview/releasePreview`：可替换槽位被钉住(pinned)或进入编辑态即结束预览生命。
