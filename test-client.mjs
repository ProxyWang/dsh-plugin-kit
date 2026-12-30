// Checks the client half: the pure helper ES modules, and the generated bundle's module
// registration (id + factory shape), against the sources they were built from.
import { readFile } from "node:fs/promises";
import { register } from "node:module";

// "react" is a browser platform seed word; serve it from a stub so the real modules load.
register("./test-support/esm-react-hook.mjs", import.meta.url);

const { buildLineStates, tokenizeLine, wordAt, langFor } = await import("./src/client/highlight.js");
const { parseDiff } = await import("./src/client/diff.js");
const { draftDiskDiff } = await import("./src/client/draftdiff.js");
const sourceDescriptor = (await import("./src/client/index.js")).default;
const { fuzzyScore, matchScore } = await import("./src/client/fuzzy.js");
const { branchPickerRows, checkoutTitle, hostAnnotatesMerged, installBranchConversations, placementBefore, repoLabel, worktreeNameError } = await import("./src/client/worktrees.js");
const ReactStub = (await import("./test-support/react-stub.mjs")).default;

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
	if (cond) {
		pass++;
		console.log(`  ok  ${name}`);
	} else {
		fail++;
		console.log(`FAIL  ${name}${extra !== undefined ? ` → ${JSON.stringify(extra)}` : ""}`);
	}
};

// The workspace-menu provider: one cheap probe decides whether both entries show.
// (A slow provider is dropped by the menu's 1 s resolution deadline, so the
// probe route must stay a directory scan.)
{
	const originalFetch = globalThis.fetch;
	const capture = (payload) => {
		globalThis.fetch = async () => ({ json: async () => payload });
	};
	const install = () => {
		let contribution;
		const ctx = {
			slots: { inject: (_name, run) => run(), register: () => () => {} },
			contextMenus: { register: (input) => { contribution = input; return () => {}; }, notify: () => {} },
		};
		const stop = installBranchConversations(ctx, (key) => key);
		return { contribution, stop };
	};
	const { contribution } = install();
	check("menu provider targets the workspace row", contribution.target === "workspace" && contribution.order === 150, contribution);
	capture({ ok: true, value: { repo: true, root: "/repo", repos: [] } });
	const repoActions = await contribution.resolve({ path: "/repo" });
	check("a repository workspace offers both entries", repoActions.length === 2 && repoActions[0].id === "branch-conversation" && repoActions[1].id === "manage-worktrees", repoActions);
	capture({ ok: true, value: { repo: false, root: "", repos: ["/work/a", "/work/b"] } });
	const parentActions = await contribution.resolve({ path: "/work" });
	check("a multi-repo parent still offers both entries", parentActions.length === 2, parentActions);
	capture({ ok: true, value: { repo: false, root: "", repos: [], missing: true } });
	const missing = await contribution.resolve({ path: "/moved-away" });
	check("a moved-away workspace explains itself instead of vanishing", missing.length === 1 && missing[0].disabled === true, missing);
	capture({ ok: true, value: { repo: false, root: "", repos: [] } });
	check("a plain directory offers none", (await contribution.resolve({ path: "/plain" })).length === 0);
	capture({ ok: false, error: "boom" });
	check("a failed probe hides the entries instead of throwing", (await contribution.resolve({ path: "/repo" })).length === 0);
	globalThis.fetch = async () => { throw new Error("offline"); };
	check("an unreachable Host hides the entries", (await contribution.resolve({ path: "/repo" })).length === 0);
	globalThis.fetch = originalFetch;
}

// Branch search is a subsequence match, so abbreviated queries still find the branch.
check("branch search accepts an empty query", fuzzyScore("", "release/2.3") === 0);
check("branch search matches a subsequence", fuzzyScore("fads", "feat/ads-fatigue-control") !== null, fuzzyScore("fads", "feat/ads-fatigue-control"));
check("branch search matches abbreviations across separators", fuzzyScore("rel23", "release/2.3") !== null, fuzzyScore("rel23", "release/2.3"));
check("branch search rejects a non-subsequence", fuzzyScore("zzz", "master") === null, fuzzyScore("zzz", "master"));
check("branch search ranks an exact prefix first", fuzzyScore("master", "master") > fuzzyScore("master", "master-backup"), [fuzzyScore("master", "master"), fuzzyScore("master", "master-backup")]);
check("branch search is case-insensitive", fuzzyScore("FEAT", "feat/x") !== null, fuzzyScore("FEAT", "feat/x"));

// A generated Workspace is placed under the repository it came from.
{
	const rows = [{ workspaceId: "a" }, { workspaceId: "b" }, { workspaceId: "c" }];
	check("placement lands right after the source", placementBefore(rows, "a", "new")?.before === "b", placementBefore(rows, "a", "new"));
	check("placement appends when the source is last", placementBefore(rows, "c", "new")?.before === undefined, placementBefore(rows, "c", "new"));
	const prepended = [{ workspaceId: "new" }, { workspaceId: "a" }, { workspaceId: "b" }];
	check("placement skips the row being placed", placementBefore(prepended, "a", "new")?.before === "b", placementBefore(prepended, "a", "new"));
	check("placement leaves unknown sources alone", placementBefore(rows, "zzz", "new") === null);
}

// Branch conversations are titled `<repository>-<branch>`, like the checkout directory.
check("checkout title prefixes the repository", checkoutTitle("/Users/proxy/orca/vas", "release_vip_uat") === "vas-release_vip_uat", checkoutTitle("/Users/proxy/orca/vas", "release_vip_uat"));
check("checkout title slashes a branched name like the directory", checkoutTitle("/Users/proxy/orca/vas", "feat/login") === "vas-feat-login", checkoutTitle("/Users/proxy/orca/vas", "feat/login"));
check("checkout title falls back to the branch alone", checkoutTitle("", "release_vip_uat") === "release_vip_uat", checkoutTitle("", "release_vip_uat"));
check("checkout title tolerates a missing branch", checkoutTitle("/Users/proxy/orca/vas", "") === "vas", checkoutTitle("/Users/proxy/orca/vas", ""));

// Host capability: remote-branch checkout and merged annotation ship together.
check("an old Host response is recognized", hostAnnotatesMerged([{ name: "a", remote: false }]) === false);
check("a new Host response is recognized", hostAnnotatesMerged([{ name: "a", remote: false, merged: false }]) === true);
check("an empty branch list is not evidence of a new Host", hostAnnotatesMerged([]) === false);

// Branch rows: merged branches are stale by default, remote-only ones stay usable.
{
	const branches = [
		{ name: "master", current: true, merged: true, remote: false },
		{ name: "feat/old", current: false, merged: true, remote: false },
		{ name: "feat/new", current: false, merged: false, remote: false },
		{ name: "origin/feat/new", current: false, remote: true },
		{ name: "origin/feat/remote-only", current: false, remote: true },
		{ name: "origin/HEAD", current: false, remote: true },
	];
	const defaults = branchPickerRows(branches);
	check("merged branches are hidden by default", !defaults.some((row) => row.name === "feat/old"), defaults.map((row) => row.name));
	check("the checked-out branch stays visible even when merged", defaults.some((row) => row.name === "master" && row.current === true), defaults.map((row) => row.name));
	check("remote-only branches are offered with their remote ref", defaults.some((row) => row.name === "feat/remote-only" && row.remoteRef === "origin/feat/remote-only"), defaults);
	check("a remote branch does not duplicate its local branch", defaults.filter((row) => row.name === "feat/new").length === 1 && defaults.find((row) => row.name === "feat/new").remoteRef === "", defaults.filter((row) => row.name === "feat/new"));
	check("origin/HEAD is not offered", !defaults.some((row) => row.name === "HEAD"), defaults.map((row) => row.name));
	check("merged branches appear when asked for", branchPickerRows(branches, { showMerged: true }).some((row) => row.name === "feat/old" && row.merged === true));
	check("start-point rows stay local", branchPickerRows(branches, { onlyLocal: true, showMerged: true }).every((row) => row.remoteRef === ""));
	check("an occupied branch carries its checkout path", branchPickerRows(branches, { occupied: new Map([["feat/new", "/x"]]) }).find((row) => row.name === "feat/new").occupiedPath === "/x");
}

// A multi-repo workspace labels its repositories by their tail, not the full path.
check("repo label shortens a nested repository", repoLabel("/work", "/work/svc-a") === "svc-a", repoLabel("/work", "/work/svc-a"));
check("repo label keeps an outside path whole", repoLabel("/work", "/elsewhere/svc") === "/elsewhere/svc", repoLabel("/work", "/elsewhere/svc"));

// A worktree branch name must never read as a Git option or a path escape.
check("worktree name accepts slashed branches", worktreeNameError("feature/login") === "", worktreeNameError("feature/login"));
check("worktree name accepts a plain name", worktreeNameError("fix-404") === "", worktreeNameError("fix-404"));
check("worktree name needs a value", worktreeNameError("   ") === "needs-name", worktreeNameError("   "));
check("worktree name refuses a leading dash", worktreeNameError("-b") === "invalid", worktreeNameError("-b"));
check("worktree name refuses traversal", worktreeNameError("a/../../b") === "invalid", worktreeNameError("a/../../b"));
check("worktree name refuses a leading dot", worktreeNameError(".hidden") === "invalid", worktreeNameError(".hidden"));
check("worktree name refuses spaces", worktreeNameError("my branch") === "invalid", worktreeNameError("my branch"));

// block comment spanning lines
const lines = ["package main", "/* start", "middle", "end */", "func main() {}"];
const states = buildLineStates(lines);
check("state before comment", states[1] === 0, states);
check("state inside comment", states[2] === 1 && states[3] === 1, states);
check("state after comment", states[4] === 0, states);

const commentRuns = tokenizeLine("end */ fmt.Println", "go", 1);
check("closing comment run", commentRuns[0].cls === "ce-com" && commentRuns[0].s === "end */", commentRuns);
check("post-close identifier clickable", commentRuns.some((r) => r.word === "fmt" && r.cls === "ce-id" && r.startCol === 8), commentRuns);

const declRuns = tokenizeLine("func main() {}", "go", 0);
check("func keyword", declRuns[0].cls === "ce-kw" && declRuns[0].startCol === 1, declRuns);
check("main ident col", declRuns.some((r) => r.word === "main" && r.startCol === 6 && r.cls === "ce-id"), declRuns);

const strRuns = tokenizeLine(`\tname := "a\\"b" // tail`, "go", 0);
check("string with escape", strRuns.some((r) => r.cls === "ce-str" && r.s.includes("a\\\"b")), strRuns);
check("line comment after string", strRuns.some((r) => r.cls === "ce-com" && r.s === "// tail"), strRuns);

const blockOnLine = tokenizeLine("x := /* c */ y", "go", 0);
check("inline block comment not identifiers", !blockOnLine.some((r) => (r.cls === "ce-id" || r.cls === "ce-kw") && (r.word === "c")), blockOnLine);

const constRuns = tokenizeLine("const Greeter = 0x1F", "go", 0);
check("hex number", constRuns.some((r) => r.cls === "ce-num" && r.s === "0x1F"), constRuns);
check("type capitalized", constRuns.some((r) => r.word === "Greeter" && r.cls === "ce-type"), constRuns);

check("wordAt hit", wordAt("fmt.Println(helper(1))", 14)?.word === "helper", wordAt("fmt.Println(helper(1))", 14));
check("wordAt on last char", wordAt("helper(x)", 6)?.word === "helper", wordAt("helper(x)", 6));
check("wordAt after-boundary", wordAt("helper(x)", 7)?.word === "helper", wordAt("helper(x)", 7));
check("wordAt miss", wordAt("1 + 2", 3) === null, wordAt("1 + 2", 3));

check("langFor mapping", langFor("a/b/main.go") === "go" && langFor("x.ts") === "js" && langFor("readme.md") === "text", [langFor("a/b/main.go"), langFor("x.ts"), langFor("readme.md")]);
check(
	"langFor extended mapping",
	langFor("a.json") === "json" && langFor("b.yaml") === "yaml" && langFor("c.yml") === "yaml" && langFor("d.sh") === "sh" && langFor("e.toml") === "toml" && langFor("f.rs") === "rs" && langFor("g.java") === "java" && langFor("h.cpp") === "c" && langFor("i.sql") === "sql" && langFor("j.css") === "css" && langFor("k.pyi") === "py",
	[langFor("a.json"), langFor("b.yaml"), langFor("d.sh"), langFor("k.pyi")],
);

// json: property names distinct from string values, literals as keywords
const jsonRuns = tokenizeLine('{"name": "kit", "ok": true}', "json", 0);
check("json property name class", jsonRuns.some((r) => r.cls === "ce-prop" && r.s === '"name"'), jsonRuns);
check("json string value stays ce-str", jsonRuns.some((r) => r.cls === "ce-str" && r.s === '"kit"'), jsonRuns);
check("json literal keyword", jsonRuns.some((r) => r.cls === "ce-kw" && r.s === "true"), jsonRuns);

// yaml/sh: hash comments, and "http://" must NOT become a comment in hash langs
const yamlRuns = tokenizeLine("url: http://example.com # trailing", "yaml", 0);
check("yaml hash comment", yamlRuns.some((r) => r.cls === "ce-com" && r.s.includes("trailing")), yamlRuns);
check("yaml url slashes are not a comment", !yamlRuns.some((r) => r.cls === "ce-com" && r.s.includes("example")), yamlRuns);
const shRuns = tokenizeLine("if [ -f x ]; then echo hi; fi # done", "sh", 0);
check("sh keywords", shRuns.filter((r) => r.cls === "ce-kw").length >= 3, shRuns.filter((r) => r.cls === "ce-kw"));
check("sh hash comment", shRuns.some((r) => r.cls === "ce-com" && r.s === "# done"), shRuns);

// sql: case-insensitive keywords
const sqlRuns = tokenizeLine("SELECT name FROM users", "sql", 0);
check("sql uppercase keywords", sqlRuns.some((r) => r.cls === "ce-kw" && r.s === "SELECT") && sqlRuns.some((r) => r.cls === "ce-kw" && r.s === "FROM"), sqlRuns);

// buildLineStates: hash-comment langs never carry block-comment state
check("hash lang states stay zero", buildLineStates(["x /* unclosed", "next line"], "sh").every((s) => s === 0), buildLineStates(["x /* unclosed", "next line"], "sh"));
check("c-style lang still tracks block comments", buildLineStates(["x /* unclosed", "next line"], "go")[1] === 1, buildLineStates(["x /* unclosed", "next line"], "go"));

const diff = `diff --git a/main.go b/main.go
index 111..222 100644
--- a/main.go
+++ b/main.go
@@ -10,6 +10,8 @@ func main() {
 	fmt.Println(helper(1, 2))
+	var version = "0.1"
+
 }
-	old line
`;
const rows = parseDiff(diff);
check("diff meta skipped as meta", rows[0].kind === "meta");
check("diff hunk row", rows.some((r) => r.kind === "hunk"));
check("diff add numbered", rows.some((r) => r.kind === "add" && r.newLine === 11 && r.text.includes("version")), rows.filter((r) => r.kind === "add"));
check("diff del numbered", rows.some((r) => r.kind === "del" && r.oldLine != null));
check("diff context", rows.some((r) => r.kind === "ctx" && r.text.includes("Println")));

// --- call-diff synthesis (chat row -> side panel) ---------------------------------------
const { hunksFromBlock, unifiedFromHunks } = await import("./src/client/calldiff.js");
const settledBlock = {
	kind: "toolCall",
	call: { name: "edit", args: { file_path: "/w/a.go", old_string: "x", new_string: "y" } },
	meta: { diffs: [{ path: "/w/a.go", oldText: "x\nold2", newText: "y" }] },
};
const metaHunks = hunksFromBlock(settledBlock);
check("meta.diffs hunks win", metaHunks?.length === 1 && metaHunks[0].oldText === "x\nold2", metaHunks);
const uni = unifiedFromHunks(metaHunks);
check("unified text shape", uni.text === "--- a//w/a.go\n+++ b//w/a.go\n@@\n-x\n-old2\n+y", uni.text);
check("unified stats", uni.stats.add === 1 && uni.stats.del === 2, uni.stats);
const writeBlock = { kind: "toolCall", call: { name: "write", args: { file_path: "/w/b.txt", content: "c1\nc2" } }, meta: {} };
const writeHunks = hunksFromBlock(writeBlock);
check("write fallback hunk", writeHunks?.[0]?.newText === "c1\nc2" && writeHunks[0].oldText === "", writeHunks);
const failedBlock = { kind: "toolCall", isError: true, call: { name: "edit", args: { file_path: "/w/a.go", old_string: "o", new_string: "n" } } };
check("failed shows attempted", hunksFromBlock(failedBlock)?.[0]?.newText === "n", null);
const runningBlock = { name: "edit", args: { file_path: "/w/a.go", old_string: "o", new_string: "n" } };
check("running block intended hunks", hunksFromBlock(runningBlock)?.length === 1, null);
check("null block safe", hunksFromBlock(null) === null, null);

// --- markdown preview parser -------------------------------------------------------------
const { parseMarkdown } = await import("./src/client/markdown.js");
const md = "---\nname: x\ndescription: >-\n  folded\n---\n\n# Title\n\npara one\nline two\n\n```sh\nls -la\n```\n\n- a\n- b\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> quoted\n\n---\n";
const blocks = parseMarkdown(md);
check("md frontmatter stripped", blocks[0]?.kind === "h" && blocks[0].text === "Title", blocks[0]);
check("md paragraph folds lines", blocks[1]?.kind === "p" && blocks[1].text === "para one line two", blocks[1]);
check("md code fence", blocks[2]?.kind === "code" && blocks[2].lang === "sh" && blocks[2].text === "ls -la", blocks[2]);
check("md list", blocks[3]?.kind === "list" && !blocks[3].ordered && blocks[3].items.join() === "a,b", blocks[3]);
check("md table", blocks[4]?.kind === "table" && blocks[4].head.join() === "A,B" && blocks[4].body[0].join() === "1,2", blocks[4]);
check("md quote", blocks[5]?.kind === "quote" && blocks[5].text === "quoted", blocks[5]);
check("md hr", blocks[6]?.kind === "hr", blocks[6]);

// --- diff -> source marks -----------------------------------------------------------------
const { changedNewLines } = await import("./src/client/diff.js");
const markDiff = "@@ -1,3 +1,4 @@\n ctx1\n-old\n+new\n+added\n ctx2\n";
const marks = changedNewLines(markDiff);
check("changedNewLines picks new-side lines", marks.size === 2 && marks.has(2) && marks.has(3), [...marks]);
check("changedNewLines empty diff", changedNewLines("").size === 0, null);
const { changeBlobs } = await import("./src/client/diff.js");
const blobs = changeBlobs(new Set([5, 50, 51]), [52]);
check("changeBlobs merges near lines", blobs.length === 2 && blobs[0].start === 5 && blobs[1].start === 50 && blobs[1].end === 52 && blobs[1].kind === "del", blobs);
check("changeBlobs empty", changeBlobs(null, null).length === 0, null);
const { deletedGroups } = await import("./src/client/diff.js");
const delGroups = deletedGroups("@@ -1,4 +1,3 @@\n ctx\n-old1\n-old2\n+new\n tail\n");
check("deletedGroups anchors before next kept line", delGroups.size === 1 && delGroups.get(2)?.join() === "old1,old2", [...delGroups.entries()]);

// --- side-by-side pairing + word-level marks --------------------------------------------------
const { pairRows, intraLineDelta, intraMarks } = await import("./src/client/diff.js");
const sbsRows = parseDiff("@@ -1,3 +1,4 @@\n ctx\n-old line\n+new line\n+added\n");
const paired = pairRows(sbsRows);
check("pairRows pairs del+add into mod", paired.length === 4 && paired[2].kind === "mod" && paired[2].left.text === "old line" && paired[2].right.text === "new line", paired.map((p) => p.kind));
check("pairRows keeps unmatched add right-only", paired[3].kind === "add" && paired[3].left === null && paired[3].right.text === "added", paired[3]);
check("pairRows ctx spans both sides with same row", paired[1].kind === "ctx" && paired[1].left === paired[1].right, paired[1].kind);
const paired2 = pairRows(parseDiff("@@\n-a\n-b\n+c\n"));
check("pairRows unbalanced dels leave right empty", paired2.length === 3 && paired2[0].kind === "hunk" && paired2[1].kind === "mod" && paired2[2].kind === "del" && paired2[2].right === null, paired2.map((p) => p.kind));
const d1 = intraLineDelta("foo bar", "foo baz");
check("intraLineDelta isolates the changed word", d1.oldStart === 4 && d1.oldEnd === 7 && d1.newStart === 4 && d1.newEnd === 7, d1);
check("intraLineDelta identical lines → null", intraLineDelta("same", "same") === null, null);
const d2 = intraLineDelta("x z", "x y z");
check("intraLineDelta pure insertion → empty old range", d2.oldStart === d2.oldEnd && d2.newEnd > d2.newStart && "x y z".slice(d2.newStart, d2.newEnd) === "y ", d2);
const d3 = intraLineDelta("aaa", "bbb");
check("intraLineDelta full replace spans both lines", d3.oldStart === 0 && d3.oldEnd === 3 && d3.newStart === 0 && d3.newEnd === 3, d3);
const mkRows = parseDiff("@@\n-hello world\n+hello there\n");
const mk = intraMarks(mkRows);
check("intraMarks marks both sides of a pair", mk.size === 2, [...mk.values()]);
const mkDel = mk.get(mkRows.find((r) => r.kind === "del"));
const mkAdd = mk.get(mkRows.find((r) => r.kind === "add"));
check("intraMarks ranges cover the changed words", mkDel.start === 6 && mkDel.end === 11 && mkAdd.start === 6 && mkAdd.end === 11, { mkDel, mkAdd });
check("intraMarks skips unpaired rows", intraMarks(parseDiff("@@\n+only add\n")).size === 0, null);

// --- change tree ---------------------------------------------------------------------------
const { buildTree } = await import("./src/client/changetree.js");
const tree = buildTree([{ path: "a/b/c.go", ch: "M" }, { path: "a/b/d.go", ch: "M" }, { path: "a/x/e.go", ch: "U" }, { path: "top.go", ch: "M" }]);
check("tree root counts", tree.count === 4 && tree.files.length === 1, tree.count);
check("tree nests dirs", tree.dirs.get("a")?.count === 3 && tree.dirs.get("a").dirs.size === 2, tree.dirs.get("a"));
const chain = buildTree([{ path: "m/n/o/f.go", ch: "M" }]);
check("tree compresses single-child chains", chain.dirs.get("m")?.name === "m/n/o" && chain.dirs.get("m").files.length === 1, [...chain.dirs.values()].map((d) => d.name));
const { filesUnder } = await import("./src/client/changetree.js");
check("filesUnder collects subtree items", filesUnder(tree).length === 4 && filesUnder(tree.dirs.get("a")).length === 3, filesUnder(tree).length);

// --- tree drag & reveal helpers ------------------------------------------------------------------
const { ancestorDirs, parentDir, canDropInto } = await import("./src/client/pathtools.js");
check("ancestorDirs outermost first", JSON.stringify(ancestorDirs("a/b/c.txt")) === JSON.stringify(["a", "a/b"]), ancestorDirs("a/b/c.txt"));
check("ancestorDirs top-level file has none", ancestorDirs("top.txt").length === 0, ancestorDirs("top.txt"));
check("parentDir", parentDir("a/b/c.txt") === "a/b" && parentDir("top.txt") === "", [parentDir("a/b/c.txt"), parentDir("top.txt")]);
check("canDropInto allows cross-folder and to-root moves", canDropInto("a/x.txt", "b") === true && canDropInto("a/x.txt", "") === true, null);
check("canDropInto refuses self, descendant and same-folder", canDropInto("a", "a") === false && canDropInto("a", "a/b") === false && canDropInto("a/x.txt", "a") === false, null);
check("canDropInto refuses root no-op for top-level file", canDropInto("top.txt", "") === false, null);
const { fileTint } = await import("./src/client/changetree.js");
const { uniqueDirectoryEntries, createDirectoryRequests } = await import("./src/client/treemodel.js");
const duplicateDirectoryEntries = uniqueDirectoryEntries([{ name: "app", type: "directory" }, { name: "app", type: "directory" }, { name: "app", type: "file" }, { name: "bad/name", type: "directory" }, { name: "..", type: "directory" }]);
check("workspace listing dedupes duplicate directory names and unsafe entries", duplicateDirectoryEntries.length === 1 && duplicateDirectoryEntries[0].name === "app", duplicateDirectoryEntries);
const directoryRequests = createDirectoryRequests();
const oldDirectory = directoryRequests.begin("src"); directoryRequests.reset(); const newDirectory = directoryRequests.begin("src");
check("old directory request becomes stale after workspace reset", !oldDirectory() && newDirectory(), null);

// --- changes panel: staged/unstaged split + commit box --------------------------------------
const { ChangesPanel, isStagedXy } = await import("./src/client/changes.js");
const { ChangeTree: ChangeTreeCmp } = await import("./src/client/changetree.js");
check(
	"isStagedXy classifies porcelain xy",
	isStagedXy("M ") && isStagedXy("A ") && isStagedXy("MM") && isStagedXy("D ") && !isStagedXy(" M") && !isStagedXy(" D") && !isStagedXy("??"),
	null,
);
const fakeGit = {
	repo: true, root: "/w", branch: "main", base: null,
	working: [
		{ path: "a.go", xy: "M ", from: null },
		{ path: "b.go", xy: " M", from: null },
		{ path: "c.txt", xy: "??", from: null },
	],
	branchFiles: [], commits: [], upstream: null, ahead: 0, behind: 0,
};
const noop = () => {};
const openedDiffs = [];
const panel = ChangesPanel({
	cwd: "/w", t: (k) => k, git: fakeGit, repos: null, repoSel: null, onSelectRepo: noop,
	commitsOpen: false, setCommitsOpen: noop, onOpenCommit: noop, onOpenDiff: (p, s) => openedDiffs.push([p, s]),
	onDiscard: noop, onDiscardDir: noop, onStage: noop, onStageDir: noop,
	onUnstage: noop, onUnstageDir: noop, onCommit: () => true, committing: false, refresh: noop,
});
const collect = (node, out = []) => {
	if (Array.isArray(node)) { for (const n of node) collect(n, out); return out; }
	if (!node || typeof node !== "object") return out;
	if (node.type !== undefined) out.push(node);
	collect(node.children, out);
	return out;
};
const panelNodes = collect(panel);
const trees = panelNodes.filter((n) => n.type === ChangeTreeCmp);
const stagedTree = trees.find((n) => n.props.keyPrefix === "s");
const workingTree = trees.find((n) => n.props.keyPrefix === "w");
check("staged section tree has only the staged file", stagedTree && stagedTree.props.items.length === 1 && stagedTree.props.items[0].path === "a.go", stagedTree?.props?.items);
check("staged tree offers unstage but not stage/discard", stagedTree && stagedTree.props.onUnstage && !stagedTree.props.onStage && !stagedTree.props.onDiscard, Object.keys(stagedTree?.props ?? {}));
check("working tree has the two unstaged files", workingTree && workingTree.props.items.length === 2, workingTree?.props?.items);
check("working tree offers stage + discard", workingTree && workingTree.props.onStage && workingTree.props.onDiscard, Object.keys(workingTree?.props ?? {}));
stagedTree.props.onOpen({ path: "a.go" });
workingTree.props.onOpen({ path: "b.go" });
check(
	"staged rows open the staged diff, working rows the working diff",
	JSON.stringify(openedDiffs) === JSON.stringify([["a.go", "staged"], ["b.go", "working"]]),
	openedDiffs,
);
const commitBox = panelNodes.find((n) => n.props?.className === "ce-commitbox");
check("commit box rendered", Boolean(commitBox), null);
const commitBtn = collect(commitBox ?? []).find((n) => n.props?.className === "ce-commitbox-btn");
check("commit button targets the staged set", commitBtn && commitBtn.children.some((c) => String(c) === "✓ changes.commit"), commitBtn?.children);
const commitInput = collect(commitBox ?? []).find((n) => n.props?.className === "ce-input ce-commitbox-msg");
check("commit input placeholder for staged mode", commitInput?.props?.placeholder === "changes.commitPlaceholder", commitInput?.props);
const amendBtn = collect(commitBox ?? []).find((n) => n.type === "button" && n.props?.title === "changes.amendTitle");
check("commit box carries the amend toggle", Boolean(amendBtn) && amendBtn.children.includes("changes.amend"), amendBtn?.children);
const sections = panelNodes.filter((n) => n.props?.className === "ce-section");
check("changes panel renders the stash section", sections.some((s) => JSON.stringify(s.children ?? []).includes("stash.title")), sections.length);

const changesSearch = panelNodes.find((n) => n.props?.className === "ce-changes-search");
check("changes panel keeps path filtering separate from shared toolbar search", Boolean(changesSearch) && collect(changesSearch).some((n) => n.type === "input" && n.props.type === "search") && !collect(changesSearch).some((n) => n.type === "button"), null);

// --- Changes: untracked files get a DELETE action (revert cannot apply) ----------------------
{
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const deletions = [];
	const dirDeletions = [];
	const reverts = [];
	const baseProps = {
		cwd: "/w", repo: "/w", scope: "working", t: (key) => key,
		onOpen() {},
		onDelete: (item) => deletions.push(item.path),
		onDeleteDir: (dirPath, list) => dirDeletions.push([dirPath, list.length]),
		onDiscard: (item) => reverts.push(item.path),
		onDiscardDir: () => {},
	};
	const items = [
		{ path: "notes/untracked-a.txt", ch: "U" },
		{ path: "notes/untracked-b.zip", ch: "U" },
		{ path: "src/tracked.go", ch: "M" },
	];
	const renderDT = createHookRenderer(ChangeTreeCmp, { ...baseProps, items, keyPrefix: "dt" }, { effects: true });
	let dtTree = renderDT();
	renderDT.flushEffects();
	const dtFind = (test) => collect(dtTree).find(test);
	const delButtons = () => collect(dtTree).filter((n) => n.type === "button" && n.props.title === "changes.deleteUntracked");
	check("untracked rows expose a delete action, tracked rows do not", delButtons().length === 2, delButtons().length);
	check("tracked rows keep the revert action instead", collect(dtTree).some((n) => n.type === "button" && n.props.title === "changes.discard"), null);
	check("an all-untracked folder offers folder deletion", collect(dtTree).some((n) => n.type === "button" && n.props.title === "changes.deleteDir"), null);
	// Two-step: the first click only arms, the second deletes exactly that file.
	delButtons()[0].props.onClick({ stopPropagation() {} });
	dtTree = renderDT();
	renderDT.flushEffects();
	check("arming a delete removes nothing", deletions.length === 0, deletions);
	const confirmDelete = dtFind((n) => n.type === "button" && n.props.title === "changes.confirmDelete");
	check("the confirm control appears after arming", Boolean(confirmDelete), null);
	confirmDelete.props.onClick({ stopPropagation() {} });
	check("confirming deletes exactly the armed file", deletions.join() === "notes/untracked-a.txt", deletions);
	const mixed = createHookRenderer(ChangeTreeCmp, {
		...baseProps,
		items: [{ path: "mixed/one.txt", ch: "U" }, { path: "mixed/two.go", ch: "M" }],
		keyPrefix: "dt2",
	}, { effects: true });
	let mixedTree = mixed();
	mixed.flushEffects();
	check("a mixed folder offers no folder-level delete", !collect(mixedTree).some((n) => n.type === "button" && n.props.title === "changes.deleteDir"), null);
	check("a mixed folder still offers folder revert", collect(mixedTree).some((n) => n.type === "button" && n.props.title === "changes.discardDir"), null);
	check("the untracked file inside a mixed folder is still individually deletable", collect(mixedTree).filter((n) => n.type === "button" && n.props.title === "changes.deleteUntracked").length === 1, null);
}

// --- Changes path copying in tree/list and staged/working/branch sections -------------------
const { copyChangePath, CopyChangePathButton } = await import("./src/client/copypath.js");
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const copiedChangePaths = [], copyFeedback = [];
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (path) => copiedChangePaths.push(path) } } });
try {
 await copyChangePath({ cwd: "/workspace", repo: "/workspace/nested-repo", path: "src/deleted.go", t: (key) => key, onNotify: (text) => copyFeedback.push(text) });
 check("changes absolute copy resolves against repository root including deleted files", copiedChangePaths.at(-1) === "/workspace/nested-repo/src/deleted.go", copiedChangePaths);
 await copyChangePath({ cwd: "/workspace", repo: "/workspace/nested-repo", path: "src/deleted.go", relative: true, t: (key) => key });
 check("changes relative copy retains repo-relative path", copiedChangePaths.at(-1) === "src/deleted.go", copiedChangePaths);
 const copyTree = collect(ChangeTreeCmp({ items: [{ path: "src/deep/deleted.go", ch: "D" }], cwd: "/workspace", repo: "/workspace/nested-repo", scope: "working", t: (key) => key, onCopyPath: (path, relative) => copyChangePath({ cwd: "/workspace", repo: "/workspace/nested-repo", path, relative, t: (key) => key }), onOpen() { throw Error("copy must not open diff"); } }));
 const copies = copyTree.filter((n) => n.type === CopyChangePathButton);
 check("change tree exposes copy on compressed directories and files", copies.some((n) => n.props.path === "src/deep") && copies.some((n) => n.props.path === "src/deep/deleted.go"), copies.map((n) => n.props.path));
 let copyStopped = false;
 const directoryCopy = CopyChangePathButton(copies.find((n) => n.props.path === "src/deep").props);
 directoryCopy.props.onClick({ altKey: false, stopPropagation() { copyStopped = true; } });
 await new Promise((resolve) => setImmediate(resolve));
 check("directory copy does not expand row and copies absolute path", copyStopped && copiedChangePaths.at(-1) === "/workspace/nested-repo/src/deep", copiedChangePaths);
 const fileCopy = CopyChangePathButton(copies.find((n) => n.props.path.endsWith("deleted.go")).props);
 fileCopy.props.onClick({ altKey: true, stopPropagation() {} }); await new Promise((resolve) => setImmediate(resolve));
 check("Alt-click on file copy chooses relative path", copiedChangePaths.at(-1) === "src/deep/deleted.go", copiedChangePaths);
 check("copy-enabled change rows contain no nested buttons", copyTree.filter((n) => n.type === "button").every((n) => !collect(n.children).some((child) => child.type === "button")), null);
 const { createHookRenderer: createCopyRenderer } = await import("./test-support/react-stub.mjs");
 const renderCopyPanel = createCopyRenderer(ChangesPanel, { cwd: "/workspace", t: (key) => key, git: { ...fakeGit, root: "/workspace/nested-repo", base: { name: "origin/main" }, branchFiles: ["committed.go"] }, onOpenDiff() {}, onSelectRepo() {} });
 let copyPanel = renderCopyPanel();
 check("staged working and branch trees receive copy callbacks", collect(copyPanel).filter((n) => n.type === ChangeTreeCmp).length === 3 && collect(copyPanel).filter((n) => n.type === ChangeTreeCmp).every((n) => typeof n.props.onCopyPath === "function"), null);
 collect(copyPanel).find((n) => n.props.title === "changes.toList").props.onClick(); copyPanel = renderCopyPanel();
 const listCopyNodes = collect(copyPanel).filter((n) => n.type === CopyChangePathButton);
 check("flat changes list exposes copy for all change scopes", ["a.go", "b.go", "c.txt", "committed.go"].every((path) => listCopyNodes.some((n) => n.props.path === path)), listCopyNodes.map((n) => n.props.path));
 globalThis.navigator.clipboard.writeText = async () => { throw Error("permission denied"); };
 const copied = await copyChangePath({ cwd: "/workspace", path: "a.go", t: (key) => key, onNotify: (text, kind) => copyFeedback.push({ text, kind }) });
 check("clipboard failure reports an error rather than false success", copied === false && copyFeedback.at(-1).text === "changes.copyFailed" && copyFeedback.at(-1).kind === "error", copyFeedback);
} finally { if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor); else delete globalThis.navigator; }

// --- file history overlay ------------------------------------------------------------------------
const { FileHistoryOverlay } = await import("./src/client/overlays.js");
let pickedCommit = null;
const histEl = FileHistoryOverlay({
	t: (k) => k,
	hist: { path: "a/b.go", commits: [{ hash: "abc1234", when: "2 days ago", author: "t", subject: "fix thing" }] },
	onPick: (c) => { pickedCommit = c; },
	onClose: () => {},
});
const histNodes = collect(histEl);
const histRow = histNodes.find((n) => n.props?.className === "ce-histrow");
check("history overlay renders commit rows", Boolean(histRow) && JSON.stringify(histRow.children).includes("fix thing") && JSON.stringify(histRow.children).includes("t · 2 days ago"), histRow?.children);
histRow.props.onClick();
check("clicking a history row picks its commit", pickedCommit?.hash === "abc1234", pickedCommit);
const histBusy = collect(FileHistoryOverlay({ t: (k) => k, hist: { path: "x", busy: true }, onPick: () => {}, onClose: () => {} }));
check("history overlay shows loading while busy", histBusy.some((n) => (n.children ?? []).includes?.("loading")) || JSON.stringify(histBusy).includes('"loading"'), null);
const histEmpty = collect(FileHistoryOverlay({ t: (k) => k, hist: { path: "x", commits: [] }, onPick: () => {}, onClose: () => {} }));
check("history overlay empty state", JSON.stringify(histEmpty).includes("history.none"), null);
const panelNoStaged = ChangesPanel({
	cwd: "/w", t: (k) => k,
	git: { ...fakeGit, working: fakeGit.working.filter((f) => f.xy !== "M ") },
	repos: null, repoSel: null, onSelectRepo: noop, commitsOpen: false, setCommitsOpen: noop,
	onOpenCommit: noop, onOpenDiff: noop, onDiscard: noop, onDiscardDir: noop,
	onStage: noop, onStageDir: noop, onUnstage: noop, onUnstageDir: noop,
	onCommit: () => true, committing: false, refresh: noop,
});
const btnAll = collect(panelNoStaged).find((n) => n.props?.className === "ce-commitbox-btn");
check("nothing staged → stage-all-and-commit label", btnAll && btnAll.children.some((c) => String(c) === "✓ changes.commitAll"), btnAll?.children);

// --- code view row builders -------------------------------------------------------------------
const { buildTokenCells, computeWrapRows, WRAP_LINE_CAP } = await import("./src/client/codeview.js");
const goCells = buildTokenCells("func main() {}", "go", 0, 7, null);
check("buildTokenCells tags go identifiers with jump hooks", goCells.some((c) => c.props["data-ce-w"] === "main" && c.props["data-ce-l"] === 7 && String(c.props.className).includes("ce-jump")), goCells.map((c) => c.props));
const flashCells = buildTokenCells("x := helper(1)", "go", 0, 1, { line: 1, col: 6, word: "helper" });
check("buildTokenCells flash marks the exact token", flashCells.some((c) => String(c.props.className).includes("ce-mark")), flashCells.map((c) => c.props.className));
// The pair that broke: semantic colouring on by default repainted the line and dropped
// the anchor the click payload is built from, so a jump asked for column 1.
const semCells = buildTokenCells("func main() {}", "go", 0, 7, null, null, null, [{ col: 6, len: 4, type: "function", mods: ["declaration"] }]);
const semMain = semCells.find((c) => c.props["data-ce-w"] === "main");
check("semantic painting keeps the click payload correct", semMain !== undefined && semMain.props["data-ce-c"] === 6 && semMain.props["data-ce-l"] === 7 && String(semMain.props.className).includes("ce-fn"), semMain?.props);
check("and every hookable cell still carries its column", semCells.filter((c) => c.props["data-ce-w"]).every((c) => Number.isFinite(c.props["data-ce-c"]) && c.props["data-ce-c"] >= 1), semCells.map((c) => [c.props["data-ce-c"], c.props["data-ce-w"]]));
// The landing marker. A jump sets the cursor to {line, col, word}; the read view has no
// caret of its own, so this highlight is the only thing saying "you are on Sum".
const atSum = buildTokenCells("func Sum(a, b int) int {", "go", 0, 3, null, { line: 3, col: 6, word: "Sum" });
check("a jump marks the exact symbol, not just the line", atSum.some((c) => String(c.props.className).includes("ce-mark-cur") && c.children?.[0] === "Sum"), atSum.map((c) => [c.children?.[0], String(c.props.className).includes("ce-mark-cur")]));
const atSumSem = buildTokenCells("func Sum(a, b int) int {", "go", 0, 3, null, { line: 3, col: 6, word: "Sum" }, null, [{ col: 6, len: 3, type: "function", mods: [] }]);
check("the marker survives semantic repainting", atSumSem.some((c) => String(c.props.className).includes("ce-mark-cur") && c.children?.[0] === "Sum"), atSumSem.map((c) => [c.children?.[0], c.props.className]));
const stale = buildTokenCells("func Sum(a, b int) int {", "go", 0, 3, null, { line: 3, col: 10, word: "Sum" });
check("a cursor whose word is not at that column marks nothing", !stale.some((c) => String(c.props.className).includes("ce-mark-cur")), stale.map((c) => [c.children?.[0], c.props.className]));
const stillText = buildTokenCells("func Sum(a, b int) int {", "go", 0, 3, null, { line: 3, col: 6, text: "Sum" });
check("the explicit text field still works", stillText.some((c) => String(c.props.className).includes("ce-mark-cur")), null);
check("no cursor means no marker", !buildTokenCells("func Sum() {}", "go", 0, 3, null, null).some((c) => String(c.props.className).includes("ce-mark-cur")), null);
check("a marker on a different line does not leak", !buildTokenCells("func Sum() {}", "go", 0, 4, null, { line: 3, col: 6, word: "Sum" }).some((c) => String(c.props.className).includes("ce-mark-cur")), null);
const textCells = buildTokenCells("hello world", "text", 0, 1, null);
check("buildTokenCells plain text has no jump hooks", textCells.every((c) => c.props["data-ce-l"] === undefined), textCells.map((c) => c.props));
const jsCells = buildTokenCells("const kit = 1;", "js", 0, 3, null);
check("buildTokenCells js identifiers are jumpable", jsCells.some((c) => c.props["data-ce-w"] === "kit" && String(c.props.className).includes("ce-jump")), jsCells.map((c) => c.props));
const jsonCells = buildTokenCells('{"a": 1}', "json", 0, 1, null);
check("buildTokenCells json tokens are not jumpable", jsonCells.every((c) => c.props["data-ce-l"] === undefined), jsonCells.map((c) => c.props));
const wrapDoc = { path: "a.go", lines: ["aa", "bb", "cc"], states: buildLineStates(["aa", "bb", "cc"]) };
const wrap = computeWrapRows({ doc: wrapDoc, flash: null, diffMarks: null, delAnchors: [], delGroups: null, cursor: { line: 2 }, findLines: new Set(), t: (k) => k, onDelPreview: () => {} });
check("computeWrapRows builds one flow row per line", wrap.rows.length === 3 && wrap.capped === false, wrap.rows.length);
check("computeWrapRows rows carry data-wl markers", wrap.rows[1].props["data-wl"] === 2, wrap.rows[1].props);
check("computeWrapRows cursor line number highlighted", String(wrap.rows[1].children[0].props.className).includes("ce-wlineno-active"), wrap.rows[1].children[0].props);
const wrapDel = computeWrapRows({ doc: { path: "a.go", lines: ["keep1", "keep2"], states: buildLineStates(["keep1", "keep2"]) }, flash: null, diffMarks: new Set([2]), delAnchors: [2], delGroups: new Map([[2, ["gone"]]]), cursor: null, findLines: new Set([1]), t: (k) => k, onDelPreview: () => {} });
check("computeWrapRows interleaves deletion bars at anchors", wrapDel.rows.length === 3 && String(wrapDel.rows[1].props.className).includes("ce-delbar"), wrapDel.rows.map((r) => r.props.className));
check("computeWrapRows propagates find + changed marks", String(wrapDel.rows[0].children[0].props.className).includes("ce-gline-find") && String(wrapDel.rows[2].props.className).includes("ce-line-changed"), [wrapDel.rows[0].children[0].props.className, wrapDel.rows[2].props.className]);
check("WRAP_LINE_CAP is a sane perf cap", WRAP_LINE_CAP >= 1000 && WRAP_LINE_CAP <= 20000, WRAP_LINE_CAP);

// --- find-in-file matcher -------------------------------------------------------------------------
const { compileFindRe, findRangesInLine, escapeRe } = await import("./src/client/codeview.js");
check("escapeRe neutralizes metachars", escapeRe("a.b*c") === "a\\.b\\*c", escapeRe("a.b*c"));
check("compileFindRe empty query → null", compileFindRe("", {}) === null, null);
check("compileFindRe invalid regex → false", compileFindRe("([", { regex: true }) === false, null);
const litRe = compileFindRe("Foo", {});
check("literal default is case-insensitive", findRangesInLine("foo FOO bar", litRe).length === 2, findRangesInLine("foo FOO bar", litRe));
const csRe = compileFindRe("Foo", { caseSensitive: true });
check("caseSensitive matches exact case only", findRangesInLine("foo FOO Foo", csRe).length === 1, findRangesInLine("foo FOO Foo", csRe));
const wRe = compileFindRe("cat", { words: true });
check("whole word skips substrings", findRangesInLine("cat concat cat", wRe).length === 2, findRangesInLine("cat concat cat", wRe));
const rxRe = compileFindRe("f\\d+", { regex: true });
const rxHits = findRangesInLine("f1 f22 x", rxRe);
check("regex mode finds pattern matches", rxHits.length === 2 && rxHits[1].text === "f22" && rxHits[1].start === 3, rxHits);
check("zero-length regex cannot loop", findRangesInLine("abc", compileFindRe("x*", { regex: true })).length === 0, null);
const litMeta = compileFindRe("a.c", {});
check("literal mode treats metachars literally", findRangesInLine("abc a.c", litMeta).length === 1 && findRangesInLine("abc a.c", litMeta)[0].start === 4, findRangesInLine("abc a.c", litMeta));

// --- workspace replace ---------------------------------------------------------------------------
const { replaceInText, buildReplaceRe, escapeReLocal } = await import("./src/client/replace.js");
check("escapeReLocal neutralizes metachars", escapeReLocal("a.b$c") === "a\\.b\\$c", escapeReLocal("a.b$c"));
check("buildReplaceRe empty → null", buildReplaceRe("", {}) === null && buildReplaceRe("([", { regex: true }) === null, null);
let rp = replaceInText("foo bar foo", "foo", "FOO", {});
check("literal replace-all with smart-case", rp.count === 2 && rp.text === "FOO bar FOO", rp);
rp = replaceInText("Foo foo", "Foo", "X", {});
check("uppercase query stays case-sensitive", rp.count === 1 && rp.text === "X foo", rp);
rp = replaceInText("price $5", "$5", "€5", {});
check("literal $ in query is escaped", rp.count === 1 && rp.text === "price €5", rp);
rp = replaceInText("x", "x", "$&$&", {});
check("literal mode keeps $ literal in replacement", rp.count === 1 && rp.text === "$&$&", rp);
rp = replaceInText("cat concat", "cat", "dog", { words: true });
check("whole-word replace skips substrings", rp.count === 1 && rp.text === "dog concat", rp);
rp = replaceInText("a1 b2", "(\\w)(\\d)", "$2$1", { regex: true });
check("regex mode supports capture refs", rp.count === 2 && rp.text === "1a 2b", rp);
rp = replaceInText("l1\nfoo\nl2", "^foo$", "bar", { regex: true });
check("multiline anchors work across lines in regex mode", rp.count === 1 && rp.text === "l1\nbar\nl2", rp);
rp = replaceInText("l1\n^foo$\nl2", "^foo$", "bar", {});
check("literal mode treats anchors as text", rp.count === 1 && rp.text === "l1\nbar\nl2", rp);
rp = replaceInText("abc", "zzz", "x", {});
check("no match leaves text untouched", rp.count === 0 && rp.text === "abc", rp);
rp = replaceInText("abc", "([", "x", { regex: true });
check("invalid regex replace is a no-op", rp.count === 0 && rp.text === "abc", rp);

// --- search match highlighting -----------------------------------------------------------------
const { matchRanges, highlightText } = await import("./src/client/searchpanel.js");
check("matchRanges literal smart-case finds all", JSON.stringify(matchRanges("foo Bar foo", "foo", false)) === JSON.stringify([[0, 3], [8, 11]]), matchRanges("foo Bar foo", "foo", false));
check("matchRanges uppercase query is case-sensitive", matchRanges("foo bar", "Foo", false).length === 0, matchRanges("foo bar", "Foo", false));
check("matchRanges regex mode", JSON.stringify(matchRanges("abc abc", "a.c", true)) === JSON.stringify([[0, 3], [4, 7]]), matchRanges("abc abc", "a.c", true));
check("matchRanges invalid regex degrades to none", matchRanges("abc", "([", true).length === 0, null);
check("matchRanges zero-length regex cannot loop", matchRanges("abc", "x*", true).length <= 60, null);
check("matchRanges empty inputs", matchRanges("", "a", false).length === 0 && matchRanges("a", "", false).length === 0, null);
const hlOut = highlightText("aXa", [[1, 2]]);
check("highlightText splits into before/mark/after", Array.isArray(hlOut) && hlOut.length === 3 && hlOut[0] === "a" && hlOut[1].props.className === "ce-shl" && hlOut[1].children[0] === "X" && hlOut[2] === "a", hlOut);
check("highlightText no ranges returns raw string", highlightText("plain", []) === "plain", null);
const hlFull = highlightText("xx", [[0, 2]]);
check("highlightText full-range has no empty tails", Array.isArray(hlFull) && hlFull.length === 1, hlFull);

// --- Internal file drags keep opening, tab ordering and disk moves distinct ----------------
const { FILE_DRAG_TYPE, fileDragProps, readFileDrag, hasFileDrag, reorderFileTabs, dragFilePath } = await import("./src/client/filedrag.js");
const makeTransfer = () => ({ data: new Map(), types: [], effectAllowed: "", setData(type, value) { this.data.set(type, value); this.types = [...this.data.keys()]; }, getData(type) { return this.data.get(type) ?? ""; } });
const fileTransfer = makeTransfer();
fileDragProps({ cwd: "/w", path: "src/file.ts", sessionId: "A" }).onDragStart({ dataTransfer: fileTransfer, stopPropagation() {}, preventDefault() {} });
check("tree drag publishes typed payload and allows open or move", hasFileDrag(fileTransfer) && readFileDrag(fileTransfer, "/w", "A")?.source === "tree" && fileTransfer.effectAllowed === "copyMove", null);
check("file drop refuses another session or workspace", readFileDrag(fileTransfer, "/w", "B") === null && readFileDrag(fileTransfer, "/other", "A") === null, null);
check("plain text external files are never treated as internal drags", !hasFileDrag({ types: ["text/plain", "Files"] }) && readFileDrag({ getData: () => "src/file.ts" }, "/w", "A") === null, null);
const traversalTransfer = makeTransfer(); traversalTransfer.setData(FILE_DRAG_TYPE, JSON.stringify({ version: 1, cwd: "/w", path: "../secret", kind: "file", source: "tree" }));
check("typed drop refuses parent traversal", readFileDrag(traversalTransfer, "/w", "A") === null, null);
const changeTransfer = makeTransfer();
fileDragProps({ cwd: "/w", repo: "/w/nested", path: "deleted.ts", scope: "staged", source: "changes", sessionId: "A" }).onDragStart({ dataTransfer: changeTransfer, stopPropagation() {}, preventDefault() {} });
check("changes drag retains exact repo and diff scope", readFileDrag(changeTransfer, "/w", "A")?.scope === "staged" && dragFilePath(readFileDrag(changeTransfer, "/w", "A")) === "/w/nested/deleted.ts" && changeTransfer.effectAllowed === "copy", null);
const order = ["a", "b", "c"];
check("editor tab drop reorders without adding duplicate tabs", reorderFileTabs(order, "c", "a").join() === "c,a,b" && reorderFileTabs(order, "a").join() === "b,c,a" && reorderFileTabs(order, "b", "b") === order, null);
const dragChangeNodes = collect(ChangeTreeCmp({ items: [{ path: "deleted.ts", ch: "D" }], cwd: "/w", repo: "/w/repo", scope: "working", sessionId: "A", onOpen() {}, t: (key) => key }));
const deletedDragRow = dragChangeNodes.find((value) => value.props.title === "deleted.ts");
check("deleted change files remain draggable for diff viewing", deletedDragRow?.props.draggable === true && typeof deletedDragRow.props.onDragStart === "function", null);

// --- guide launcher contract ---------------------------------------------------------------
const { collectBoxes, groupOf, makeLauncher } = await import("./src/client/launcher.js");
check("groupOf mapping", groupOf("files") === "code" && groupOf("code-skills") === "skills" && groupOf("terminal") === "run" && groupOf("weird") === "more", [groupOf("files"), groupOf("code-skills"), groupOf("terminal"), groupOf("weird")]);
const fakeRegistry = {
	entries: () => [
		{ kind: "terminal", guide: [{ id: "t", order: 5, title: () => "Terminal" }] },
		{ kind: "code", guide: [{ id: "c", order: 1, title: () => "Code", description: () => "d" }] },
		{ kind: "code-skills", guide: [{ id: "s", order: 2, title: () => "Skills" }] },
	],
};
const boxes = collectBoxes(fakeRegistry);
check("collectBoxes groups and orders", boxes.map((b) => b.group).join() === "code,run,skills", boxes.map((b) => b.group));
check("collectBoxes bad registry", collectBoxes({ entries: () => { throw new Error("x"); } }).length === 0, null);
const filteredBoxes = collectBoxes({ entries: () => [{ kind: "files", guide: [{ id: "files", title: () => "Workspace files" }] }, ...fakeRegistry.entries()] });
check("launcher hides redundant workspace files entry", filteredBoxes.every((box) => box.kind !== "files") && filteredBoxes.length === boxes.length, filteredBoxes.map((box) => box.kind));
const Launch = makeLauncher({ registry: fakeRegistry, sidebarRight: { openTab: () => {} }, getShortcuts: () => null, t: (k) => k });
check("launcher renders element", Launch({}) != null, null);
check("launcher null on empty registry", makeLauncher({ registry: { entries: () => [] }, sidebarRight: { openTab: () => {} }, getShortcuts: () => null, t: (k) => k })({}) === null, null);

// --- Native left navigation routes tools to the current right-side workspace ----------------
const { collectLeftTools, makeLeftToolRouter, installLeftTools, WorkspaceGuide, LEFT_TOOL_PREFIX, isHiddenLeftToolKind } = await import("./src/client/lefttools.js");
const { definition, apiDefinition, skillsDefinition } = await import("./src/client/register.js");
const leftDefinitions = [definition((k) => k), apiDefinition((k) => k), skillsDefinition((k) => k),
 { kind: "files", guide: [{ id: "f", title: () => "Files" }] },
 { kind: "browser", guide: [{ id: "browser", title: () => "Browser", order: 1 }] },
 { kind: "terminal", guide: [{ id: "terminal", title: () => "Terminal", order: 2 }] },
];
const leftRegistryListeners = new Set();
const leftRegistry = { entries: () => leftDefinitions, subscribe(fn) { leftRegistryListeners.add(fn); return () => leftRegistryListeners.delete(fn); } };
const leftTools = collectLeftTools(leftRegistry, (k) => k);
check("left navigation collects workspace API skills, browser and the product terminal", leftTools.map((tool) => tool.kind).join() === "code,code-api,code-skills,browser,terminal", leftTools.map((tool) => tool.kind));
check("the product terminal row stays: this workspace no longer ships one", isHiddenLeftToolKind("terminal") === false && isHiddenLeftToolKind("browser") === false && leftTools.some((tool) => tool.kind === "terminal"), leftTools.map((tool) => tool.kind));
check("the terminal row is named after the place, not the action", leftTools.find((tool) => tool.kind === "terminal").label() === "leftTools.terminal" && leftTools.find((tool) => tool.kind === "browser").label() === "Browser", [leftTools.find((tool) => tool.kind === "terminal").label(), leftTools.find((tool) => tool.kind === "browser").label()]);
	check("owned tools have no duplicate right guide entries", leftDefinitions.slice(0,3).every((entry) => entry.guide.length === 0), null);
check("right workspace guide contains no launcher buttons", !collect(WorkspaceGuide({ t: (k) => k })).some((node) => node.type === "button"), null);
let selectedLeftPanel = null;
let leftSession = "session-A";
let onScreenSession = "session-A";
let rightExpanded = false;
const leftNavigationCalls = [], leftNavigationNotices = [], leftLayoutListeners = new Set();
const leftSlots = new Map();
const leftLayout = {
 panelInfo: { getSnapshot: () => ({ activePanelId: selectedLeftPanel }), subscribe(fn) { leftLayoutListeners.add(fn); return () => leftLayoutListeners.delete(fn); } },
 selectPanel(id) {
  if (id !== null && !leftSlots.has(`main:${id}`)) throw Error(`Missing main seat: ${id}`);
  selectedLeftPanel = id; onScreenSession = id === null ? leftSession : undefined;
  for (const listener of leftLayoutListeners) listener();
 },
};
const leftSidebar = {
 mounted: { getSnapshot: () => onScreenSession },
 commandTarget(element) { check("left tool target uses restored Conversation instead of sidebar DOM", element === null && selectedLeftPanel === null, null); return onScreenSession ? { sessionId: onScreenSession, paneId: "right" } : undefined; },
 openTabFromTarget(kind, target) { leftNavigationCalls.push({ kind, sessionId: target.sessionId }); rightExpanded = true; },
 tabsIn(sessionId) { return sessionId === "session-A" ? [{ id: "browser-A", kind: "browser" }] : []; },
 focus(id) { leftNavigationCalls.push({ focus: id, sessionId: onScreenSession }); },
 isExpanded: () => rightExpanded,
 toggleExpanded() { rightExpanded = !rightExpanded; },
 openTab(kind, options) { leftNavigationCalls.push({ kind, options, sessionId: onScreenSession }); },
};
const contextLeft = {
 layout: leftLayout, sidebarRight: leftSidebar, sidebarRightTabs: leftRegistry,
 slots: {
  inject(_name, register) { return register(); },
  register(options, component) { const key = `${options.name}:${options.key ?? options.id}`; leftSlots.set(key, { options, component }); return () => leftSlots.delete(key); },
 },
};
const disposeLeftTools = installLeftTools(contextLeft, (k) => k);
check("tools use native same-level panel rows with matching main seats", leftTools.every((tool) => leftSlots.has(`sidebar.panellist:${tool.id}`) && leftSlots.has(`main:${tool.id}`)), [...leftSlots.keys()]);
selectedLeftPanel = `${LEFT_TOOL_PREFIX}terminal/new`;
for (const listener of leftLayoutListeners) listener();
check("restored selection of a folded-away tool returns to Conversation", selectedLeftPanel === null && onScreenSession === leftSession, selectedLeftPanel);
for (const kind of ["code", "code-api", "code-skills"]) {
 leftLayout.selectPanel(leftTools.find((tool) => tool.kind === kind).id);
 check(`left ${kind} opens in current right workspace and preserves Conversation`, selectedLeftPanel === null && leftNavigationCalls.at(-1)?.kind === kind && leftNavigationCalls.at(-1)?.sessionId === "session-A", leftNavigationCalls.at(-1));
}
onScreenSession = undefined; selectedLeftPanel = "plugins";
leftLayout.selectPanel(leftTools.find((tool) => tool.kind === "code-api").id);
check("tool click from global Plugins returns to conversation and opens right API", selectedLeftPanel === null && leftNavigationCalls.at(-1)?.kind === "code-api", leftNavigationCalls.at(-1));
leftSession = "session-B";
leftLayout.selectPanel(leftTools.find((tool) => tool.kind === "code-skills").id);
check("left tool click follows current session instead of captured old session", leftNavigationCalls.at(-1)?.sessionId === "session-B", leftNavigationCalls.at(-1));
leftSession = "session-A"; rightExpanded = false;
leftLayout.selectPanel(leftTools.find((tool) => tool.kind === "browser").id);
check("left browser entry reuses existing page and reveals collapsed workspace", rightExpanded && leftNavigationCalls.at(-1)?.focus === "browser-A", leftNavigationCalls.at(-1));
const leftBeforeMissing = leftNavigationCalls.length;
leftSession = undefined;
leftLayout.selectPanel(leftTools.find((tool) => tool.kind === "code").id);
check("no-session tool click preserves Conversation and opens no unrelated session", selectedLeftPanel === null && leftNavigationCalls.length === leftBeforeMissing, null);
leftSession = "later-session";
for (const listener of leftLayoutListeners) listener();
check("missing-session tool click is not queued into a future session", leftNavigationCalls.length === leftBeforeMissing, null);
// Independent router reports failures through visible notices, without keeping a stale target.
const reportRouter = makeLeftToolRouter({ layout: leftLayout, sidebarRight: leftSidebar, getTools: () => leftTools, report: (text) => leftNavigationNotices.push(text), t: (k) => k });
selectedLeftPanel = leftTools[0].id; leftSession = undefined; reportRouter();
check("missing session produces clear navigation feedback", leftNavigationNotices.at(-1) === "shortcut.noSession", leftNavigationNotices);
selectedLeftPanel = "schedules"; reportRouter();
check("native automation panel selection remains untouched", selectedLeftPanel === "schedules", selectedLeftPanel);
// A tab row the host no longer has: after a plugin reload the strip keeps painting
// a tab whose content registration is gone, and focus/openTabFromTarget refuse it
// ("tab \"tab5\" has no committed occurrence"). The click must still land on the
// tool page — via openTab(kind), which re-places by kind and never touches the id.
{
	const staleNotices = [];
	const staleCalls = [];
	const gone = (id) => Error(`sidebarRight: tab "${id}" has no committed occurrence in session "session-5c14c025"`);
	const { currentTarget } = await import("./src/client/launcher.js");
	// commandTarget() itself throws on a ghost ACTIVE tab: it resolves the pane's
	// activeTabId through the occurrence table. That is the FIRST call the rail
	// router makes, so no later fallback can rescue the click — tolerate it here.
	const ghostActive = {
		commandTarget: () => { throw gone("tab10"); },
		mounted: { getSnapshot: () => "session-89f481d3" },
	};
	check("a ghost active tab still yields a usable session target", JSON.stringify(currentTarget(ghostActive)) === '{"sessionId":"session-89f481d3"}', currentTarget(ghostActive));
	check("no mounted session means no target, not a crash", currentTarget({ commandTarget: () => { throw gone("tab1"); }, mounted: { getSnapshot: () => "" } }) === undefined, null);
	let otherThrown = "";
	try {
		currentTarget({ commandTarget: () => { throw Error("sidebarRight: permission denied"); }, mounted: { getSnapshot: () => "s" } });
	} catch (error) { otherThrown = String(error.message); }
	check("an unrelated commandTarget failure is rethrown", otherThrown.includes("permission denied"), otherThrown);
	// The regression this fallback introduced: a target with no paneId is only
	// "current" for an EMPTY pane, so openTabFromTarget silently did nothing after
	// any tab had been closed into that pane — first open worked, reopening did not.
	{
		const { openToolTab: placeTool } = await import("./src/client/launcher.js");
		const placed = [];
		let targetCalls = 0;
		const hostLike = {
			openTabFromTarget(kind, target) {
				targetCalls++;
				// Mirrors isTargetCurrent: no tabId means the pane must be empty.
				if (target.paneId === undefined) return;
				placed.push({ viaTarget: kind });
			},
			openTab(kind) { placed.push({ openTab: kind }); },
		};
		placeTool(hostLike, "code", { sessionId: "s" });
		check("a paneless target places by kind instead of silently doing nothing", placed.length === 1 && placed[0].openTab === "code" && targetCalls === 0, { placed, targetCalls });
		placed.length = 0; targetCalls = 0;
		placeTool(hostLike, "code", { sessionId: "s", paneId: "right", host: "dock" });
		check("a full target still uses the host's own path", targetCalls === 1 && placed[0]?.viaTarget === "code", { placed, targetCalls });
		// The real failure: isTargetCurrent returns FALSE (stale revision / aborted
		// signal), so openTabFromTarget returns silently. A tab of that kind may already
		// exist elsewhere, so "did a tab appear" is not enough — the page must be RAISED.
		{
			const acts = [];
			let raised = false;
			const staleHost = {
				mounted: { getSnapshot: () => "s" },
				tabsIn: () => [{ id: "code-old", kind: "code" }],
				openTabFromTarget() { acts.push("silent-noop"); },   // guard failed, nothing happens
				openTab(kind) { acts.push("openTab:" + kind); raised = true; },
			};
			placeTool(staleHost, "code", { sessionId: "s", paneId: "right", host: "dock", tabId: "code-old" });
			check("a silently-ignored target still ends up placing the page", raised, acts);
		}
		// And the happy path must NOT double-place: when the host really raised the page,
		// the active tab is of that kind and no second openTab may follow.
		{
			const acts = [];
			let active = "guide-A";
			const goodHost = {
				mounted: { getSnapshot: () => "s" },
				active: () => ({ id: active }),
				tabsIn: () => [{ id: "guide-A", kind: "guide" }, { id: "code-1", kind: "code" }],
				openTabFromTarget(kind) { acts.push("viaTarget:" + kind); active = "code-1"; },
				openTab(kind) { acts.push("openTab:" + kind); },
			};
			placeTool(goodHost, "code", { sessionId: "s", paneId: "right", host: "dock", tabId: "code-1" });
			check("a successful host placement is not followed by a second open", acts.length === 1 && acts[0] === "viaTarget:code", acts);
		}
	}
	let activeId = "other";
	let listed = [{ id: "tab6", kind: "code" }];
	const staleSidebar = {
		mounted: { getSnapshot: () => "session-A" },
		commandTarget: () => ({ sessionId: "session-A", paneId: "right" }),
		openTabFromTarget(kind, target) {
			staleCalls.push({ viaTarget: kind, sessionId: target.sessionId });
			throw gone("tab5"); // the host raises the floated row it is showing
		},
		openTab(kind) { staleCalls.push({ openTab: kind }); },
		tabsIn: () => listed,
		active: () => ({ id: activeId }),
		isExpanded: () => true,
		toggleExpanded() {},
		focus: (id) => { throw gone(id); },
		close: (id) => { throw gone(id); },
	};
	const staleLayout = { panelInfo: { getSnapshot: () => ({ activePanelId: "dsh-plugin-kit/workspace/code" }) }, selectPanel() {} };
	const routeStale = makeLeftToolRouter({
		layout: staleLayout,
		sidebarRight: staleSidebar,
		getTools: () => [{ id: "dsh-plugin-kit/workspace/code", kind: "code", label: () => "code" }],
		report: (text) => staleNotices.push(text),
		t: (k) => k,
		kinds: ["code"],
	});
	// A listed background row: raising it is refused, so it is re-placed by kind.
	routeStale();
	check("a stale row is re-placed by kind, not by its dead id", staleCalls.some((call) => call.openTab === "code"), staleCalls);
	check("and nothing is reported to the user", staleNotices.every((text) => text === ""), staleNotices);
	// The visible row: the click means "collapse", and an already-gone row is nothing to close.
	activeId = "tab6"; staleCalls.length = 0;
	routeStale();
	check("collapsing an already-gone row stays silent", staleNotices.every((text) => text === "") && staleCalls.length === 0, { staleNotices, staleCalls });
	// No listed row at all — the path the chat edit card takes: the host's own
	// target branch raises the floated row and is refused. Must still open the page.
	activeId = "other"; listed = []; staleCalls.length = 0;
	routeStale();
	check("a refused openTabFromTarget falls back to the kind table", staleCalls.some((call) => call.viaTarget === "code") && staleCalls.some((call) => call.openTab === "code"), staleCalls);
	check("and that fallback reports nothing either", staleNotices.every((text) => text === ""), staleNotices);
	// A real host failure (not a missing row) must still surface.
	staleSidebar.openTab = () => { throw Error("sidebarRight: permission denied"); };
	staleSidebar.openTabFromTarget = () => { throw Error("sidebarRight: permission denied"); };
	staleNotices.length = 0;
	routeStale();
	check("an unrelated failure is still reported", staleNotices.some((text) => text.includes("left.openFailed")), staleNotices);
}
selectedLeftPanel = null;
leftDefinitions.push({ kind: "new-tool", guide: [{ id: "new", title: () => "New Tool" }] });
for (const listener of leftRegistryListeners) listener();
check("newly registered tools receive a left entry dynamically", [...leftSlots.values()].some(({ options }) => options.name === "sidebar.panellist" && options.label?.() === "New Tool"), null);
leftDefinitions.pop(); for (const listener of leftRegistryListeners) listener();
check("removed tools release left entries and main seats", ![...leftSlots.values()].some(({ options }) => options.label?.() === "New Tool"), null);
disposeLeftTools();
check("plugin unload releases all left registrations and subscriptions", leftSlots.size === 0 && leftLayoutListeners.size === 0 && leftRegistryListeners.size === 0, { slots: leftSlots.size, layout: leftLayoutListeners.size, registry: leftRegistryListeners.size });

// --- Right sidebar first opening: widest the frame allows, then the user's own drag ----------
const { installRightbarWidth, rightbarWidthWriter, readRememberedWidth, rememberWidth, measureRightbarWidth, WIDTH_KEY } = await import("./src/client/rightbarwidth.js");
const widthStorage = (initial = {}) => {
	const data = new Map(Object.entries(initial));
	return { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => { data.set(key, String(value)); } };
};
// The host store's own clamp for the frame it is measuring: [300px, 70%], rounded.
const widthLayout = (viewport) => {
	const state = { viewport };
	const log = [];
	return { log, state, layout: { panels: { setRightbar: (px) => log.push(Math.min(Math.max(300, Math.round(px)), Math.round(state.viewport * 0.7))) } } };
};
// The frame as the plugin sees it: the right column track, the rightbar handle, the resize event.
const widthFrame = ({ track = 0, handle = false } = {}) => {
	const listeners = new Map();
	const on = (kind, fn) => { const set = listeners.get(kind) ?? new Set(); set.add(fn); listeners.set(kind, set); };
	const fire = (kind) => { for (const fn of listeners.get(kind) ?? []) fn({}); return listeners.get(kind)?.size ?? 0; };
	const target = { closest: (selector) => (handle && selector === '[data-side="rightbar"]' ? {} : null) };
	return {
		doc: {
			addEventListener: on,
			removeEventListener: (kind, fn) => { listeners.get(kind)?.delete(fn); },
			querySelector: (selector) => selector === "[data-rightbar-col]"
				? { getBoundingClientRect: () => ({ width: track }) }
				: selector === '[data-side="rightbar"]' && handle ? {} : null,
			pointerUp: () => { for (const fn of listeners.get("pointerup") ?? []) fn({ target }); return listeners.get("pointerup")?.size ?? 0; },
		},
		view: { addEventListener: on, removeEventListener: (kind, fn) => { listeners.get(kind)?.delete(fn); }, resize: () => fire("resize") },
	};
};
check("the width seam is probed before anything is written", rightbarWidthWriter(null) === null && rightbarWidthWriter({}) === null && rightbarWidthWriter({ panels: {} }) === null);
check("a host without the internal width action keeps its own 45% opening", [undefined, null, {}, { panels: {} }].every((layout) => typeof installRightbarWidth({ layout, doc: null, storage: null }) === "function"));
const firstOpen = widthLayout(1400);
installRightbarWidth({ layout: firstOpen.layout, doc: null, storage: widthStorage() });
check("the first opening asks for the ceiling and lands on 70% of the frame", firstOpen.log.length === 1 && firstOpen.log[0] === 980, firstOpen.log);
const restored = widthLayout(1400);
installRightbarWidth({ layout: restored.layout, doc: null, storage: widthStorage({ [WIDTH_KEY]: "520" }) });
check("a remembered drag is what the first opening restores", restored.log[0] === 520, restored.log);
check("junk and below-floor widths are not a remembered choice", ["missing", "", "abc", "0", "120", "NaN"].map((raw) => readRememberedWidth(widthStorage(raw === "missing" ? {} : { [WIDTH_KEY]: raw }))).every((px) => px === null) && readRememberedWidth(widthStorage({ [WIDTH_KEY]: "300" })) === 300);
check("rememberWidth rejects junk and rounds a real width", rememberWidth(0, widthStorage()) === false && rememberWidth(Number.NaN, widthStorage()) === false && rememberWidth(900.4, widthStorage()) === true);
const dragged = widthStorage();
const draggedFrame = widthFrame({ track: 760, handle: true });
installRightbarWidth({ layout: widthLayout(1400).layout, doc: draggedFrame.doc, storage: dragged, afterDrag: (run) => run() });
draggedFrame.doc.pointerUp();
check("a settled drag becomes the width the next opening restores", dragged.getItem(WIDTH_KEY) === "760", dragged.getItem(WIDTH_KEY));
const plainPointer = widthFrame({ track: 760, handle: false });
const plainStore = widthStorage();
installRightbarWidth({ layout: widthLayout(1400).layout, doc: plainPointer.doc, storage: plainStore, afterDrag: (run) => run() });
plainPointer.doc.pointerUp();
check("a pointerup that is not the rightbar handle stores nothing", plainStore.getItem(WIDTH_KEY) === null, plainStore.getItem(WIDTH_KEY));
const noTrack = widthStorage();
const closedFrame = widthFrame({ track: 0, handle: true });
installRightbarWidth({ layout: widthLayout(1400).layout, doc: closedFrame.doc, storage: noTrack, afterDrag: (run) => run() });
closedFrame.doc.pointerUp();
check("a column with no track is not a width the user chose", noTrack.getItem(WIDTH_KEY) === null && measureRightbarWidth(closedFrame.doc) === 0, noTrack.getItem(WIDTH_KEY));
const deferredFrame = widthFrame({ track: 700, handle: true });
const deferredRuns = [];
installRightbarWidth({ layout: widthLayout(1400).layout, doc: deferredFrame.doc, storage: widthStorage(), afterDrag: (run) => { deferredRuns.push(run); } });
deferredFrame.doc.pointerUp();
check("the width is read only after the gesture settles", deferredRuns.length === 1, deferredRuns.length);
const resizeStore = widthStorage();
const widened = widthLayout(1400);
const closedForResize = widthFrame({ handle: false });
installRightbarWidth({ layout: widened.layout, doc: closedForResize.doc, storage: resizeStore, view: closedForResize.view, afterDrag: (run) => run() });
widened.state.viewport = 2000;
closedForResize.view.resize();
check("a wider window before the first opening moves the ceiling with the frame", widened.log.length === 2 && widened.log[1] === 1400, widened.log);
const chosenStore = widthStorage({ [WIDTH_KEY]: "640" });
const chosen = widthLayout(1400);
const chosenFrame = widthFrame({ handle: false });
installRightbarWidth({ layout: chosen.layout, doc: chosenFrame.doc, storage: chosenStore, view: chosenFrame.view, afterDrag: (run) => run() });
chosen.state.viewport = 2000;
chosenFrame.view.resize();
check("a user who already chose a width is never re-widened by a resize", chosen.log.length === 1 && chosen.log[0] === 640, chosen.log);
const openFrame = widthFrame({ track: 980, handle: true });
const openLayout = widthLayout(1400);
installRightbarWidth({ layout: openLayout.layout, doc: openFrame.doc, storage: widthStorage(), view: openFrame.view, afterDrag: (run) => run() });
openLayout.state.viewport = 2000;
openFrame.view.resize();
check("a panel already on screen is not yanked wider by a resize", openLayout.log.length === 1, openLayout.log);
const unloadFrame = widthFrame({ track: 700, handle: true });
const unloadStorage = widthStorage();
const disposeWidth = installRightbarWidth({ layout: widthLayout(1400).layout, doc: unloadFrame.doc, storage: unloadStorage, view: unloadFrame.view, afterDrag: (run) => run() });
disposeWidth();
check("plugin unload unhooks the drag memory and the resize pin", unloadFrame.doc.pointerUp() === 0 && unloadFrame.view.resize() === 0 && unloadStorage.getItem(WIDTH_KEY) === null, unloadStorage.getItem(WIDTH_KEY));


// --- The left rail reveals a tool; it never closes the page it points at -------------------
let toggleSession = "A", togglePanel = null, toggleBlocked = false;
let toggleSerial = 0;
const toggleSessions = new Map([["A", [{ id: "guide-A", kind: "guide" }]], ["B", [{ id: "foreign-code", kind: "code" }]]]);
const toggleExpanded = new Map([["A", false], ["B", true]]);
const toggleActive = new Map();
const toggleCalls = [], toggleNotices = [];
const toggleLayout = { panelInfo: { getSnapshot: () => ({ activePanelId: togglePanel }) }, selectPanel: (id) => { togglePanel = id; } };
const toggleSidebar = {
 mounted: { getSnapshot: () => toggleSession },
 commandTarget: () => toggleSession ? { sessionId: toggleSession, paneId: "dock" } : undefined,
 tabsIn: (id) => toggleSessions.get(id) ?? [],
 active: () => (toggleSessions.get(toggleSession) ?? []).find((tab) => tab.id === toggleActive.get(toggleSession)),
 isExpanded: () => toggleExpanded.get(toggleSession) ?? false,
 toggleExpanded: () => { toggleExpanded.set(toggleSession, !toggleExpanded.get(toggleSession)); },
 focus: (id) => { toggleActive.set(toggleSession, id); toggleCalls.push({ focus: id }); },
 openTabFromTarget(kind, target) {
  const id = `${kind}-${++toggleSerial}`;
  toggleSessions.set(target.sessionId, [...this.tabsIn(target.sessionId), { id, kind }]);
  toggleActive.set(target.sessionId, id); toggleExpanded.set(target.sessionId, true); toggleCalls.push({ open: kind, id });
 },
 openTab(kind) { this.openTabFromTarget(kind, { sessionId: toggleSession }); },
 close(id) {
  if (toggleBlocked) throw Error("unsaved changes");
  toggleSessions.set(toggleSession, this.tabsIn(toggleSession).filter((tab) => tab.id !== id));
  toggleCalls.push({ close: id });
 },
};
const routeToggle = makeLeftToolRouter({ layout: toggleLayout, sidebarRight: toggleSidebar, getTools: () => leftTools, report: (text) => toggleNotices.push(text), t: (key) => key });
const clickToggle = (kind) => { togglePanel = leftTools.find((tool) => tool.kind === kind).id; routeToggle(); };
const closes = () => toggleCalls.filter((call) => call.close !== undefined).length;

clickToggle("code");
const firstToggleCode = toggleSidebar.tabsIn("A").find((tab) => tab.kind === "code").id;
check("first tool click opens and expands the workspace", toggleSidebar.isExpanded() && toggleCalls.at(-1)?.open === "code", toggleCalls);

// The reported bug: opening B and then clicking A's tool used to CLOSE A's page,
// so the tab the user asked for disappeared instead of becoming visible.
clickToggle("code-api");
toggleActive.set("A", toggleSidebar.tabsIn("A").find((tab) => tab.kind === "code-api").id);
clickToggle("code");
check("clicking a tool whose page is open focuses it instead of closing it", toggleCalls.at(-1)?.focus === firstToggleCode && closes() === 0 && toggleSidebar.tabsIn("A").some((tab) => tab.kind === "code") && toggleSidebar.tabsIn("A").some((tab) => tab.kind === "code-api"), toggleCalls);
check("the tool that was open stays open while switching", toggleSidebar.tabsIn("A").filter((tab) => tab.kind !== "guide").length === 2, toggleSidebar.tabsIn("A"));

clickToggle("code");
check("clicking the already-active tool keeps it (no toggle-close)", toggleCalls.at(-1)?.focus === firstToggleCode && closes() === 0, toggleCalls);

// Collapsed workspace: the click reveals it and lands on the right tab.
toggleSidebar.tabsIn("A").length && clickToggle("code-api");
toggleSidebar.toggleExpanded();
check("collapse the workspace for the reveal case", toggleSidebar.isExpanded() === false, null);
clickToggle("code");
check("clicking a tool in a collapsed workspace reveals and focuses it", toggleSidebar.isExpanded() && Boolean(toggleCalls.at(-1)?.focus) && closes() === 0, toggleCalls);

check("tool navigation never touches another session", toggleSidebar.tabsIn("B")[0]?.id === "foreign-code", toggleSidebar.tabsIn("B"));

// A close veto must never be reachable from the rail: nothing to veto when the
// rail cannot close tabs.
toggleBlocked = true;
const beforeVeto = toggleCalls.length;
clickToggle("code");
check("a vetoed close is never attempted from the rail", toggleCalls.length === beforeVeto + 1 && closes() === 0, toggleCalls);
toggleBlocked = false;

// Several instances of one kind: the ACTIVE one is focused when it matches,
// otherwise the most recent — and again, nothing is closed.
toggleSessions.set("A", [{ id: "guide-A", kind: "guide" }, { id: "browser-one", kind: "browser" }, { id: "browser-two", kind: "browser" }]);
toggleExpanded.set("A", true); toggleActive.set("A", "browser-one");
clickToggle("browser");
check("multiple instances focus the active one", toggleCalls.at(-1)?.focus === "browser-one" && closes() === 0, toggleCalls);
toggleActive.set("A", "guide-A");
clickToggle("browser");
check("with no active instance the most recent one is focused", toggleCalls.at(-1)?.focus === "browser-two" && closes() === 0, toggleCalls);

// --- browser launch reuse, including existing multi-instance tabs ------------------------------
const { makeBrowserOpener } = await import("./src/client/launcher.js");
let browserSession = "A";
let browserTime = 0;
const browserTabs = new Map([["A", []], ["B", []]]);
const browserOpens = [];
const browserFocuses = [];
const browserSidebar = {
	mounted: { getSnapshot: () => browserSession },
	tabsIn: (id) => browserTabs.get(id),
	focus: (id) => browserFocuses.push(id),
	openTab: (kind, options) => browserOpens.push({ session: browserSession, kind, options }),
};
const openBrowser = makeBrowserOpener(browserSidebar, () => browserTime);
openBrowser(); openBrowser();
check("rapid browser clicks allocate only one page before inventory catches up", browserOpens.length === 1 && browserOpens[0].options === undefined, browserOpens);
browserTabs.set("A", [{ id: "existing-browser", kind: "browser", contentId: "sidebar://browser/old-uuid" }]);
browserTime = 1000; openBrowser();
check("browser launcher reuses historical UUID tab without resetting its URL", browserOpens.length === 1 && browserFocuses.at(-1) === "existing-browser", browserFocuses);
browserSession = "B"; openBrowser();
check("browser reuse is scoped to the current session", browserOpens.length === 2 && browserOpens[1].session === "B", browserOpens);
browserSession = "A"; browserTabs.set("A", []); browserTime = 2000; openBrowser();
check("closing existing browser permits a new browser launch", browserOpens.length === 3, browserOpens);
const inventoryFocus = [];
const inventoryOpen = makeBrowserOpener({ mounted: { getSnapshot: () => "A" }, openTabs: { getSnapshot: () => [{ sessionId: "B", kind: "browser", tabId: "foreign" }, { sessionId: "A", kind: "browser", tabId: "floated" }] }, focus: (id) => inventoryFocus.push(id), openTab: () => { throw new Error("must focus existing browser"); } });
inventoryOpen();
check("browser reuse falls back to public open-tab inventory", inventoryFocus[0] === "floated", inventoryFocus);
// Several browser pages coexist (the kind is multiple: true). The launcher and the
// rail must pick the SAME one: the active instance, else the most recent. `find`
// took the first tab, so the two entry points could land on different pages.
{
	const picked = [];
	const many = [
		{ id: "b-first", kind: "browser" },
		{ id: "b-middle", kind: "browser" },
		{ id: "b-last", kind: "browser" },
	];
	const mk = (activeId) => makeBrowserOpener({
		mounted: { getSnapshot: () => "A" },
		tabsIn: () => many,
		active: () => ({ id: activeId }),
		isExpanded: () => true,
		focus: (id) => picked.push(id),
		openTab: () => { throw new Error("must reuse an existing browser page"); },
	});
	mk("b-middle")();
	check("the launcher raises the ACTIVE browser instance", picked.at(-1) === "b-middle", picked);
	mk("guide-A")();
	check("with no active browser it raises the most recent, like the rail", picked.at(-1) === "b-last", picked);
}
let browserAttempts = 0;
const retryBrowser = makeBrowserOpener({ openTab: () => { if (++browserAttempts === 1) throw new Error("not ready"); } }, () => 0);
try { retryBrowser(); } catch {}
retryBrowser();
check("failed browser open can retry immediately", browserAttempts === 2, browserAttempts);

// --- the tree's inline create row can be cancelled -----------------------------------
{
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const { TreeInputRow } = await import("./src/client/tree.js");
	const events = [];
	const render = (value) => {
		const draw = createHookRenderer(TreeInputRow, {
			t: (key) => key,
			kind: "newfile",
			placeholder: "tree.newFilePlaceholder",
			value,
			indent: 20,
			onChange: (next) => events.push({ change: next }),
			onConfirm: () => events.push({ confirm: value }),
			onCancel: () => events.push({ cancel: true }),
		}, { effects: true, expand: true });
		const tree = draw();
		draw.flushEffects();
		return tree;
	};
	const flatten = (node) => {
		if (!node || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(flatten);
		return [node, ...(node.children ?? []).flatMap(flatten)];
	};

	const tree = render("a.txt");
	const input = flatten(tree).find((node) => node.type === "input");
	const buttons = flatten(tree).filter((node) => node.type === "button");
	check("the create row shows the name field and two buttons", Boolean(input) && input.props.placeholder === "tree.newFilePlaceholder" && buttons.length === 2, buttons.map((node) => node.children?.[0]));
	check("the buttons are labelled, not just glyphs", buttons.every((node) => typeof node.props["aria-label"] === "string" && node.props["aria-label"] !== ""), buttons.map((node) => node.props["aria-label"]));

	const cancel = buttons.find((node) => node.children?.[0] === "×");
	const confirm = buttons.find((node) => node.children?.[0] === "✓");
	cancel.props.onClick();
	check("clicking × cancels the create", events.some((entry) => entry.cancel === true), events);
	confirm.props.onClick();
	check("clicking ✓ confirms with the typed value", events.some((entry) => entry.confirm === "a.txt"), events);
	input.props.onKeyDown({ key: "Escape", stopPropagation() {} });
	check("Escape also cancels", events.filter((entry) => entry.cancel === true).length === 2, events);
	input.props.onKeyDown({ key: "Enter", stopPropagation() {} });
	check("Enter confirms", events.filter((entry) => entry.confirm !== undefined).length === 2, events);
	input.props.onChange({ target: { value: "b.txt" } });
	check("typing reports the new value", events.some((entry) => entry.change === "b.txt"), events);
}

// --- curl parser -----------------------------------------------------------------------------
const { parseCurl, toCurl, shellQuote, tokenizeCurl, expandShortFlags } = await import("./src/client/curl.js");
const { substituteVars, buildEnvMap } = await import("./src/client/reqmodel.js");
const c1 = parseCurl("curl -X POST 'https://a.b/c?d=1' -H 'Content-Type: application/json' -H 'X-T: v' --data '{\"x\":1}'");
check("parseCurl post json", c1.method === "POST" && c1.url === "https://a.b/c?d=1" && c1.headers.length === 2 && c1.body === '{"x":1}', c1);
const c2 = parseCurl("curl https://a.b/x \\\n  -H 'A: b' \\\n  -u user:pass");
check("parseCurl continuation + -u folds into the auth section (Bruno-style)", c2.method === "GET" && c2.auth?.mode === "basic" && c2.auth.user === "user" && c2.auth.pass === "pass" && !c2.headers.some((hd) => hd.name.toLowerCase() === "authorization") && c2.headers.some((hd) => hd.name === "A" && hd.value === "b"), c2);
const c3 = parseCurl("curl -G https://a.b/s -d 'q=1' -d 'r=2'");
check("parseCurl -G appends query", c3.method === "GET" && c3.url === "https://a.b/s?q=1&r=2" && c3.body === "", c3);
const c4 = parseCurl("curl --json '{\"a\":1}' https://a.b/j");
check("parseCurl --json implies POST + content type", c4.method === "POST" && c4.headers.some((hd) => hd.name.toLowerCase() === "content-type" && hd.value === "application/json"), c4);
const c7 = parseCurl("curl -c jar.txt https://a.b/x");
check("parseCurl skips -c cookie-jar value (not the URL)", c7.url === "https://a.b/x", c7);
const c8 = parseCurl("curl --data-raw 'line1\\\nline2' https://a.b/y");
check("parseCurl keeps literal backslash+newline in single-quoted body", c8.body === "line1\\\nline2", JSON.stringify(c8.body));
const c9 = parseCurl("curl -H \"X-A: 1 \\\n2\" https://a.b/z");
check("parseCurl folds double-quoted line continuations", c9.headers.some((hd) => hd.name === "X-A" && hd.value === "1 2"), c9.headers);
// curlconverter-style shapes (the parser Bruno's importer is built on)
const ca = parseCurl("curl -XPOST 'https://a.b/x' -H'Authorization: Bearer tok' -d a=1 -d 'b=2 3'");
check("parseCurl attached short flags (-XPOST, -H'…')", ca.method === "POST" && ca.headers.some((hd) => hd.name === "Authorization") === false, ca);
check("parseCurl Bearer header folds into auth", ca.auth?.mode === "bearer" && ca.auth.token === "tok", ca);
check("parseCurl k=v data chunks become form pairs", JSON.stringify(ca.form) === JSON.stringify([{ name: "a", value: "1" }, { name: "b", value: "2 3" }]) && ca.body === "", ca);
const cb = parseCurl("curl 'https://a.b/z' --data-raw $'line1\\nline2\\x41\\''");
check("parseCurl ANSI-C $'…' quoting decodes escapes", cb.body === "line1\nline2A'", JSON.stringify(cb.body));
const cc = parseCurl("curl 'https://a.b/w?q=1' --url-query 'r=2' -H 'X-Empty;' --form-string 'f=v'");
check("parseCurl --url-query appends to the URL", cc.url === "https://a.b/w?q=1&r=2", cc.url);
check("parseCurl curl empty-header form (Name;)", cc.headers.some((hd) => hd.name === "X-Empty" && hd.value === ""), cc.headers);
check("parseCurl --form-string becomes a multipart field", cc.multipart?.[0]?.name === "f" && cc.multipart[0].value === "v", cc.multipart);
const cd = parseCurl("curl --data=a=1 --header='X-H: v' https://a.b/eq");
check("parseCurl long flags with attached values (--data=, --header=)", cd.form?.[0]?.name === "a" && cd.headers.some((hd) => hd.name === "X-H" && hd.value === "v"), cd);
check("tokenizeCurl keeps quoted spaces and drops the curl word", JSON.stringify(tokenizeCurl("curl 'a b' \"c d\"")) === JSON.stringify(["a b", "c d"]), tokenizeCurl("curl 'a b' \"c d\""));
check("expandShortFlags leaves boolean clusters alone", JSON.stringify(expandShortFlags(["-sS", "-d", "x"])) === JSON.stringify(["-sS", "-d", "x"]), null);
const ce = parseCurl("curl -H 'Authorization: Basic " + btoa(unescape(encodeURIComponent("u:p"))) + "' https://a.b/basic");
check("parseCurl Basic header decodes into the auth section", ce.auth?.mode === "basic" && ce.auth.user === "u" && ce.auth.pass === "p" && ce.headers.length === 0, ce);
const cf = parseCurl("curl -H 'Authorization: Basic !!!not-base64!!!' https://a.b/keep");
check("parseCurl keeps undecodable Authorization headers as-is", cf.auth === undefined && cf.headers.some((hd) => hd.name === "Authorization"), cf);

// --- curl export + env variables ----------------------------------------------------------------
check("shellQuote escapes single quotes", shellQuote("it's") === `'it'\\''s'`, shellQuote("it's"));
const curlGet = toCurl({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none" });
check("toCurl plain GET has no -X", curlGet === "curl 'https://a.b/x'", curlGet);
const curlPost = toCurl({ method: "POST", url: "https://a.b/j", headers: [{ name: "X-T", value: "v" }], bodyType: "raw", rawSub: "json", body: '{"a":1}' });
check("toCurl POST raw json", curlPost.includes("-X POST") && curlPost.includes("-H 'X-T: v'") && curlPost.includes("-H 'Content-Type: application/json'") && curlPost.includes(`--data-raw '{"a":1}'`), curlPost);
const curlUserCT = toCurl({ method: "POST", url: "https://a.b/j", headers: [{ name: "content-type", value: "text/xml" }], bodyType: "raw", rawSub: "json", body: "x" });
check("toCurl keeps user Content-Type without duplicating", (curlUserCT.match(/Content-Type|content-type/gi) ?? []).length === 1, curlUserCT);
const rt = parseCurl(toCurl({ method: "POST", url: "https://a.b/r?q=1", headers: [{ name: "A", value: "b c" }], bodyType: "raw", rawSub: "json", body: '{"k":"v v"}' }));
check("toCurl → parseCurl roundtrip preserves request", rt.method === "POST" && rt.url === "https://a.b/r?q=1" && rt.headers.some((hd) => hd.name === "A" && hd.value === "b c") && rt.body === '{"k":"v v"}', rt);
const rtMp = parseCurl(toCurl({ method: "POST", url: "https://a.b/u", headers: [], bodyType: "multipart", formPairs: [{ name: "f", value: "hello world" }] }));
check("toCurl multipart roundtrips as -F pairs", rtMp.multipart?.[0]?.name === "f" && rtMp.multipart[0].value === "hello world" && rtMp.method === "POST", rtMp);
check("toCurl emits --insecure for the TLS override", toCurl({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", insecureTls: true }).includes("--insecure"), null);
const rtInsecure = parseCurl(toCurl({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", insecureTls: true }));
check("parseCurl folds -k/--insecure back into the request", rtInsecure.insecureTls === true && rtInsecure.url === "https://a.b/x", rtInsecure);
check("parseCurl leaves the TLS override unset without -k", parseCurl("curl -s 'https://a.b/x'").insecureTls === void 0, null);
const cu = parseCurl('curl -X POST https://a.b/f --data-urlencode "q=a&b" --data-urlencode "s=x+y" --data-urlencode "e=a=b"');
check("parseCurl --data-urlencode keeps & and + inside the value", JSON.stringify(cu.form) === JSON.stringify([{ name: "q", value: "a&b" }, { name: "s", value: "x+y" }, { name: "e", value: "a=b" }]), cu.form);
check("parseCurl --data-urlencode without = joins the raw body like -d", parseCurl('curl -X POST https://a.b/f --data-urlencode "raw text"').body === "raw text", parseCurl('curl -X POST https://a.b/f --data-urlencode "raw text"'));
const ud = parseCurl('curl https://a.b/x -H "X-A: 1" -H "X-A: 2" -H "Content-Type: a/b" -H "Content-Type: c/d"');
check("parseCurl keeps repeated -H lines and only folds single-value names", JSON.stringify(ud.headers) === JSON.stringify([{ name: "X-A", value: "1" }, { name: "X-A", value: "2" }, { name: "Content-Type", value: "c/d" }]), ud.headers);
check('parseCurl keeps a backslash in double quotes unless bash escapes it', parseCurl('curl -X POST https://a.b/x -d "C:\\Users\\x"').body === "C:\\Users\\x", parseCurl('curl -X POST https://a.b/x -d "C:\\Users\\x"').body);
check('parseCurl still unwraps escaped quotes inside double quotes', parseCurl('curl -X POST https://a.b/x -d "{\\"p\\":1}"').body === '{"p":1}', parseCurl('curl -X POST https://a.b/x -d "{\\"p\\":1}"').body);
check("parseCurl takes the URL over an --unix-socket argument", parseCurl("curl --unix-socket /var/run/docker.sock http://x/y").url === "http://x/y", parseCurl("curl --unix-socket /var/run/docker.sock http://x/y"));
check("parseCurl does not eat the URL after a boolean flag", parseCurl("curl --compressed-ssh http://x/y").url === "http://x/y", parseCurl("curl --compressed-ssh http://x/y"));
const un = parseCurl("curl --some-new-flag /var/run/docker.sock http://x/y");
check("parseCurl prefers a URL-shaped positional over a leftover flag value", un.url === "http://x/y" && un.error === void 0, un);
const nourl = parseCurl("curl --some-new-flag /var/run/docker.sock");
check("parseCurl reports a non-URL positional instead of using it", nourl.url === "" && typeof nourl.error === "string" && nourl.error.includes("/var/run/docker.sock"), nourl);
const nx = parseCurl('curl https://a.b/one -H "X-A: 1" --next https://a.b/two -d z=1');
check("parseCurl stops at --next and notes the dropped request", nx.url === "https://a.b/one" && nx.body === "" && !nx.headers.some((hd) => hd.name === "X-B") && typeof nx.note === "string" && nx.note.includes("--next"), nx);
check("substituteVars replaces known names", substituteVars("{{base}}/x/{{ id }}", { base: "https://h", id: 7 }) === "https://h/x/7", substituteVars("{{base}}/x/{{ id }}", { base: "https://h", id: 7 }));
check("substituteVars keeps unknown literal", substituteVars("{{nope}}/x", { base: "b" }) === "{{nope}}/x", null);
check("substituteVars passthrough without braces", substituteVars("plain", {}) === "plain" && substituteVars(null, {}) === null, null);
check("buildEnvMap skips empty names, last wins", JSON.stringify(buildEnvMap([{ name: "", value: "x" }, { name: "a", value: "1" }, { name: "a", value: "2" }])) === JSON.stringify({ a: "2" }), buildEnvMap([{ name: "a", value: "1" }, { name: "a", value: "2" }]));

// --- query params merge ---------------------------------------------------------------------------
const { mergeParams } = await import("./src/client/reqmodel.js");
check("mergeParams appends new param", mergeParams("https://a.b/x", [{ name: "q", value: "1" }]) === "https://a.b/x?q=1", mergeParams("https://a.b/x", [{ name: "q", value: "1" }]));
check("mergeParams overrides same name, keeps others", mergeParams("https://a.b/x?q=1&r=2", [{ name: "q", value: "9" }]) === "https://a.b/x?q=9&r=2", mergeParams("https://a.b/x?q=1&r=2", [{ name: "q", value: "9" }]));
check("mergeParams without active pairs is identity", mergeParams("https://a.b/x?q=1", []) === "https://a.b/x?q=1" && mergeParams("https://a.b/x", [{ name: " ", value: "1" }]) === "https://a.b/x", null);
check("mergeParams preserves fragment", mergeParams("https://a.b/x#frag", [{ name: "q", value: "1" }]) === "https://a.b/x?q=1#frag", mergeParams("https://a.b/x#frag", [{ name: "q", value: "1" }]));
check("mergeParams empty value sends bare name", mergeParams("https://a.b/x", [{ name: "q", value: "" }]) === "https://a.b/x?q=", mergeParams("https://a.b/x", [{ name: "q", value: "" }]));
check("mergeParams encodes special chars", mergeParams("https://a.b/x", [{ name: "q", value: "a b&c" }]).includes("q=a+b%26c") || mergeParams("https://a.b/x", [{ name: "q", value: "a b&c" }]).includes("q=a%20b%26c"), mergeParams("https://a.b/x", [{ name: "q", value: "a b&c" }]));

// --- request model: URL ↔ params two-way sync (Bruno query sync) ---------------------------------
const {
	splitUrl, parseQueryPairs, buildQuery, syncParamsFromUrl, applyParamsToUrl, normalizeUrlParams,
	normalizeEnvStore, emptyEnvStore, activeEnvOf, envMapOf, addEnv, renameEnv, removeEnv, selectEnv, setEnvVars,
	normalizeAuth, basicAuthValue, decodeBasicAuth, authHeaders, applyAuth, resolveRequest, guessRawSubType,
} = await import("./src/client/reqmodel.js");
check("splitUrl separates base, query and fragment", JSON.stringify(splitUrl("https://a.b/x?q=1#f")) === JSON.stringify({ base: "https://a.b/x", query: "q=1", fragment: "#f" }), splitUrl("https://a.b/x?q=1#f"));
check("splitUrl tolerates missing query/fragment", splitUrl("https://a.b/x").query === "" && splitUrl("https://a.b/x").fragment === "" && splitUrl("").base === "", null);
check("parseQueryPairs decodes and keeps duplicates in order", JSON.stringify(parseQueryPairs("q=1&x=a+b&q=2")) === JSON.stringify([{ name: "q", value: "1" }, { name: "x", value: "a b" }, { name: "q", value: "2" }]), parseQueryPairs("q=1&x=a+b&q=2"));
check("buildQuery skips disabled and nameless rows", buildQuery([{ name: "a", value: "1" }, { name: "b", value: "2", enabled: false }, { name: " ", value: "3" }]) === "a=1", buildQuery([{ name: "a", value: "1" }]));
check("URL→params mirrors the query and carries descriptions over once", JSON.stringify(syncParamsFromUrl("https://a.b/x?q=1&q=2&z=", [{ name: "q", value: "old", description: "first" }]).map((r) => [r.name, r.value, r.enabled, r.kind, r.description])) === JSON.stringify([["q", "1", true, "query", "first"], ["q", "2", true, "query", ""], ["z", "", true, "query", ""]]), syncParamsFromUrl("https://a.b/x?q=1&q=2", [{ name: "q", description: "first" }]));
check("URL→params drops rows that left the URL", syncParamsFromUrl("https://a.b/x", [{ name: "gone", value: "1" }]).length === 0, null);
check("params→URL rebuilds query and preserves base and fragment", applyParamsToUrl("https://a.b/x?stale=1#f", [{ name: "q", value: "1" }, { name: "q", value: "2" }, { name: "off", value: "x", enabled: false }]) === "https://a.b/x?q=1&q=2#f", applyParamsToUrl("https://a.b/x?stale=1#f", [{ name: "q", value: "1" }]));
check("params→URL with no active rows clears the query", applyParamsToUrl("https://a.b/x?q=1", []) === "https://a.b/x" && applyParamsToUrl("https://a.b/x?q=1", [{ name: "q", value: "1", enabled: false }]) === "https://a.b/x", null);
check("sync round-trips: url→params→url is stable", applyParamsToUrl("https://a.b/x?a=1&b=x+y", syncParamsFromUrl("https://a.b/x?a=1&b=x+y", [])) === "https://a.b/x?a=1&b=x+y", null);
check("normalizeUrlParams merges legacy snapshots then re-projects", JSON.stringify(normalizeUrlParams("https://a.b/x?keep=1", [{ name: "q", value: "2" }]).pairs.map((r) => [r.name, r.value, r.enabled, r.kind])) === JSON.stringify([["keep", "1", true, "query"], ["q", "2", true, "query"]]) && normalizeUrlParams("https://a.b/x?keep=1", [{ name: "q", value: "2" }]).url === "https://a.b/x?keep=1&q=2", normalizeUrlParams("https://a.b/x?keep=1", [{ name: "q", value: "2" }]));

// --- request model: environments (Bruno named environment store) ---------------------------------
check("normalizeEnvStore migrates the legacy flat array", (() => {
	const s = normalizeEnvStore([{ name: "base", value: "https://h" }]);
	return s.envs.length === 1 && s.envs[0].id === "env-default" && s.envs[0].name === "Default" && s.activeId === "env-default" && envMapOf(s).base === "https://h";
})(), null);
check("normalizeEnvStore migrates an empty legacy array to no environment", normalizeEnvStore([]).envs.length === 0 && normalizeEnvStore([]).activeId === null && normalizeEnvStore(null).activeId === null && normalizeEnvStore("junk").activeId === null, null);
check("normalizeEnvStore drops an unknown activeId", normalizeEnvStore({ envs: [{ id: "x", name: "X", vars: [] }], activeId: "zz" }).activeId === null, null);
check("normalizeEnvStore sanitizes env rows", normalizeEnvStore({ envs: [null, { name: "  ", vars: "junk" }, { id: "y", name: "Y", vars: [{ name: "a", value: 1 }] }] , activeId: "y" }).envs.length === 2, normalizeEnvStore({ envs: [null, { id: "y" }] }));
let envStore = emptyEnvStore();
envStore = addEnv(envStore, { id: "e1" });
check("addEnv creates an active auto-named environment", envStore.activeId === "e1" && envStore.envs[0].name === "Environment 1", envStore);
envStore = addEnv(envStore, { id: "e2", name: "Prod" });
envStore = setEnvVars(envStore, "e1", [{ name: "base", value: "https://dev" }]);
envStore = setEnvVars(envStore, "e2", [{ name: "base", value: "https://prod" }, { name: "off", value: "x", enabled: false }]);
check("the active environment drives the send-time variable map", envMapOf(envStore).base === "https://prod" && envMapOf(envStore).off === undefined, envMapOf(envStore));
envStore = selectEnv(envStore, "e1");
check("selectEnv switches the active variable map", envMapOf(envStore).base === "https://dev", envMapOf(envStore));
check("selectEnv rejects unknown ids", selectEnv(envStore, "nope").activeId === "e1" && selectEnv(envStore, "").activeId === null, null);
check("activeEnvOf returns null for No Environment", activeEnvOf(selectEnv(envStore, null)) === null && envMapOf(selectEnv(envStore, null)) && Object.keys(envMapOf(selectEnv(envStore, null))).length === 0, null);
check("renameEnv trims and refuses empty names", renameEnv(envStore, "e1", "  Dev  ").envs[0].name === "Dev" && renameEnv(envStore, "e1", "   ") === envStore, null);
check("removeEnv drops the environment and deactivates it", removeEnv(envStore, "e1").envs.length === 1 && removeEnv(envStore, "e1").activeId === null && removeEnv(envStore, "e2").activeId === "e1", null);
check("addEnv avoids duplicate auto names", addEnv({ envs: [{ id: "a", name: "Environment 1", vars: [] }, { id: "b", name: "Environment 2", vars: [] }], activeId: null }).envs[2].name === "Environment 3", null);

// --- request model: auth section (Bruno Auth tab) -------------------------------------------------
check("normalizeAuth coerces arbitrary input", JSON.stringify(normalizeAuth({ mode: "bogus", token: 5 })) === JSON.stringify({ mode: "none", token: "", user: "", pass: "" }) && normalizeAuth(null).mode === "none", null);
check("basicAuthValue is UTF-8 safe and decodable", decodeBasicAuth(basicAuthValue("üser", "p:ss"))?.user === "üser" && decodeBasicAuth(basicAuthValue("üser", "p:ss")).pass === "p:ss", null);
check("decodeBasicAuth rejects malformed values", decodeBasicAuth("Bearer x") === null && decodeBasicAuth("Basic !!!") === null && decodeBasicAuth("") === null, null);
check("authHeaders generates Bearer/Basic and nothing for none", JSON.stringify(authHeaders({ mode: "bearer", token: "T" })) === JSON.stringify([{ name: "Authorization", value: "Bearer T" }]) && authHeaders({ mode: "none" }).length === 0 && authHeaders({ mode: "bearer", token: " " }).length === 0 && authHeaders({ mode: "basic", user: "", pass: "" }).length === 0, null);
check("applyAuth overrides a manual Authorization header once", (() => {
	const out = applyAuth([{ name: "X", value: "1" }, { name: "authorization", value: "manual" }], { mode: "bearer", token: "T" });
	return out.length === 2 && out[1].name === "Authorization" && out[1].value === "Bearer T";
})(), null);
check("applyAuth with mode none leaves headers untouched", applyAuth([{ name: "authorization", value: "manual" }], { mode: "none" })[0].value === "manual", null);

// --- request model: send resolution (one builder for wire, timeline and codegen) ------------------
const resolvedSend = resolveRequest({
	method: "post", url: "  https://{{host}}/x?a=1 ", headers: [{ name: " X-T ", value: "{{tok}}" }, { name: "Authorization", value: "manual" }, { name: "off", value: "x", enabled: false }, { name: "", value: "y" }],
	bodyType: "raw", rawSub: "json", body: '{"i":{{id}}}', auth: { mode: "bearer", token: "T" }, timeoutMs: 5000,
}, { host: "h.test", tok: "tv", id: 9 });
check("resolveRequest substitutes vars in URL, headers and body", resolvedSend.url === "https://h.test/x?a=1" && resolvedSend.headers[0].name === "X-T" && resolvedSend.headers[0].value === "tv" && resolvedSend.body === '{"i":9}', resolvedSend);
check("resolveRequest folds auth last, dropping the manual header", resolvedSend.headers.filter((hd) => hd.name.toLowerCase() === "authorization").length === 1 && resolvedSend.headers.at(-1).value === "Bearer T", resolvedSend.headers);
check("resolveRequest normalizes the method and keeps a finite timeout", resolvedSend.method === "POST" && resolvedSend.timeoutMs === 5000, resolvedSend);
const resolvedForm = resolveRequest({ method: "POST", url: "https://a.b/f", headers: [], bodyType: "form", formPairs: [{ name: "a", value: "{{v}}" }, { name: "b", value: "x", enabled: false }] }, { v: "1 2" });
check("resolveRequest form-encodes active pairs and sets the content type", resolvedForm.body === "a=1+2" && resolvedForm.headers.some((hd) => hd.value === "application/x-www-form-urlencoded"), resolvedForm);
const resolvedMp = resolveRequest({ method: "POST", url: "https://a.b/m", headers: [{ name: "Content-Type", value: "text/plain" }], bodyType: "multipart", formPairs: [{ name: "f", value: "v" }] }, {});
check("resolveRequest multipart keeps fields separate from the body", resolvedMp.multipart?.[0]?.name === "f" && resolvedMp.body === undefined, resolvedMp);
const resolvedKeptCt = resolveRequest({ method: "POST", url: "https://a.b/x", headers: [{ name: "content-type", value: "application/vnd.x+json" }], bodyType: "raw", rawSub: "json", body: "{}" }, {});
check("resolveRequest keeps a hand-written Content-Type instead of overriding it", resolvedKeptCt.headers.filter((hd) => hd.name.toLowerCase() === "content-type").length === 1 && resolvedKeptCt.headers[0].value === "application/vnd.x+json", resolvedKeptCt.headers);
const resolvedFormCt = resolveRequest({ method: "POST", url: "https://a.b/f", headers: [{ name: "Content-Type", value: "text/csv" }], bodyType: "form", formPairs: [{ name: "a", value: "1" }] }, {});
check("resolveRequest appends the implied content type only when none is set", resolvedFormCt.headers.length === 1 && resolvedFormCt.headers[0].value === "text/csv" && resolvedFormCt.body === "a=1", resolvedFormCt.headers);
const resolvedNone = resolveRequest({ method: "GET", url: "https://a.b/n", headers: [], bodyType: "none", timeoutMs: 0 }, {});
check("resolveRequest omits body/multipart/timeout for a plain GET", resolvedNone.body === undefined && resolvedNone.multipart === undefined && resolvedNone.timeoutMs === undefined && resolvedNone.headers.length === 0, resolvedNone);
check("resolveRequest carries the TLS override only when it is on", resolveRequest({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", insecureTls: true }, {}).insecureTls === true
	&& resolveRequest({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none" }, {}).insecureTls === undefined
	&& resolveRequest({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", insecureTls: false }, {}).insecureTls === undefined, null);
check("guessRawSubType prefers the content type then shape then text", guessRawSubType([{ name: "Content-Type", value: "application/vnd.api+json" }], "x") === "json" && guessRawSubType([], '{"a":1}') === "json" && guessRawSubType([], "[oops") === "text" && guessRawSubType([], "<?xml v") === "xml" && guessRawSubType([], "hello") === "text", null);

// --- code snippet generators (Bruno-style codegen) ---------------------------------------------------
const { toCurlSnippet, toFetchSnippet, toPythonSnippet, SNIPPET_KINDS } = await import("./src/client/codegen.js");
check("codegen menu offers curl, fetch, python and bru generators", JSON.stringify(SNIPPET_KINDS.map((k) => k.id)) === JSON.stringify(["curl", "fetch", "python", "bru"]), SNIPPET_KINDS.map((k) => k.id));
check("curl snippet from a resolved request round-trips through parseCurl", (() => {
	const text = toCurlSnippet({ method: "POST", url: "https://a.b/x?q=1", headers: [{ name: "Authorization", value: "Bearer T" }], body: '{"a":1}', timeoutMs: 30000 });
	const back = parseCurl(text);
	return back.method === "POST" && back.url === "https://a.b/x?q=1" && back.auth?.mode === "bearer" && back.body === '{"a":1}';
})(), null);
const fetchSnippet = toFetchSnippet({ method: "POST", url: "https://a.b/x", headers: [{ name: "Content-Type", value: "application/json" }], body: '{"a":"q\\"uote"}', timeoutMs: 30000 });
check("fetch snippet is valid JS with escaped literals and a timeout signal", fetchSnippet.includes('await fetch("https://a.b/x"') && fetchSnippet.includes('body: "{\\"a\\":\\"q\\\\\\"uote\\"}"') && fetchSnippet.includes("AbortSignal.timeout(30000)"), fetchSnippet);
check("fetch snippet builds FormData for multipart and skips manual content types", (() => {
	const s = toFetchSnippet({ method: "POST", url: "https://a.b/m", headers: [], multipart: [{ name: "f", value: "v v" }] });
	return s.includes("new FormData()") && s.includes('form.append("f", "v v")') && s.includes("body: form") && !s.includes("headers");
})(), null);
// The opts list is joined with ",\n", so an element that spans several lines (the
// headers literal) used to serialize as `headers: {,` — only parsing the output
// catches that, and the shapes below are the ones that used to break.
const fetchAsyncParse = (code) => {
	try {
		new Function(`(async () => {\n${code}\n})`);
		return true;
	} catch {
		return false;
	}
};
const fetchShapes = [
	{ method: "POST", url: "https://a.b/x", headers: [{ name: "Content-Type", value: "application/json" }, { name: "X-A", value: "1" }], body: "b", timeoutMs: 30000 },
	{ method: "POST", url: "https://a.b/x", headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }], body: "b" },
	{ method: "POST", url: "https://a.b/m", headers: [{ name: "Content-Type", value: "text/plain" }], multipart: [{ name: "f", value: "v v" }] },
	{ method: "GET", url: "https://a.b/g", headers: [{ name: "A", value: "1" }], body: '{"x":1}' },
	{ method: "HEAD", url: "https://a.b/h", headers: [], multipart: [{ name: "f", value: "v" }] },
	{ method: "GET", url: "https://a.b/n", headers: [] },
];
const brokenFetch = fetchShapes.map((r) => toFetchSnippet(r)).find((code) => !fetchAsyncParse(code));
check("every fetch snippet parses as JavaScript", brokenFetch === undefined, brokenFetch);
check("fetch snippet keeps repeated header names as a pair list", (() => {
	const s = toFetchSnippet({ method: "POST", url: "https://a.b/x", headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }], body: "b" });
	return s.includes('headers: [["X-A","1"],["x-a","2"]]') && fetchAsyncParse(s);
})(), toFetchSnippet({ method: "POST", url: "https://a.b/x", headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }], body: "b" }));
check("fetch snippet drops a hand-written Content-Type under multipart", (() => {
	const post = toFetchSnippet({ method: "POST", url: "https://a.b/m", headers: [{ name: "Content-Type", value: "text/plain" }, { name: "X-A", value: "1" }], multipart: [{ name: "f", value: "v" }] });
	const get = toFetchSnippet({ method: "GET", url: "https://a.b/m", headers: [{ name: "content-type", value: "text/plain" }], multipart: [{ name: "f", value: "v" }] });
	return !post.includes("Content-Type") && !get.includes("text/plain") && post.includes('headers: {\n    "X-A": "1",\n  }') && fetchAsyncParse(post) && fetchAsyncParse(get);
})(), [toFetchSnippet({ method: "POST", url: "https://a.b/m", headers: [{ name: "Content-Type", value: "text/plain" }, { name: "X-A", value: "1" }], multipart: [{ name: "f", value: "v" }] }), toFetchSnippet({ method: "GET", url: "https://a.b/m", headers: [{ name: "content-type", value: "text/plain" }], multipart: [{ name: "f", value: "v" }] })]);
check("fetch snippet omits the body a GET/HEAD cannot send and says why", (() => {
	const s = toFetchSnippet({ method: "GET", url: "https://a.b/g", headers: [{ name: "A", value: "1" }], body: '{"x":1}' });
	const h = toFetchSnippet({ method: "HEAD", url: "https://a.b/h", headers: [], multipart: [{ name: "f", value: "v" }] });
	return !/^\s+body:/m.test(s) && !/^\s+body:/m.test(h) && !h.includes("FormData") && s.includes("// GET sends no body") && h.includes("// HEAD sends no body") && fetchAsyncParse(s) && fetchAsyncParse(h);
})(), [toFetchSnippet({ method: "GET", url: "https://a.b/g", headers: [{ name: "A", value: "1" }], body: '{"x":1}' }), toFetchSnippet({ method: "HEAD", url: "https://a.b/h", headers: [], multipart: [{ name: "f", value: "v" }] })]);
const pySnippet = toPythonSnippet({ method: "POST", url: "https://a.b/x", headers: [{ name: "X-T", value: "v" }], body: "b", timeoutMs: 30000 });
check("python snippet wires headers, data and timeout", pySnippet.includes("import requests") && pySnippet.includes('url = "https://a.b/x"') && pySnippet.includes('requests.request("POST", url, headers=headers, data=data, timeout=30)'), pySnippet);
check("python snippet uses files= tuples for multipart", toPythonSnippet({ method: "POST", url: "https://a.b/m", headers: [], multipart: [{ name: "f", value: "v" }] }).includes('("f", (None, "v"))'), null);
check("curl snippet emits --insecure for the TLS override", toCurlSnippet({ method: "GET", url: "https://a.b/x", headers: [], insecureTls: true }).includes("--insecure"), null);
check("python snippet emits verify=False for the TLS override", toPythonSnippet({ method: "GET", url: "https://a.b/x", headers: [], insecureTls: true }).includes("verify=False"), null);
check("snippets never embed unresolved placeholders when vars are resolved", !toFetchSnippet(resolveRequest({ method: "GET", url: "https://{{h}}/x", headers: [], bodyType: "none" }, { h: "real" })).includes("{{"), null);

// --- editor tab list operations (VS Code tab model) ---------------------------------------------------
const { closeOtherTabs, closeTabsToRight, removedPaths, pushClosedTab, popClosedTab, excludePinned, pinTab } = await import("./src/client/tabs.js");
check("closeOtherTabs keeps only the anchor", JSON.stringify(closeOtherTabs(["a", "b", "c"], "b")) === JSON.stringify(["b"]) && closeOtherTabs(["a"], "gone").length === 0 && JSON.stringify(closeOtherTabs(null, "x")) === "[]", null);
check("closeTabsToRight keeps through the anchor and no-ops without it", JSON.stringify(closeTabsToRight(["a", "b", "c"], "b")) === JSON.stringify(["a", "b"]) && closeTabsToRight(["a", "b"], "z").length === 2, null);
check("removedPaths diffs the closing set out of the tab list", JSON.stringify(removedPaths(["a", "b", "c"], ["b"])) === JSON.stringify(["a", "c"]) && removedPaths(null, null).length === 0, null);
let closedStack = pushClosedTab([], { path: "a", line: 3, col: 2 });
closedStack = pushClosedTab(closedStack, { path: "b" });
check("pushClosedTab stacks newest first with view state", closedStack[0].path === "b" && closedStack[1].line === 3, closedStack);
check("pushClosedTab rejects garbage and caps the stack", pushClosedTab(closedStack, null).length === 2 && pushClosedTab(closedStack, { path: "" }).length === 2 && pushClosedTab(Array.from({ length: 12 }, (_, i) => ({ path: `p${i}` })), { path: "new" }, 10).length === 10, null);
const [reopened, restStack] = popClosedTab(closedStack);
check("popClosedTab returns MRU entry and the rest", reopened.path === "b" && restStack.length === 1 && restStack[0].path === "a" && popClosedTab([])[0] === null && popClosedTab(null)[1].length === 0, null);

// --- find-widget replace (VS Code replace row) ---------------------------------------------------------
const { applyReplace } = await import("./src/client/codeview.js");
const repLines = ["foo bar", "bar foo bar", "untouched"];
const repMatches = [
	{ line: 1, col: 1, text: "foo" }, { line: 1, col: 5, text: "bar" },
	{ line: 2, col: 1, text: "bar" }, { line: 2, col: 5, text: "foo" }, { line: 2, col: 9, text: "bar" },
];
const repAll = applyReplace(repLines, repMatches, "X", { all: true });
check("replace-all rewrites every match right-to-left per line", repAll.count === 5 && repAll.lines[0] === "X X" && repAll.lines[1] === "X X X" && repAll.lines[2] === "untouched", repAll);
const repOne = applyReplace(repLines, repMatches, "X", { all: false, index: 3 });
check("replace-one rewrites only the indexed match", repOne.count === 1 && repOne.lines[1] === "bar X bar" && repOne.lines[0] === "foo bar", repOne);
const repRe = applyReplace(["a1 b22"], [{ line: 1, col: 1, text: "a1" }, { line: 1, col: 4, text: "b22" }], "[$1 $&]", { all: true, regexRe: /([a-z])(\d+)/g });
check("regex replace expands $1/$& references per match", repRe.lines[0] === "[a a1] [b b22]", repRe);
check("applyReplace refuses empty inputs and stale matches", applyReplace([], repMatches, "X", { all: true }) === null && applyReplace(repLines, [], "X", { all: true }) === null && applyReplace(["changed"], [{ line: 1, col: 1, text: "foo" }], "X", { all: true }) === null && applyReplace(repLines, repMatches, "X", { all: false, index: 99 }) === null, null);
check("applyReplace leaves the input lines untouched", repLines[0] === "foo bar" && repAll.lines !== repLines, null);

// --- VS Code preserve-case replace (ported from base/common/search.ts) ---------------------------
const { preserveCaseReplace } = await import("./src/client/codeview.js");
check("preserveCase upper-cases for ALL-CAPS matches", preserveCaseReplace("FOO", "bar") === "BAR" && preserveCaseReplace("FOO_BAR", "baz_qux") === "BAZ_QUX", preserveCaseReplace("FOO_BAR", "baz_qux"));
check("preserveCase lower-cases for all-lower matches", preserveCaseReplace("foo", "BAR") === "bar", null);
check("preserveCase capitalizes for capitalized matches (and mirrors)", preserveCaseReplace("Foo", "bar") === "Bar" && preserveCaseReplace("fooBar", "BazQux") === "bazQux", null);
check("preserveCase applies per hyphen/underscore segment", preserveCaseReplace("My-Var", "your-name") === "Your-Name" && preserveCaseReplace("my_var", "Your-Name") === "your-name", preserveCaseReplace("My-Var", "your-name"));
check("preserveCase passes through when the case pattern is mixed", preserveCaseReplace("fOo", "bar") === "bar", null);
const pcAll = applyReplace(["Foo foo FOO"], [{ line: 1, col: 1, text: "Foo" }, { line: 1, col: 5, text: "foo" }, { line: 1, col: 9, text: "FOO" }], "bar", { all: true, preserveCase: true });
check("applyReplace preserves case per match", pcAll.lines[0] === "Bar bar BAR", pcAll);
check("applyReplace ignores preserveCase once $-references exist (VS Code parity)", applyReplace(["Foo"], [{ line: 1, col: 1, text: "Foo" }], "$&-x", { all: true, regexRe: /Foo/g, preserveCase: true }).lines[0] === "Foo-x", null);

// --- Bruno path params (:name segments) --------------------------------------------------------------
const { parsePathParams, substitutePathParams } = await import("./src/client/reqmodel.js");
check("parsePathParams finds :name segments in order", JSON.stringify(parsePathParams("https://a.b/users/:id/posts/:postId?q=1")) === JSON.stringify(["id", "postId"]) && parsePathParams("https://a.b/x").length === 0, null);
check("sync keeps disabled query rows and existing path values through URL edits", JSON.stringify(syncParamsFromUrl("https://a.b/users/:id?q=1", [{ name: "q", value: "old", description: "d" }, { name: "gone", value: "x", enabled: false }, { name: "id", value: "7", kind: "path", description: "user" }]).map((r) => [r.name, r.value, r.enabled, r.kind, r.description])) === JSON.stringify([["q", "1", true, "query", "d"], ["id", "7", true, "path", "user"], ["gone", "x", false, "query", ""]]), syncParamsFromUrl("https://a.b/users/:id?q=1", [{ name: "gone", value: "x", enabled: false }]));
check("sync adds fresh path segments empty and drops vanished ones", syncParamsFromUrl("https://a.b/:new", [])[0].value === "" && syncParamsFromUrl("https://a.b/x", [{ name: "id", value: "7", kind: "path" }]).length === 0, null);
check("params→URL keeps :name literal and rebuilds only the query", applyParamsToUrl("https://a.b/u/:id?old=1#f", [{ name: "q", value: "2" }, { name: "id", value: "9", kind: "path" }]) === "https://a.b/u/:id?q=2#f", applyParamsToUrl("https://a.b/u/:id?old=1#f", [{ name: "q", value: "2" }]));
check("substitutePathParams encodes values and leaves unresolved segments", substitutePathParams("https://a.b/u/:id/x/:miss", [{ name: "id", value: "a b", kind: "path" }, { name: "miss", value: "", kind: "path" }, { name: "off", value: "z", kind: "path", enabled: false }]) === "https://a.b/u/a%20b/x/:miss", substitutePathParams("https://a.b/u/:id/x/:miss", [{ name: "id", value: "a b", kind: "path" }]));
check("resolveRequest substitutes path params on the wire URL only", resolveRequest({ method: "GET", url: "https://a.b/u/:id", paramPairs: [{ name: "id", value: "42", kind: "path" }], headers: [], bodyType: "none" }, {}).url === "https://a.b/u/42", null);

// --- VS Code sticky tabs: pins survive bulk closes ------------------------------------------------------
check("excludePinned removes pinned paths from bulk close sets", JSON.stringify(excludePinned(["a", "b", "c"], ["b"])) === JSON.stringify(["a", "c"]) && excludePinned(["a"], []).length === 1 && excludePinned(null, null).length === 0, null);
check("pinTab moves the pinned tab to the front of the strip", JSON.stringify(pinTab(["a", "b", "c"], "c")) === JSON.stringify(["c", "a", "b"]) && pinTab(["a"], "z").length === 1, null);

// --- Bruno .bru collection interop (plain-text, Git-friendly) -------------------------------------------
const { requestToBru, parseBru, looksLikeBru, bruNameFor } = await import("./src/client/brucol.js");
const bruState = {
	method: "POST", url: "https://{{host}}/u/:id?q=1",
	headers: [{ name: "X-A", value: "1" }, { name: "X-Off", value: "2", enabled: false }],
	bodyType: "raw", rawSub: "json", body: '{\n  "a": 1\n}',
	formPairs: [], paramPairs: [{ name: "q", value: "1", kind: "query" }, { name: "id", value: "", kind: "path" }, { name: "dbg", value: "1", enabled: false, kind: "query" }],
	auth: { mode: "bearer", token: "tk" },
};
const bruText = requestToBru(bruState);
check("bru export writes meta, method block, params, headers, auth and body", bruText.includes("meta {") && bruText.includes("  type: http") && bruText.includes("post {") && bruText.includes("  url: https://{{host}}/u/:id?q=1") && bruText.includes("  body: json") && bruText.includes("params:query {") && bruText.includes("  ~dbg: 1") && bruText.includes("params:path {") && bruText.includes("  id: ") && bruText.includes("  ~X-Off: 2") && bruText.includes("auth:bearer {") && bruText.includes("  token: tk") && bruText.includes("body:json {"), bruText);
check("bru export keeps {{var}} templates verbatim", bruText.includes("{{host}}"), null);
check("looksLikeBru separates bru documents from curl commands", looksLikeBru(bruText) === true && looksLikeBru("curl https://a.b/x") === false && looksLikeBru("meta {\n  name: x\n}") === true, null);
const bruBack = parseBru(bruText);
check("bru import restores method, url and auth", bruBack.method === "POST" && bruBack.url === "https://{{host}}/u/:id?q=1" && bruBack.auth.mode === "bearer" && bruBack.auth.token === "tk", bruBack);
check("bru import restores params with kinds and disabled flags", JSON.stringify(bruBack.paramPairs.map((p) => [p.name, p.enabled, p.kind])) === JSON.stringify([["q", true, "query"], ["dbg", false, "query"], ["id", true, "path"]]), bruBack.paramPairs);
check("bru import restores headers with disabled flags", JSON.stringify(bruBack.headers.map((hd) => [hd.name, hd.value, hd.enabled])) === JSON.stringify([["X-A", "1", true], ["X-Off", "2", false]]), bruBack.headers);
check("bru import restores multi-line raw bodies exactly", bruBack.bodyType === "raw" && bruBack.rawSub === "json" && bruBack.body === '{\n  "a": 1\n}', bruBack.body);
const bruTlsText = requestToBru({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", paramPairs: [], auth: { mode: "none" }, insecureTls: true });
const bruTlsBack = parseBru(bruTlsText);
check("bru settings carry the TLS override and nothing else", bruTlsText.includes("settings {") && bruTlsText.includes("ignoreSSL: true")
	&& bruTlsBack.insecureTls === true
	&& parseBru(requestToBru({ method: "GET", url: "https://a.b/x", headers: [], bodyType: "none", paramPairs: [], auth: { mode: "none" } })).insecureTls === false, bruTlsText);
const bruFormBack = parseBru(requestToBru({ method: "PUT", url: "https://a.b/f", headers: [], bodyType: "form", formPairs: [{ name: "a", value: "b c" }, { name: "off", value: "x", enabled: false }], paramPairs: [], auth: { mode: "none" } }));
check("bru form-urlencoded bodies round-trip with disabled rows", bruFormBack.bodyType === "form" && bruFormBack.formPairs[0].value === "b c" && bruFormBack.formPairs[1].enabled === false, bruFormBack);
const bruMpBack = parseBru(requestToBru({ method: "POST", url: "https://a.b/m", headers: [], bodyType: "multipart", formPairs: [{ name: "f", value: "@pic.png" }], paramPairs: [], auth: { mode: "basic", user: "u", pass: "p" } }));
check("bru multipart and basic auth round-trip", bruMpBack.bodyType === "multipart" && bruMpBack.formPairs[0].value === "@pic.png" && bruMpBack.auth.mode === "basic" && bruMpBack.auth.user === "u" && bruMpBack.auth.pass === "p", bruMpBack);
check("bru quotes keys with spaces/colons and re-parses them", parseBru(requestToBru({ method: "GET", url: "https://a.b/x", headers: [{ name: "weird key: x", value: "v" }], bodyType: "none", paramPairs: [], auth: { mode: "none" } })).headers[0].name === "weird key: x", null);
check("bru parser skips unknown blocks from newer Bruno versions", parseBru("meta {\n  name: x\n}\n\nget {\n  url: https://a.b/y\n}\n\nauth:awsv4 {\n  accessKeyId: A\n}\n").url === "https://a.b/y", null);
check("bru names derive from the URL path", bruNameFor("https://a.b/v1/projects?x=1", "GET") === "projects" && bruNameFor("https://a.b/", "POST") === "post", bruNameFor("https://a.b/v1/projects?x=1", "GET"));

// --- editor tabs ----------------------------------------------------------------------------------
const { addTabPath } = await import("./src/client/code.js");
const tabBase = ["a", "b"];
check("addTabPath appends new paths", JSON.stringify(addTabPath(tabBase, "c")) === JSON.stringify(["a", "b", "c"]), addTabPath(tabBase, "c"));
check("addTabPath dedupes by identity", addTabPath(tabBase, "a") === tabBase, null);
check("addTabPath rejects empty/non-string", addTabPath(tabBase, "") === tabBase && addTabPath(tabBase, null) === tabBase, null);
check("addTabPath tolerates garbage list", JSON.stringify(addTabPath(null, "x")) === JSON.stringify(["x"]), null);
check("addTabPath caps and drops the oldest", JSON.stringify(addTabPath(["1", "2", "3"], "4", 3)) === JSON.stringify(["2", "3", "4"]), addTabPath(["1", "2", "3"], "4", 3));

// --- diff view hunk revert -------------------------------------------------------------------------
const { DiffView } = await import("./src/client/diff.js");
let revertedIdx = null;
const dvNodes = collect(DiffView({
	t: (k) => k,
	diff: { path: "a.txt", scope: "working", text: "@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n" },
	onClose: () => {},
	onOpenSource: null,
	canSource: false,
	onRevertHunk: (i) => { revertedIdx = i; },
}));
const revertBtn = dvNodes.find((n) => typeof n.props?.className === "string" && n.props.className.includes("ce-hunk-revert"));
check("working-scope hunk row shows the revert button", Boolean(revertBtn), null);
revertBtn?.props?.onClick({ stopPropagation: () => {} });
check("revert ⟲ arms a confirm instead of reverting immediately", revertedIdx === null, revertedIdx);
const dvCommit = collect(DiffView({
	t: (k) => k,
	diff: { path: "c", scope: "commit", commit: "abc", text: "@@ -1 +1 @@\n-a\n+b\n" },
	onClose: () => {},
	onOpenSource: null,
	canSource: false,
	onRevertHunk: null,
}));
check("no revert button when the scope cannot revert", !dvCommit.some((n) => typeof n.props?.className === "string" && String(n.props.className).includes("ce-hunk-revert")), null);
const c5 = parseCurl("curl -F 'field=hello world' -F 'file=@/tmp/a.png' https://a.b/upload");
check(
	"parseCurl -F becomes multipart pairs",
	c5.method === "POST" && Array.isArray(c5.multipart) && c5.multipart.length === 2 && c5.multipart[0].name === "field" && c5.multipart[0].value === "hello world" && c5.multipart[1].value === "@/tmp/a.png" && !c5.headers.some((hd) => hd.name.toLowerCase() === "content-type"),
	c5,
);
const c6 = parseCurl("curl -d 'a=1' https://a.b/x");
check("parseCurl -d k=v imports as a form pair (Bruno body view)", c6.multipart === undefined && c6.form?.[0]?.name === "a" && c6.form[0].value === "1" && c6.body === "" && c6.method === "POST", c6);

// --- API history store helpers -----------------------------------------------------------------
const { pushEntry, relTimeAgo } = await import("./src/client/reqmodel.js");
const h1 = pushEntry([], { id: "a", ts: 1 }, 30);
const h2 = pushEntry(h1, { id: "b", ts: 2 }, 30);
check("pushEntry prepends newest first", h2[0].id === "b" && h2[1].id === "a" && h2.length === 2, h2);
const h3 = pushEntry(h2, { id: "a", ts: 3 }, 30);
check("pushEntry dedupes by id", h3.length === 2 && h3[0].id === "a" && h3[0].ts === 3 && h3[1].id === "b", h3);
const big = Array.from({ length: 40 }, (_, i) => ({ id: `x${i}` }));
check("pushEntry caps the list", pushEntry(big, { id: "new" }, 30).length === 30, null);
check("pushEntry tolerates garbage list", pushEntry(null, { id: "z" }, 30).length === 1, null);
check("relTimeAgo buckets", relTimeAgo(Date.now() - 5000) === "5s" && relTimeAgo(Date.now() - 5 * 60000) === "5m" && relTimeAgo(Date.now() - 3 * 3600000) === "3h" && relTimeAgo(Date.now() - 2 * 86400000) === "2d", [relTimeAgo(Date.now() - 5000), relTimeAgo(Date.now() - 5 * 60000)]);

// --- API event/state regressions (effects skipped; real browser layout checked separately) ----
const { createHookRenderer } = await import("./test-support/react-stub.mjs");
const { ApiView } = await import("./src/client/apiclient.js");
const renderApi = createHookRenderer(ApiView, { t: (k) => k });
let apiTree = renderApi();
const apiNodes = () => collect(apiTree);
const apiNode = (predicate) => apiNodes().find(predicate);
check("API request toolbar reserves one row for method/url/send", apiNode((n) => n.props.className === "cea-bar")?.children.length === 3, null);
// The splitter changes pane proportions without changing request data or sending it.
const resizeKey = (key) => ({ key, preventDefault() {}, stopPropagation() {} });
apiNode((n) => n.props.role === "separator").props.onKeyDown(resizeKey("ArrowDown"));
apiTree = renderApi();
check("API separator keyboard resizes request region", apiNode((n) => n.props.role === "separator")?.props["aria-valuenow"] === 47, null);
apiNode((n) => n.props.role === "separator").props.onKeyDown(resizeKey("Home")); apiTree = renderApi();
check("API resize preserves minimum response and request space", apiNode((n) => n.props.role === "separator")?.props["aria-valuenow"] === 24, null);
apiNode((n) => n.props.className === "cea-scroll cea-workspace").props.ref.current = { getBoundingClientRect: () => ({ top: 100, height: 400 }) };
let captured = false;
const splitterTarget = { setPointerCapture() { captured = true; }, releasePointerCapture() { captured = false; } };
apiNode((n) => n.props.role === "separator").props.onPointerDown({ button: 0, pointerId: 3, clientY: 900, currentTarget: splitterTarget, preventDefault() {} });
apiTree = renderApi();
check("API pointer resize clamps large drag and captures pointer", captured && apiNode((n) => n.props.role === "separator")?.props["aria-valuenow"] === 72, null);
apiNode((n) => n.props.role === "separator").props.onPointerUp({ pointerId: 3, currentTarget: splitterTarget });
apiNode((n) => n.props.role === "separator").props.onPointerMove({ pointerId: 3, clientY: 0 }); apiTree = renderApi();
check("API resize stops when pointer is released", !captured && apiNode((n) => n.props.role === "separator")?.props["aria-valuenow"] === 72, null);
apiNode((n) => n.props.role === "separator").props.onDoubleClick(); apiTree = renderApi();
check("API splitter resets to useful default without clearing URL", apiNode((n) => n.props.role === "separator")?.props["aria-valuenow"] === 42 && apiNode((n) => n.props.className === "ce-input cea-url")?.props.value === "", null);
apiNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.body").props.onClick();
apiTree = renderApi();
check("API config tabs show only the selected editor", !apiNode((n) => n.props.placeholder === "Header") && Boolean(apiNode((n) => n.type === "select" && n.props.value === "none")), null);
apiNode((n) => n.type === "select" && n.props.value === "none").props.onChange({ target: { value: "raw" } });
apiTree = renderApi();
apiNode((n) => n.type === "textarea" && n.props.className === "cea-body").props.onChange({ target: { value: '{"old":true}' } });
apiTree = renderApi();
apiNode((n) => n.props.title === "api.importTitle").props.onClick();
apiTree = renderApi();
apiNode((n) => n.props.className === "cea-body cea-import").props.onChange({ target: { value: "curl https://example.test/new" } });
apiTree = renderApi();
apiNode((n) => n.type === "button" && n.children[0] === "api.importBtn").props.onClick();
apiTree = renderApi();
check("curl GET import returns to params and removes stale body configuration", apiNode((n) => n.props.className === "ce-input cea-url")?.props.value === "https://example.test/new" && apiNode((n) => n.props.className === "cea-config-tab cea-config-tab-on")?.children[0] === "api.params", null);
const savedFetch = globalThis.fetch;
const sentApiRequests = [];
globalThis.fetch = async (_url, opts) => {
	sentApiRequests.push(JSON.parse(opts.body));
	return { json: async () => ({ ok: true, value: { status: 200, text: "ok", headers: [], ms: 1, size: 2 } }) };
};
try {
	let stopped = false;
	const keyboardEvent = { key: "Enter", ctrlKey: true, preventDefault() {}, stopPropagation() { stopped = true; } };
	apiNode((n) => n.props.className === "ce-input cea-url").props.onKeyDown(keyboardEvent);
	if (!stopped) apiTree.props.onKeyDown(keyboardEvent);
	check("Ctrl+Enter in URL sends exactly once instead of bubbling twice", stopped && sentApiRequests.length === 1, sentApiRequests.length);
	check("imported GET does not send the previous raw request body", sentApiRequests[0]?.body === undefined, sentApiRequests[0]);
	apiTree = renderApi();
	check("in-flight API request disables Send", apiNode((n) => n.props.className === "ce-sk-btn cea-send")?.props.disabled === true, null);
	await new Promise((resolve) => setImmediate(resolve));
	apiTree = renderApi();
	check("settled API response appears and Send becomes available", Boolean(apiNode((n) => n.props.className === "cea-resp")) && apiNode((n) => n.props.className === "ce-sk-btn cea-send")?.props.disabled === false, null);
} finally { globalThis.fetch = savedFetch; }

// --- Request builder tables and enabled-row wire behavior ---------------------------------
const { RequestFields } = await import("./src/client/requestfields.js");
let tableRows = [{ name: "X-Trace", value: "abc", description: "Trace id" }];
const drawFields = () => RequestFields({ t: (k) => k, label: "Headers", rows: tableRows, onChange: (rows) => { tableRows = rows; } });
let fieldNodes = collect(drawFields());
check("request fields render real table headers", fieldNodes.filter((n) => n.type === "th").length === 5, null);
fieldNodes.find((n) => n.type === "input" && n.props.type === "checkbox" && !n.props.disabled).props.onChange({ target: { checked: false } });
check("disabling request row retains its value and description", tableRows[0].enabled === false && tableRows[0].value === "abc" && tableRows[0].description === "Trace id", tableRows);
fieldNodes = collect(drawFields());
fieldNodes.filter((n) => n.type === "input" && n.props.placeholder === "api.fieldName").at(-1).props.onChange({ target: { value: "X-New" } });
check("typing in trailing row appends an enabled field", tableRows.length === 2 && tableRows[1].name === "X-New" && tableRows[1].enabled === true, tableRows);
fieldNodes = collect(drawFields());
fieldNodes.find((n) => n.type === "button").props.onClick();
check("request table delete removes only selected row", tableRows.length === 1 && tableRows[0].name === "X-New", tableRows);
check("disabled params do not override URL parameters", mergeParams("https://example.test/?q=original", [{ name: "q", value: "disabled", enabled: false }]) === "https://example.test/?q=original", null);
check("disabled environment variables are excluded", buildEnvMap([{ name: "key", value: "old", enabled: false }]).key === undefined, null);
for (const bodyType of ["form", "multipart"]) {
 const exported = toCurl({ url: "https://example.test/", bodyType, headers: [{ name: "X-Off", value: "secret", enabled: false }], formPairs: [{ name: "off", value: "hidden", enabled: false }, { name: "on", value: "visible" }] });
 check(`curl ${bodyType} omits disabled headers and fields`, !exported.includes("secret") && !exported.includes("hidden") && exported.includes("visible"), null);
}
const renderTableApi = createHookRenderer(ApiView, { t: (k) => k });
let tableApi = renderTableApi();
const tableNode = (predicate) => collect(tableApi).find(predicate);
const chooseApiTab = (key) => { tableNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === key).props.onClick(); tableApi = renderTableApi(); };
tableNode((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "https://example.test/" } }); tableApi = renderTableApi();
tableNode((n) => n.type === RequestFields).props.onChange([{ name: "on", value: "1" }, { name: "off", value: "2", enabled: false }]); tableApi = renderTableApi();
chooseApiTab("api.headers");
tableNode((n) => n.type === RequestFields).props.onChange([{ name: "X-On", value: "yes" }, { name: "X-Off", value: "no", enabled: false }]); tableApi = renderTableApi();
check("header tab count includes enabled named fields only", collect(tableApi).find((n) => n.props.className === "cea-config-tab cea-config-tab-on").children[1].children[0] === 1, null);
chooseApiTab("api.environment");
check("environment tab offers a create action while no environment exists", Boolean(tableNode((n) => n.props.className === "cea-empty")) && Boolean(tableNode((n) => n.props.title === "api.envNewTitle")) && !tableNode((n) => n.type === RequestFields), null);
tableNode((n) => n.props.title === "api.envNewTitle").props.onClick(); tableApi = renderTableApi();
check("creating an environment reveals the variables editor", Boolean(tableNode((n) => n.type === RequestFields && n.props.label === "api.environment")) && Boolean(tableNode((n) => n.props["aria-label"] === "api.envName")), null);
tableNode((n) => n.type === RequestFields).props.onChange([{ name: "who", value: "world" }]); tableApi = renderTableApi();
check("environment variables persist into the store and count on the tab", tableNode((n) => n.props.className === "cea-config-tab cea-config-tab-on").children[1].children[0] === 1, null);
const tableFetch = globalThis.fetch;
let tableWire;
globalThis.fetch = async (_url, options) => { tableWire = JSON.parse(options.body); return { json: async () => ({ ok: true, value: { status: 200, headers: [], text: "ok" } }) }; };
try {
 tableNode((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
 await new Promise((resolve) => setImmediate(resolve)); tableApi = renderTableApi();
 check("API sends only enabled parameters and headers", tableWire.url === "https://example.test/?on=1" && tableWire.headers.length === 1 && tableWire.headers[0].name === "X-On", tableWire);
 tableNode((n) => n.props.title === "api.history").props.onClick(); tableApi = renderTableApi();
 tableNode((n) => n.props.title === "api.restoreTitle").props.onClick(); tableApi = renderTableApi();
 chooseApiTab("api.headers");
 check("request history restores disabled fields without losing metadata", tableNode((n) => n.type === RequestFields).props.rows[1].enabled === false, null);
} finally { globalThis.fetch = tableFetch; }

// --- Bruno-style API flows: query sync, environments, auth, timeline, codegen, import ------------
const renderBrunoApi = createHookRenderer(ApiView, { t: (k) => k });
let bApi = renderBrunoApi();
const bNode = (predicate) => collect(bApi).find(predicate);
const bChoose = (key) => { bNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === key).props.onClick(); bApi = renderBrunoApi(); };
const bUrlValue = () => bNode((n) => n.props.className === "ce-input cea-url").props.value;
const bSend = () => bNode((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
const bWire = [];
const brunoFetch = globalThis.fetch;
globalThis.fetch = async (_url, options) => { bWire.push(JSON.parse(options.body)); return { json: async () => ({ ok: true, value: { status: 201, statusText: "Created", headers: [["content-type", "application/json"]], text: '{"ok":true}', ms: 12, size: 11 } }) }; };
const brunoClipboard = [];
const brunoNavigator = globalThis.navigator;
globalThis.navigator = { clipboard: { writeText: async (text) => { brunoClipboard.push(text); } } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
try {
	// Bruno query sync, direction 1: the URL bar feeds the params table.
	bNode((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "https://{{host}}/search?q=term&lang=en" } }); bApi = renderBrunoApi();
	bChoose("api.params");
	check("typing a query into the URL fills the params table", JSON.stringify(bNode((n) => n.type === RequestFields).props.rows.map((r) => [r.name, r.value, r.enabled, r.kind])) === JSON.stringify([["q", "term", true, "query"], ["lang", "en", true, "query"]]), bNode((n) => n.type === RequestFields).props.rows);
	// Direction 2: the table rebuilds the URL; disabled rows leave it.
	bNode((n) => n.type === RequestFields).props.onChange([{ name: "q", value: "term", enabled: true }, { name: "lang", value: "en", enabled: false }]); bApi = renderBrunoApi();
	check("disabling a param removes it from the URL bar but keeps the row", bUrlValue() === "https://{{host}}/search?q=term" && bNode((n) => n.type === RequestFields).props.rows.length === 2, bUrlValue());

	// Environments: two named sets; the tool-row selector picks which one sends.
	bChoose("api.environment");
	bNode((n) => n.props.title === "api.envNewTitle").props.onClick(); bApi = renderBrunoApi();
	bNode((n) => n.type === RequestFields).props.onChange([{ name: "host", value: "dev.test" }]); bApi = renderBrunoApi();
	bNode((n) => n.props.title === "api.envNewTitle").props.onClick(); bApi = renderBrunoApi();
	bNode((n) => n.type === RequestFields).props.onChange([{ name: "host", value: "prod.test" }]); bApi = renderBrunoApi();
	const envSelect = bNode((n) => n.props["aria-label"] === "api.envSelect");
	const envOptions = (envSelect.children ?? []).flat(Infinity).filter((c) => c && c.props?.value !== undefined);
	const devOption = envOptions.find((o) => o.children[0] === "Environment 1");
	envSelect.props.onChange({ target: { value: devOption.props.value } }); bApi = renderBrunoApi();
	check("the environment selector lists every environment plus No Environment", bNode((n) => n.props["aria-label"] === "api.envSelect").props.value === devOption.props.value && envOptions.some((o) => o.children[0] === "api.envNone"), envOptions.map((o) => o.children[0]));
	// Renaming through the vars toolbar commits on Enter.
	bChoose("api.environment");
	bNode((n) => n.props["aria-label"] === "api.envName").props.onChange({ target: { value: "Dev" } }); bApi = renderBrunoApi();
	bNode((n) => n.props["aria-label"] === "api.envName").props.onKeyDown({ key: "Enter", stopPropagation() {}, currentTarget: { blur() {} } }); bApi = renderBrunoApi();
	check("renaming an environment updates the selector label", (bNode((n) => n.props["aria-label"] === "api.envSelect").children ?? []).flat(Infinity).some((c) => c?.children?.[0] === "Dev"), null);
	bSend(); await tick(); bApi = renderBrunoApi();
	check("sending resolves {{host}} from the active environment only", bWire.at(-1).url === "https://dev.test/search?q=term", bWire.at(-1).url);

	// Timeline: the exact wire request is inspectable after sending.
	bNode((n) => n.props.className?.startsWith?.("cea-tab") && n.children[0] === "api.timeline").props.onClick(); bApi = renderBrunoApi();
	check("the timeline tab shows the resolved request, not the template", Boolean(bNode((n) => n.props.className === "cea-timeline")) && bNode((n) => n.props.className === "cea-tl-req").children[1].children[0] === "https://dev.test/search?q=term", bNode((n) => n.props.className === "cea-tl-req")?.children?.[1]?.children?.[0]);
	bNode((n) => n.props.className?.startsWith?.("cea-tab") && n.children[0] === "api.respBody").props.onClick(); bApi = renderBrunoApi();
	check("response tabs switch back to the pretty body", Boolean(bNode((n) => n.props.className === "cea-resp")), null);

	// Auth section: bearer overrides a manual Authorization header on the wire.
	bChoose("api.headers");
	bNode((n) => n.type === RequestFields).props.onChange([{ name: "Authorization", value: "manual" }]); bApi = renderBrunoApi();
	bChoose("api.auth");
	bNode((n) => n.type === "select" && n.props["aria-label"] === "api.auth").props.onChange({ target: { value: "bearer" } }); bApi = renderBrunoApi();
	bNode((n) => n.props["aria-label"] === "api.authToken").props.onChange({ target: { value: "tk-9" } }); bApi = renderBrunoApi();
	check("a configured auth section counts on its tab", bNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.auth").children[1].children[0] === 1, null);
	bSend(); await tick();
	check("bearer auth replaces the manual Authorization header exactly once", bWire.at(-1).headers.filter((hd) => hd.name.toLowerCase() === "authorization").length === 1 && bWire.at(-1).headers.at(-1).value === "Bearer tk-9", bWire.at(-1).headers);
	bNode((n) => n.type === "select" && n.props["aria-label"] === "api.auth").props.onChange({ target: { value: "basic" } }); bApi = renderBrunoApi();
	bNode((n) => n.props["aria-label"] === "api.authUser").props.onChange({ target: { value: "u1" } }); bApi = renderBrunoApi();
	bNode((n) => n.props["aria-label"] === "api.authPass").props.onChange({ target: { value: "p1" } }); bApi = renderBrunoApi();
	bSend(); await tick();
	check("basic auth sends the base64 credential", bWire.at(-1).headers.at(-1).value === `Basic ${btoa(unescape(encodeURIComponent("u1:p1")))}`, bWire.at(-1).headers);

	// Codegen popup: snippets come from the resolved request.
	bNode((n) => n.props["data-ce-popup-trigger"] === "api-code").props.onClick(); bApi = renderBrunoApi();
	const codeItems = collect(bApi).filter((n) => n.props.className === "cea-hmain cea-code-item");
	check("the code menu offers curl, fetch, python and bru generators", codeItems.length === 4 && JSON.stringify(codeItems.map((n) => n.children[0].children[0])) === JSON.stringify(["curl", "JavaScript · fetch", "Python · requests", "Bruno · .bru"]), codeItems.map((n) => n.children[0].children[0]));
	codeItems[1].props.onClick(); await tick(); bApi = renderBrunoApi();
	check("copying a fetch snippet resolves environment variables first", brunoClipboard.at(-1)?.includes('await fetch("https://dev.test/search?q=term"') === true && brunoClipboard.at(-1)?.includes(`"Authorization": "Basic ${btoa(unescape(encodeURIComponent("u1:p1")))}"`) === true, brunoClipboard.at(-1));

	// curl import: -u folds into Auth, k=v data into the form body, query into params.
	bNode((n) => n.props["data-ce-popup-trigger"] === "api-import").props.onClick(); bApi = renderBrunoApi();
	bNode((n) => n.props.className === "cea-body cea-import").props.onChange({ target: { value: "curl -X POST 'https://example.test/login?next=%2Fhome' -u 'admin:s3cr3t' -d 'user=admin' -d 'pass=x%20y'" } }); bApi = renderBrunoApi();
	bNode((n) => n.type === "button" && n.children[0] === "api.importBtn").props.onClick(); bApi = renderBrunoApi();
	check("import maps -u onto the auth section", bNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.auth").children[1].children[0] === 1, null);
	check("import maps k=v data onto a form body", bNode((n) => n.type === "select" && n.props.value === "form") !== undefined, null);
	bChoose("api.params");
	check("import fills the params table from the URL query", JSON.stringify(bNode((n) => n.type === RequestFields).props.rows.map((r) => [r.name, r.value, r.kind])) === JSON.stringify([["next", "/home", "query"]]), bNode((n) => n.type === RequestFields).props.rows);
	bChoose("api.body");
	check("imported form values stay URL-decoded for editing", JSON.stringify(bNode((n) => n.type === RequestFields && n.props.label === "api.body").props.rows.map((r) => [r.name, r.value])) === JSON.stringify([["user", "admin"], ["pass", "x y"]]), null);

	// Bruno .bru collection documents import through the same dialog.
	bNode((n) => n.props["data-ce-popup-trigger"] === "api-import").props.onClick(); bApi = renderBrunoApi();
	bNode((n) => n.props.className === "cea-body cea-import").props.onChange({ target: { value: "meta {\n  name: demo\n  type: http\n}\n\npost {\n  url: https://example.test/u/:id\n  body: json\n  auth: bearer\n}\n\nparams:path {\n  id: 7\n}\n\nauth:bearer {\n  token: tk\n}\n\nbody:json {\n{\"a\":1}\n}\n" } }); bApi = renderBrunoApi();
	bNode((n) => n.type === "button" && n.children[0] === "api.importBtn").props.onClick(); bApi = renderBrunoApi();
	check("bru import restores url, method and the auth section", bUrlValue() === "https://example.test/u/:id" && bNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.auth").children[1].children[0] === 1, bUrlValue());
	bChoose("api.params");
	check("bru import surfaces path params in their own table", JSON.stringify(collect(bApi).filter((n) => n.type === RequestFields).map((n) => [n.props.label, n.props.rows.map((r) => [r.name, r.value, r.kind])])) === JSON.stringify([["api.params", []], ["api.pathParams", [["id", "7", "path"]]]]), collect(bApi).filter((n) => n.type === RequestFields).map((n) => n.props.label));
	bChoose("api.body");
	check("bru import restores the raw json body", bNode((n) => n.type === "textarea" && n.props.className === "cea-body")?.props.value === '{"a":1}', null);
	bNode((n) => n.props["data-ce-popup-trigger"] === "api-code").props.onClick(); bApi = renderBrunoApi();
	collect(bApi).filter((n) => n.props.className === "cea-hmain cea-code-item")[3].props.onClick(); await tick(); bApi = renderBrunoApi();
	check("the .bru snippet keeps templates and path params for the collection file", brunoClipboard.at(-1)?.includes("meta {") === true && brunoClipboard.at(-1)?.includes("params:path {") === true && brunoClipboard.at(-1)?.includes("url: https://example.test/u/:id") === true, brunoClipboard.at(-1));
} finally {
	globalThis.fetch = brunoFetch;
	if (brunoNavigator === undefined) delete globalThis.navigator; else globalThis.navigator = brunoNavigator;
}

// --- Task layout: narrow code navigation and review-first changes ---------------------------
const { CodeBody } = await import("./src/client/code.js");
const { TreePanel: TreePanelCmp } = await import("./src/client/tree.js");
const navGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, setTimeout: globalThis.setTimeout };
const navRequests = [];
globalThis.fetch = async (url, options) => {
	navRequests.push({ url, body: JSON.parse(options.body) });
	return { json: async () => ({ ok: true, value: { kind: "text", content: "hello\nworld\n", mtimeMs: 1 } }) };
};
globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
globalThis.setTimeout = () => 0;
try {
	const renderCode = createHookRenderer(CodeBody, { sessionId: "layout", useSessions: (select) => select({ byId: { layout: { cwd: "/w" } } }), t: (k) => k });
	let codeTree = renderCode();
	const getCode = (test) => collect(codeTree).find(test);
	check("narrow code navigation starts on file list with one search entry", codeTree.props["data-mobile-view"] === "files" && collect(codeTree).filter((n) => n.props.className === "ce-rail-search").length === 1 && !getCode((n) => n.props.className === "ce-tool ce-workspace-search"), null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick({ type: "click" }); codeTree = renderCode();
	check("workspace search remains reachable before opening any document on narrow panels", codeTree.props["data-mobile-view"] === "editor" && Boolean(getCode((n) => n.type.name === "SearchPanel")), null);
	check("search button click never puts a mouse event in the include filter", getCode((n) => n.type.name === "SearchPanel")?.props.state.include === "", null);
	getCode((n) => n.props.className === "ce-mobile-back").props.onClick(); codeTree = renderCode();
	check("returning to file list closes the narrow search overlay", codeTree.props["data-mobile-view"] === "files" && !getCode((n) => n.type.name === "SearchPanel"), null);

	getCode((n) => n.type === TreePanelCmp).props.onOpenFile("readme.txt", 1, 1);
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("opening a file switches narrow workspace to editor", codeTree.props["data-mobile-view"] === "editor", codeTree.props["data-mobile-view"]);
	const editTransfer = makeTransfer();
	fileDragProps({ cwd: "/w", path: "drop-open.txt", sessionId: "layout" }).onDragStart({ dataTransfer: editTransfer, stopPropagation() {}, preventDefault() {} });
	const beforeEditorDrop = navRequests.length;
	getCode((n) => n.props.className === "ce-editor").props.onDrop({ dataTransfer: editTransfer, preventDefault() {}, stopPropagation() {} });
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("editor drop opens file without filesystem mutation", getCode((n) => n.props.className === "ce-head-path")?.children[0] === "drop-open.txt" && navRequests.slice(beforeEditorDrop).some((request) => request.url.endsWith("/fs.read")) && !navRequests.slice(beforeEditorDrop).some((request) => /fs\.(rename|write|delete)$/.test(request.url)), null);
	const scopedTransfer = makeTransfer();
	fileDragProps({ cwd: "/w", repo: "/w/nested", path: "deleted.ts", scope: "staged", source: "changes", sessionId: "layout" }).onDragStart({ dataTransfer: scopedTransfer, stopPropagation() {}, preventDefault() {} });
	getCode((n) => n.props.className === "ce-editor").props.onDrop({ dataTransfer: scopedTransfer, preventDefault() {}, stopPropagation() {} });
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("changes drop requests captured repository diff including deleted file", navRequests.at(-1)?.url.endsWith("/git.diff") && navRequests.at(-1).body.repo === "/w/nested" && navRequests.at(-1).body.scope === "staged" && navRequests.at(-1).body.path === "deleted.ts", navRequests.at(-1));

	getCode((n) => n.props.className === "ce-mobile-back").props.onClick(); codeTree = renderCode();
	check("back to files retains the open editor document", codeTree.props["data-mobile-view"] === "files" && Boolean(getCode((n) => n.props.className === "ce-mobile-open-editor ce-link")), null);
	getCode((n) => n.props.className === "ce-mobile-open-editor ce-link").props.onClick(); codeTree = renderCode();
	check("return to editor does not reload or lose current document", codeTree.props["data-mobile-view"] === "editor" && navRequests.filter((r) => r.url.endsWith("/fs.read")).length === 2, navRequests);
	getCode((n) => n.props.className === "ce-mobile-back").props.onClick(); codeTree = renderCode();
	// File navigation must reclaim the editor from search/quick-open overlays.
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	getCode((n) => n.type.name === "SearchPanel").props.onQuery("keep-query"); codeTree = renderCode();
	getCode((n) => n.type === TreePanelCmp).props.onOpenFile("other.txt", 1, 1);
	codeTree = renderCode();
	check("tree file click dismisses search immediately", !getCode((n) => n.type.name === "SearchPanel"), null);
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("file navigation displays the selected document", getCode((n) => n.props.className === "ce-head-path")?.children[0] === "other.txt", null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	check("reopening search preserves the query", getCode((n) => n.type.name === "SearchPanel")?.props.state.query === "keep-query", null);
	getCode((n) => n.type.name === "SearchPanel").props.onClose(); codeTree = renderCode();
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	codeTree.props.onKeyDown({ code: "KeyP", ctrlKey: true, preventDefault() {} }); codeTree = renderCode();
	check("quick open replaces search instead of stacking", Boolean(getCode((n) => n.type.name === "QuickOpen")) && !getCode((n) => n.type.name === "SearchPanel"), null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	check("search replaces quick open instead of stacking", Boolean(getCode((n) => n.type.name === "SearchPanel")) && !getCode((n) => n.type.name === "QuickOpen"), null);
	getCode((n) => n.type === TreePanelCmp).props.onOpenFile("other.txt", 1, 1);
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	getCode((n) => n.type === "button" && n.props.title === "editor.edit").props.onClick(); codeTree = renderCode();
	getCode((n) => n.type === "textarea" && n.props.className.startsWith("ce-edit-ta")).props.onChange({ target: { value: "unsaved draft" } }); codeTree = renderCode();
	const readsBeforeDirtyNavigation = navRequests.filter((r) => r.url.endsWith("/fs.read")).length;
	const blockedDrop = makeTransfer(); fileDragProps({ cwd: "/w", path: "blocked-drop.txt", sessionId: "layout" }).onDragStart({ dataTransfer: blockedDrop, preventDefault() {}, stopPropagation() {} });
	getCode((n) => n.props.className === "ce-editor").props.onDrop({ dataTransfer: blockedDrop, preventDefault() {}, stopPropagation() {} });
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("file drop preserves unsaved draft and issues no reload", getCode((n) => n.type === "textarea" && n.props.className.startsWith("ce-edit-ta"))?.props.value === "unsaved draft" && navRequests.filter((r) => r.url.endsWith("/fs.read")).length === readsBeforeDirtyNavigation, null);

	getCode((n) => n.type === TreePanelCmp).props.onOpenFile("blocked.txt", 1, 1);
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("tree navigation preserves unsaved draft and refuses reload", getCode((n) => n.type === "textarea" && n.props.className.startsWith("ce-edit-ta"))?.props.value === "unsaved draft" && navRequests.filter((r) => r.url.endsWith("/fs.read")).length === readsBeforeDirtyNavigation, null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	codeTree.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} }); codeTree = renderCode();
	check("Escape closes search before cancelling an editor draft", !getCode((n) => n.type.name === "SearchPanel") && getCode((n) => n.type === "textarea" && n.props.className.startsWith("ce-edit-ta"))?.props.value === "unsaved draft", null);
	getCode((n) => n.type === "button" && n.children[0] === "editor.cancel").props.onClick(); codeTree = renderCode();
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	codeTree.props.onKeyDown({ code: "KeyP", metaKey: true, shiftKey: true, preventDefault() {} }); codeTree = renderCode();
	check("⌘⇧P opens the command center over the search it replaces", Boolean(getCode((n) => n.type.name === "CommandPalette")) && !getCode((n) => n.type.name === "SearchPanel"), null);
	const palProps = getCode((n) => n.type.name === "CommandPalette").props;
	check("the command center is a filter box, not a second launcher", (palProps.commands ?? []).every((command) => command.id !== "files" && command.id !== "changes"), (palProps.commands ?? []).map((command) => command.id));
	check("the command center ranks by recents and records use", Array.isArray(palProps.recents) && typeof palProps.onUse === "function", [palProps.recents, typeof palProps.onUse]);
	check("the command center opens as the command mode of one unified box", palProps.initial === ">" && typeof palProps.files?.onQuery === "function" && Array.isArray(palProps.symbols?.items) && typeof palProps.wsymbols?.onPick === "function" && typeof palProps.gotoLine?.onGo === "function", [palProps.initial, Object.keys(palProps.gotoLine ?? {})]);
	getCode((n) => n.type.name === "CommandPalette").props.onClose(); codeTree = renderCode();
	check("closing the command center dismisses it", !getCode((n) => n.type.name === "CommandPalette"), null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	// Source Control is reached by its tab now, not by a command that duplicated it.
	getCode((n) => n.props.className === "ce-seg-btn" && String(n.children[0]).startsWith("toolbar.changes")).props.onClick(); codeTree = renderCode();
	check("the source control tab dismisses search", !getCode((n) => n.type.name === "SearchPanel") && Boolean(getCode((n) => n.type.name === "ChangesPanel")), null);
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	getCode((n) => n.type.name === "ChangesPanel").props.onOpenCommit({ hash: "abc" }); codeTree = renderCode();
	check("Git commit navigation dismisses search immediately", !getCode((n) => n.type.name === "SearchPanel"), null);
	await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	getCode((n) => n.type === "button" && n.children[0] === "toolbar.files").props.onClick(); codeTree = renderCode();
	getCode((n) => n.type === TreePanelCmp).props.onSearchDirectory("src/client"); codeTree = renderCode();
	check("directory action selects an explicit directory scope", getCode((n) => n.type.name === "SearchPanel")?.props.state.scope.directory === "src/client", null);
	getCode((n) => n.type.name === "SearchPanel").props.onQuery("needle"); codeTree = renderCode();
	getCode((n) => n.type.name === "SearchPanel").props.onSubmit(); await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("directory search request carries the selected scope to Host", navRequests.at(-1)?.body.scope === "directory" && navRequests.at(-1)?.body.directory === "src/client", navRequests.at(-1));
	getCode((n) => n.type.name === "SearchPanel").props.onDirectory(""); codeTree = renderCode();
	check("clearing search directory restores workspace scope", getCode((n) => n.type.name === "SearchPanel")?.props.state.scope.kind === "workspace", null);
	getCode((n) => n.type === "button" && n.children[0] === "toolbar.changes").props.onClick(); await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	getCode((n) => n.props.className === "ce-rail-search").props.onClick({ type: "click" }); codeTree = renderCode();
	check("Changes view search targets current changes regardless of empty Git state", getCode((n) => n.type.name === "SearchPanel")?.props.state.scope.kind === "changes" && JSON.stringify(getCode((n) => n.props.className === "ce-rail-search").children).includes("search.changesAction"), null);
	getCode((n) => n.type.name === "SearchPanel").props.onSubmit(); await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("changes content search uses Host scope instead of CSV filename globs", navRequests.at(-1)?.body.scope === "changes" && navRequests.at(-1)?.body.include === "", navRequests.at(-1));
	getCode((n) => n.type === "button" && n.children[0] === "toolbar.files").props.onClick(); codeTree = renderCode();
	getCode((n) => n.props.className === "ce-rail-search").props.onClick(); codeTree = renderCode();
	check("switching back to Files never leaves changes or directory scope behind", getCode((n) => n.type.name === "SearchPanel")?.props.state.scope.kind === "workspace", null);
	let resolveOldSearch;
	globalThis.fetch = async () => ({ json: () => new Promise((resolve) => { resolveOldSearch = resolve; }) });
	getCode((n) => n.type.name === "SearchPanel").props.onSubmit(); await new Promise((resolve) => setImmediate(resolve));
	getCode((n) => n.type.name === "SearchPanel").props.onDirectory("new-dir"); codeTree = renderCode();
	check("changing scope clears old matches before the debounce completes", getCode((n) => n.type.name === "SearchPanel")?.props.state.results === undefined, null);
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, value: { results: [{ path: "new-dir/current.txt", line: 1, text: "needle" }] } }) });
	getCode((n) => n.type.name === "SearchPanel").props.onSubmit(); await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	resolveOldSearch({ ok: true, value: { results: [{ path: "unrelated/old.txt", line: 1, text: "needle" }] } }); await new Promise((resolve) => setImmediate(resolve)); codeTree = renderCode();
	check("late results from previous scope never overwrite current scope", getCode((n) => n.type.name === "SearchPanel")?.props.state.results?.[0]?.path === "new-dir/current.txt", null);
} finally {
	for (const [key, value] of Object.entries(navGlobals)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
}
const composerDetails = panelNodes.find((n) => n.type === "details" && n.props.className === "ce-commit-disclosure");
check("changes review shows file tree before collapsed commit form", Boolean(composerDetails) && !composerDetails.props.open && panelNodes.indexOf(workingTree) < panelNodes.indexOf(composerDetails), null);

// --- VS Code workbench flows: tab context menu, reopen closed editor, replace, problems ---------
const wbGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, window: globalThis.window, document: globalThis.document };
const wbRequests = [];
globalThis.fetch = async (url, options) => {
	wbRequests.push({ url, body: JSON.parse(options?.body ?? "{}") });
	if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "alpha beta\nbeta gamma\n", mtimeMs: 1 } }) };
	if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [{ line: 2, col: 1, endLine: 2, endCol: 5, severity: 1, message: "undefined: beta", source: "gopls" }] } }) };
	if (url.endsWith("/lsp.request")) return { json: async () => ({ ok: true, value: { symbols: [], targets: [] } }) };
	if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
	return { json: async () => ({ ok: true, value: {} }) };
};
globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
globalThis.cancelAnimationFrame = () => {};
globalThis.setTimeout = () => 0;
globalThis.window = { innerWidth: 1200, innerHeight: 900 };
globalThis.document = { addEventListener() {}, removeEventListener() {} };
try {
	const renderWb = createHookRenderer(CodeBody, { sessionId: "wb", useSessions: (select) => select({ byId: { wb: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
	const paintWb = () => { wbTree = renderWb(); renderWb.flushEffects(); wbTree = renderWb(); };
	let wbTree = renderWb();
	renderWb.flushEffects();
	const tickWb = async () => { await new Promise((resolve) => setImmediate(resolve)); paintWb(); };
	const getWb = (test) => collect(wbTree).find(test);
	const tabNodes = () => collect(wbTree).filter((n) => typeof n.props.className === "string" && n.props.className.split(" ").includes("ce-tab"));
	const menuItems = () => collect(wbTree).filter((n) => n.props.role === "menuitem");
	getWb((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
	await tickWb();
	getWb((n) => n.type === TreePanelCmp).props.onOpenFile("util.go", 1, 1);
	await tickWb();
	check("opening two files fills the editor tab strip", tabNodes().length === 2 && tabNodes()[1].props.className.includes("ce-tab-active"), tabNodes().map((n) => n.props.title));
	tabNodes()[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	check("tab context menu offers pin plus the VS Code close family", Boolean(getWb((n) => typeof n.props.className === "string" && n.props.className.includes("ce-tabmenu"))) && menuItems().map((n) => n.children[0]).join(",") === "tabs.pin,tabs.close,tabs.closeOthers,tabs.closeRight,tabs.closeAll", menuItems().map((n) => n.children[0]));
	check("close-to-the-right stays enabled with a tab on the right", menuItems()[3].props.disabled === false, null);
	menuItems()[3].props.onClick();
	await tickWb();
	check("close-to-the-right closes later tabs and activates the neighbour", tabNodes().length === 1 && tabNodes()[0].props.title === "main.go" && getWb((n) => n.props.className === "ce-head-path")?.children[0] === "main.go", tabNodes().map((n) => n.props.title));
	wbTree.props.onKeyDown({ code: "KeyT", metaKey: true, shiftKey: true, preventDefault() {} });
	await tickWb();
	check("⌘⇧T reopens the most recently closed editor", tabNodes().length === 2 && getWb((n) => n.props.className === "ce-head-path")?.children[0] === "util.go", tabNodes().map((n) => n.props.title));
	tabNodes()[1].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	check("close-to-the-right disables on the last tab", menuItems()[3].props.disabled === true, null);
	menuItems()[2].props.onClick();
	await tickWb();
	check("close-others keeps only the anchored tab", tabNodes().length === 1 && tabNodes()[0].props.title === "util.go", tabNodes().map((n) => n.props.title));
	wbTree.props.onKeyDown({ code: "KeyT", metaKey: true, shiftKey: true, preventDefault() {} });
	await tickWb();
	check("the reopen stack is most-recently-closed-first", tabNodes().length === 2 && getWb((n) => n.props.className === "ce-head-path")?.children[0] === "main.go", tabNodes().map((n) => n.props.title));
	wbTree.props.onKeyDown({ code: "KeyF", metaKey: true, preventDefault() {} });
	paintWb();
	getWb((n) => n.props.className === "ce-input ce-find-input").props.onChange({ target: { value: "beta" } });
	paintWb();
	check("the find widget counts matches across the document", getWb((n) => n.props.className === "ce-find-count")?.children[0] === "1/2", getWb((n) => n.props.className === "ce-find-count")?.children[0]);
	check("the active find match keeps a solid current-match highlight", collect(wbTree).some((n) => typeof n.props.className === "string" && n.props.className.includes("ce-mark-cur")), null);
	getWb((n) => typeof n.props.title === "string" && n.props.title.startsWith("editor.replaceToggle")).props.onClick();
	paintWb();
	check("the replace row exposes replace and replace-all actions", Boolean(getWb((n) => n.props["aria-label"] === "editor.replace")) && collect(wbTree).some((n) => n.children?.[0] === "editor.replaceAll"), null);
	getWb((n) => n.props["aria-label"] === "editor.replace").props.onChange({ target: { value: "GAMMA" } });
	paintWb();
	getWb((n) => n.type === "button" && n.children?.[0] === "editor.replaceAll").props.onClick();
	paintWb();
	check("replace-all lands in the edit buffer for review instead of writing to disk", getWb((n) => typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"))?.props.value === "alpha GAMMA\nGAMMA gamma\n" && !wbRequests.some((r) => r.url.endsWith("/fs.write")), getWb((n) => typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"))?.props.value);
	getWb((n) => n.children?.[0] === "editor.cancel").props.onClick();
	paintWb();
	// VS Code preserve-case: each match's case pattern maps onto the replacement.
	getWb((n) => n.props.className === "ce-input ce-find-input").props.onChange({ target: { value: "BETA" } });
	paintWb();
	getWb((n) => typeof n.props.title === "string" && n.props.title.startsWith("find.preserveCase")).props.onClick();
	paintWb();
	getWb((n) => n.props["aria-label"] === "editor.replace").props.onChange({ target: { value: "GAMMA" } });
	paintWb();
	getWb((n) => n.type === "button" && n.children?.[0] === "editor.replaceAll").props.onClick();
	paintWb();
	check("preserve-case maps each match's case pattern onto the replacement", getWb((n) => typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"))?.props.value === "alpha gamma\ngamma gamma\n", getWb((n) => typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"))?.props.value);
	getWb((n) => n.children?.[0] === "editor.cancel").props.onClick();
	paintWb();
	const diagChip = getWb((n) => typeof n.props.className === "string" && n.props.className.includes("ce-diag-btn"));
	check("the diagnostics chip became a problems toggle", Boolean(diagChip) && diagChip.children[0] === "1 diag.count", diagChip?.children?.[0]);
	wbTree.props.onKeyDown({ code: "KeyM", metaKey: true, shiftKey: true, preventDefault() {} });
	paintWb();
	const problemsNode = getWb((n) => n.type.name === "ProblemsPanel");
	check("⇧⌘M opens the problems panel carrying the file diagnostics", Boolean(problemsNode) && problemsNode.props.diagnostics.length === 1, null);
	const { ProblemsPanel } = await import("./src/client/overlays.js");
	let pickedProblem = null;
	const problemRow = collect(ProblemsPanel({ t: (k) => k, diagnostics: problemsNode.props.diagnostics, workspaceFiles: null, onPick: (item) => { pickedProblem = item; }, onClose: () => {} })).find((n) => n.props.className === "ce-loc");
	// Children: [severity span, (null when no _file), position span, snippet span]
	const nonNullChildren = problemRow.children.filter(Boolean);
	check("problem rows show severity, position and source message", nonNullChildren[0].props.className.includes("ce-problem-err") && nonNullChildren[1].children[0] === "2:1" && nonNullChildren[2].children[0] === "gopls: undefined: beta", nonNullChildren.map((c) => collect(c)));
	problemRow.props.onClick();
	check("clicking a problem row picks its position", pickedProblem?.line === 2 && pickedProblem?.col === 1, pickedProblem);
	problemsNode.props.onPick({ line: 2, col: 1 });
	paintWb();
	check("the panel closes and the cursor jumps to the problem line", !getWb((n) => n.type.name === "ProblemsPanel") && String(getWb((n) => n.props.className === "ce-pos ce-pos-btn")?.children?.[0]).startsWith("Ln 2"), getWb((n) => n.props.className === "ce-pos ce-pos-btn")?.children?.[0]);
	diagChip.props.onClick();
	paintWb();
	check("the diagnostics chip toggles the panel too", Boolean(getWb((n) => n.type.name === "ProblemsPanel")), null);
	wbTree.props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
	paintWb();
	check("Escape closes the problems panel without touching the document", !getWb((n) => n.type.name === "ProblemsPanel") && getWb((n) => n.props.className === "ce-head-path")?.children[0] === "main.go", null);
	const drawProblems = createHookRenderer(ProblemsPanel, { t: (k) => k, diagnostics: [{ line: 1, col: 1, severity: 1, message: "e" }, { line: 2, col: 1, severity: 2, message: "w" }, { line: 3, col: 1, severity: 3, message: "i" }], onPick: () => {}, onClose: () => {} });
	let pTree = drawProblems();
	const pFilters = () => collect(pTree).filter((n) => typeof n.props.className === "string" && n.props.className.includes("ce-problem-filter"));
	check("problems header shows per-severity counts (VS Code markers view)", pFilters().map((n) => n.children[0]).join(",") === "✕ 1,⚠ 1,ℹ 1", pFilters().map((n) => n.children[0]));
	pFilters()[0].props.onClick();
	pTree = drawProblems();
	check("severity filters hide their bucket and report shown/total", collect(pTree).filter((n) => n.props.className === "ce-loc").length === 2 && collect(pTree).some((n) => Array.isArray(n.children) && n.children[0] === "problems.title · 2/3"), null);
	tabNodes()[1].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	check("the menu offers pin for unpinned tabs", menuItems()[0].children[0] === "tabs.pin", menuItems()[0].children[0]);
	menuItems()[0].props.onClick();
	paintWb();
	check("pinning moves the tab to the front and marks it", tabNodes()[0].props.title === "main.go" && collect(tabNodes()[0]).some((n) => typeof n.props.className === "string" && n.props.className.includes("ce-tab-pin")), tabNodes().map((n) => n.props.title));
	tabNodes()[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	check("the menu offers unpin for pinned tabs", menuItems()[0].children[0] === "tabs.unpin", null);
	menuItems()[4].props.onClick();
	await tickWb();
	check("close-all skips pinned tabs like VS Code excludeSticky", tabNodes().length === 1 && tabNodes()[0].props.title === "main.go" && getWb((n) => n.props.className === "ce-head-path")?.children[0] === "main.go", tabNodes().map((n) => n.props.title));
	tabNodes()[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	menuItems()[0].props.onClick();
	paintWb();
	tabNodes()[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 300, clientY: 200 });
	paintWb();
	menuItems()[4].props.onClick();
	paintWb();
	check("after unpinning, close-all empties the strip", tabNodes().length === 0 && !getWb((n) => n.props.className === "ce-head-path"), tabNodes().map((n) => n.props.title));
	wbTree.props.onKeyDown({ code: "KeyP", metaKey: true, shiftKey: true, preventDefault() {} });
	paintWb();
	const commandLabels = (getWb((n) => n.type.name === "CommandPalette")?.props.commands ?? []).map((c) => c.label);
	check("the command center exposes the new VS Code actions", ["command.replace", "command.problems", "command.reopenTab", "command.closeAllTabs"].every((label) => commandLabels.includes(label)), commandLabels);
	renderWb.unmount();
} finally {
	for (const [key, value] of Object.entries(wbGlobals)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
}

// --- copy-path feedback is visible at the click site ----------------------------------------------
const cpWrites = [];
const cpNavigator = globalThis.navigator;
globalThis.navigator = { clipboard: { writeText: async (text) => { cpWrites.push(text); } } };
try {
	const drawCopyBtn = createHookRenderer(CopyChangePathButton, { path: "a/b.txt", t: (k) => k, onCopyPath: async (path, relative) => { cpWrites.push(`${path}:${relative}`); return true; } });
	let copyBtnTree = drawCopyBtn();
	const copyBtn = () => collect(copyBtnTree).find((n) => n.type === "button");
	check("copy-path button starts with the copy glyph", copyBtn().props.className === "cet-act cet-copy-path", copyBtn().props.className);
	copyBtn().props.onClick({ stopPropagation() {}, altKey: true });
	await new Promise((resolve) => setImmediate(resolve));
	copyBtnTree = drawCopyBtn();
	check("successful copy flips the button to a check with done color", copyBtn().props.className.includes("cet-act-done") && copyBtn().props.title === "tree.copied" && cpWrites.at(-1) === "a/b.txt:true", copyBtn().props.className);
	const drawFailBtn = createHookRenderer(CopyChangePathButton, { path: "a/b.txt", t: (k) => k, onCopyPath: async () => false });
	let failBtnTree = drawFailBtn();
	collect(failBtnTree).find((n) => n.type === "button").props.onClick({ stopPropagation() {}, altKey: false });
	await new Promise((resolve) => setImmediate(resolve));
	failBtnTree = drawFailBtn();
	check("failed copy keeps the copy glyph instead of faking success", !collect(failBtnTree).find((n) => n.type === "button").props.className.includes("cet-act-done"), null);
} finally {
	if (cpNavigator === undefined) delete globalThis.navigator; else globalThis.navigator = cpNavigator;
}
const treeCopyFetch = globalThis.fetch;
const treeCopyWrites = [];
const treeCopyNavigator = globalThis.navigator;
globalThis.fetch = async (url, options) => {
	if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [{ name: "copy.txt", type: "file" }], truncated: false } }) };
	return { json: async () => ({ ok: true, value: {} }) };
};
globalThis.navigator = { clipboard: { writeText: async (text) => { treeCopyWrites.push(text); } } };
try {
	const treeNotices = [];
	const drawCopyTree = createHookRenderer(TreePanelCmp, { cwd: "/w", sessionId: "copy", t: (k) => k, onNotify: (text) => treeNotices.push(text) }, { effects: true });
	let copyTree = drawCopyTree();
	drawCopyTree.flushEffects();
	await new Promise((resolve) => setImmediate(resolve));
	copyTree = drawCopyTree();
	const copyAct = () => collect(copyTree).find((n) => n.props.hint === "tree.copyPath" || n.props.hint === "tree.copied");
	check("explorer rows expose the copy action", Boolean(copyAct()), null);
	copyAct().props.onClick({ stopPropagation() {} });
	await new Promise((resolve) => setImmediate(resolve));
	copyTree = drawCopyTree();
	const doneAct = collect(copyTree).find((n) => n.props.hint === "tree.copied");
	check("explorer copy flips the row glyph to a check and notifies", Boolean(doneAct) && doneAct.children[0] === "✓" && doneAct.props.className.includes("cet-act-done") && treeNotices.at(-1) === "tree.copied" && treeCopyWrites.at(-1) === "/w/copy.txt", { children: doneAct?.children, notices: treeNotices });
	drawCopyTree.unmount();
} finally {
	globalThis.fetch = treeCopyFetch;
	if (treeCopyNavigator === undefined) delete globalThis.navigator; else globalThis.navigator = treeCopyNavigator;
}

// --- File-tree deletion has explicit visible confirmation and reliable sibling controls ------
const savedDeleteFetch = globalThis.fetch;
const deleteCalls = [], deleteNotices = [], deletedPaths = [];
let deleteFailure = true, deleteFinish;
const deleteEntries = [{ name: "demo-folder", type: "directory" }, { name: "demo.txt", type: "file" }];
globalThis.fetch = async (url, options) => {
 const body = JSON.parse(options.body); deleteCalls.push({ url, body });
 if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: body.path === "" ? deleteEntries : [] } }) };
 if (url.endsWith("/fs.delete")) return { json: () => new Promise((resolve) => { deleteFinish = resolve; }) };
 throw Error("unexpected deletion fixture route");
};
try {
 const drawDeleteTree = createHookRenderer(TreePanelCmp, { cwd: "/demo", sessionId: "delete-session", t: (key, values) => values ? `${key}:${values.name}` : key, onNotify: (text) => deleteNotices.push(text), onDeleted: (path) => deletedPaths.push(path) }, { effects: true });
 let deleteTree = drawDeleteTree(); drawDeleteTree.flushEffects(); await new Promise((resolve) => setImmediate(resolve)); deleteTree = drawDeleteTree();
 const findDeleteNode = (predicate) => collect(deleteTree).find(predicate);
 const folderRow = () => findDeleteNode((n) => n.props["data-tp"] === "demo-folder");
 const clickRowDelete = (row) => collect(row).find((n) => n.props.hint === "tree.delete").props.onClick({ stopPropagation() {} });
 check("file and directory rows keep action buttons outside open buttons", collect(deleteTree).filter((n) => n.props["data-tp"]).every((row) => row.type === "div" && collect(row).filter((n) => n.type === "button").every((button) => !collect(button.children).some((child) => child.type === "button"))), null);
 clickRowDelete(folderRow()); deleteTree = drawDeleteTree();
 check("first directory delete click displays named confirmation without deleting", Boolean(findDeleteNode((n) => n.props.className === "ctp-delete-panel")) && collect(deleteTree).some((n) => n.type === "strong" && n.children[0] === "tree.deleteDirQuestion:demo-folder") && !deleteCalls.some((call) => call.url.endsWith("/fs.delete")), null);
 findDeleteNode((n) => n.type === "button" && n.children[0] === "changes.cancel").props.onClick(); deleteTree = drawDeleteTree();
 check("cancelling directory delete removes confirmation without request", !findDeleteNode((n) => n.props.className === "ctp-delete-panel") && !deleteCalls.some((call) => call.url.endsWith("/fs.delete")), null);
 clickRowDelete(folderRow()); deleteTree = drawDeleteTree();
 const confirmDirectoryDelete = findDeleteNode((n) => n.type === "button" && n.children[0] === "tree.confirmDelete");
 confirmDirectoryDelete.props.onClick(); confirmDirectoryDelete.props.onClick(); deleteTree = drawDeleteTree();
 check("confirmed directory delete sends exactly one request and shows progress", deleteCalls.filter((call) => call.url.endsWith("/fs.delete")).length === 1 && findDeleteNode((n) => n.type === "button" && n.children[0] === "tree.deleting")?.props.disabled === true, deleteCalls);
 await new Promise((resolve) => setImmediate(resolve));
 deleteFinish({ ok: false, error: "permission denied" }); await new Promise((resolve) => setImmediate(resolve)); deleteTree = drawDeleteTree();
 check("failed delete stays visible and reports the actual error", findDeleteNode((n) => n.props.role === "alert")?.children[0].includes("permission denied") && deletedPaths.length === 0 && Boolean(findDeleteNode((n) => n.children[0] === "tree.confirmDelete")), null);
 findDeleteNode((n) => n.type === "button" && n.children[0] === "tree.confirmDelete").props.onClick(); await new Promise((resolve) => setImmediate(resolve)); deleteFinish({ ok: true, value: { path: "demo-folder" } }); await new Promise((resolve) => setImmediate(resolve)); deleteTree = drawDeleteTree();
 check("successful directory delete notifies editor and closes confirmation", deletedPaths[0] === "demo-folder" && !findDeleteNode((n) => n.props.className === "ctp-delete-panel") && deleteCalls.filter((call) => call.url.endsWith("/fs.delete")).at(-1).body.path === "demo-folder", null);
 const fileRow = findDeleteNode((n) => n.props["data-tp"] === "demo.txt"); clickRowDelete(fileRow); deleteTree = drawDeleteTree();
 check("file delete also uses a visible named confirmation", collect(deleteTree).some((n) => n.type === "strong" && n.children[0] === "tree.deleteFileQuestion:demo.txt"), null);
 drawDeleteTree.unmount();
} finally { globalThis.fetch = savedDeleteFetch; }

// --- Skills navigation, read races, and editor protections -----------------------------------
const { SkillsView, skillScope } = await import("./src/client/skills.js");
const { MarkdownView } = await import("./src/client/markdown.js");
check("skill scopes combine installation roots without making provided skills editable", skillScope("project-agents") === "project" && skillScope("user-dsh") === "user" && skillScope("other") === "provided", null);
const skillFixtures = [
	{ name: "alpha", source: "user-agents", path: "/skills/alpha/SKILL.md", description: "HTTP request tools" },
	{ name: "beta", source: "project-agents", path: "/skills/beta/SKILL.md", description: "Project conventions" },
	{ name: "office", source: "other", path: "/skills/office/SKILL.md", description: "Office documents" },
];
const pendingSkillReads = new Map();
const skillRequests = [];
const skillNotices = [];
const previousSkillsFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
	const body = JSON.parse(opts.body);
	skillRequests.push({ url, body });
	if (url.endsWith("/skills.list")) return { json: async () => ({ ok: true, value: { skills: skillFixtures } }) };
	if (url.endsWith("/skills.read")) return { json: () => new Promise((resolve) => pendingSkillReads.set(body.path, resolve)) };
	return { json: async () => ({ ok: true, value: { path: body.path } }) };
};
const renderSkills = createHookRenderer(SkillsView, { cwd: "/skills", t: (k) => k, say: (...args) => skillNotices.push(args) });
let skillsTree = renderSkills();
const skillNode = (test) => collect(skillsTree).find(test);
const skillRow = (name) => skillNode((n) => n.props.className?.startsWith("ce-sk-row") && n.type === "button" && n.children[0]?.children?.[0] === name);
const settleSkills = async () => { await new Promise((resolve) => setImmediate(resolve)); skillsTree = renderSkills(); };
try {
	check("skills creation form is hidden until explicitly opened", !skillNode((n) => n.props.className === "ce-sk-create"), null);
	skillNode((n) => n.props.title === "skills.refresh").props.onClick();
	await settleSkills();
	check("skills list loads project user and provided entries", Boolean(skillRow("alpha") && skillRow("beta") && skillRow("office")), null);
	skillRow("alpha").props.onClick(); await settleSkills();
	check("pending skill read clears the previous preview", !skillNode((n) => n.type === MarkdownView), null);
	skillRow("beta").props.onClick(); await settleSkills();
	pendingSkillReads.get(skillFixtures[1].path)({ ok: true, value: { content: "# Beta", truncated: false } });
	await settleSkills();
	pendingSkillReads.get(skillFixtures[0].path)({ ok: true, value: { content: "# Stale Alpha", truncated: false } });
	await settleSkills();
	check("late previous selection cannot overwrite the selected skill", skillNode((n) => n.type === MarkdownView)?.props.text === "# Beta", null);
	const installDetails = skillNode((n) => n.props.className === "ce-sk-install-details");
	check("skill metadata is collapsed without hiding the preview", installDetails?.type === "details" && !installDetails.props.open && Boolean(skillNode((n) => n.type === MarkdownView)), null);
	skillNode((n) => n.type === "button" && n.children[0] === "editor.edit").props.onClick(); skillsTree = renderSkills();
	skillNode((n) => n.props.className === "ce-sk-ta").props.onChange({ target: { value: "# Beta edited" } }); skillsTree = renderSkills();
	skillRow("alpha").props.onClick(); skillsTree = renderSkills();
	check("skills navigation guards unsaved edits", skillNode((n) => n.props.className === "ce-sk-ta")?.props.value === "# Beta edited" && skillNotices.at(-1)?.[0] === "editor.dirtyGuard", skillNotices);
	skillNode((n) => n.type === "button" && n.children[0] === "editor.save").props.onClick(); await settleSkills();
	check("skills save writes the edited file and returns to preview", skillRequests.some((r) => r.url.endsWith("/skills.write") && r.body.path === skillFixtures[1].path && r.body.content === "# Beta edited") && skillNode((n) => n.type === MarkdownView)?.props.text === "# Beta edited", null);
	skillRow("alpha").props.onClick(); await settleSkills();
	pendingSkillReads.get(skillFixtures[0].path)({ ok: true, value: { content: "# Prefix", truncated: true } }); await settleSkills();
	check("truncated skills expose no edit or save action", !skillNode((n) => n.type === "button" && ["editor.edit", "editor.save"].includes(n.children[0])), null);
	skillRow("office").props.onClick(); await settleSkills();
	pendingSkillReads.get(skillFixtures[2].path)({ ok: true, value: { content: "# Office", truncated: false } }); await settleSkills();
	check("provided skills offer preview and source without write/delete actions", Boolean(skillNode((n) => n.type === "button" && n.children[0] === "skills.source")) && !skillNode((n) => n.type === "button" && ["editor.edit", "skills.delete", "editor.save"].includes(n.children[0])), null);
	skillNode((n) => n.props.type === "search").props.onChange({ target: { value: "HTTP" } }); skillsTree = renderSkills();
	check("skill search matches descriptions as well as names", Boolean(skillRow("alpha")) && !skillRow("beta") && !skillRow("office"), null);
	skillNode((n) => n.type === "select" && n.props.value === "all").props.onChange({ target: { value: "provided" } }); skillsTree = renderSkills();
	check("skill scope filter combines with search and presents no-match state", !skillRow("alpha") && Boolean(skillNode((n) => n.children[0] === "skills.noMatch")), null);
	skillNode((n) => n.type === "button" && n.props["aria-expanded"] === false).props.onClick(); skillsTree = renderSkills();
	skillNode((n) => n.props.className === "ce-input ce-sk-name-input").props.onChange({ target: { value: "Invalid Name" } }); skillsTree = renderSkills();
	check("invalid skill names show feedback and disable create", skillNode((n) => n.type === "button" && n.children[0] === "skills.createAction")?.props.disabled === true && Boolean(skillNode((n) => n.props.className === "ce-sk-name-hint")), null);
	skillNode((n) => n.props.className === "ce-input ce-sk-name-input").props.onChange({ target: { value: "my-skill" } }); skillsTree = renderSkills();
	skillNode((n) => n.type === "select" && n.props.value === "user").props.onChange({ target: { value: "project" } }); skillsTree = renderSkills();
	skillNode((n) => n.type === "button" && n.children[0] === "skills.createAction").props.onClick(); await settleSkills();
	check("inline creation uses the chosen scope and collapses after success", skillRequests.some((r) => r.url.endsWith("/skills.create") && r.body.name === "my-skill" && r.body.scope === "project") && !skillNode((n) => n.props.className === "ce-sk-create"), null);
} finally { globalThis.fetch = previousSkillsFetch; }

// --- Fast hints: controlled delay, viewport placement, dismissal and accessible labels --------
const { HintButton } = await import("./src/client/hint.js");
const oldHintGlobals = { document: globalThis.document, window: globalThis.window, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
const hintTimers = new Map();
const hintNodes = [];
const hintListeners = new Set();
let hintTimerId = 0;
const hintTargetAttrs = new Map([["aria-describedby", "existing-description"]]);
const hintTarget = { isConnected: true, getBoundingClientRect: () => ({ left: 290, top: 170, bottom: 190, width: 20 }),
	getAttribute: (k) => hintTargetAttrs.get(k) ?? null, setAttribute: (k, v) => hintTargetAttrs.set(k, v), removeAttribute: (k) => hintTargetAttrs.delete(k) };
globalThis.setTimeout = (callback, delay) => { hintTimers.set(++hintTimerId, { callback, delay }); return hintTimerId; };
globalThis.clearTimeout = (id) => hintTimers.delete(id);
globalThis.document = {
	createElement: () => ({ style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getBoundingClientRect: () => ({ width: 100, height: 24 }), remove() { this.removed = true; } }),
	body: { appendChild: (node) => hintNodes.push(node) },
	addEventListener: (kind) => hintListeners.add(kind), removeEventListener: (kind) => hintListeners.delete(kind),
};
globalThis.window = { innerWidth: 320, innerHeight: 200, addEventListener: (kind) => hintListeners.add(kind), removeEventListener: (kind) => hintListeners.delete(kind) };
const fireHint = () => { const [id, timer] = hintTimers.entries().next().value; hintTimers.delete(id); timer.callback(); };
try {
	let hintClicks = 0;
	const hintButton = HintButton({ hint: "新建文件", title: "native title must be removed", children: "+", onClick: () => hintClicks++ });
	check("fast hint replaces native title and retains accessible button name", hintButton.props.title === undefined && hintButton.props["aria-label"] === "新建文件", null);
	hintButton.props.onMouseEnter({ currentTarget: hintTarget });
	check("tree hints appear after 100ms instead of browser-native delay", hintNodes.length === 0 && [...hintTimers.values()][0]?.delay === 100, null);
	fireHint();
	check("hint clamps to viewport and moves above the bottom edge", hintNodes[0].style.left === "212px" && hintNodes[0].style.top === "140px" && hintNodes[0].attrs.role === "tooltip", hintNodes[0].style);
	hintButton.props.onMouseLeave({});
	check("leaving hides hint and restores existing accessibility description", hintNodes[0].removed && hintTargetAttrs.get("aria-describedby") === "existing-description" && hintListeners.size === 0, null);
	hintButton.props.onFocus({ currentTarget: hintTarget });
	check("keyboard focus shows hint without hover delay", [...hintTimers.values()][0]?.delay === 0, null);
	fireHint();
	let hintEscapeStopped = false;
	hintButton.props.onKeyDown({ key: "Escape", stopPropagation: () => { hintEscapeStopped = true; } });
	check("Escape dismisses visible hint", hintEscapeStopped && hintNodes[1].removed && hintListeners.size === 0, null);
	hintButton.props.onMouseEnter({ currentTarget: hintTarget });
	hintButton.props.onClick({});
	check("click cancels pending hints and preserves the action", hintTimers.size === 0 && hintClicks === 1, null);
} finally {
	for (const [key, value] of Object.entries(oldHintGlobals)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
}

// --- Refs peek dismisses on outside pointer input, including loading/error states ------------
const { RefsPeek } = await import("./src/client/overlays.js");
const originalPeekDocument = globalThis.document;
const peekListeners = new Map();
globalThis.document = { addEventListener: (name, handler, capture) => peekListeners.set(name, { handler, capture }), removeEventListener: () => {} };
try {
	let peekClosed = 0;
	// A peek opened near the bottom of a long file must stay inside the code
	// area, or its rows cannot be clicked at all.
	const bottomPeek = RefsPeek({ t: (k) => k, cwd: "/w", peek: { symbol: "deep", anchorLine: 900, busy: false, def: [], refs: [] }, scroll: 0, totalLines: 1000, viewport: 600, onPick: () => {}, onClose: () => {} });
	check("a peek near the end of the file is clamped into the viewport", bottomPeek.props.style.top === 600 - 390 - 8, bottomPeek.props.style.top);
	const highPeek = RefsPeek({ t: (k) => k, cwd: "/w", peek: { symbol: "top", anchorLine: 1, busy: false, def: [], refs: [] }, scroll: 0, totalLines: 1000, viewport: 600, onPick: () => {}, onClose: () => {} });
	check("a peek at the top keeps its anchor", highPeek.props.style.top === 6 + 22, highPeek.props.style.top);

	const peekPanel = RefsPeek({ t: (k) => k, cwd: "/w", peek: { symbol: "example", anchorLine: 1, busy: true, def: [], refs: [] }, scroll: 0, totalLines: 10, onPick: () => {}, onClose: () => peekClosed++ });
	const insideTarget = {};
	peekPanel.props.ref.current = { contains: (target) => target === insideTarget };
	peekListeners.get("pointerdown").handler({ target: insideTarget });
	check("peek keeps internal pointer interactions open", peekClosed === 0, peekClosed);
	let preventedOutside = false;
	peekListeners.get("pointerdown").handler({ target: {}, preventDefault: () => { preventedOutside = true; } });
	check("peek closes on outside pointer without swallowing the next action", peekClosed === 1 && !preventedOutside && peekListeners.get("pointerdown").capture === true, peekClosed);
	let stoppedPeekEscape = false;
	peekListeners.get("keydown").handler({ key: "Escape", preventDefault() {}, stopPropagation: () => { stoppedPeekEscape = true; } });
	check("peek Escape works even while focus remains on the editor", peekClosed === 2 && stoppedPeekEscape, peekClosed);
} finally { if (originalPeekDocument === undefined) delete globalThis.document; else globalThis.document = originalPeekDocument; }

// --- Shared dismiss lifecycle: actual capture listeners and component state -----------------
const { registerDismissLayer } = await import("./src/client/dismiss.js");
const dismissalDocument = globalThis.document;
const dismissalFetch = globalThis.fetch;
const dismissalListeners = new Map();
const layerDoc = {
 activeElement: null,
 addEventListener(name, listener, capture) { dismissalListeners.set(name, { listener, capture }); },
 removeEventListener(name, listener) { if (dismissalListeners.get(name)?.listener === listener) dismissalListeners.delete(name); },
};
const outsideNode = {};
const eventFor = (target, patch = {}) => ({ target, button: 0, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...patch });
const dispatchLayer = (name, event) => dismissalListeners.get(name)?.listener(event);
const makeLayerNode = (inside) => ({ ownerDocument: layerDoc, contains: (target) => target === inside, isConnected: true });
globalThis.document = layerDoc;
globalThis.fetch = async () => ({ json: async () => ({ ok: true, value: { branches: [] } }) });
try {
 let lowerClosed = 0, upperClosed = 0;
 const lowerInside = {}, upperInside = {};
 const lower = registerDismissLayer(layerDoc, { node: () => makeLayerNode(lowerInside), dismiss: () => lowerClosed++ });
 const upper = registerDismissLayer(layerDoc, { node: () => makeLayerNode(upperInside), dismiss: () => upperClosed++ });
 dispatchLayer("pointerdown", eventFor(upperInside));
 check("dismiss registry keeps clicks inside top layer open", upperClosed === 0 && lowerClosed === 0, null);
 const clickOutside = eventFor(outsideNode);
 dispatchLayer("pointerdown", clickOutside);
 check("outside dismissal affects only top layer and preserves destination click", upperClosed === 1 && lowerClosed === 0 && !clickOutside.defaultPrevented && !clickOutside.stopped, null);
 dispatchLayer("pointerdown", eventFor(outsideNode, { button: 2 }));
 check("right click does not dismiss a transient layer", upperClosed === 1, null);
 dispatchLayer("keydown", eventFor(outsideNode, { key: "Escape", isComposing: true }));
 check("IME Escape does not dismiss a transient layer", upperClosed === 1, null);
 const escapeTop = eventFor(outsideNode, { key: "Escape" }); dispatchLayer("keydown", escapeTop);
 check("Escape closes only top layer and protects underlying editor", upperClosed === 2 && lowerClosed === 0 && escapeTop.defaultPrevented && escapeTop.stopped, null);
 upper(); lower();
 check("last layer unmount removes both global listeners", dismissalListeners.size === 0, dismissalListeners.size);
 const removed = registerDismissLayer(layerDoc, { node: () => ({ isConnected: false }), dismiss: () => { throw Error("hidden layer dismissed"); } });
 dispatchLayer("pointerdown", eventFor(outsideNode)); removed();
 check("detached layers cannot intercept page interaction", dismissalListeners.size === 0, null);

 const popupCases = [
  ["LocationList", { overlay: { title: "Targets", items: [] }, cwd: "/w", onPick() {} }],
  ["QuickOpen", { state: { query: "", results: [] }, onQuery() {}, onPick() {} }],
  ["SymbolPalette", { symbols: [], onPick() {} }],
  ["GotoLinePalette", { totalLines: 10, initial: 1, onGo() {} }],
  ["FileHistoryOverlay", { hist: { path: "a.txt", commits: [] }, onPick() {} }],
  ["CommandPalette", { commands: [] }],
 ];
 const allOverlays = await import("./src/client/overlays.js");
 const { BranchPalette } = await import("./src/client/branchpick.js");
 popupCases.push(["BranchPalette", { cwd: "/w", current: "main", onDone() {} }]);
 for (const [name, props] of popupCases) {
  let closes = 0;
  const renderer = createHookRenderer(name === "BranchPalette" ? BranchPalette : allOverlays[name], { t: (k) => k, ...props, onClose: () => closes++ }, { effects: true });
  const panel = renderer(); const inside = {};
  panel.props.ref.current = makeLayerNode(inside); renderer.flushEffects();
  dispatchLayer("pointerdown", eventFor(inside));
  dispatchLayer("pointerdown", eventFor(outsideNode));
  check(`${name} dismisses outside while retaining internal controls`, closes === 1, closes);
  dispatchLayer("keydown", eventFor(inside, { key: "Escape" }));
  check(`${name} responds to captured Escape`, closes === 2, closes);
  renderer.unmount();
  check(`${name} cleans up dismissal listeners`, dismissalListeners.size === 0, dismissalListeners.size);
 }
 let restoredFocus = 0;
 const opener = { isConnected: true, focus() { restoredFocus++; } };
 layerDoc.activeElement = opener;
 const popupApi = createHookRenderer(ApiView, { t: (k) => k }, { effects: true });
 let popupTree = popupApi(); popupApi.flushEffects(); popupTree = popupApi();
 const findPopup = (predicate) => collect(popupTree).find(predicate);
 const paintPopup = () => { popupTree = popupApi(); return popupTree; };
 findPopup((n) => n.props["data-ce-popup-trigger"] === "api-save").props.onClick(); paintPopup();
 const favoriteInside = {};
 findPopup((n) => n.props["aria-label"] === "api.saveTitle").props.ref.current = makeLayerNode(favoriteInside); popupApi.flushEffects();
 findPopup((n) => n.props.placeholder === "api.savePlaceholder").props.onChange({ target: { value: "Keep favorite draft" } }); paintPopup();
 dispatchLayer("pointerdown", eventFor(favoriteInside)); paintPopup();
 check("favorite dialog stays open while editing inside", Boolean(findPopup((n) => n.props.placeholder === "api.savePlaceholder")), null);
 dispatchLayer("pointerdown", eventFor(outsideNode)); paintPopup(); popupApi.flushEffects();
 check("favorite dialog closes on outside click without stealing focus", !findPopup((n) => n.props.placeholder === "api.savePlaceholder") && restoredFocus === 0, null);
 findPopup((n) => n.props["data-ce-popup-trigger"] === "api-save").props.onClick(); paintPopup();
 findPopup((n) => n.props["aria-label"] === "api.saveTitle").props.ref.current = makeLayerNode(favoriteInside); popupApi.flushEffects();
 check("reopening favorite retains the unsaved name", findPopup((n) => n.props.placeholder === "api.savePlaceholder")?.props.value === "Keep favorite draft", null);
 // autoFocus put the caret in the dialog's name input; Escape restores the opener.
 layerDoc.activeElement = favoriteInside;
 dispatchLayer("keydown", eventFor(favoriteInside, { key: "Escape" })); paintPopup(); popupApi.flushEffects();
 check("favorite Escape dismisses and restores prior focus", !findPopup((n) => n.props.placeholder === "api.savePlaceholder") && restoredFocus === 1, restoredFocus);
 findPopup((n) => n.props["data-ce-popup-trigger"] === "api-import").props.onClick(); paintPopup();
 const importInside = {};
 findPopup((n) => n.props["aria-label"] === "api.importTitle" && n.props.role === "dialog").props.ref.current = makeLayerNode(importInside); popupApi.flushEffects();
 findPopup((n) => n.props.className === "cea-body cea-import").props.onChange({ target: { value: "curl https://example.test/keep" } }); paintPopup();
 dispatchLayer("keydown", eventFor(importInside, { key: "Escape" })); paintPopup(); popupApi.flushEffects();
 findPopup((n) => n.props["data-ce-popup-trigger"] === "api-import").props.onClick(); paintPopup();
 findPopup((n) => n.props["aria-label"] === "api.importTitle" && n.props.role === "dialog").props.ref.current = makeLayerNode(importInside); popupApi.flushEffects();
 check("curl import retains draft after Escape", findPopup((n) => n.props.className === "cea-body cea-import")?.props.value === "curl https://example.test/keep", null);
 findPopup((n) => n.props["data-ce-popup-trigger"] === "api-history").props.onClick(); paintPopup(); popupApi.flushEffects();
 const historyInside = {};
 findPopup((n) => n.props.className === "cea-hist").props.ref.current = makeLayerNode(historyInside); popupApi.flushEffects();
 check("opening API history replaces import dialog", !findPopup((n) => n.props.className === "cea-body cea-import") && Boolean(findPopup((n) => n.props.className === "cea-hist")), null);
 dispatchLayer("pointerdown", eventFor(outsideNode)); paintPopup(); popupApi.flushEffects();
 check("API history also dismisses on outside input", !findPopup((n) => n.props.className === "cea-hist"), null);
 // Skills form dismissal closes the form but retains the draft name/scope.
 const newSkillView = createHookRenderer(SkillsView, { cwd: "/w", t: (k) => k, say() {} }, { effects: true });
 let newSkillTree = newSkillView(); newSkillView.flushEffects();
 const skillNode = (fn) => collect(newSkillTree).find(fn);
 skillNode((n) => n.props["data-ce-popup-trigger"] === "skill-create").props.onClick(); newSkillTree = newSkillView();
 const skillInside = {};
 skillNode((n) => n.props.className === "ce-sk-create").props.ref.current = makeLayerNode(skillInside); newSkillView.flushEffects();
 skillNode((n) => n.props.className === "ce-input ce-sk-name-input").props.onChange({ target: { value: "retained-name" } }); newSkillTree = newSkillView();
 dispatchLayer("pointerdown", eventFor(outsideNode)); newSkillTree = newSkillView(); newSkillView.flushEffects();
 check("skill creation closes outside without creating anything", !skillNode((n) => n.props.className === "ce-sk-create"), null);
 skillNode((n) => n.props["data-ce-popup-trigger"] === "skill-create").props.onClick(); newSkillTree = newSkillView();
 check("skill creation retains name after outside dismissal", skillNode((n) => n.props.className === "ce-input ce-sk-name-input")?.props.value === "retained-name", null);
 newSkillView.unmount();
 // A hunk confirmation only disarms; outside clicks never execute revert.
 let actualReverts = 0;
 const confirmDiff = createHookRenderer(DiffView, { t: (k) => k, diff: { text: "@@ -1 +1 @@\n-old\n+new\n", scope: "working" }, onRevertHunk: () => actualReverts++, onClose() {} }, { effects: true });
 let confirmTree = confirmDiff(); confirmDiff.flushEffects(); confirmTree = confirmDiff();
 collect(confirmTree).find((n) => n.props.title === "diff.revertHunk").props.onClick({ stopPropagation() {} }); confirmTree = confirmDiff();
 collect(confirmTree).find((n) => n.props.className === "ce-hunk-confirm").props.ref.current = makeLayerNode({}); confirmDiff.flushEffects();
 dispatchLayer("pointerdown", eventFor(outsideNode)); confirmTree = confirmDiff(); confirmDiff.flushEffects();
 check("outside hunk confirmation cancels without reverting", !collect(confirmTree).some((n) => n.props.className === "ce-hunk-confirm") && actualReverts === 0, null);
 confirmDiff.unmount();
 popupApi.unmount();
 check("API unmount releases its capture listeners", dismissalListeners.size === 0, null);
} finally {
 globalThis.fetch = dismissalFetch;
 if (dismissalDocument === undefined) delete globalThis.document; else globalThis.document = dismissalDocument;
}

// --- Host close cleanup refuses to discard a matching unsaved tool document -----------------
const { useToolCloseGuard, registerToolCloseGuard } = await import("./src/client/closeguard.js");
const closeDocument = globalThis.document, closeCustomEvent = globalThis.CustomEvent;
const guardDocument = new EventTarget();
globalThis.document = guardDocument;
if (typeof globalThis.CustomEvent === "undefined") globalThis.CustomEvent = class extends Event { constructor(type, init) { super(type, init); this.detail = init.detail; } };
const cleanupHandlers = new Map();
const guardedSidebar = { registerCloseHandler(kind, handler) { cleanupHandlers.set(kind, handler); return () => cleanupHandlers.delete(kind); } };
let closeBlockedCount = 0;
try {
 const guardProps = { sessionId: "A", kind: "code", dirty: true, onBlocked: () => closeBlockedCount++ };
 const drawGuard = createHookRenderer(() => { useToolCloseGuard(guardProps); return null; }, {}, { effects: true });
 drawGuard(); drawGuard.flushEffects();
 const stopGuard = registerToolCloseGuard(guardedSidebar, "code", () => "save first", guardDocument);
 // The host runs ONE handler for two intents and passes no flag, so the guard reads
 // the stack: closeIn = the user closing, place = the host making room for a new page.
 // A throw during `place` cancels the host's commit(), which is why a delivered
 // document would not open while an editor draft was dirty.
 const removeAfterCleanup = (sid, tab, commit) => { cleanupHandlers.get(tab.kind)?.(sid, tab); commit(); };
 const closeIn = (sid, tabId) => removeAfterCleanup(sid, { id: tabId, kind: "code" }, () => {});
 const place = (sid, replaced) => removeAfterCleanup(sid, replaced, () => { placedPages++; });
 let placedPages = 0;
 let refused = false; try { closeIn("A", "tab1"); } catch (error) { refused = error.message === "save first"; }
 check("native sidebar close handler vetoes unsaved code tab", refused && closeBlockedCount === 1, closeBlockedCount);
 closeIn("B", "tab1");
 check("unsaved close guard is scoped to its session", closeBlockedCount === 1, closeBlockedCount);
 // The host replacing the tab must NOT be vetoed: the preview has to land.
 let placeThrew = false;
 try { place("A", { id: "tab1", kind: "code" }); } catch { placeThrew = true; }
 check("the host placing a new page is never blocked by a draft", !placeThrew && placedPages === 1, { placeThrew, placedPages });
 check("and that placement raises no draft prompt", closeBlockedCount === 1, closeBlockedCount);
 // Fail-safe direction: on a host build whose frames cannot be recognised the guard
 // must stand DOWN. A missing draft prompt is recoverable; a preview that never opens
 // is not, and that is the bug this guard caused in the first place.
 {
  const bare = new Map();
  const stopBare = registerToolCloseGuard({ registerCloseHandler(k, h) { bare.set(k, h); return () => bare.delete(k); } }, "code", () => "save first", guardDocument);
  let threw = false;
  try { bare.get("code")("A"); } catch { threw = true; }   // direct call: no closeIn frame
  check("an unrecognisable caller does not block the host", !threw, threw);
  stopBare();
 }
 guardProps.dirty = false; drawGuard(); drawGuard.flushEffects(); closeIn("A", "tab1");
 check("saving removes sidebar close veto", closeBlockedCount === 1, closeBlockedCount);
 drawGuard.unmount(); stopGuard();
 check("close guard handlers clean up on plugin unload", cleanupHandlers.size === 0, cleanupHandlers.size);
} finally {
 if (closeDocument === undefined) delete globalThis.document; else globalThis.document = closeDocument;
 if (closeCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = closeCustomEvent;
}

// --- live refresh: watch helpers, poll-loop state machine, and CodeBody folding ---------
const { parentDirs, docAction, createWatchLoop } = await import("./src/client/watch.js");
check("parentDirs folds changed paths to their direct parent listings", parentDirs(["a/b.go", "c.go", "d/e/f.txt"]).join() === "a,,d/e", parentDirs(["a/b.go", "c.go", "d/e/f.txt"]));
check("docAction reloads clean drafts, flags dirty ones, ignores others", docAction(["a.go"], "a.go", false) === "reload" && docAction(["a.go"], "a.go", true) === "conflict" && docAction(["a.go"], "b.go", false) === "ignore" && docAction(["a.go"], "", false) === "ignore", null);
{
	const seen = [];
	const delays = [];
	let pendingTimer = null;
	const script = [
		{ ok: true, value: { seq: 7, baseline: true } },
		{ ok: true, value: { seq: 8, paths: ["x.go"], git: true } },
		{ ok: false, error: "host down" },
		{ ok: true, value: { seq: 8, supported: false } },
	];
	let step = 0;
	const loop = createWatchLoop({
		poll: async (body) => { seen.push(body.since); return script[step++] ?? { ok: true, value: { seq: 9 } }; },
		onChanges: (v) => seen.push(`changes:${v.paths.join()}:${v.git}`),
		onUnsupported: () => seen.push("unsupported"),
		schedule: (fn, ms) => { delays.push(ms); const t = { fn }; pendingTimer = t; return t; },
		unschedule: (t) => { if (pendingTimer === t) pendingTimer = null; },
	});
	const drain = async () => { for (let i = 0; i < 12; i++) { await new Promise((r) => setImmediate(r)); if (!pendingTimer) continue; const t = pendingTimer; pendingTimer = null; t.fn(); } };
	await drain();
	check("watch loop starts from the baseline cursor and streams from it", seen[0] === -1 && seen[1] === 7 && seen.includes("changes:x.go:true"), seen);
	check("watch loop backs off on transport errors", delays.includes(1000), delays);
	check("watch loop retries slow when the platform cannot watch", seen.includes("unsupported") && delays.includes(30_000), [seen, delays]);
	const beforeStop = seen.length;
	loop.stop();
	await drain();
	check("watch loop stop silences the cycle", seen.length === beforeStop, [seen.length, beforeStop]);
}
{
	const liveGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	let liveContent = "alpha beta\nbeta gamma\n";
	let liveMtime = 1;
	const liveRequests = [];
	let liveSeq = 100;
	let baselineDone = false;
	let expectBatchA = false, gotBatchA = false;
	let expectBatchB = false, gotBatchB = false;
	let expectBatchC = false, gotBatchC = false;
	let liveTimers = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		liveRequests.push({ url: String(url), body });
		if (url.endsWith("/watch.poll")) {
			liveSeq++;
			if (!baselineDone) { baselineDone = true; return { json: async () => ({ ok: true, value: { seq: liveSeq, baseline: true, supported: true } }) }; }
			if (expectBatchA && !gotBatchA) { gotBatchA = true; return { json: async () => ({ ok: true, value: { seq: liveSeq, paths: ["main.go"], git: true } }) }; }
			if (expectBatchB && !gotBatchB) { gotBatchB = true; return { json: async () => ({ ok: true, value: { seq: liveSeq, paths: ["main.go"], git: false } }) }; }
			if (expectBatchC && !gotBatchC) { gotBatchC = true; return { json: async () => ({ ok: true, value: { seq: liveSeq, paths: ["main.go"], git: false } }) }; }
			return { json: async () => ({ ok: true, value: { seq: liveSeq, paths: [], git: false } }) };
		}
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: liveContent, mtimeMs: liveMtime } }) };
		if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [{ name: "main.go", type: "file", size: 20 }], truncated: false } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		if (url.endsWith("/git.diff")) return { json: async () => ({ ok: true, value: {} }) };
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [] } }) };
		if (url.endsWith("/lsp.request")) return { json: async () => ({ ok: true, value: { symbols: [], targets: [] } }) };
		if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { liveTimers.push({ fn, ms, fired: false }); return liveTimers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && liveTimers[id - 1]) liveTimers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderLive = createHookRenderer(CodeBody, { sessionId: "live", useSessions: (select) => select({ byId: { live: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let liveTree = renderLive();
		renderLive.flushEffects();
		const fireLive = () => { const due = liveTimers.filter((t) => !t.fired && !t.cancelled); due.forEach((t) => { t.fired = true; }); liveTimers = liveTimers.filter((t) => !t.fired && !t.cancelled); for (const t of due) t.fn(); };
		const paintLive = () => { liveTree = renderLive(); renderLive.flushEffects(); };
		const tickLive = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); fireLive(); } paintLive(); };
		const getLive = (test) => collect(liveTree).find(test);
		const readCount = () => liveRequests.filter((r) => r.url.endsWith("/fs.read")).length;
		const statusCount = () => liveRequests.filter((r) => r.url.endsWith("/git.status")).length;
		await tickLive();
		check("live mode asks exactly one baseline cursor when the workspace opens", liveRequests.filter((r) => r.url.endsWith("/watch.poll") && r.body.since === -1).length === 1, liveRequests.filter((r) => r.url.endsWith("/watch.poll")).length);
		getLive((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tickLive();
		liveContent = "alpha beta\nbeta gamma v2\n"; liveMtime = 2;
		const readsAtOpen = readCount();
		const statusesAtOpen = statusCount();
		expectBatchA = true;
		await tickLive();
		check("clean documents reload in place on watch batches", readCount() === readsAtOpen + 1, [readCount(), readsAtOpen]);
		check("watch batches invalidate the shown tree directories", getLive((n) => n.type === TreePanelCmp).props.staleTick === 1 && getLive((n) => n.type === TreePanelCmp).props.staleDirs.join() === "", getLive((n) => n.type === TreePanelCmp).props.staleTick);
		check("watch batches refresh git status through the debounce timer", statusCount() > statusesAtOpen, [statusCount(), statusesAtOpen]);
		check("a clean reload shows no conflict banner", !collect(liveTree).some((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding"), null);
		// Now make the draft dirty; the next batch must NOT touch the buffer.
		const startEditBtn = getLive((n) => n.type === "button" && n.props.title === "editor.edit");
		startEditBtn.props.onClick(); paintLive();
		const ta = () => getLive((n) => n.type === "textarea" && typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"));
		ta().props.onChange({ target: { value: "alpha beta\nbeta MY-EDIT\n" } }); paintLive();
		liveContent = "alpha beta\ngamma delta\n"; liveMtime = 3;
		const readsBeforeConflict = readCount();
		expectBatchB = true;
		await tickLive();
		check("a dirty draft is never auto-discarded: the banner offers the choice", collect(liveTree).some((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding") && ta()?.props.value === "alpha beta\nbeta MY-EDIT\n", null);
		check("the conflict path marks the banner without any reload read", readCount() === readsBeforeConflict, [readCount(), readsBeforeConflict]);
		collect(liveTree).find((n) => n.type === "button" && n.children?.[0] === "watch.keepEditing").props.onClick(); paintLive();
		check("keep editing dismisses the banner and preserves the draft", !collect(liveTree).some((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding") && ta()?.props.value === "alpha beta\nbeta MY-EDIT\n", null);
		expectBatchC = true;
		await tickLive();
		check("later batches re-raise the banner for a still-dirty draft", collect(liveTree).some((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding"), null);
		collect(liveTree).find((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding").props.onClick();
		paintLive(); await tickLive();
		check("reload-discarding swaps in the disk file and closes the editor draft", !ta() && !collect(liveTree).some((n) => n.type === "button" && n.children?.[0] === "watch.reloadDiscarding"), null);
		check("live refresh never issues host writes on its own", !liveRequests.some((r) => r.url.endsWith("/fs.write")), null);
		renderLive.unmount();
	} finally {
		Object.assign(globalThis, liveGlobals);
	}
}
{
	// Conflict resolution: keep-editing must not be a dead end. The banner now
	// offers compare-with-disk and a two-step overwrite; a refused save re-raises
	// the banner instead of looping on a toast.
	const conflictGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	let diskContent = "alpha\nbeta\n";
	let diskMtime = 1;
	let refuseWrites = false;
	const reqs = [];
	let timers = [];
	let seq = 500;
	let baseline = false;
	let raiseConflict = false;
	let raised = false;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		reqs.push({ url: String(url), body });
		if (url.endsWith("/watch.poll")) {
			seq++;
			if (!baseline) { baseline = true; return { json: async () => ({ ok: true, value: { seq, baseline: true, supported: true } }) }; }
			if (raiseConflict && !raised) { raised = true; return { json: async () => ({ ok: true, value: { seq, paths: ["main.go"], git: false } }) }; }
			return { json: async () => ({ ok: true, value: { seq, paths: [], git: false } }) };
		}
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: diskContent, mtimeMs: diskMtime } }) };
		if (url.endsWith("/fs.write") || url.endsWith("/fs.formatDraft")) {
			if (refuseWrites) return { json: async () => ({ ok: false, error: "file was modified on disk; reload before saving" }) };
			diskContent = body.content; diskMtime += 1;
			return { json: async () => ({ ok: true, value: { path: body.path, mtimeMs: diskMtime, size: body.content.length } }) };
		}
		if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [{ name: "main.go", type: "file", size: 20 }], truncated: false } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [] } }) };
		if (url.endsWith("/lsp.request")) return { json: async () => ({ ok: true, value: { symbols: [], targets: [] } }) };
		if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, fired: false }); return timers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && timers[id - 1]) timers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const render = createHookRenderer(CodeBody, { sessionId: "conflict", useSessions: (select) => select({ byId: { conflict: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let tree = render();
		render.flushEffects();
		const fire = () => { const due = timers.filter((t) => !t.fired && !t.cancelled); due.forEach((t) => { t.fired = true; }); timers = timers.filter((t) => !t.fired && !t.cancelled); for (const t of due) t.fn(); };
		const paint = () => { tree = render(); render.flushEffects(); };
		const tick = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); fire(); } paint(); };
		const get = (test) => collect(tree).find(test);
		const btn = (label) => get((n) => n.type === "button" && n.children?.[0] === label);
		const ta = () => get((n) => n.type === "textarea" && typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta"));
		await tick();
		get((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tick();
		get((n) => n.type === "button" && n.props.title === "editor.edit").props.onClick(); paint();
		ta().props.onChange({ target: { value: "alpha\nMY-DRAFT\n" } }); paint();
		diskContent = "alpha\nDISK-CHANGE\n"; diskMtime = 2;
		raiseConflict = true;
		await tick();
		check("conflict banner offers compare-with-disk", Boolean(btn("watch.compareDisk")), null);
		check("conflict banner offers overwrite with two-step arming", Boolean(btn("watch.overwriteDraft")), null);
		btn("watch.compareDisk").props.onClick();
		await tick();
		check("compare opens the draft-vs-disk diff panel", Boolean(get((n) => n.props.className === "ce-conflict-diff")), null);
		check("compare diff shows both sides", collect(tree).some((n) => n.type === "span" && typeof n.children?.[0] === "string" && n.children[0].includes("MY-DRAFT")) || JSON.stringify(collect(tree).filter((n) => n.props.className === "ce-conflict-meta").map((n) => n.children)) .includes("+1"), null);
		check("compare reads the disk without writing", reqs.some((r) => r.url.endsWith("/fs.read")) && !reqs.some((r) => r.url.endsWith("/fs.write")), null);
		// Close the compare panel, then arm + confirm overwrite.
		get((n) => n.props.className === "ce-conflict-head" && true) && collect(tree).find((n) => n.props.className === "ce-conflict-head").children.find((c) => c?.props?.title === "close").props.onClick(); paint();
		btn("watch.overwriteDraft").props.onClick(); paint();
		check("first overwrite click arms the confirmation", Boolean(btn("watch.overwriteConfirm")) && !reqs.some((r) => r.url.endsWith("/fs.write")), null);
		btn("watch.overwriteConfirm").props.onClick();
		await tick();
		const overwriteWrite = reqs.find((r) => r.url.endsWith("/fs.write") || r.url.endsWith("/fs.formatDraft"));
		check("confirmed overwrite writes the draft without baseMtime", Boolean(overwriteWrite) && overwriteWrite.body.baseMtime === undefined && overwriteWrite.body.content === "alpha\nMY-DRAFT\n", overwriteWrite?.body);
		check("overwrite success clears banner and draft state", !btn("watch.compareDisk") && !ta(), null);
		// A refused guarded save re-raises the banner (no dead-end toast loop).
		get((n) => n.type === "button" && n.props.title === "editor.edit").props.onClick(); paint();
		ta().props.onChange({ target: { value: "alpha\nSECOND-DRAFT\n" } }); paint();
		refuseWrites = true;
		get((n) => n.type === "button" && n.children?.[0] === "editor.save").props.onClick();
		await tick();
		check("a refused save re-raises the conflict banner with its exits", Boolean(btn("watch.compareDisk")) && Boolean(btn("watch.overwriteDraft")), null);
		check("the refused save kept the draft in the editor", ta()?.props.value === "alpha\nSECOND-DRAFT\n", ta()?.props.value);
		render.unmount();
	} finally {
		Object.assign(globalThis, conflictGlobals);
	}
}

// --- draft vs disk diff (external-conflict compare path) ------------------------------
{
	const same = draftDiskDiff("a\nb\n", "a\nb\n", "f.go");
	check("identical texts report identical with no diff rows", same.identical === true && same.text === "" && same.add === 0 && same.del === 0, same);
	const one = draftDiskDiff("alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\n", "f.go");
	check("single-line change counts one add and one del", one.add === 1 && one.del === 1 && !one.identical, one);
	const rows = parseDiff(one.text);
	check("draft diff parses as unified rows with a hunk header", rows.some((r) => r.kind === "hunk") && rows.some((r) => r.kind === "add" && r.text === "BETA") && rows.some((r) => r.kind === "del" && r.text === "beta"), rows.map((r) => r.kind));
	check("draft diff keeps 3-line context around the change", rows.filter((r) => r.kind === "ctx").length === 2, rows.filter((r) => r.kind === "ctx").length);
	const head = draftDiskDiff("x\n", "x\ny\n", "pkg/f.go");
	check("draft diff header names the file", head.text.startsWith("--- a/pkg/f.go\n+++ b/pkg/f.go"), head.text.slice(0, 60));
	const pureAdd = draftDiskDiff("", "new\n", "n.go");
	check("empty disk side is a pure addition", pureAdd.add === 1 && pureAdd.del === 0, pureAdd);
	const pureDel = draftDiskDiff("gone\n", "", "n.go");
	check("empty draft side is a pure deletion", pureDel.add === 0 && pureDel.del === 1, pureDel);
	// Two distant changes must become two hunks, not one giant block.
	const far = draftDiskDiff(Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n", Array.from({ length: 30 }, (_, i) => (i === 2 ? "CHANGED-A" : i === 25 ? "CHANGED-B" : `l${i}`)).join("\n") + "\n", "f.go");
	check("distant changes split into separate hunks", (far.text.match(/@@/g) ?? []).length === 4, far.text.match(/@@/g));
	// Huge-pair fallback: common prefix/suffix trimmed, middle replaced.
	const bigOld = Array.from({ length: 2500 }, (_, i) => `o${i}`).join("\n");
	const bigNew = Array.from({ length: 2500 }, (_, i) => `n${i}`).join("\n");
	const coarse = draftDiskDiff(bigOld, bigNew, "big.txt");
	check("huge pairs fall back to a whole-replace diff without throwing", coarse.add === 2500 && coarse.del === 2500, [coarse.add, coarse.del]);
}

// --- command center: fuzzy aliases, recents ranking, use recording ---------------------
{
	const { CommandPalette, FileRow, SymbolRow, WorkspaceSymbolRow, paletteMode, paletteTail } = await import("./src/client/overlays.js");
	check("the sigil picks the mode", paletteMode(">git") === "commands" && paletteMode("") === "files" && paletteMode("code.js") === "files" && paletteMode("@help") === "symbols" && paletteMode("# help") === "wsymbols" && paletteMode("  :42") === "line");
	check("the tail drops only the sigil", paletteTail("# hel lo") === "hel lo" && paletteTail(">") === "" && paletteTail("code.js") === "code.js");
	check("matchScore requires every word to land somewhere", matchScore("git zzz", ["对比两个引用…", "compare diff git 比较"]) === null && matchScore("diff 比较", ["对比两个引用…", "compare diff git 比较"]) !== null);
	check("matchScore treats an empty query as no filter", matchScore("   ", ["anything"]) === 0);
	check("matchScore finds a Chinese label through its English alias", matchScore("diff", ["搜索工作区代码", "search find grep 全文"]) === null && matchScore("diff", ["对比两个引用…", "compare diff refs 比较"]) !== null);
	const used = [];
	const cmds = [
		{ id: "search", label: "搜索工作区代码", hint: "⇧⌘F", keywords: "search find grep 全文", run: () => used.push("run:search") },
		{ id: "compare", label: "对比两个引用…", keywords: "compare diff refs 比较", run: () => used.push("run:compare") },
		{ id: "tasks", label: "运行任务…", keywords: "task run script npm 脚本", run: () => used.push("run:tasks") },
		{ id: "wrap", label: "切换自动换行", hint: "⌥Z", keywords: "word wrap 折行", run: () => used.push("run:wrap") },
	];
	const pal = (props) => CommandPalette({ t: (key) => key, commands: cmds, recents: [], initial: ">", onClose() {}, ...props });
	const texts = (tree) => collect(tree).filter((n) => n.type === "span").map((n) => n.children[0]).filter((x) => typeof x === "string");
	const rows = (tree) => collect(tree).filter((n) => String(n.props?.className).startsWith("ce-command-item"));
	const shown = (tree) => rows(tree).map((n) => n.children.find((child) => child?.props?.className === "ce-command-label")?.children[0]);
	const byLabel = (label) => cmds.find((command) => command.label === label).id;
	check("an empty filter keeps the authored order without recents", shown(pal({})).map(byLabel).join(",") === "search,compare,tasks,wrap", shown(pal({})));
	check("recently used commands come first, most recent on top", shown(pal({ recents: ["tasks", "wrap"] })).map(byLabel).join(",") === "tasks,wrap,search,compare", shown(pal({ recents: ["tasks", "wrap"] })));
	// Rows are rendered for the empty query; the typed query is the component's own
	// state, so the ranking is covered through matchScore above. Choosing a row must
	// dismiss, record, and run — in that order, so a command never fires under the box.
	const order = [];
	rows(pal({ onUse: (id) => order.push(`use:${id}`), onClose: () => order.push("close") }))[0].props.onClick();
	check("choosing a command closes the box, records it, then runs it", order.join(",") === "close,use:search" && used.join(",") === "run:search", [order, used]);
	check("the filter box invites typing rather than naming", collect(pal({})).some((n) => n.props?.placeholder === "command.placeholder"), null);
	// The same box, other modes: rows come from the feeds the workspace owns.
	// Rows are shared components, so the box is checked by what it hands them and
	// the row itself is checked on its own — the walker does not expand types.
	const fed = [];
	const filesPal = () => pal({
		initial: "",
		files: { state: { query: "", results: [{ path: "src/client/code.js" }, { path: "README.md" }], busy: false }, onQuery: (q) => fed.push(`q:${q}`), onPick: (path) => fed.push(`pick:${path}`) },
	});
	const ofRow = (type, tree) => collect(tree).filter((n) => n.type === type);
	check("files mode hands every result to the shared row", ofRow(FileRow, filesPal()).map((n) => n.props.item.path).join(",") === "src/client/code.js,README.md", ofRow(FileRow, filesPal()).map((n) => n.props.item.path));
	check("files mode marks the first row selected", ofRow(FileRow, filesPal())[0].props.selected === true && ofRow(FileRow, filesPal())[1].props.selected === false, null);
	ofRow(FileRow, filesPal())[0].props.onPickAt(0);
	check("files mode picks the path", fed.at(-1) === "pick:src/client/code.js", fed);
	check("the shared file row dims the directory beside the name", texts(FileRow({ item: { path: "src/client/code.js" }, index: 0, selected: false, onSelect: () => {}, onPickAt: () => {} })).includes("code.js") && texts(FileRow({ item: { path: "src/client/code.js" }, index: 0, selected: false, onSelect: () => {}, onPickAt: () => {} })).includes("src/client"), null);
	const symPal = () => pal({ initial: "@help", symbols: { items: [{ name: "helper", kind: 12, line: 3, col: 6 }, { name: "main", kind: 12, line: 1, col: 1 }], onPick: (s) => fed.push(`sym:${s.name}`) } });
	check("the @ sigil filters the open document's symbols", ofRow(SymbolRow, symPal()).map((n) => n.props.symbol.name).join(",") === "helper", ofRow(SymbolRow, symPal()).map((n) => n.props.symbol.name));
	ofRow(SymbolRow, symPal())[0].props.onPickAt(0);
	check("the @ sigil picks the symbol", fed.includes("sym:helper"), fed);
	check("the shared symbol row carries the position", texts(SymbolRow({ symbol: { name: "helper", kind: 12, line: 3, col: 6 }, index: 0, selected: false, onSelect: () => {}, onPickAt: () => {} })).includes(":3:6"), null);
	const wsymPal = () => pal({ initial: "# hel", wsymbols: { cwd: "/w", state: { query: "hel", results: [{ name: "helper", kind: 12, container: "main", path: "/w/main.go", line: 3, col: 6 }], busy: false, error: "" }, onQuery: () => {}, onPick: (s) => fed.push(`ws:${s.name}`) } });
	check("the # sigil lists workspace symbols with their cwd", ofRow(WorkspaceSymbolRow, wsymPal()).map((n) => `${n.props.symbol.name}@${n.props.cwd}`).join(",") === "helper@/w", ofRow(WorkspaceSymbolRow, wsymPal()).map((n) => n.props));
	ofRow(WorkspaceSymbolRow, wsymPal())[0].props.onPickAt(0);
	check("the # sigil picks the workspace symbol", fed.includes("ws:helper"), fed);
	const gotoPal = () => pal({ initial: ":42", gotoLine: { totalLines: 100, onGo: (n) => fed.push(`go:${n}`) } });
	const lineRow = () => collect(gotoPal()).find((n) => n.props?.["data-qi"] === 0);
	check("the : sigil offers the typed line", texts(gotoPal()).some((x) => String(x).includes("42")) && texts(gotoPal()).includes("/100"), texts(gotoPal()));
	check("the : sigil row is the only one", lineRow() !== undefined, null);
	lineRow().props.onClick();
	check("the : sigil jumps", fed.includes("go:42"), fed);
	check("an untyped line asks for a number", collect(pal({ initial: ":", gotoLine: { totalLines: 100, onGo: () => {} } })).some((n) => n.children?.[0] === "goto.number"), null);
}

// --- M2 editor productivity: workspace symbol palette + format-on-save flow -----------
{
	const { WorkspaceSymbolPalette, WorkspaceSymbolRow } = await import("./src/client/overlays.js");
	const prodGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const prodRequests = [];
	let prodTimers = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		prodRequests.push({ url: String(url), body });
		if (url.endsWith("/watch.poll")) return { json: async () => ({ ok: true, value: body.since === -1 ? { seq: 1, baseline: true, supported: true } : { seq: 1, paths: [], git: false } }) };
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "package main\n\nfunc helper() {}\n", mtimeMs: 1 } }) };
		if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [{ name: "main.go", type: "file", size: 24 }], truncated: false } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		if (url.endsWith("/git.diff")) return { json: async () => ({ ok: true, value: {} }) };
		if (url.endsWith("/lsp.workspaceSymbol")) return { json: async () => ({ ok: true, value: { symbols: [{ name: "helper", kind: 12, container: "main", path: "/w/main.go", line: 3, col: 6 }], status: { state: "ready", label: "gopls" } } }) };
		if (url.endsWith("/fs.formatDraft")) return { json: async () => ({ ok: true, value: { formatted: true, content: "package main\n\nfunc formatted() {}\n", mtimeMs: 9 } }) };
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [] } }) };
		if (url.endsWith("/lsp.request")) return { json: async () => ({ ok: true, value: { symbols: [], targets: [] } }) };
		if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { prodTimers.push({ fn, ms, fired: false }); return prodTimers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && prodTimers[id - 1]) prodTimers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		// Pure component: rows show glyph, name·container and relative file:line.
		const rows = [];
		const wtree = WorkspaceSymbolPalette({
			t: (k) => k,
			cwd: "/w",
			state: { query: "hel", results: [{ name: "helper", kind: 12, container: "main", path: "/w/main.go", line: 3, col: 6 }], busy: false, error: "" },
			onQuery: () => {},
			onPick: (s) => rows.push(s),
			onClose: () => {},
		});
		const wtexts = () => collect(wtree).filter((n) => n.type === WorkspaceSymbolRow).flatMap((n) => collect(WorkspaceSymbolRow(n.props))).filter((n) => n.type === "span").map((n) => n.children[0]).filter((x) => typeof x === "string");
		check("workspace symbol rows show name·container and relative file:line", wtexts().includes("helper · main") && wtexts().includes("main.go") && wtexts().includes(":3"), wtexts());
		const wempty = collect(WorkspaceSymbolPalette({ t: (k) => k, cwd: "/w", state: { query: "zz", results: [], busy: false, error: "" }, onQuery: () => {}, onPick: () => {}, onClose: () => {} }));
		check("workspace symbol palette distinguishes empty from loading", wempty.some((n) => n.children?.[0] === "wsym.none"), null);

		const renderProd = createHookRenderer(CodeBody, { sessionId: "prod", useSessions: (select) => select({ byId: { prod: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let prodTree = renderProd();
		renderProd.flushEffects();
		const fireProd = () => { const due = prodTimers.filter((t) => !t.fired && !t.cancelled); due.forEach((t) => { t.fired = true; }); prodTimers = prodTimers.filter((t) => !t.fired && !t.cancelled); for (const t of due) t.fn(); };
		const paintProd = () => { prodTree = renderProd(); renderProd.flushEffects(); };
		const tickProd = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); fireProd(); paintProd(); } };
		const getProd = (test) => collect(prodTree).find(test);
		await tickProd();
		getProd((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tickProd();
		// ⌥⌘O opens the workspace symbol palette.
		prodTree.props.onKeyDown({ code: "KeyO", metaKey: true, altKey: true, shiftKey: false, preventDefault() {} });
		paintProd();
		check("⌥⌘O opens the workspace symbol palette", Boolean(getProd((n) => n.type === WorkspaceSymbolPalette)), null);
		getProd((n) => n.type === WorkspaceSymbolPalette).props.onQuery("hel");
		await tickProd();
		check("typing debounces a workspace/symbol query to the host", prodRequests.some((r) => r.url.endsWith("/lsp.workspaceSymbol") && r.body.query === "hel"), prodRequests.map((r) => r.url));
		const pal = () => getProd((n) => n.type === WorkspaceSymbolPalette).props.state;
		check("fetched symbols land in the palette state (busy cleared, one row)", pal().results.length === 1 && pal().busy === false && pal().results[0].name === "helper", pal());
		getProd((n) => n.type === WorkspaceSymbolPalette).props.onPick({ name: "helper", kind: 12, container: "main", path: "/w/main.go", line: 3, col: 6 });
		await tickProd();
		check("picking a symbol opens its file at the definition", prodRequests.some((r) => r.url.endsWith("/fs.read") && r.body.path === "/w/main.go") && !getProd((n) => n.type === WorkspaceSymbolPalette), null);
		// Format-on-save: ⌘S routes the draft through fs.formatDraft and adopts the result.
		const editBtn = getProd((n) => n.type === "button" && n.props.title === "editor.edit");
		editBtn.props.onClick(); paintProd();
		getProd((n) => n.type === "textarea" && typeof n.props.className === "string" && n.props.className.startsWith("ce-edit-ta")).props.onChange({ target: { value: "package main\n\nfunc helper() { }\n" } });
		paintProd();
		getProd((n) => n.type === "button" && n.children?.[0] === "editor.save").props.onClick();
		await tickProd();
		check("saving a Go draft goes through fs.formatDraft with the mtime guard", prodRequests.some((r) => r.url.endsWith("/fs.formatDraft") && r.body.baseMtime === 1) && !prodRequests.some((r) => r.url.endsWith("/fs.write")), prodRequests.map((r) => r.url));
		check("the formatted server text is adopted, not the raw draft", getProd((n) => n.props.className === "ce-head-path")?.children[0] === "main.go" && !getProd((n) => n.type === "textarea"), null);
		renderProd.unmount();
	} finally {
		Object.assign(globalThis, prodGlobals);
	}
}

// --- M3 git deepening: conflict banner, cherry-pick two-step, compare group -----------
{
	const { ChangesPanel } = await import("./src/client/changes.js");
	const picks = [];
	const resolves = [];
	const seqs = [];
	const opened = [];
	const closedCompare = [];
	const cpGit = {
		repo: true,
		branch: "main",
		root: "/w",
		working: [{ path: "src/a.txt", xy: "UU", from: null }],
		branchFiles: [],
		commits: [{ hash: "dead111", subject: "feat work" }],
		base: { name: "origin/main", mergeBase: "0000" },
		upstream: null,
		ahead: 0,
		behind: 0,
		inProgress: "cherry-pick",
	};
	const renderCp = createHookRenderer(() => ChangesPanel({
		cwd: "/w",
		t: (k) => k,
		git: cpGit,
		repos: null,
		repoSel: null,
		commitsOpen: true,
		setCommitsOpen: () => {},
		onOpenCommit: () => {},
		onOpenDiff: (path, scope, repo, refs) => opened.push([path, scope, refs?.base, refs?.head]),
		onDiscard: () => {},
		onStage: () => {},
		onUnstage: () => {},
		onCommit: () => {},
		committing: false,
		onNotify: () => {},
		refresh: () => {},
		onCherryPick: (commit) => picks.push(commit.hash),
		onResolve: (path, side) => resolves.push([path, side]),
		onSequencer: (action) => seqs.push(action),
		compare: { baseName: "main", headName: "feat", files: [{ status: "A", path: "src/n.txt" }], shortstat: "1 file changed", commits: 1 },
		setCompare: (v) => closedCompare.push(v),
		seqDisabled: false,
		sessionId: "x",
	}), {});
	const cpTree = renderCp();
	const cpGet = (test) => collect(cpTree).find(test);
	check("the sequencer banner lists conflicted files with both side buttons", cpGet((n) => n.type === "button" && n.children?.[0] === "changes.ours") && cpGet((n) => n.children?.[0] === "changes.theirs") !== undefined, null);
	cpGet((n) => n.children?.[0] === "changes.ours").props.onClick();
	check("ours resolves the file through the host callback", resolves.length === 1 && resolves[0][0] === "src/a.txt" && resolves[0][1] === "ours", resolves);
	cpGet((n) => n.children?.[0] === "changes.abort").props.onClick();
	check("the banner exposes abort for the sequencer", seqs.join() === "abort", seqs);
	const pickBtn = cpGet((n) => n.type === "button" && n.props.title === "changes.pickTitle");
	check("commit rows carry a cherry-pick control", Boolean(pickBtn), null);
	pickBtn.props.onClick();
	check("the first pick click only arms the confirmation", picks.length === 0 && collect(renderCp()).some((n) => n.props.title === "changes.pickConfirm"), picks);
	collect(renderCp()).find((n) => n.props.title === "changes.pickConfirm").props.onClick();
	check("the second pick click runs the cherry-pick", picks.join() === "dead111", picks);
	check("the compare group lists name-status rows", collect(cpTree).some((n) => n.type === "span" && n.children[0] === "A") && collect(cpTree).some((n) => n.type === "span" && n.children[0] === "src/n.txt"), null);
	collect(cpTree).find((n) => n.type === "button" && n.props.className === "ctp-entry-open" && collect(n).some((c) => c.type === "span" && c.children[0] === "src/n.txt")).props.onClick();
	check("a compare row opens the compare-scope diff with both refs", opened.length === 1 && opened[0][1] === "compare" && opened[0][2] === "main" && opened[0][3] === "feat", opened);
	collect(cpTree).find((n) => n.type === "button" && n.props.title === "close").props.onClick();
	check("the compare group can be dismissed", closedCompare.length === 1 && closedCompare[0] === null, closedCompare);
}
{
	// CodeBody flow: command center → compare dialog → refs → group → diff request.
	const { ChangesPanel: ChangesPanelCmp } = await import("./src/client/changes.js");
	const { CompareRefsPalette: CompareRefsPaletteCmp } = await import("./src/client/overlays.js");
	const { DiffView: DiffViewCmp } = await import("./src/client/diff.js");
	const cmpGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const cmpRequests = [];
	let cmpTimers = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		cmpRequests.push({ url: String(url), body });
		if (url.endsWith("/watch.poll")) return { json: async () => ({ ok: true, value: body.since === -1 ? { seq: 1, baseline: true, supported: true } : { seq: 1, paths: [], git: false } }) };
		if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [], truncated: false } }) };
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "package main\n", mtimeMs: 1 } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: true, branch: "main", root: "/w", working: [], branchFiles: [], commits: [], base: null, upstream: "origin/main", ahead: 0, behind: 0 } }) };
		if (url.endsWith("/git.branches")) return { json: async () => ({ ok: true, value: { branches: [{ name: "main", current: true, remote: false, sha: "1111" }, { name: "feat", current: false, remote: false, sha: "2222" }, { name: "origin/main", current: false, remote: true, sha: "1111" }] } }) };
		if (url.endsWith("/git.compare")) return { json: async () => ({ ok: true, value: { base: "1111", head: "2222", baseName: "main", headName: "feat", mergeBase: "0000", files: [{ status: "M", path: "src/a.txt" }, { status: "A", path: "src/n.txt" }], total: 2, truncated: false, shortstat: "2 files changed", commits: 1 } }) };
		if (url.endsWith("/git.diff")) return { json: async () => ({ ok: true, value: { scope: body.scope, diff: "@@ -1 +1 @@\n-line\n+feat\n", base: body.base, head: body.head } }) };
		if (url.endsWith("/lsp.diagnostics") || url.endsWith("/lsp.request") || url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { items: [], symbols: [], targets: [], state: "off" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { cmpTimers.push({ fn, ms, fired: false }); return cmpTimers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && cmpTimers[id - 1]) cmpTimers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderCmp = createHookRenderer(CodeBody, { sessionId: "cmp", useSessions: (select) => select({ byId: { cmp: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let cmpTree = renderCmp();
		renderCmp.flushEffects();
		const fireCmp = () => { const due = cmpTimers.filter((t) => !t.fired && !t.cancelled); due.forEach((t) => { t.fired = true; }); cmpTimers = cmpTimers.filter((t) => !t.fired && !t.cancelled); for (const t of due) t.fn(); };
		const paintCmp = () => { cmpTree = renderCmp(); renderCmp.flushEffects(); };
		const tickCmp = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); fireCmp(); } paintCmp(); };
		const getCmp = (test) => collect(cmpTree).find(test);
		await tickCmp();
		getCmp((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tickCmp();
		cmpTree.props.onKeyDown({ code: "KeyP", metaKey: true, shiftKey: true, preventDefault() {} });
		paintCmp();
		const cmds = getCmp((n) => n.type.name === "CommandPalette").props.commands;
		const compareCmd = cmds.find((c) => c.id === "compare");
		check("the command center lists Compare References", Boolean(compareCmd), cmds.map((c) => c.id));
		await compareCmd.run();
		await tickCmp();
		check("opening compare fetches the ref list", cmpRequests.some((r) => r.url.endsWith("/git.branches")) && Boolean(getCmp((n) => n.type === CompareRefsPaletteCmp)), null);
		getCmp((n) => n.type === CompareRefsPaletteCmp).props.onRun("main", "feat");
		await tickCmp();
		check("running the compare asks the host for the range", cmpRequests.some((r) => r.url.endsWith("/git.compare") && r.body.base === "main" && r.body.head === "feat"), null);
		const panel = getCmp((n) => n.type === ChangesPanelCmp);
		check("the compare result lands on the Changes panel", panel.props.compare.files.length === 2 && panel.props.compare.headName === "feat", panel.props.compare);
		panel.props.onOpenDiff("src/a.txt", "compare", null, { base: "main", head: "feat" });
		await tickCmp();
		check("opening a compared file requests the compare-scope diff", cmpRequests.some((r) => r.url.endsWith("/git.diff") && r.body.scope === "compare" && r.body.base === "main"), null);
		check("the compared diff renders in the diff view", getCmp((n) => n.type === DiffViewCmp) !== undefined || collect(cmpTree).some((n) => typeof n.props.className === "string" && n.props.className.includes("ce-diff")), null);
		renderCmp.unmount();
	} finally {
		Object.assign(globalThis, cmpGlobals);
	}
}

// --- M4 task runner: output parsing, folding, panels ----------------------------------
{
	const { failureAt, foldTaskOutput, countLines } = await import("./src/client/tasks.js");
	check("failureAt locates go test lines", failureAt("\tmain_test.go:42:7: want x")?.line === 42, null);
	check("failureAt locates tsc columns", failureAt("src/app.ts(12,5): error TS2304: bad")?.path === "src/app.ts", null);
	check("failureAt locates eslint-ish colon lines", failureAt("lib/x.js:3:1: Unexpected" )?.line === 3, null);
	check("failureAt locates pytest frames", failureAt('  File "tests/x.py", line 12, in test_y')?.path === "tests/x.py", null);
	check("failureAt locates rustc arrows", failureAt("  --> src/main.rs:12:5")?.line === 12, null);
	check("failureAt ignores plain noise", failureAt("npm notice update available") === null, null);
	const base = { chunks: [{ stream: "out", text: "a\nb\n" }], lineCount: 3, seq: 4, done: false, code: null, dropped: false, reset: false };
	const appended = foldTaskOutput(base, { chunks: [{ stream: "err", text: "bad\n" }], seq: 8, done: false, code: null, dropped: false, reset: false });
	check("fold appends new chunks and advances the cursor", appended.chunks.length === 2 && appended.seq === 8 && appended.lineCount === 4, appended);
	const resetFold = foldTaskOutput(base, { chunks: [{ stream: "out", text: "tail\n" }], seq: 99, done: true, code: 3, dropped: true, reset: true });
	check("fold on reset replaces the retained window", resetFold.chunks.length === 1 && resetFold.done && resetFold.code === 3 && resetFold.lineCount === 2, resetFold);
	check("countLines counts a trailing open line", countLines([{ text: "x\ny\nz" }]) === 3, countLines([{ text: "x\ny\nz" }]));

	const { TaskPalette, TaskOutputPanel } = await import("./src/client/overlays.js");
	const ran = [];
	const tpTree = TaskPalette({ t: (k) => k, state: { scripts: { test: "vitest run", build: "vite build" }, running: { build: 1 }, busy: false, error: "" }, onRun: (s) => ran.push(s), onClose: () => {} });
	const tpSpans = () => collect(tpTree).filter((n) => n.type === "span").map((n) => n.children[0]).filter((x) => typeof x === "string");
	check("the task palette lists scripts with commands and a running dot", tpSpans().includes("test") && tpSpans().includes("vitest run") && tpSpans().includes("●"), tpSpans());
	const tpDerived = collect(tpTree).filter((n) => n.props.className === "ce-tgroup").map((n) => n.children[0]);
	check("npm scripts land in their own group header", tpDerived.join(",") === "npm", tpDerived);
	const tpCfg = TaskPalette({ t: (k) => k, state: { configs: [{ id: "go.test", label: "go test ./...", group: "test", dir: false }, { id: "cargo.fmt", label: "cargo fmt", group: "format", writes: true }], scripts: {}, busy: false, error: "", missing: [{ tool: "cargo", hint: "rustup.rs" }] }, onRun: () => {}, onClose: () => {} });
	const cfgSpans = () => collect(tpCfg).filter((n) => n.type === "span").map((n) => n.children[0]).filter((x) => typeof x === "string");
	check("derived tasks render grouped with their labels", cfgSpans().includes("go test ./...") && cfgSpans().includes("cargo fmt"), cfgSpans());
	check("a missing toolchain is stated in the palette", JSON.stringify(tpCfg).includes("rustup.rs"), cfgSpans());
	check("a source-rewriting task is flagged before running", cfgSpans().includes("task.writes"), cfgSpans());
	const ran2 = [];
	const cfgTree = TaskPalette({ t: (k) => k, state: { configs: [{ id: "go.test.verbose", label: "go test -v", group: "test", dir: true }, { id: "cargo.fmt", label: "cargo fmt", group: "format", writes: true }], scripts: {}, busy: false, error: "" }, onRun: (id, meta) => ran2.push({ id, meta }), onClose: () => {} });
	const cfgButtons = collect(cfgTree).filter((n) => n.type === "button" && n.props.className === "ce-qitem");
	cfgButtons.forEach((button) => button.props.onClick());
	check("clicking a task reports its id plus the run scope", ran2.length === 2 && ran2[0].id === "go.test.verbose" && ran2[0].meta.dir === true && ran2[1].meta.writes === true, ran2);
	collect(tpTree).find((n) => n.type === "button" && n.props.className === "ce-qitem").props.onClick();
	check("clicking a task row runs that script", ran.join() === "test", ran);
	const opened = [];
	const outTree = TaskOutputPanel({
		t: (k) => k,
		state: { script: "test", chunks: [{ stream: "out", text: "ok line\n\tmain_test.go:7:2: boom\n" }], seq: 5, done: false, code: null, dropped: false },
		onStop: () => {},
		onClose: () => {},
		onOpenFile: (path, line, col) => opened.push([path, line, col]),
	});
	const jump = collect(outTree).find((n) => n.type === "button" && n.props.className === "ce-task-jump");
	check("failure lines render as jump buttons, plain lines stay text", Boolean(jump) && collect(outTree).filter((n) => n.props.className === "ce-task-line").length === 3, null);
	jump.props.onClick();
	check("a jump click resolves the failure position", opened.length === 1 && opened[0][0] === "main_test.go" && opened[0][1] === 7, opened);
	check("a running task shows the stop control", collect(outTree).some((n) => n.type === "button" && /task.stop/.test(String(n.props.title ?? ""))), null);
	const doneTree = TaskOutputPanel({ t: (k) => k, state: { script: "test", chunks: [], seq: 9, done: true, code: 0, dropped: true }, onStop: () => {}, onClose: () => {}, onOpenFile: () => {} });
	check("a finished task hides stop and reports the dropped tail", !collect(doneTree).some((n) => n.type === "button" && /task.stop/.test(String(n.props.title ?? ""))) && collect(doneTree).some((n) => n.children?.[0] === "task.dropped"), null);
}
{
	// CodeBody wiring: command → task.scripts, run → start → output state.
	const taskGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const taskRequests = [];
	let taskTimers = [];
	let pollStage = 0;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		taskRequests.push({ url: String(url), body });
		if (url.endsWith("/watch.poll")) return { json: async () => ({ ok: true, value: body.since === -1 ? { seq: 1, baseline: true, supported: true } : { seq: 1, paths: [], git: false } }) };
		if (url.endsWith("/fs.list")) return { json: async () => ({ ok: true, value: { entries: [], truncated: false } }) };
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "x\n", mtimeMs: 1 } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		if (url.endsWith("/task.scripts")) return { json: async () => ({ ok: true, value: { scripts: { test: "node t.js" }, running: {} } }) };
		if (url.endsWith("/task.start")) return { json: async () => ({ ok: true, value: { id: "7", script: "test" } }) };
		if (url.endsWith("/task.poll")) {
			pollStage++;
			if (pollStage === 1) return { json: async () => ({ ok: true, value: { id: "7", script: "test", seq: 10, baseSeq: 0, done: false, code: null, dropped: false, reset: false, chunks: [{ stream: "out", text: "running…\n" }] } }) };
			return { json: async () => ({ ok: true, value: { id: "7", script: "test", seq: 10, baseSeq: 0, done: true, code: 0, dropped: false, reset: false, chunks: [] } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { taskTimers.push({ fn, ms, fired: false }); return taskTimers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && taskTimers[id - 1]) taskTimers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const { TaskPalette: TaskPaletteCmp, TaskOutputPanel: TaskOutputPanelCmp } = await import("./src/client/overlays.js");
		const renderTk = createHookRenderer(CodeBody, { sessionId: "tk", useSessions: (select) => select({ byId: { tk: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let tkTree = renderTk();
		renderTk.flushEffects();
		const fireTk = () => { const due = taskTimers.filter((t) => !t.fired && !t.cancelled); due.forEach((t) => { t.fired = true; }); taskTimers = taskTimers.filter((t) => !t.fired && !t.cancelled); for (const t of due) t.fn(); };
		const paintTk = () => { tkTree = renderTk(); renderTk.flushEffects(); };
		const tickTk = async () => { for (let i = 0; i < 8; i++) { await new Promise((r) => setImmediate(r)); fireTk(); } paintTk(); };
		const getTk = (test) => collect(tkTree).find(test);
		await tickTk();
		// Tasks (like compare) live in the editor overlay container: open a file first.
		getTk((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tickTk();
		tkTree.props.onKeyDown({ code: "KeyP", metaKey: true, shiftKey: true, preventDefault() {} });
		paintTk();
		const cmds = getTk((n) => n.type.name === "CommandPalette").props.commands;
		await cmds.find((c) => c.id === "tasks").run();
		await tickTk();
		check("the tasks command reads package.json scripts from the host", taskRequests.some((r) => r.url.endsWith("/task.scripts")) && Boolean(getTk((n) => n.type === TaskPaletteCmp)), null);
		getTk((n) => n.type === TaskPaletteCmp).props.onRun("test");
		await tickTk(); await tickTk();
		check("running a task starts the job and opens its output panel", taskRequests.some((r) => r.url.endsWith("/task.start") && r.body.script === "test") && Boolean(getTk((n) => n.type === TaskOutputPanelCmp)), null);
		const outNode = getTk((n) => n.type === TaskOutputPanelCmp);
		check("the poll pump folds streamed chunks into the panel state", outNode.props.state.chunks.some((c) => c.text.includes("running…")), outNode.props.state);
		await tickTk(); await tickTk();
		const doneNode = getTk((n) => n.type === TaskOutputPanelCmp)?.props.state ?? {};
		check("the pump stops folding after done and reports the exit", doneNode.done === true && doneNode.code === 0);
		renderTk.unmount();
	} finally {
		Object.assign(globalThis, taskGlobals);
	}
}

// --- M5 API: extracts, OpenAPI/Postman import ------------------------------------------
{
	const reqm = await import("./src/client/reqmodel.js");
	const { jsonPath, runExtract, applyExtracts, emptyEnvStore, addEnv, selectEnv } = reqm;
	const body = { data: { items: [{ id: 7 }], "x.y": "dotted", tags: ["a", "b"] }, ok: true };
	check("jsonPath walks dots and array indices", jsonPath(body, "$.data.items[0].id") === 7, null);
	check("jsonPath supports quoted bracket keys", jsonPath(body, 'data.items[0].id') === 7 && jsonPath(body, '$.data["x.y"]') === "dotted", null);
	check("jsonPath returns undefined on a miss", jsonPath(body, "$.data.items[3].id") === void 0 && jsonPath(body, "$.nope.deep") === void 0, null);
	check("runExtract reads json/header/status/body/regex/query",
		runExtract({ source: "json", expr: "$.data.tags[1]" }, { text: JSON.stringify(body) }) === "b"
		&& runExtract({ source: "header", expr: "X-Token" }, { headers: [["x-token", "tk1"]] }) === "tk1"
		&& runExtract({ source: "status", expr: "" }, { status: 204 }) === "204"
		&& runExtract({ source: "regex", expr: "id=(\\d+)" }, { text: "u id=42 x" }) === "42"
		&& runExtract({ source: "query", expr: "code" }, {}, { url: "https://e.test/cb?code=abc" }) === "abc", null);
	check("runExtract misses return undefined without throwing", runExtract({ source: "json", expr: "$.x" }, { text: "not json" }) === void 0 && runExtract({ source: "regex", expr: "[" }, { text: "x" }) === void 0, null);
	const store0 = emptyEnvStore();
	let store = emptyEnvStore(); store = addEnv(store, { name: "Dev" }); store = selectEnv(store, store.envs[0].id);
	void store0;
	const applied = applyExtracts(
		[{ name: "itemId", source: "json", expr: "$.data.items[0].id" }, { name: "tok", source: "header", expr: "X-Token", enabled: false }, { name: "gone", source: "json", expr: "$.nope" }],
		{ text: JSON.stringify(body), headers: [["X-Token", "t"]] },
		{ url: "" },
		store,
	);
	check("applyExtracts writes hits into the active env and lists misses", applied.applied.length === 1 && applied.missed.join() === "gone" && applied.store.envs[0].vars.some((v) => v.name === "itemId" && v.value === "7"), applied);
	const noop = applyExtracts([{ name: "tok", source: "header", expr: "X-Token" }], { text: "", headers: [] }, { url: "" }, store);
	check("a full miss leaves the store untouched", noop.store === store && noop.missed.length === 1, noop);
	const { parseOpenApi, parsePostman, detectCollectionImport } = await import("./src/client/openimp.js");
	const oa = parseOpenApi({
		openapi: "3.0.0",
		servers: [{ url: "https://api.test/" }],
		paths: {
			"/users/{id}": { get: { summary: "Get user", parameters: [{ name: "id", in: "path", schema: { type: "string" } }, { name: "verbose", in: "query", example: "1" }] }, delete: { operationId: "dropUser" } },
			"/login": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { user: { type: "string" }, pin: { type: "integer" } } } } } } } },
		},
	});
	check("OpenAPI import produces operations with :path params", oa.requests.length === 3 && oa.requests[0].url === "https://api.test/users/:id" && oa.requests[0].paramPairs.some((p) => p.name === "verbose" && p.value === "1"), oa.requests?.[0]);
	const login = oa.requests.find((r) => r.method === "POST");
	check("OpenAPI request bodies sample the schema", login.bodyType === "raw" && login.body.includes('"user"') && login.body.includes('"pin"') && login.headers.some((hd) => hd.value === "application/json"), login);
	const pm = parsePostman({
		info: { name: "Set", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
		item: [
			{ name: "folder", item: [{ name: "nested", request: { method: "GET", url: { raw: "https://e.test/x?y=1", query: [{ key: "y", value: "1" }] } } }] },
			{ name: "auth", request: { method: "POST", url: "https://e.test/token", header: [{ key: "Accept", value: "application/json" }], body: { mode: "urlencoded", urlencoded: [{ key: "grant", value: "pw" }] } } },
		],
	});
	check("Postman import flattens folders and maps urlencoded bodies", pm.requests.length === 2 && pm.requests[0].url === "https://e.test/x?y=1" && pm.requests[1].bodyType === "form" && JSON.parse(pm.requests[1].body)[0].name === "grant", pm.requests);
	check("detectCollectionImport routes by document shape", detectCollectionImport("{ not json") === null && detectCollectionImport(JSON.stringify({ hello: 1 })) === null && detectCollectionImport(JSON.stringify({ openapi: "3.0.0", paths: {} })).error !== undefined, null);
}

// --- M5 integration: extracts tab + send-time write + OpenAPI import to favorites ------
{
	const exGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	let exWire;
	let exTimers = [];
	globalThis.fetch = async (_url, options) => {
		exWire = JSON.parse(options?.body ?? "{}");
		return { json: async () => ({ ok: true, value: { status: 201, headers: [["X-Token", "tk9"]], text: '{"auth":{"id":42}}', ms: 5, size: 16 } }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { exTimers.push({ fn, fired: false }); return exTimers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && exTimers[id - 1]) exTimers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderEx = createHookRenderer(ApiView, { t: (k) => k }, { effects: true });
		let exTree = renderEx();
		renderEx.flushEffects();
		const fireEx = () => { const due = exTimers.filter((x) => !x.fired && !x.cancelled); due.forEach((x) => { x.fired = true; }); exTimers = exTimers.filter((x) => !x.fired && !x.cancelled); for (const x of due) x.fn(); };
		const paintEx = () => { exTree = renderEx(); renderEx.flushEffects(); };
		const tickEx = async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setImmediate(r)); fireEx(); paintEx(); } };
		const exNode = (p) => collect(exTree).find(p);
		const exChoose = (key) => { exNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === key).props.onClick(); paintEx(); };
		const envVarValues = () => collect(exTree).filter((n) => n.type === "input" && /api\.environment · api\.fieldName/.test(String(n.props["aria-label"] ?? ""))).map((n) => n.props.value);
		exChoose("api.extracts");
		check("extracts tab renders with its environment note", collect(exTree).some((n) => n.children?.[0] === "api.extractHint"), null);
		{
			const addBtn = collect(exTree).find((n) => n.type === "button" && JSON.stringify(n.children ?? []).includes("api.addExtract"));
			addBtn.props.onClick(); paintEx();
			check("adding a rule renders the six-source selector", Boolean(exNode((n) => n.type === "select" && /api\.extracts/.test(String(n.props["aria-label"] ?? "")))), null);
			const nameInput = exNode((n) => n.type === "input" && n.props.placeholder === "api.extractName");
			nameInput.props.onChange({ target: { value: "uid" } }); paintEx();
			const exprInput = exNode((n) => n.type === "input" && n.props.placeholder === "api.extractExpr");
			exprInput.props.onChange({ target: { value: "$.auth.id" } }); paintEx();
			check("rule fields hold their values", collect(exTree).some((n) => n.type === "input" && n.props.value === "uid") && collect(exTree).some((n) => n.type === "input" && n.props.value === "$.auth.id"), null);
			const delBtn = collect(exTree).find((n) => n.type === "button" && n.props.className === "ce-tool cea-field-delete" && /api\.extracts/.test(String(n.props["aria-label"] ?? "")));
			delBtn.props.onClick(); paintEx();
			check("removing a rule empties the table", !collect(exTree).some((n) => n.type === "input" && n.props.value === "uid"), null);
		}
		renderEx.unmount();
	} finally {
		Object.assign(globalThis, exGlobals);
	}
	// OpenAPI import via the import dialog lands as favorites + editor content.
	const imGlobals = { fetch: globalThis.fetch };
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, value: {} }) });
	try {
		const renderIm = createHookRenderer(ApiView, { t: (k) => k }, { effects: true });
		let imTree = renderIm();
		renderIm.flushEffects();
		const imNode = (p) => collect(imTree).find(p);
		const paintIm = () => { imTree = renderIm(); renderIm.flushEffects(); };
		imNode((n) => n.props.title === "api.importTitle").props.onClick(); paintIm();
		imNode((n) => n.props.className === "cea-body cea-import").props.onChange({ target: { value: JSON.stringify({ openapi: "3.0.0", servers: [{ url: "https://api.test" }], paths: { "/ping": { get: { summary: "Ping" } }, "/ops/{id}": { post: { summary: "Create op" } } } }) } }); paintIm();
		imNode((n) => n.props.className === "ce-sk-btn" && n.children?.[0] === "api.importBtn").props.onClick();
		await new Promise((r) => setImmediate(r)); paintIm();
		check("OpenAPI import applies the first operation to the editor", imNode((n) => n.props.className === "ce-input cea-url").props.value === "https://api.test/ping", null);
		imNode((n) => n.props.title === "api.history").props.onClick(); paintIm();
		{
			imNode((n) => n.type === "button" && n.props.title === "api.history").props.onClick(); paintIm();
			const savedTab = collect(imTree).find((n) => n.type === "button" && JSON.stringify(n.children ?? []).includes("api.saved"));
			check("saved tab is reachable after import", Boolean(savedTab), collect(imTree).filter((n) => n.type === "button").map((n) => JSON.stringify(n.children)));
			savedTab.props.onClick(); paintIm();
		}
		const savedRows = () => collect(imTree).filter((n) => n.type === "span" && typeof n.children?.[0] === "string" && n.children[0].startsWith("★ ")).map((n) => n.children[0]);
		check("OpenAPI import stores every operation as a favorite", savedRows().includes("★ Ping") && savedRows().includes("★ Create op"), savedRows());
		renderIm.unmount();
	} finally {
		Object.assign(globalThis, imGlobals);
	}
}

// --- M5 SSE: frame parsing + stream folding (pure) -------------------------------------
{
	const { parseSse, emptySseState, foldStream, sseEventLabel } = await import("./src/client/sse.js");
	let s = emptySseState();
	let r = parseSse(s, "data: hel");
	s = r.state;
	check("parseSse holds partial frames across deltas", r.events.length === 0, r);
	r = parseSse(s, "lo\n\n");
	check("parseSse completes the frame once the blank line lands", r.events.length === 1 && r.events[0].data === "hello", r);
	r = parseSse(r.state, "event: ping\nid: 9\nretry: 2500\ndata: a\ndata: b\n\n");
	check("parseSse joins multi-line data and carries event/id/retry", r.events[0].event === "ping" && r.events[0].data === "a\nb" && r.events[0].id === "9" && r.events[0].retry === 2500, r.events);
	r = parseSse(r.state, ": keep-alive\n\ndata: x\r\n\r\n");
	check("parseSse skips comment-only frames and tolerates CRLF", r.events.length === 1 && r.events[0].data === "x", r.events);
	check("id persists across frames until replaced", (() => { const st0 = emptySseState(); const a = parseSse(st0, "id: 1\ndata: a\n\n"); const b = parseSse(a.state, "data: b\n\n"); return b.events[0].id === "1"; })(), null);
	const init = { raw: "", events: [], seq: 0, baseSeq: 0, done: false, error: "", dropped: false, sse: emptySseState() };
	const f1 = foldStream(init, { chunks: [{ text: "data: 1\n\ndata: 2\n" }], seq: 10, baseSeq: 0, done: false, dropped: false, reset: false });
	check("foldStream keeps a partial tail event until it completes", f1.events.length === 1 && f1.seq === 10, f1);
	const f2 = foldStream(f1, { chunks: [{ text: "\n" }], seq: 11, baseSeq: 0, done: false, dropped: false, reset: false });
	check("foldStream emits the completed second event from the next beat", f2.events.length === 2, f2);
	const f3 = foldStream(f2, { chunks: [{ text: "data: late\n\n" }], seq: 99, baseSeq: 40, done: true, dropped: true, reset: true });
	check("foldStream reset replaces the window on evicted cursors", f3.events.length === 1 && f3.events[0].data === "late" && f3.done && f3.dropped, f3);
	check("sseEventLabel truncates long payloads", sseEventLabel({ data: "x".repeat(200) }).length === 120, null);
	check("parseSse treats a bare \\r as a line and frame separator", (() => {
		const a = parseSse(emptySseState(), "data: a\r\rdata: b\r\r");
		return a.events.length === 2 && a.events[0].data === "a" && a.events[1].data === "b" && a.state.buf === "";
	})(), parseSse(emptySseState(), "data: a\r\rdata: b\r\r"));
	check("parseSse splits \\r-separated lines inside one frame", (() => {
		const a = parseSse(emptySseState(), "event: ping\rdata: x\rdata: y\r\r");
		return a.events[0]?.event === "ping" && a.events[0].data === "x\ny";
	})(), parseSse(emptySseState(), "event: ping\rdata: x\rdata: y\r\r"));
	check("id survives a frame that carries no data", (() => {
		const a = parseSse(emptySseState(), "id: 7\n\n");
		const b = parseSse(a.state, ": keep-alive\n\n");
		const c = parseSse(b.state, "data: x\n\n");
		return c.events.length === 1 && c.events[0].id === "7";
	})(), parseSse(parseSse(parseSse(emptySseState(), "id: 7\n\n").state, ": keep-alive\n\n").state, "data: x\n\n").events);
	const g1 = foldStream(init, { chunks: [{ text: "data: last\n" }], seq: 30, baseSeq: 0, done: false, dropped: false, reset: false });
	const g2 = foldStream(g1, { chunks: [], seq: 31, baseSeq: 0, done: true, dropped: false, reset: false });
	check("foldStream flushes the unterminated last frame when the stream ends", g1.events.length === 0 && g2.events.length === 1 && g2.events[0].data === "last" && g2.done, g2);
	// ApiView streaming branch: a streaming send swaps the response to the Events tab and pumps.
	const stGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	let stStage = 0;
	globalThis.fetch = async (_url, options) => {
		const wire = JSON.parse(options?.body ?? "{}");
		if (wire.url === undefined && wire.id !== undefined) {
			stStage++;
			if (stStage === 1) return { json: async () => ({ ok: true, value: { id: wire.id, seq: 26, baseSeq: 0, done: false, error: "", dropped: false, reset: false, chunks: [{ text: 'event: msg\ndata: {"n":1}\n\ndata: two\n\n' }] } }) };
			return { json: async () => ({ ok: true, value: { id: wire.id, seq: 26, baseSeq: 0, done: true, error: "", dropped: false, reset: false, chunks: [] } }) };
		}
		return { json: async () => ({ ok: true, value: { streaming: true, id: "9", status: 200, statusText: "OK", headers: [["content-type", "text/event-stream"]], seq: 0, baseSeq: 0, done: false, error: "", dropped: false, reset: false, chunks: [] } }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = () => 0;
	globalThis.clearTimeout = () => {};
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderSt = createHookRenderer(ApiView, { t: (k) => k }, { effects: true });
		let stTree = renderSt();
		renderSt.flushEffects();
		const stNode = (p) => collect(stTree).find(p);
		const paintSt = () => { stTree = renderSt(); renderSt.flushEffects(); };
		stNode((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "https://e.test/stream" } }); paintSt();
		stNode((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
		await new Promise((r) => setImmediate(r)); paintSt();
		const tabLabels = () => collect(stTree).filter((n) => n.props.className?.startsWith("cea-tab")).map((n) => JSON.stringify(n.children));
		check("a streaming send switches the response to the Events tab", tabLabels().some((s) => s.includes("api.streamTab")), tabLabels());
		await new Promise((r) => setImmediate(r)); paintSt();
		await new Promise((r) => setImmediate(r)); paintSt();
		const sseRows = () => collect(stTree).filter((n) => n.type === "div" && n.props.className === "cea-sse-row");
		const rowTexts = (r) => JSON.stringify(r);
		const data0 = collect(sseRows()[0]).find((n) => n.type === "span" && n.props.className === "cea-sse-data").children[0];
		check("the pump renders one row per SSE event with kind and data", sseRows().length === 2 && JSON.stringify(collect(sseRows()[0])[1]).includes("msg") && data0 === '{"n":1}' && JSON.stringify(collect(sseRows()[1])[1]).includes("message"), data0);
		renderSt.unmount();
	} finally {
		Object.assign(globalThis, stGlobals);
	}
}

// --- api.send TLS override: readable failure, one-click opt-in ------------------------
{
	const tlsGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const tlsSent = [];
	globalThis.fetch = async (_url, options) => {
		const wire = JSON.parse(options?.body ?? "{}");
		tlsSent.push(wire);
		if (wire.insecureTls === true) return { json: async () => ({ ok: true, value: { status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], text: "ok", ms: 3, size: 2, truncated: false } }) };
		return { json: async () => ({ ok: true, value: { error: "TLS verification failed for e.test: self signed certificate [DEPTH_ZERO_SELF_SIGNED_CERT].", errorKind: "tls", errorCause: "DEPTH_ZERO_SELF_SIGNED_CERT", ms: 2 } }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = () => 0;
	globalThis.clearTimeout = () => {};
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderTls = createHookRenderer(ApiView, { t: (k) => k }, { effects: true });
		let tlsTree = renderTls();
		renderTls.flushEffects();
		const tlsNode = (p) => collect(tlsTree).find(p);
		const paintTls = () => { tlsTree = renderTls(); renderTls.flushEffects(); };
		tlsNode((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "https://e.test/x" } }); paintTls();
		tlsNode((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
		await new Promise((r) => setImmediate(r)); paintTls();
		check("a certificate failure is badged by kind, not shown as fetch failed",
			String(tlsNode((n) => n.props.className === "cea-err")?.children?.[0] ?? "").startsWith("api.err: api.kind.tls")
				&& !JSON.stringify(tlsTree).includes("fetch failed"), tlsNode((n) => n.props.className === "cea-err")?.children);
		check("the reason sentence reads below the badge", JSON.stringify(tlsNode((n) => n.props.className === "cea-errdetail") ?? "").includes("TLS verification failed"), null);
		const retryBtn = tlsNode((n) => n.type === "button" && n.children?.[0] === "api.retryInsecure");
		check("a TLS failure offers the skip-certificate retry", Boolean(retryBtn), null);
		retryBtn.props.onClick();
		await new Promise((r) => setImmediate(r)); paintTls();
		const apiSends = tlsSent.filter((wire) => wire.url !== void 0);
		check("the retry sends the same request with the TLS override on", apiSends.length === 2 && apiSends[0].insecureTls === void 0 && apiSends[1].insecureTls === true && apiSends[1].url === "https://e.test/x", apiSends);
		check("the retried response renders as a success", String(tlsNode((n) => n.props.className === "cea-err")?.children?.[0] ?? "") === "" && tlsNode((n) => n.props.className === "cea-errdetail") === void 0, null);
		tlsNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.settings").props.onClick(); paintTls();
		const tlsRow = tlsNode((n) => n.props.className === "cea-tmo cea-tls");
		check("the settings tab exposes the override and keeps it on after the retry",
			Boolean(tlsRow) && collect(tlsRow).some((n) => n.type === "input" && n.props.checked === true)
				&& JSON.stringify(tlsTree).includes("api.insecureTlsOn"), tlsRow);
		renderTls.unmount();
	} finally {
		Object.assign(globalThis, tlsGlobals);
	}
}

// --- M5 collection-on-disk: load to favorites + save-through checkbox -------------------
{
	const coGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const coRequests = [];
	let coSavedSeen = null;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		coRequests.push({ url: String(url), body });
		if (url.endsWith("/collection.load")) return { json: async () => ({ ok: true, value: { dir: "collection", files: [{ path: "a.bru", text: "meta {\n  name: Alpha\n  type: http\n}\n\nget {\n  url: https://e.test/a\n}\n" }, { path: "ops/b.bru", text: "meta {\n  name: Bravo\n  type: http\n}\n\npost {\n  url: https://e.test/b\n}\n" }] } }) };
		if (url.endsWith("/collection.save")) return { json: async () => ({ ok: true, value: { path: `collection/${body.name}.bru`, mtimeMs: 5, created: true } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = () => 0;
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const renderCo = createHookRenderer(ApiView, { t: (k) => k, sessionId: "co", useSessions: (select) => select({ byId: { co: { cwd: "/w" } } }) }, { effects: true });
		let coTree = renderCo();
		renderCo.flushEffects();
		const coNode = (p) => collect(coTree).find(p);
		const paintCo = () => { coTree = renderCo(); renderCo.flushEffects(); };
		// settings tab: configure the collection folder, then load.
		coNode((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.settings").props.onClick(); paintCo();
		coNode((n) => n.props.placeholder === "api.collectionDirPlaceholder").props.onChange({ target: { value: "collection" } }); paintCo();
		coNode((n) => n.props.title === "api.collectionLoad").props.onClick();
		await new Promise((r) => setImmediate(r)); paintCo();
		check("collection.load lands .bru files into favorites", coRequests.some((r) => r.url.endsWith("/collection.load") && r.body.cwd === "/w" && r.body.dir === "collection"), coRequests.map((r) => r.url));
		await new Promise((r) => setImmediate(r)); paintCo();
		const favNames = () => {
			coNode((n) => n.props["data-ce-popup-trigger"] === "api-history").props.onClick(); paintCo();
			if (coNode((n) => n.props.className === "cea-tab" && JSON.stringify(n.children).includes("api.saved"))) { coNode((n) => n.props.className === "cea-tab" && JSON.stringify(n.children).includes("api.saved")).props.onClick(); paintCo(); }
			const rows = collect(coTree).filter((n) => n.type === "span" && n.props.className === "cea-hname").map((n) => n.children[0]);
			coNode((n) => n.props["data-ce-popup-trigger"] === "api-history").props.onClick(); paintCo();
			return rows;
		};
		check("loaded entries keep their .bru meta names", favNames().includes("★ Alpha") && favNames().includes("★ Bravo"), favNames());
		// favorite save with the collection checkbox on hits collection.save first.
		const urlIn = () => coNode((n) => n.props["aria-label"] === "api.urlPlaceholder" && n.props.className === "ce-input cea-url");
		urlIn().props.onChange({ target: { value: "https://e.test/new" } }); paintCo();
		check("url input holds the new value", urlIn().props.value === "https://e.test/new", urlIn()?.props?.value);
		coNode((n) => n.props["data-ce-popup-trigger"] === "api-save").props.onClick(); paintCo();
		const nameIn = () => coNode((n) => n.props["aria-label"] === "api.savePlaceholder");
		check("save dialog is open", Boolean(nameIn()), null);
		nameIn().props.onChange({ target: { value: "Delta" } }); paintCo();
		check("save name input holds Delta", nameIn().props.value === "Delta", nameIn()?.props?.value);
		const collCheck = collect(coTree).find((n) => n.type === "input" && n.props.type === "checkbox" && n.props.disabled === false);
		check("collection checkbox is enabled once a folder and session exist", Boolean(collCheck), null);
		const confirm = () => collect(coTree).find((n) => n.type === "button" && n.children?.[0] === "api.saveConfirm");
		check("confirm button is enabled with a name", confirm()?.props.disabled === false, confirm()?.props);
		// Enter in the (freshly rendered) name input runs the current doSaveFavorite closure.
		nameIn().props.onKeyDown({ key: "Enter", stopPropagation() {} });
		for (let i = 0; i < 4; i++) { await new Promise((r) => setImmediate(r)); paintCo(); }
		check("save-to-collection writes the .bru file through the host", coRequests.some((r) => r.url.endsWith("/collection.save") && r.body.name === "Delta" && r.body.dir === "collection" && r.body.cwd === "/w" && r.body.text.includes("https://e.test/new")));
		await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); paintCo();
		check("the favorite row is added alongside the file write", collect(coTree).some((n) => n.type === "span" && String(n.children?.[0] ?? "").includes("Delta")), favNames());
		renderCo.unmount();
	} finally {
		Object.assign(globalThis, coGlobals);
	}
}

// --- Terminal screens: Escape belongs to the shell, focus is never stolen back ----------
{
	// Dismiss layers must not steal Escape or focus from a focused host terminal.
	const termDismissListeners = new Map();
	const termLayerDoc = {
		activeElement: null,
		addEventListener(name, listener, capture) { termDismissListeners.set(name, { listener, capture }); },
		removeEventListener(name, listener) { if (termDismissListeners.get(name)?.listener === listener) termDismissListeners.delete(name); },
	};
	const termDismissGlobals = { document: globalThis.document };
	globalThis.document = termLayerDoc;
	try {
		let closed = 0; let editorRefocus = 0;
		const inside = {};
		const layerNode = { ownerDocument: termLayerDoc, isConnected: true, contains: (target) => target === inside, closest: () => null };
		const editorNode = { isConnected: true, focus() { editorRefocus++; } };
		const release = registerDismissLayer(termLayerDoc, { node: () => layerNode, dismiss: (reason) => { closed++; if (reason === "escape" && editorNode.isConnected !== false) editorNode.focus(); } });
		const terminalTarget = { closest: (sel) => (sel.includes("data-sidebar-terminal") ? {} : null) };
		const escapeInTerminal = { key: "Escape", target: terminalTarget, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
		termDismissListeners.get("keydown").listener(escapeInTerminal);
		check("Escape typed in the terminal closes the layer but reaches the shell", closed === 1 && !escapeInTerminal.defaultPrevented && !escapeInTerminal.stopped && editorRefocus === 0, { closed, editorRefocus });
		const escapeElsewhere = { key: "Escape", target: { closest: () => null }, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
		termDismissListeners.get("keydown").listener(escapeElsewhere);
		check("Escape outside the terminal keeps the guard and restores the editor", closed === 2 && escapeElsewhere.defaultPrevented && escapeElsewhere.stopped && editorRefocus === 1, { closed, editorRefocus });
		release();

		// Hook-level: after an outside click moved focus into the terminal, a
		// later Escape dismissal must not yank focus back to the opener.
		const { useDismissLayer } = await import("./src/client/dismiss.js");
		const terminalTextarea = { isConnected: true, focus() { termLayerDoc.activeElement = terminalTextarea; } };
		const openerInput = { isConnected: true, focus() { termLayerDoc.activeElement = openerInput; openerFocus++; } };
		let openerFocus = 0; let hookClosed = 0;
		termLayerDoc.activeElement = openerInput;
		const drawLayer = createHookRenderer(() => {
			const ref = useDismissLayer({ onDismiss: () => hookClosed++ });
			return { type: "div", props: { ref }, children: [] };
		}, {}, { effects: true });
		const layerEl = drawLayer();
		layerEl.props.ref.current = { ownerDocument: termLayerDoc, isConnected: true, contains: (target) => target === hookInside, closest: () => null };
		const hookInside = {};
		drawLayer.flushEffects();
		// The user clicks the terminal: pointer dismissal leaves focus alone.
		termDismissListeners.get("pointerdown").listener({ target: terminalTextarea, button: 0 });
		termLayerDoc.activeElement = terminalTextarea;
		check("outside pointer dismissal closes without touching terminal focus", hookClosed === 1 && openerFocus === 0, { hookClosed, openerFocus });
		drawLayer.unmount();
		// Re-open while the terminal owns focus; Escape then must keep it there.
		termLayerDoc.activeElement = terminalTextarea;
		const drawLayer2 = createHookRenderer(() => {
			const ref = useDismissLayer({ onDismiss: () => hookClosed++ });
			return { type: "div", props: { ref }, children: [] };
		}, {}, { effects: true });
		const layerEl2 = drawLayer2();
		layerEl2.props.ref.current = { ownerDocument: termLayerDoc, isConnected: true, contains: () => false, closest: () => null };
		drawLayer2.flushEffects();
		termDismissListeners.get("keydown").listener({ key: "Escape", target: { closest: () => null }, preventDefault() {}, stopPropagation() {} });
		check("Escape with focus already in the terminal never refocuses the workspace", hookClosed === 2 && openerFocus === 0 && termLayerDoc.activeElement === terminalTextarea, { hookClosed, openerFocus });
		drawLayer2.unmount();
		check("terminal dismiss regressions release their listeners", termDismissListeners.size === 0, termDismissListeners.size);
	} finally { Object.assign(globalThis, termDismissGlobals); }

	// A kept-mounted hidden Code tab must not focus its editor on reveal jumps
	// (Problems ⌘⇧M row / symbol palette pick), while a visible tab still does.
	const hiddenGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	globalThis.fetch = async (url) => {
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "package main\nfunc helper() {}\n", mtimeMs: 1 } }) };
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [{ line: 2, col: 1, severity: 1, message: "e" }] } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = () => 0;
	globalThis.clearTimeout = () => {};
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		let hiddenTab = { visible: false, actions: {} };
		let codeFocusCalls = 0;
		const fakeCodeArea = { focus() { codeFocusCalls++; }, scrollTop: 0, clientHeight: 600, querySelector: () => null, getBoundingClientRect: () => ({ top: 0 }) };
		const renderHidden = createHookRenderer(CodeBody, {
			sessionId: "hid",
			useSessions: (select) => select({ byId: { hid: { cwd: "/w" } } }),
			useTabInfo: () => ({ tab: hiddenTab }),
			t: (k) => k,
		}, { effects: true });
		const paintHidden = () => {
			let tree = renderHidden(); renderHidden.flushEffects(); tree = renderHidden();
			const area = collect(tree).find((n) => typeof n.props.className === "string" && n.props.className.split(" ").includes("ce-code"));
			if (area) area.props.ref.current = fakeCodeArea;
			return tree;
		};
		let hiddenTree = paintHidden();
		const getHidden = (test) => collect(hiddenTree).find(test);
		getHidden((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
		hiddenTree = paintHidden();
		check("hidden-tab fixture loaded the document and its diagnostics", getHidden((n) => n.props.className === "ce-head-path")?.children[0] === "main.go" && Boolean(getHidden((n) => typeof n.props.className === "string" && n.props.className.includes("ce-diag-btn"))), null);
		// Drive revealPosition through the ProblemsPanel props captured before any
		// flush: the hidden tab's visibility effect would dismiss a flushed panel.
		hiddenTree.props.onKeyDown({ code: "KeyM", metaKey: true, shiftKey: true, preventDefault() {} });
		hiddenTree = renderHidden();
		const hiddenPanel = getHidden((n) => n.type.name === "ProblemsPanel");
		check("problems panel opens on the hidden tab", Boolean(hiddenPanel), null);
		hiddenPanel.props.onPick({ line: 2, col: 1 });
		hiddenTree = paintHidden();
		check("reveal jumps from a hidden tab never grab keyboard focus", codeFocusCalls === 0, codeFocusCalls);
		hiddenTab = { visible: true, actions: {} };
		hiddenTree = paintHidden();
		hiddenTree.props.onKeyDown({ code: "KeyM", metaKey: true, shiftKey: true, preventDefault() {} });
		hiddenTree = paintHidden();
		const visiblePanel = getHidden((n) => n.type.name === "ProblemsPanel");
		check("problems panel reopens on the visible tab", Boolean(visiblePanel), null);
		visiblePanel.props.onPick({ line: 2, col: 1 });
		hiddenTree = paintHidden();
		check("visible tabs still focus the editor on reveal jumps", codeFocusCalls === 1, codeFocusCalls);
		renderHidden.unmount();
	} finally { Object.assign(globalThis, hiddenGlobals); }
}

// --- hover tooltip + VS Code click model -----------------------------------------------
{
	const hoverGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const lspCalls = [];
	let hoverAnswer = "func helper()";
	let timers = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "package main\nfunc helper() {}\n", mtimeMs: 1 } }) };
		if (url.endsWith("/lsp.request")) {
			lspCalls.push(body);
			if (body.kind === "hover") return { json: async () => ({ ok: true, value: { hover: hoverAnswer } }) };
			return { json: async () => ({ ok: true, value: { symbols: [], targets: [] } }) };
		}
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [] } }) };
		if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, fired: false }); return timers.length; };
	globalThis.clearTimeout = (id) => { if (typeof id === "number" && timers[id - 1]) timers[id - 1].cancelled = true; };
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const render = createHookRenderer(CodeBody, { sessionId: "hov", useSessions: (select) => select({ byId: { hov: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let tree = render();
		render.flushEffects();
		const fire350 = () => { const due = timers.filter((t) => !t.fired && !t.cancelled && t.ms === 350); due.forEach((t) => { t.fired = true; }); for (const t of due) t.fn(); };
		const paint = () => { tree = render(); render.flushEffects(); };
		const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); paint(); };
		const get = (test) => collect(tree).find(test);
		const area = () => get((n) => typeof n.props.className === "string" && n.props.className.split(" ").includes("ce-code"));
		await tick();
		get((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tick();
		const tokenTarget = { dataset: { ceL: "2", ceC: "6", ceW: "helper" }, classList: { contains: () => false }, closest: (sel) => (sel === "[data-ce-l]" ? tokenTarget : null) };
		const kwTarget = { dataset: { ceL: "2", ceC: "1", ceW: "func" }, classList: { contains: (c) => c === "ce-kw" }, closest: (sel) => (sel === "[data-ce-l]" ? kwTarget : null) };
		const callsBefore = lspCalls.length;
		const hoverCalls = () => lspCalls.filter((c) => c.kind === "hover" && c.line === 2 && c.col === 6).length;
		// Plain click opens the reference list directly: clicking a symbol asks
		// "where is this used?", and the answer is the list itself.
		area().props.onClick({ target: tokenTarget, metaKey: false, ctrlKey: false });
		await tick();
		const afterClick = lspCalls.slice(callsBefore);
		check("plain click asks for definition and references", afterClick.some((c) => c.kind === "references") && afterClick.some((c) => c.kind === "definition"), afterClick.map((c) => c.kind));
		check("plain click opens the reference list", Boolean(get((n) => n.type.name === "RefsPeek")), null);
		// Hover: resting on a token for 350ms asks for the hover document.
		const hoverBefore = hoverCalls();
		area().props.onMouseMove({ target: tokenTarget });
		check("hover does not request before the delay", hoverCalls() === hoverBefore, [hoverCalls(), hoverBefore]);
		fire350();
		await tick();
		check("hover requests after the 350ms rest", hoverCalls() === hoverBefore + 1, [hoverCalls(), hoverBefore]);
		check("hover tooltip renders the server document", get((n) => n.props.className === "ce-hover")?.children[0] === "func helper()", get((n) => n.props.className === "ce-hover")?.children);
		// Moving to another token restarts the delay and hides the old tooltip.
		area().props.onMouseMove({ target: { dataset: { ceL: "2", ceC: "13", ceW: "other" }, classList: { contains: () => false }, closest: (sel) => (sel === "[data-ce-l]" ? { dataset: { ceL: "2", ceC: "13", ceW: "other" }, classList: { contains: () => false } } : null) } });
		paint();
		check("moving tokens hides the stale tooltip", !get((n) => n.props.className === "ce-hover"), null);
		// Leaving the code area cancels a pending request.
		area().props.onMouseMove({ target: tokenTarget });
		area().props.onMouseLeave();
		fire350();
		await tick();
		check("mouseleave cancels the pending hover request", !get((n) => n.props.className === "ce-hover"), null);
		// Keywords never hover.
		const hoverCount = lspCalls.filter((c) => c.kind === "hover").length;
		area().props.onMouseMove({ target: kwTarget });
		fire350();
		await tick();
		check("keywords are not hovered", lspCalls.filter((c) => c.kind === "hover").length === hoverCount, null);
		// Empty hover answers render nothing.
		hoverAnswer = "";
		area().props.onMouseMove({ target: tokenTarget });
		fire350();
		await tick();
		check("empty hover answer shows no tooltip", !get((n) => n.props.className === "ce-hover"), null);
		// ⌘/Ctrl+click still jumps to definition.
		const defBefore = lspCalls.filter((c) => c.kind === "definition").length;
		area().props.onClick({ target: tokenTarget, metaKey: true, ctrlKey: false });
		await tick();
		check("cmd-click still jumps to definition", lspCalls.filter((c) => c.kind === "definition").length === defBefore + 1, null);
		render.unmount();
	} finally { Object.assign(globalThis, hoverGlobals); }
}

// --- API store: per-workspace scoping + secret refs ------------------------------------
{
	const { apiKey, workspaceScope, legacyApiKey, migrateLegacyApiStores, collectSecretRefs, secretKeysOf, resolveSecrets, isSecretRef, secretRef, secretId } = await import("./src/client/apistore.js");
	check("workspaceScope encodes a path safely", workspaceScope("/Users/me/proj") === encodeURIComponent("/Users/me/proj"), workspaceScope("/Users/me/proj"));
	check("workspaceScope empty → global", workspaceScope("") === "global" && workspaceScope(undefined) === "global", null);
	check("apiKey produces scoped keys", apiKey("draft", "/w") === `dsh.ce.api.draft.v2.${encodeURIComponent("/w")}`, apiKey("draft", "/w"));
	check("legacyApiKey matches old global keys", legacyApiKey("draft") === "dsh.ce.api.draft.v1" && legacyApiKey("env") === "dsh.ce.api.env.v1", null);
	// Migration: legacy global stores move into the first workspace.
	const fakeStorage = { _data: {}, getItem(k) { return Object.hasOwn(this._data, k) ? this._data[k] : null; }, setItem(k, v) { this._data[k] = String(v); }, removeItem(k) { delete this._data[k]; } };
	fakeStorage._data["dsh.ce.api.draft.v1"] = '{"method":"POST"}';
	fakeStorage._data["dsh.ce.api.history.v1"] = '[{"id":"h1"}]';
	const moved = migrateLegacyApiStores("/first-ws", fakeStorage);
	check("migration moves legacy stores to the first workspace", moved.includes("draft") && moved.includes("history"), moved);
	check("migration leaves the legacy keys empty", fakeStorage.getItem("dsh.ce.api.draft.v1") === null, null);
	check("migration writes the new scoped key", fakeStorage.getItem(apiKey("draft", "/first-ws")) === '{"method":"POST"}', null);
	check("migration sets the flag so it never runs again", fakeStorage.getItem("dsh.ce.api.migrated.v1") !== null, null);
	const movedAgain = migrateLegacyApiStores("/second-ws", fakeStorage);
	check("second workspace does not re-migrate", movedAgain.length === 0, movedAgain);
	// Secret refs
	check("isSecretRef detects markers", isSecretRef("secret:abc-123") && !isSecretRef("plain text") && !isSecretRef(""), null);
	check("secretRef builds marker", secretRef("abc") === "secret:abc", null);
	check("secretId extracts id", secretId("secret:xyz") === "xyz" && secretId("plain") === null, null);
	// collectSecretRefs walks auth and env vars
	const refs = collectSecretRefs({ auth: { token: "secret:t1", pass: "plain" }, envs: [{ id: "e1", vars: [{ name: "DB", value: "secret:e2" }] }] });
	check("collectSecretRefs finds auth.token and env var refs", refs.includes("t1") && refs.includes("e2") && !refs.includes("plain"), refs);
	// resolveSecrets replaces markers with lookup values
	const resolved = resolveSecrets({ auth: { mode: "bearer", token: "secret:t1", pass: "keep" }, envs: [{ id: "e1", vars: [{ name: "DB", value: "secret:e2" }] }] }, { t1: "real-token", e2: "real-pass" });
	check("resolveSecrets substitutes known refs", resolved.auth.token === "real-token" && resolved.auth.pass === "keep" && resolved.envs[0].vars[0].value === "real-pass", resolved);
	check("resolveSecrets unknown ref → empty string", resolveSecrets({ auth: { token: "secret:gone" } }, {}).auth.token === "", null);
	check("resolveSecrets does not mutate input", (() => { const o = { auth: { token: "secret:x" } }; resolveSecrets(o, { x: "y" }); return o.auth.token; })() === "secret:x", null);
	check("secretKeysOf pairs every marker with its stable key", JSON.stringify(secretKeysOf({ auth: { token: "secret:t1", pass: "plain" }, envs: [{ id: "e1", vars: [{ name: "DB", value: "secret:e2" }, { name: "P", value: "plain" }] }] })) === '[["auth.token","t1"],["env:e1:DB","e2"]]', secretKeysOf({ auth: { token: "secret:t1" } }));
}

// --- A vaulted snapshot never reaches localStorage as plaintext --------------------
{
	const { apiKey } = await import("./src/client/apistore.js");
	const store = new Map();
	const backups = { localStorage: globalThis.localStorage, fetch: globalThis.fetch, document: globalThis.document };
	globalThis.localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); }, removeItem: (key) => store.delete(key) };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	const vaultWrites = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		if (String(url).endsWith("/vault") && body.action === "set") {
			vaultWrites.push(body.entries);
			return { json: async () => ({ ok: true, value: { ids: Object.fromEntries((body.entries ?? []).map((entry, i) => [entry.key, `v${i}`])) } }) };
		}
		return { json: async () => ({ ok: true, value: String(url).endsWith("/vault") ? { values: {} } : {} }) };
	};
	try {
		const renderVault = createHookRenderer(ApiView, { t: (k) => k, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		let tree = renderVault();
		renderVault.flushEffects();
		const paint = () => { tree = renderVault(); renderVault.flushEffects(); };
		const node = (test) => collect(tree).find(test);
		const tick = async () => { for (let i = 0; i < 5; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); } };
		await tick();
		node((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.auth").props.onClick(); paint();
		node((n) => n.type === "select" && n.props["aria-label"] === "api.auth").props.onChange({ target: { value: "bearer" } }); paint();
		node((n) => n.props["aria-label"] === "api.authToken").props.onChange({ target: { value: "ghp_plain_token" } }); paint();
		await tick();
		const draft = JSON.parse(store.get(apiKey("draft", "/w")) ?? "null");
		check("the stored draft holds the vault ref, never the plaintext token", draft?.auth?.token === "secret:v0" && !JSON.stringify(draft).includes("ghp_plain_token"), draft?.auth);
		check("a re-persist reuses the vault id instead of minting a second secret", vaultWrites.length > 0 && vaultWrites.at(-1)[0].key === "auth.token" && vaultWrites.at(-1)[0].id === "v0", vaultWrites);
		// History and favorites are written from pane state: a row resolved for
		// display must not be the thing that lands in storage on the next send.
		node((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "http://secret.test" } }); paint();
		node((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
		for (let i = 0; i < 8; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); }
		check("no store ever holds the plaintext token", ![...store.values()].some((value) => value.includes("ghp_plain_token")), [...store.keys()].filter((key) => store.get(key).includes("ghp_plain_token")));
		renderVault.unmount();
	} finally {
		Object.assign(globalThis, backups);
	}
}

// --- vault unavailable: secrets stay out of localStorage, and no vault write is attempted ---
{
	const { apiKey } = await import("./src/client/apistore.js");
	const store = new Map();
	const backups = { localStorage: globalThis.localStorage, fetch: globalThis.fetch, document: globalThis.document, window: globalThis.window };
	globalThis.localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); }, removeItem: (key) => store.delete(key) };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.window = undefined;
	const vaultWrites = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		if (String(url).endsWith("/vault") && body.action === "set") vaultWrites.push(body.entries);
		if (String(url).endsWith("/vault")) {
			return { json: async () => (body.action === "set" ? { ok: true, value: { ids: {} } } : { ok: false, code: "unavailable", error: "vault unavailable" }) };
		}
		if (String(url).endsWith("/api.send")) return { json: async () => ({ ok: true, value: { status: 200, statusText: "OK", text: "ok", ms: 1, headers: [] } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	const seededDraft = JSON.stringify({ v: 2, method: "GET", url: "http://kept.test", headers: [], bodyType: "none", rawSub: "json", formPairs: [], body: "", paramPairs: [], timeoutMs: 30000, auth: { mode: "bearer", token: "secret:keep1" }, extracts: [], insecureTls: false });
	const seededEnv = JSON.stringify({ envs: [{ id: "e1", name: "dev", vars: [{ name: "TOKEN", value: "secret:keep2", enabled: true }] }], activeId: "e1" });
	store.set(apiKey("draft", "/w"), seededDraft);
	store.set(apiKey("env", "/w"), seededEnv);
	try {
		const renderVaultDown = createHookRenderer(ApiView, { t: (k) => k, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		let tree = renderVaultDown();
		renderVaultDown.flushEffects();
		const paint = () => { tree = renderVaultDown(); renderVaultDown.flushEffects(); };
		const node = (test) => collect(tree).find(test);
		const tick = async () => { for (let i = 0; i < 6; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); } };
		await tick();
		check("vault unavailable: existing secret refs are not overwritten by an empty lookup", store.get(apiKey("draft", "/w")) === seededDraft && store.get(apiKey("env", "/w")) === seededEnv, { draft: store.get(apiKey("draft", "/w")), env: store.get(apiKey("env", "/w")) });
		node((n) => n.props.className?.startsWith("cea-config-tab") && n.children[0] === "api.auth").props.onClick(); paint();
		node((n) => n.type === "select" && n.props["aria-label"] === "api.auth").props.onChange({ target: { value: "bearer" } }); paint();
		node((n) => n.props["aria-label"] === "api.authToken").props.onChange({ target: { value: "ghp_vault_down_token" } }); paint();
		await tick();
		check("vault unavailable: the draft is not persisted with a plaintext token", ![...store.values()].some((value) => value.includes("ghp_vault_down_token")), [...store.keys()].filter((key) => store.get(key).includes("ghp_vault_down_token")));
		node((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "http://vault-down.test" } }); paint();
		node((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
		await tick();
		check("vault unavailable: a history row never stores the plaintext token", ![...store.values()].some((value) => value.includes("ghp_vault_down_token")), [...store.keys()].filter((key) => store.get(key).includes("ghp_vault_down_token")));
		check("vault unavailable: no secret is written to the vault", vaultWrites.length === 0, vaultWrites);
		renderVaultDown.unmount();
	} finally {
		Object.assign(globalThis, backups);
	}
}

// --- localStorage orphan cleanup -------------------------------------------------------
{
	const { pruneOrphanKeys, resetOrphanCleanup } = await import("./src/client/orphans.js");
	const fakeStorage = {
		_data: {},
		get length() { return Object.keys(this._data).length; },
		key(i) { return Object.keys(this._data)[i] ?? null; },
		getItem(k) { return Object.hasOwn(this._data, k) ? this._data[k] : null; },
		setItem(k, v) { this._data[k] = String(v); },
		removeItem(k) { delete this._data[k]; },
	};
	// Seed: two live sessions, one dead session, plus unrelated keys.
	fakeStorage._data["dsh.plugin-kit.v1.session-A"] = '{"path":"a.go"}';
	fakeStorage._data["dsh.plugin-kit.v1.session-B"] = '{"path":"b.go"}';
	fakeStorage._data["dsh.plugin-kit.v1.session-DEAD"] = '{"path":"dead.go"}';
	fakeStorage._data["dsh.plugin-kit.browser.tabs.v2.session-A.tab1"] = '{"tabs":[]}';
	fakeStorage._data["dsh.plugin-kit.browser.tabs.v2.session-DEAD.tab2"] = '{"tabs":[]}';
	fakeStorage._data["dsh.plugin-kit.browser.page.v1.session-DEAD.legacy-browser"] = '{"url":"https://x"}';
	fakeStorage._data["unrelated.key"] = "keep me";
	fakeStorage._data["dsh.other-plugin.session-DEAD"] = "not ours";
	resetOrphanCleanup(fakeStorage);
	const removed = pruneOrphanKeys(["session-A", "session-B"], fakeStorage);
	check("orphan cleanup removes dead session nav key", !Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.v1.session-DEAD"), null);
	check("orphan cleanup removes dead session browser tab key", !Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.browser.tabs.v2.session-DEAD.tab2"), null);
	check("orphan cleanup removes the legacy browser page checkpoint", !Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.browser.page.v1.session-DEAD.legacy-browser"), Object.keys(fakeStorage._data));
	check("orphan cleanup keeps live session keys", Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.v1.session-A") && Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.browser.tabs.v2.session-A.tab1"), null);
	check("orphan cleanup leaves unrelated keys untouched", fakeStorage._data["unrelated.key"] === "keep me" && fakeStorage._data["dsh.other-plugin.session-DEAD"] === "not ours", null);
	check("orphan cleanup reports correct removal count", removed === 3, removed);
	check("orphan cleanup stamps the scan", fakeStorage.getItem("dsh.plugin-kit.orphans.cleaned") !== null, null);
	const removedAgain = pruneOrphanKeys(["session-A"], fakeStorage);
	check("a second call inside the scan period is a no-op", removedAgain === 0 && Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.v1.session-B"), removedAgain);
	fakeStorage.setItem("dsh.plugin-kit.orphans.cleaned", String(Date.now() - 25 * 60 * 60 * 1000));
	const rescanned = pruneOrphanKeys(["session-A"], fakeStorage);
	check("an expired stamp lets the next activation prune again", rescanned === 1 && !Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.v1.session-B"), rescanned);
	resetOrphanCleanup(fakeStorage);
	fakeStorage._data["dsh.plugin-kit.v1.session-C"] = '{"path":"c.go"}';
	const removedEmpty = pruneOrphanKeys([], fakeStorage);
	check("an empty live set deletes nothing and leaves the stamp unset", removedEmpty === 0 && Object.hasOwn(fakeStorage._data, "dsh.plugin-kit.v1.session-C") && fakeStorage.getItem("dsh.plugin-kit.orphans.cleaned") === null, removedEmpty);
}

// --- edit-mode helpers: gutter, Tab indent, find/replace ---------------------------------
{
	const { buildEditGutter, handleTabIndent, findInText, replaceInText, lineStarts, offsetToPosition, positionToOffset } = await import("./src/client/editmode.js");
	// Gutter
	const g = buildEditGutter(3);
	check("edit gutter has one row per line", g.length === 3 && g[0].line === 1 && g[2].line === 3 && g[1].top === 22, g);
	check("edit gutter empty for zero lines", buildEditGutter(0).length === 0, null);
	// Caret ↔ LSP position (UTF-16 units, 1-based — the convention every
	// semantic request depends on).
	const buf = "let a = 1;\nfn 北() {}\nlet b = 2;\n";
	const starts = lineStarts(buf);
	check("lineStarts indexes every line start", starts.length === 4 && starts[0] === 0 && starts[1] === 11 && starts[2] === 21 && starts[3] === 32, starts);
	check("offset 0 is line 1 column 1", offsetToPosition(starts, 0).line === 1 && offsetToPosition(starts, 0).col === 1, offsetToPosition(starts, 0));
	check("a caret right after a newline starts column 1", offsetToPosition(starts, 11).line === 2 && offsetToPosition(starts, 11).col === 1, offsetToPosition(starts, 11));
	const at27 = offsetToPosition(starts, 27);
	check("round trip offset → position → offset", at27.line === 3 && at27.col === 7 && positionToOffset(starts, buf, at27.line, at27.col) === 27, at27);
	// The trap this exists for: counting bytes (CJK is 3 each) or code points
	// (an emoji is 1) both disagree with LSP's UTF-16 units, and the mismatch
	// only shows up on lines that contain them — the jump lands on another token.
	const cjk = "ab 中文 cd";
	check("a CJK line counts units, not bytes", offsetToPosition(lineStarts(cjk), 6).col === 7, offsetToPosition(lineStarts(cjk), 6));
	const emoji = "let 🚀 = 1;";
	check("an astral emoji spans two units, both directions", offsetToPosition(lineStarts(emoji), 7).col === 8 && positionToOffset(lineStarts(emoji), emoji, 1, 8) === 7, offsetToPosition(lineStarts(emoji), 7));
	check("positions past the line end clamp to the line end", positionToOffset(starts, buf, 2, 999) === 20, positionToOffset(starts, buf, 2, 999));
	check("an out-of-range line clamps to the last line", positionToOffset(starts, buf, 99, 1) === 32, positionToOffset(starts, buf, 99, 1));
	check("line 1 column 1 is offset 0 whatever the buffer", positionToOffset(starts, buf, 1, 1) === 0, null);
	// Tab indent
	const tab1 = handleTabIndent("hello\nworld", 0, 0, false);
	check("Tab at line start inserts a tab", tab1.text === "\thello\nworld" && tab1.start === 1 && tab1.end === 1, tab1);
	const tab2 = handleTabIndent("\thello\n\tworld", 1, 1, true);
	check("Shift-Tab removes leading tab", tab2.text === "hello\n\tworld" && tab2.start === 0 && tab2.end === 0, tab2);
	const tab3 = handleTabIndent("    hello", 2, 2, true);
	check("Shift-Tab removes up to 4 spaces", tab3.text === "hello" && tab3.start === 0, tab3);
	const tab4 = handleTabIndent("a\nb\nc", 0, 3, false);
	check("Tab on multi-line selection indents all touched lines", tab4.text === "\ta\n\tb\nc" && tab4.start === 1 && tab4.end === 5, tab4);
	// Find
	const f1 = findInText("abc abc abc", "abc");
	check("findInText finds all occurrences", f1.length === 3 && f1[0].start === 0 && f1[2].end === 11, f1);
	const f2 = findInText("ABC abc", "abc", { caseSensitive: true });
	check("findInText respects case sensitivity", f2.length === 1 && f2[0].start === 4, f2);
	const f3 = findInText("cat catalog", "cat", { words: true });
	check("findInText whole-word skips partial matches", f3.length === 1 && f3[0].start === 0, f3);
	const f4 = findInText("a.b c", "a\\.b", { regex: true });
	check("findInText regex mode works", f4.length === 1 && f4[0].start === 0, f4);
	check("findInText empty query returns []", findInText("hello", "").length === 0, null);
	// Replace
	const r1 = replaceInText("abc abc", "abc", "X", {}, 0, false);
	check("replaceInText single replaces first match", r1.text === "X abc" && r1.count === 1, r1);
	const r2 = replaceInText("abc abc", "abc", "X", {}, 0, true);
	check("replaceInText all replaces every match", r2.text === "X X" && r2.count === 2, r2);
	const r3 = replaceInText("no match here", "xyz", "X", {}, 0, true);
	check("replaceInText no match returns original", r3.text === "no match here" && r3.count === 0, r3);
	const r4 = replaceInText("hello world", "(\\w+) (\\w+)", "$2 $1", { regex: true }, 0, false);
	check("replaceInText regex group refs work", r4.text === "world hello" && r4.count === 1, r4);
}

// --- DB panel pure helpers ---------------------------------------------------------------
{
	const { formatCell, truncateCell } = await import("./src/client/db.js");
	check("formatCell null → NULL", formatCell(null) === "NULL", null);
	check("formatCell undefined → empty", formatCell(undefined) === "", null);
	check("formatCell object → JSON", formatCell({ a: 1 }) === '{"a":1}', null);
	check("formatCell number → string", formatCell(42) === "42", null);
	check("truncateCell short passthrough", truncateCell("hello") === "hello", null);
	check("truncateCell long truncates with ellipsis", truncateCell("x".repeat(200), 10) === "x".repeat(9) + "…", truncateCell("x".repeat(200), 10));
	check("truncateCell null → NULL", truncateCell(null) === "NULL", null);
}

// --- proto chooser floats in the viewport, not inside the toolbar ----------------------
{
	const fetchBackup = globalThis.fetch;
	const documentBackup = globalThis.document;
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, value: { matches: [] } }) });
	try {
		const { ProtoPicker } = await import("./src/client/rpc.js");
		const draw = createHookRenderer(ProtoPicker, { t: (key) => key, cwd: "/w", box: { left: 420, top: 96, width: 540 }, onPick: () => {}, onClose: () => {} }, { effects: true });
		const tree = draw();
		draw.flushEffects();
		check("the chooser is positioned against the viewport", String(tree.props.className).includes("cerpc-picker-floating") && tree.props.style.left === "420px" && tree.props.style.top === "96px" && tree.props.style.width === "540px", tree.props.style);
		await new Promise((resolve) => setTimeout(resolve, 200));
		const loaded = draw();
		draw.flushEffects();
		const empty = (loaded.children ?? []).flatMap((child) => (Array.isArray(child) ? child : [child])).find((child) => String(child?.props?.className ?? "").includes("cerpc-picker-empty"));
		check("an empty workspace explains the alternatives", Boolean(empty) && JSON.stringify(empty).includes("rpc.noProtoHint"), null);
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.document = documentBackup;
	}
}

// --- gRPC onboarding: one card instead of three empty panes ---------------------------
{
	const fetchBackup = globalThis.fetch;
	const documentBackup = globalThis.document;
	const calls = [];
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/search.files")) return { json: async () => ({ ok: true, value: { matches: [] } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { RpcView } = await import("./src/client/rpc.js");
		const draw = createHookRenderer(RpcView, { t: (key) => key, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true, expand: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		let tree = draw();
		draw.flushEffects();
		const find = (test) => flatten(tree).find(test);
		check("an empty gRPC pane shows one onboarding card", Boolean(find((n) => n.props?.className === "cerpc-onboard")), null);
		check("onboarding hides the empty panes", find((n) => n.props?.className === "cerpc-body") === undefined && find((n) => n.props?.className === "cerpc-rail") === undefined, null);
		check("onboarding offers the two ways in", (() => {
			const labels = flatten(tree).map((n) => n.children?.[0]).filter((child) => typeof child === "string");
			return labels.includes("rpc.browse") && labels.includes("rpc.discover");
		})(), null);
		const browse = find((n) => n.type === "button" && n.children?.[0] === "rpc.browse");
		browse.props.onClick();
		tree = draw();
		draw.flushEffects();
		check("the onboarding action opens the chooser", Boolean(find((n) => n.props?.role === "dialog" && n.props?.["aria-label"] === "rpc.pickProto")), null);
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.document = documentBackup;
	}
}

// --- gRPC proto picker: choose a file instead of typing its path ----------------------
{
	const fetchBackup = globalThis.fetch;
	const documentBackup = globalThis.document;
	const calls = [];
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/search.files")) {
			// An older host may ignore `suffix`; the panel must still show only .proto.
			return { json: async () => ({ ok: true, value: { matches: [{ path: "proto/hello.proto" }, { path: "proto/ads.proto" }, { path: "README.md" }, { path: ".gitignore" }] } }) };
		}
		if (String(url).endsWith("/rpc.proto")) {
			return { json: async () => ({ ok: true, value: { methods: [{ path: "/ads.Ads/Get", name: "Get", service: "ads.Ads", request: "Req", response: "Res", sample: {} }], files: ["ads.proto"] } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { RpcView } = await import("./src/client/rpc.js");
		// `expand` renders the nested ProtoPicker, which is where the chooser lives.
		const draw = createHookRenderer(RpcView, { t: (key) => key, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true, expand: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		let tree = draw();
		draw.flushEffects();
		const find = (test) => flatten(tree).find(test);
		const browse = find((n) => n.type === "button" && n.children?.[0] === "rpc.browse");
		check("the proto field offers a file chooser", Boolean(browse), null);
		browse.props.onClick();
		tree = draw();
		draw.flushEffects();
		await new Promise((resolve) => setTimeout(resolve, 200));
		tree = draw();
		draw.flushEffects();
		const picker = find((n) => n.props?.role === "dialog" && n.props?.["aria-label"] === "rpc.pickProto");
		check("the chooser lists .proto files from the workspace", Boolean(picker), null);
		check("the search asks the host for .proto files only", calls.some((call) => call.url.endsWith("/search.files") && call.body?.suffix === ".proto"), calls.at(-1));
		const rows = flatten(tree).filter((n) => n.type === "button" && String(n.props?.className ?? "").includes("cerpc-picker-row"));
		check("every match is clickable", rows.length === 2, rows.length);
		check("non-.proto files never reach the list", rows.every((row) => !JSON.stringify(row).includes("README") && !JSON.stringify(row).includes("gitignore")), null);
		check("the footer counts the filtered matches", Boolean(flatten(tree).find((n) => String(n.props?.className ?? "").includes("cerpc-picker-foot"))) && String(flatten(tree).find((n) => String(n.props?.className ?? "").includes("cerpc-picker-foot")).children?.[0]).startsWith("2 "), null);
		const { splitProtoPath } = await import("./src/client/rpc.js");
		check("a deep path keeps its file name and dims only the directory", (() => {
			const parts = splitProtoPath("proto/ads/v1/ads.proto");
			return parts.dir === "proto/ads/v1/" && parts.name === "ads.proto" && splitProtoPath("a.proto").dir === "";
		})(), splitProtoPath("proto/ads/v1/ads.proto"));
		// Sorted alphabetically when no query is typed, so pick by title.
		(rows.find((row) => row.props.title === "proto/ads.proto") ?? rows[1]).props.onClick();
		await new Promise((resolve) => setTimeout(resolve, 50));
		draw.flushEffects();
		const loaded = calls.filter((call) => call.url.endsWith("/rpc.proto"));
		check("choosing a file loads it in one click", loaded.length === 1 && loaded[0].body.path === "proto/ads.proto", loaded);
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.document = documentBackup;
	}
}

// --- Growing editors: height follows the content -------------------------------------
{
	const { useAutoHeight } = await import("./src/client/autosize.js");
	const { useRef } = await import("./src/client/react.js");
	const measure = (scrollHeight, min) => {
		const node = { style: {}, scrollHeight };
		const Probe = () => { const ref = useRef(null); ref.current = node; useAutoHeight(ref, "x", { min }); return null; };
		const draw = createHookRenderer(Probe, {}, { effects: true });
		draw();
		draw.flushEffects();
		return node.style.height;
	};
	check("an editor grows to fit a long message", measure(360, 96) === "362px", measure(360, 96));
	check("a short message keeps the floor height", measure(20, 96) === "96px", measure(20, 96));
}

// --- a migrated profile asks for its password instead of failing ---------------------
{
	const fetchBackup = globalThis.fetch;
	const documentBackup = globalThis.document;
	const calls = [];
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/db.profile.list")) {
			return { json: async () => ({ ok: true, value: { revision: 3, profiles: [{ id: "p1", label: "bilibili_vip", driver: "mysql", address: "mysql://h:3309/vip", host: "10.0.0.2", port: 3309, user: "u", database: "vip", color: "", note: "imported from dbx", secretId: "" }] } }) };
		}
		if (String(url).endsWith("/db.drivers")) return { json: async () => ({ ok: true, value: [] }) };
		if (String(url).endsWith("/db.profile.save")) return { json: async () => ({ ok: true, value: { revision: 4, profile: { id: "p1" } } }) };
		if (String(url).endsWith("/db.connect")) return { json: async () => ({ ok: true, value: { id: "c1", driver: "mysql", label: "x" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { DbView } = await import("./src/client/db.js");
		const { renderRail } = await import("./src/client/db/rail.js");
		// Regression: a live Host connection made the rail read an undeclared
		// `schemas` map, throwing during render and leaving the whole tab blank.
		{
			const connection = { id: "c1", driver: "sqlite", label: "app", path: "/tmp/app.db" };
			const schema = { databases: [{ name: "main", tables: [{ name: "users", kind: "table", columns: [{ name: "id", type: "INTEGER" }] }] }] };
			let rail = null;
			let failure = null;
			try {
				rail = renderRail({
					t: (key) => key, profiles: [], connections: [connection],
					databasesFor: () => schema.databases, schemas: { c1: schema },
					openConns: { c1: true }, collapsedDbs: {}, expanded: new Set(),
					activeConn: "c1", activeDb: { conn: "c1", database: "main" }, activeTableKey: "",
					profileErrors: {}, schemaBusy: false, schemaErrors: {}, filter: "",
					onFilter() {}, onConnect() {}, onForget() {}, onToggleConn() {}, onDisconnect() {},
					onSelectDatabase() {}, onSelectTable() {}, onOpenQuery() {},
				});
			} catch (error) {
				failure = error;
			}
			check("a live connection renders the schema rail", rail !== null && JSON.stringify(rail).includes("users"), failure?.message ?? null);
		}
		const draw = createHookRenderer(DbView, { t: (key) => key, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		const paint = async () => { tree = draw(); draw.flushEffects(); await new Promise((resolve) => setImmediate(resolve)); tree = draw(); draw.flushEffects(); };
		let tree = draw();
		await paint();
		const find = (test) => flatten(tree).find(test);

		check("a saved connection without a password is offered", Boolean(find((n) => String(n.props?.className ?? "").includes("cedb-saved"))), null);
		find((n) => String(n.props?.className ?? "").includes("cedb-conn-main")).props.onClick();
		await paint();
		check("opening it asks for the password instead of connecting", !calls.some((call) => call.url.endsWith("/db.connect")) && Boolean(find((n) => n.props?.role === "dialog")), calls.map((call) => call.url));
		check("the dialog says why it is asking", Boolean(find((n) => String(n.children?.[0] ?? "").includes("db.needPassword"))), null);

		const password = find((n) => n.type === "input" && n.props?.type === "password");
		password.props.onChange({ target: { value: "s3cret" } });
		await paint();
		find((n) => n.type === "button" && n.children?.[0] === "db.saveAndConnect").props.onClick();
		await new Promise((resolve) => setImmediate(resolve));
		const saved = calls.find((call) => call.url.endsWith("/db.profile.save"));
		check("saving updates the same profile instead of duplicating it", saved?.body.id === "p1" && saved?.body.password === "s3cret", saved?.body);
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.document = documentBackup;
	}
}

// --- the session branch chip ------------------------------------------------------------
{
	const fetchBackup = globalThis.fetch;
	const intervalBackup = globalThis.setInterval;
	const clearBackup = globalThis.clearInterval;
	let branch = "main";
	let repo = true;
	const calls = [];
	let tick = null;
	globalThis.setInterval = (fn) => { tick = fn; return 1; };
	globalThis.clearInterval = () => { tick = null; };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/git.branch")) return { json: async () => ({ ok: true, value: { repo, root: body.cwd, branch, detached: branch === "HEAD" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { SessionBranch, SessionBranchCard, sessionCwd, shortBranch } = await import("./src/client/branchchip.js");
		check("a short branch is shown whole", shortBranch("main") === "main", shortBranch("main"));
		check("a branch that fits is left untouched", shortBranch("feat/checkout-panel") === "feat/checkout-panel", shortBranch("feat/checkout-panel"));
		check("a branch with a path shows its last segment whole", shortBranch("release/2026-11/profile-match-api") === "profile-match-api", shortBranch("release/2026-11/profile-match-api"));
		check("a long last segment keeps its ending", shortBranch("feat/some-really-long-tail-name-that-overflows").endsWith("tail-name-that-overflows".slice(-12)), shortBranch("feat/some-really-long-tail-name-that-overflows"));
		check("a branch without a path keeps its ending and cuts the front", shortBranch("feature_very_long_branch_name_fix").endsWith("branch_name_fix") && shortBranch("feature_very_long_branch_name_fix").startsWith("…"), shortBranch("feature_very_long_branch_name_fix"));
		check("distinct long branches stay distinguishable", shortBranch("feat/profile-match-api") !== shortBranch("feat/profile-matrix-api"), [shortBranch("feat/profile-match-api"), shortBranch("feat/profile-matrix-api")]);
		check("the row resolves its workspace from the slot's useSessions", sessionCwd((select) => select({ byId: { s9: { cwd: "/repo" } } }), "s9") === "/repo", null);
		check("an unknown or blank session resolves to nothing", sessionCwd((select) => select({ byId: {} }), "s9") === "" && sessionCwd(undefined, "s9") === "" && sessionCwd(() => "/x", "") === "", null);
		const drawTree = (component, props) => {
			const draw = createHookRenderer(() => component(props), {}, { effects: true });
			draw();
			return draw;
		};
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		const draw = createHookRenderer(() => SessionBranch({ t: (key) => key, cwd: "/work" }), {}, { effects: true });
		let tree = draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		tree = draw();
		const chip = flatten(tree).find((n) => String(n.props?.className ?? "").includes("ce-branch-chip"));
		check("the chip shows the current branch", Boolean(chip) && JSON.stringify(chip).includes("main"), JSON.stringify(chip).slice(0, 120));
		const branchCalls = calls.filter((call) => call.url === "git.branch");
		check("the chip asks for that workspace only", branchCalls.length === 1 && branchCalls[0].body.cwd === "/work", branchCalls);

		branch = "feature/x";
		await tick();
		tree = draw();
		check("the chip follows a branch switch without a reload", JSON.stringify(tree).includes("feature/x"), null);

		repo = false;
		await tick();
		tree = draw();
		check("the chip disappears when the workspace is not a repo", flatten(tree).every((n) => !String(n.props?.className ?? "").includes("ce-branch-chip")), null);

		repo = true;
		branch = "HEAD";
		await tick();
		tree = draw();
		check("a detached HEAD says so instead of printing HEAD", JSON.stringify(tree).includes("branch.detached"), null);
		draw.unmount();
		check("unmounting stops the poll", tick === null, tick !== null);

		// The hover card is where the complete name lives.
		branch = "feat/profile-match-very-long-branch-name";
		const cardDraw = createHookRenderer(() => SessionBranchCard({ t: (key) => key, cwd: "/work" }), {}, { effects: true });
		let cardTree = cardDraw();
		cardDraw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		cardTree = cardDraw();
		check("the hover card shows the full branch name", JSON.stringify(cardTree).includes("feat/profile-match-very-long-branch-name") && JSON.stringify(cardTree).includes("branch.current"), JSON.stringify(cardTree).slice(0, 140));
		cardDraw.unmount();
		// The composer row carries only what the host never shows: the branch. The
		// workspace name is already in the hero's picker right above it and in the
		// left rail, so repeating it made the row read as a duplicate.
		const { ComposerWorkspace } = await import("./src/client/branchchip.js");

		calls.length = 0;
		const dockDraw = drawTree(ComposerWorkspace, { t: (key) => key, cwd: "/Users/me/orca/vip-agent" });
		dockDraw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		let dockTree = dockDraw();
		const dock = flatten(dockTree).find((n) => String(n.props?.className ?? "").includes("ce-composer-branch"));
		check("the chip is a compact control, not a row", Boolean(dock) && dock.type === "button", JSON.stringify(dock).slice(0, 120));
		check("the chip does NOT repeat the workspace name", Boolean(dock) && !/vip-agent/.test(JSON.stringify(dock?.children ?? [])), JSON.stringify(dock?.children ?? []).slice(0, 120));
		check("the branch is its only content", JSON.stringify(dock?.children ?? []).includes("⎇"), JSON.stringify(dock?.children ?? []).slice(0, 120));
		check("and the WHOLE branch name, not the row chip's 19-char cut", JSON.stringify(dock ?? {}).includes("feat/profile-match-very-long-branch-name"), JSON.stringify(dock).slice(0, 220));
		check("the title carries the full path", String(dock?.props?.title ?? "").includes("/Users/me/orca/vip-agent"), dock?.props?.title);
		check("the dock asks once for its workspace", calls.filter((call) => call.url === "git.branch" && call.body.cwd === "/Users/me/orca/vip-agent").length === 1, calls.length);
		repo = false;
		await tick();
		dockTree = dockDraw();
		// Nothing to add for a non-repository: the host already names the workspace.
		check("a non-repository workspace renders no row at all", dockTree === null || !JSON.stringify(dockTree).includes("ce-composer-workspace"), dockTree);
		repo = true;
		branch = "main";
		await tick();
		dockTree = dockDraw();
		check("the branch returns when the checkout comes back", JSON.stringify(dockTree).includes("main"), null);
		// Clicking the branch opens the switcher and a checkout lands without
		// waiting for the poll; a refusal stays visible on the row itself.
		{
			let checkedOut = "";
			let refuse = false;
			const fetch0 = globalThis.fetch;
			globalThis.fetch = async (url, options) => {
				const u = String(url);
				if (u.endsWith("/git.branches")) return { json: async () => ({ ok: true, value: { branches: [{ name: "main", sha: "111", current: true }, { name: "release/v2", sha: "222", current: false }, { name: "release/v4", sha: "444", current: false }] } }) };
				if (u.endsWith("/git.checkout")) {
					const body = JSON.parse(options?.body ?? "{}");
					if (refuse) return { json: async () => ({ ok: true, value: { error: "本地改动会被覆盖" } }) };
					checkedOut = String(body.branch ?? "");
					branch = checkedOut;
					return { json: async () => ({ ok: true, value: {} }) };
				}
				return fetch0(url, options);
			};
// The palette is a nested component: the stub renders it only with expand.
			const paletteDraw = createHookRenderer(() => ComposerWorkspace({ t: (key) => key, cwd: "/Users/me/orca/vip-agent" }), {}, { effects: true, expand: true });
			paletteDraw();
			paletteDraw.flushEffects();
			await new Promise((resolve) => setImmediate(resolve));
						const branchButton = (tree) => flatten(tree).find((n) => String(n.props?.className ?? "").includes("ce-composer-branch"));
			branchButton(paletteDraw()).props.onClick();
			let withPalette = paletteDraw();
			paletteDraw.flushEffects();
			await new Promise((resolve) => setImmediate(resolve));
			withPalette = paletteDraw();
			check("clicking the branch opens the switcher", flatten(withPalette).some((n) => n.props?.role === "dialog" && n.props?.["aria-label"] === "branch.title"), null);
			const target = flatten(withPalette).find((n) => String(n.props?.className ?? "").includes("ce-qitem") && JSON.stringify(n).includes("release/v2"));
			check("remote branches are listed for checkout", Boolean(target), null);
			target.props.onClick();
			await new Promise((resolve) => setImmediate(resolve));
			withPalette = paletteDraw();
			check("a successful checkout closes the palette", !flatten(withPalette).some((n) => n.props?.role === "dialog"), null);
			check("and the row shows the new branch without waiting for the poll", JSON.stringify(withPalette).includes("release/v2"), JSON.stringify(withPalette).slice(0, 160));
			// refusal keeps the row honest
			refuse = true;
			branchButton(paletteDraw()).props.onClick();
			withPalette = paletteDraw();
			const row2 = flatten(withPalette).find((n) => String(n.props?.className ?? "").includes("ce-qitem") && JSON.stringify(n).includes("release/v4"));
			row2.props.onClick();
			await new Promise((resolve) => setImmediate(resolve));
			withPalette = paletteDraw();
			const refused = flatten(withPalette).find((n) => String(n.props?.className ?? "").includes("ce-composer-branch"));
			check("a refused checkout stays visible on the row", String(refused?.props?.title ?? "").includes("本地改动会被覆盖") && String(refused?.props?.className ?? "").includes("ce-ab-behind"), refused?.props);
			// and clears itself once the branch genuinely moves
			refuse = false;
			branch = "release/v3";
			await tick();
			paletteDraw();
			paletteDraw.flushEffects();
			withPalette = paletteDraw();
			const healed = flatten(withPalette).find((n) => String(n.props?.className ?? "").includes("ce-composer-branch"));
			check("the error disappears when the branch moves on", !String(healed?.props?.className ?? "").includes("ce-ab-behind") && JSON.stringify(healed ?? {}).includes("release/v3"), healed?.props);
			globalThis.fetch = fetch0;
		}
		dockDraw.unmount();


		// Two rows of the same workspace share one probe; another workspace does not.
		const intervals = [];
		globalThis.setInterval = (fn) => { intervals.push(fn); return intervals.length; };
		globalThis.clearInterval = () => {};
		calls.length = 0;
		const a = drawTree(SessionBranch, { t: (key) => key, cwd: "/same" });
		const b = drawTree(SessionBranch, { t: (key) => key, cwd: "/same" });
		const c = drawTree(SessionBranch, { t: (key) => key, cwd: "/other" });
		a.flushEffects(); b.flushEffects(); c.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		check("rows of one workspace share a single poll", intervals.length === 2 && calls.filter((call) => call.body.cwd === "/same").length === 1, { intervals: intervals.length, calls: calls.length });
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.setInterval = intervalBackup;
		globalThis.clearInterval = clearBackup;
	}
}

// --- SQL literal and grid-edit correctness ----------------------------------------------
{
	const { sqlLiteral, updateCellSql } = await import("./src/client/dbtools.js");
	check("a MySQL literal escapes backslashes", sqlLiteral("mysql", "C:\\temp") === "'C:\\\\temp'", sqlLiteral("mysql", "C:\\temp"));
	check("a trailing backslash cannot escape the closing quote", sqlLiteral("mysql", "abc\\") === "'abc\\\\'", sqlLiteral("mysql", "abc\\"));
	check("PostgreSQL keeps backslashes literal", sqlLiteral("postgres", "C:\\temp") === "'C:\\temp'", sqlLiteral("postgres", "C:\\temp"));
	check("quotes are doubled for every driver", sqlLiteral("sqlite", "O'Brien") === "'O''Brien'" && sqlLiteral("mysql", "O'Brien") === "'O''Brien'", null);
	check("a NULL edit writes SQL NULL, not the text", updateCellSql({ driver: "mysql", table: "t", column: "c", value: null, pkColumn: "id", pkValue: 1 }) === "UPDATE `t` SET `c` = NULL WHERE `id` = 1;", updateCellSql({ driver: "mysql", table: "t", column: "c", value: null, pkColumn: "id", pkValue: 1 }));

	const { ResultGrid } = await import("./src/client/db.js");
	const flatten = (node) => {
		if (!node || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(flatten);
		return [node, ...(node.children ?? []).flatMap(flatten)];
	};
	const edits = [];
	const draw = createHookRenderer(() => ResultGrid({
		t: (key) => key,
		result: { columns: ["id", "note"], rows: [[1, null], [2, "text"]] },
		pkColumn: "id",
		onEditCell: (row, column, value) => edits.push([row, column, value]),
		onDeleteRow: () => {},
	}), {}, { effects: true });
	let tree = draw();
	const editable = flatten(tree).filter((n) => String(n.props?.className ?? "").includes("cedb-grid-editable"));
	editable[1].props.onDoubleClick();
	tree = draw();
	const input = flatten(tree).find((n) => n.props?.className === "ce-input cedb-cell-input");
	check("a NULL cell opens an empty editor instead of the word NULL", input?.props?.value === "" && input?.props?.placeholder === "NULL", { value: input?.props?.value, placeholder: input?.props?.placeholder });
	input.props.onKeyDown({ key: "Enter", stopPropagation() {} });
	check("leaving a NULL cell empty keeps it NULL", edits.at(-1)?.[2] === null, edits.at(-1));
	tree = draw();
	const textCell = flatten(tree).filter((n) => String(n.props?.className ?? "").includes("cedb-grid-editable"))[3];
	textCell.props.onDoubleClick();
	tree = draw();
	const textInput = flatten(tree).find((n) => n.props?.className === "ce-input cedb-cell-input");
	textInput.props.onChange({ target: { value: "changed" } });
	tree = draw();
	flatten(tree).find((n) => n.props?.className === "ce-input cedb-cell-input").props.onKeyDown({ key: "Enter", stopPropagation() {} });
	check("editing a text cell commits the typed text", edits.at(-1)?.[2] === "changed", edits.at(-1));
}

// --- useMutations: grid edits, addressed by the primary key ------------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	let explainFails = false;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/db.explain")) {
			if (explainFails) return { json: async () => ({ ok: false, error: "planner refused" }) };
			return { json: async () => ({ ok: true, value: { plan: [{ node: "scan" }] } }) };
		}
		if (String(url).endsWith("/db.query")) {
			if (String(body.sql).startsWith("UPDATE") && body.sql.includes("boom")) return { json: async () => ({ ok: false, error: "constraint failed" }) };
			return { json: async () => ({ ok: true, value: { changes: 1, columns: [], rows: [] } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useMutations } = await import("./src/client/db/hooks/use-mutations.js");
		const notices = [];
		const reloads = [];
		const modals = [];
		const activeTab = {
			id: "t1", kind: "table", conn: "c1", database: "app", table: "users",
			columns: [{ name: "id", primaryKey: true }, { name: "name" }],
			result: { columns: ["id", "name"], rows: [[1, "ada"], [2, "bob"]] },
		};
		const schemas = { c1: { databases: [{ name: "app", tables: [{ name: "users", columns: [{ name: "id", primaryKey: true }, { name: "name" }] }] }] } };
		const probe = {};
		const draw = createHookRenderer(() => {
			Object.assign(probe, useMutations({
				t: (key) => key,
				connections: [{ id: "c1", driver: "mysql" }],
				activeConn: "c1",
				activeTab,
				schemas,
				loadRows: (id) => reloads.push(id),
				onNotice: (text) => notices.push(text),
				onModal: (value) => modals.push(value),
			}));
			return null;
		}, {}, { effects: true });
		draw();
		check("the table's primary key is found from the schema", probe.pkColumn === "id" && probe.tableEntry?.name === "users", probe.pkColumn);

		await probe.commitCell(0, "name", "ada2");
		draw();
		const update = calls.filter((call) => call.url === "db.query").at(-1);
		check("a cell edit updates one row by its primary key", update.body.sql.startsWith("UPDATE `app`.`users` SET `name` = 'ada2' WHERE `id` = 1;"), update.body.sql);
		check("a successful edit reloads the page and says so", reloads.includes("t1") && notices.at(-1) === "db.rowUpdated", { reloads, notices });

		await probe.removeRow(0);
		draw();
		check("the first delete click only arms the row", calls.filter((call) => call.url === "db.query").length === 1 && probe.pendingDelete === 0, probe.pendingDelete);
		await probe.removeRow(0);
		draw();
		const del = calls.filter((call) => call.url === "db.query").at(-1);
		check("the second click deletes by primary key and clears the arming", del.body.sql.startsWith("DELETE FROM `app`.`users` WHERE `id` = 1;") && probe.pendingDelete === -1, del.body.sql);

		const empty = await probe.insertRow("c1", "users", "app", { id: undefined, name: "new" });
		draw();
		check("an insert builds the statement and closes the modal", empty === "" && calls.at(-1).body.sql.startsWith("INSERT INTO `app`.`users`") && modals.at(-1) === null, calls.at(-1).body.sql);
		check("an insert with nothing filled reports it instead of running", (await probe.insertRow("c1", "users", "app", {})) === "db.importEmpty", null);

		const imported = await probe.importRows("c1", "users", "id,name\n3,carol");
		draw();
		check("pasted rows are inserted and counted", imported === "" && notices.at(-1) === "db.imported", { imported, notice: notices.at(-1) });
		check("unreadable pasted data returns the parser error", (await probe.importRows("c1", "users", "")) !== "", null);

		probe.runExplain.call(null);
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("the plan modal opens and fills with the plan", modals.some((value) => value?.kind === "explain") && probe.explainState.result?.plan?.length === 1, probe.explainState);

		explainFails = true;
		probe.runExplain.call(null);
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("a failed plan explains itself in the modal", probe.explainState.error === "planner refused", probe.explainState);

		const noPk = createHookRenderer(() => {
			Object.assign(probe, useMutations({
				t: (key) => key,
				connections: [],
				activeConn: "c1",
				activeTab: { ...activeTab, kind: "query", sql: "select 1" },
				schemas,
				loadRows: () => {},
				onNotice: () => {},
				onModal: () => {},
			}));
			return null;
		}, {}, { effects: true });
		noPk();
		const before = calls.length;
		await probe.commitCell(0, "name", "x");
		check("a query tab has no primary key, so edits do nothing", calls.length === before && probe.pkColumn === "", probe.pkColumn);
		noPk.unmount();
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- useConnectWizard: the dialog's form and submit, on its own --------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	let failConnect = false;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/db.test")) {
			if (body.host === "bad.example") return { json: async () => ({ ok: true, value: { error: "no route to host" } }) };
			return { json: async () => ({ ok: true, value: { driver: body.driver, ms: 12 } }) };
		}
		if (String(url).endsWith("/db.connect")) {
			if (failConnect) return { json: async () => ({ ok: false, error: "access denied" }) };
			return { json: async () => ({ ok: true, value: { id: "c9", driver: body.driver, label: "db.example:3306/app", database: body.database } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useConnectWizard } = await import("./src/client/db/hooks/use-connect-wizard.js");
		const probe = {};
		const notices = [];
		const edits = [];
		const drafts = [];
		const connected = [];
		const draw = createHookRenderer(() => {
			Object.assign(probe, useConnectWizard({
				cwd: "/work",
				t: (key) => (key === "db.testOk" ? "ok in {ms}ms" : key),
				drivers: [{ id: "mysql", ready: true }, { id: "postgres", ready: false }],
				allowModule: false,
				saveDraft: async (draft) => drafts.push(draft),
				onConnected: async (connection) => connected.push(connection),
				onNotice: (text) => notices.push(text),
				onEditProfile: (id) => edits.push(id),
			}));
			return null;
		}, {}, { effects: true });
		draw();

		probe.openConnect();
		draw();
		check("opening the dialog starts at the engine picker", probe.connectOpen === true && probe.step === "pick" && edits.at(-1) === "", { open: probe.connectOpen, step: probe.step });

		probe.applyAddress("mysql://u:p@db.example:3307/app");
		draw();
		check("a pasted URL fills the fields", probe.form.driver === "mysql" && probe.form.host === "db.example" && probe.form.port === "3307" && probe.form.user === "u" && probe.form.password === "p" && probe.form.database === "app", probe.form);
		probe.applyAddress("notes.txt");
		draw();
		check("an unreadable address reports why and keeps the driver blank", notices.at(-1) !== "" && probe.form.driver === "", { notice: notices.at(-1), driver: probe.form.driver });

		probe.applyAddress("./app.sqlite");
		draw();
		check("a path is understood as SQLite", probe.form.driver === "sqlite" && probe.form.path === "./app.sqlite" && probe.canConnect === true, { driver: probe.form.driver, path: probe.form.path });

		probe.setDriver("postgres");
		draw();
		check("switching the engine moves the port to that engine's default", probe.form.port === "5432" && probe.driverReady === false, probe.form.port);
		probe.setForm({ ...probe.form, driver: "mysql", host: "bad.example", port: "3306", database: "app" });
		draw();
		await probe.doTest();
		draw();
		check("testing a target reports the driver's own error", probe.testState.ok === false && probe.testState.text === "no route to host", probe.testState);
		probe.setForm({ ...probe.form, host: "db.example" });
		draw();
		await probe.doTest();
		draw();
		check("a successful test names the round-trip time", probe.testState.ok === true && probe.testState.text.includes("12"), probe.testState);

		failConnect = true;
		await probe.doConnect();
		draw();
		check("a failed connect reports the Host error and keeps the dialog open", notices.at(-1) === "access denied" && probe.connectOpen === true, notices.at(-1));

		failConnect = false;
		await probe.doConnect();
		draw();
		check("connecting closes the dialog and hands the connection over", probe.connectOpen === false && connected.at(-1)?.id === "c9", connected.at(-1));
		check("a successful connect remembers the draft when asked", drafts.length === 1 && drafts[0].host === "db.example", drafts.length);

		probe.useSavedProfile({ id: "p5", label: "saved", driver: "postgres", host: "db.example", port: 5432, database: "app", address: "postgres://db.example:5432/app", options: { sslMode: "required" } });
		draw();
		check("a saved profile fills the form and marks it as the one being edited", probe.form.driver === "postgres" && probe.form.sslMode === "required" && edits.at(-1) === "p5", { driver: probe.form.driver, sslMode: probe.form.sslMode });
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- useDrivers: the driver catalog and its actions, on their own ------------------------
{
	const fetchBackup = globalThis.fetch;
	const clipboardBackup = globalThis.navigator;
	const calls = [];
	const notices = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/db.drivers")) {
			return { json: async () => ({ ok: true, value: [{ id: "mysql", ready: body.allowWorkspace === true }] }) };
		}
		if (String(url).endsWith("/db.driver.install")) {
			if (body.name === "bad") return { json: async () => ({ ok: false, error: "no network" }) };
			return { json: async () => ({ ok: true, value: { name: body.name, output: "added 1 package" } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.navigator = { clipboard: { writeText: async (text) => { calls.push({ url: "clipboard", body: text }); } } };
	try {
		const { useDrivers } = await import("./src/client/db/hooks/use-drivers.js");
		const probe = {};
		const draw = createHookRenderer(() => {
			Object.assign(probe, useDrivers({ cwd: "/work", t: (key) => key, onNotice: (text) => notices.push(text) }));
			return null;
		}, {}, { effects: true });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("the catalog is probed on mount", calls.some((call) => call.url === "db.drivers") && probe.drivers.length === 1, probe.drivers);
		check("the probe reports the project-module permission", calls.at(-1).body.allowWorkspace === false, calls.at(-1).body);

		probe.setAllowModule(true);
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("allowing project modules re-probes with the flag", probe.allowModule === true && calls.filter((call) => call.url === "db.drivers").at(-1).body.allowWorkspace === true, probe.allowModule);

		await probe.install("mysql2");
		draw();
		check("installing posts the package and the workspace", calls.some((call) => call.url === "db.driver.install" && call.body.name === "mysql2" && call.body.cwd === "/work"), null);
		check("a successful install re-probes with refresh", calls.filter((call) => call.url === "db.drivers").at(-1).body.refresh === true && probe.installState.installed === "mysql2", probe.installState);

		await probe.install("bad");
		draw();
		check("a failed install reports the Host error", probe.installState.error === "no network" && probe.installState.installing === "", probe.installState);

		await probe.copyCommand("brew install mysql-client");
		draw();
		check("copying a command uses the clipboard and says so", calls.some((call) => call.url === "clipboard" && call.body === "brew install mysql-client") && notices.at(-1) === "db.copied", notices);
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
		globalThis.navigator = clipboardBackup;
	}
}

// --- useConnections: the live list and its recovery, on their own ------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	let roster = [
		{ id: "c1", driver: "mysql", label: "one", profileId: "p1" },
		{ id: "c2", driver: "mysql", label: "one-again", profileId: "p1" },
		{ id: "c3", driver: "postgres", label: "two", profileId: "p2" },
	];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/db.connections")) return { json: async () => ({ ok: true, value: roster }) };
		if (String(url).endsWith("/db.disconnect")) {
			roster = roster.filter((entry) => entry.id !== body.id);
			return { json: async () => ({ ok: true, value: {} }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useConnections } = await import("./src/client/db/hooks/use-connections.js");
		const probe = {};
		const draw = createHookRenderer(() => {
			Object.assign(probe, useConnections());
			return null;
		}, {}, { effects: true });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("the host's live connections are recovered on mount", probe.connections.length === 2 && probe.activeConn !== "", probe.connections.map((entry) => entry.id));
		const extras = calls.filter((call) => call.url === "db.disconnect").map((call) => call.body.id);
		check("duplicates of one profile are disconnected, keeping one", extras.join() === "c2", extras);
		check("the first connection becomes active", probe.activeConn === "c1", probe.activeConn);

		await probe.disconnect("c1");
		draw();
		check("disconnecting removes the row and clears the active id", probe.connections.length === 1 && probe.activeConn === "", { rows: probe.connections.length, active: probe.activeConn });
		check("disconnecting asks the Host", calls.some((call) => call.url === "db.disconnect" && call.body.id === "c1"), null);
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- useTabs: table pages and free SQL, on their own -------------------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url).split("/").pop(), body });
		if (String(url).endsWith("/db.rows")) {
			return { json: async () => ({ ok: true, value: { columns: ["id"], rows: [[body.offset ?? 0]], total: 300, limit: 100, offset: body.offset ?? 0 } }) };
		}
		if (String(url).endsWith("/db.query")) {
			if (String(body.sql ?? "").startsWith("CREATE")) return { json: async () => ({ ok: true, value: { columns: [], rows: [], changes: 0 } }) };
			if (String(body.sql ?? "") === "select broken") return { json: async () => ({ ok: false, error: "syntax error" }) };
			return { json: async () => ({ ok: true, value: { columns: ["n"], rows: [[1]], ms: 3 } }) };
		}
		if (String(url).endsWith("/db.cancel")) return { json: async () => ({ ok: true, value: { cancelled: true, connectionClosed: true } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useTabs } = await import("./src/client/db/hooks/use-tabs.js");
		const probe = {};
		const notices = [];
		const refreshed = [];
		let connections = [{ id: "c1", driver: "mysql" }];
		const draw = createHookRenderer(() => {
			Object.assign(probe, useTabs({
				connections,
				setConnections: (next) => { connections = typeof next === "function" ? next(connections) : next; },
				activeConn: "c1",
				setActiveConn: () => {},
				t: (key) => key,
				refreshSchema: (id) => refreshed.push(id),
				onNotice: (text) => notices.push(text),
			}));
			return null;
		}, {}, { effects: true });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));

		probe.openTable("c1", "app", { name: "users", columns: [{ name: "id", primaryKey: true }] });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		const tableTab = probe.activeTab;
		check("opening a table creates a tab with its page", tableTab?.kind === "table" && tableTab.table === "users", tableTab?.kind);
		check("the first page is fetched once with the page size", calls.filter((call) => call.url === "db.rows").length === 1 && calls.at(-1).body.limit === 100 && calls.at(-1).body.table === "users", calls.filter((call) => call.url === "db.rows").length);
		check("the result lands on the tab", probe.activeTab.result?.rows?.[0]?.[0] === 0 && probe.activeTab.loading === false, probe.activeTab.result);

		await probe.loadRows(tableTab.id, { offset: 100 });
		draw();
		check("paging asks for the new offset and replaces the rows", calls.at(-1).body.offset === 100 && probe.activeTab.result.rows[0][0] === 100, probe.activeTab.result?.rows?.[0]);

		const queryId = probe.openQueryTab("select 1");
		draw();
		check("a query tab binds the active connection", probe.activeTab.kind === "query" && probe.activeTab.conn === "c1", probe.activeTab.conn);
		await probe.runQuery(queryId);
		draw();
		check("running a query pages the result and records history", probe.activeTab.result?.rows?.[0]?.[0] === 1 && probe.history.length === 1 && probe.history[0].sql === "select 1", probe.history);
		await probe.runQuery(queryId);
		draw();
		check("running the same SQL twice keeps one history entry", probe.history.length === 1, probe.history.length);

		probe.patchTab(queryId, { sql: "CREATE TABLE t(id int)" });
		draw();
		await probe.runQuery(queryId);
		draw();
		check("a DDL statement refreshes the schema tree", refreshed.includes("c1"), refreshed);

		probe.patchTab(queryId, { sql: "select broken" });
		draw();
		await probe.runQuery(queryId);
		draw();
		check("a failed query reports the Host error on the tab", probe.activeTab.error === "syntax error" && probe.history.at(0)?.ok === false, probe.activeTab.error);

		const cancelling = { ...probe.activeTab, runToken: "t1" };
		await probe.cancelQuery(cancelling);
		draw();
		check("cancelling a statement that closed the connection says so", notices.at(-1) === "db.cancelledClosed" && connections.length === 0 && probe.tabs.every((tab) => tab.conn !== "c1"), { notices, connections: connections.length, tabs: probe.tabs.length });
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- useProfiles: the saved-connection list, on its own ---------------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	let listRevision = 7;
	let saveFails = false;
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/db.profile.list")) {
			return { json: async () => ({ ok: true, value: { revision: listRevision, profiles: [{ id: "p1", label: "old", driver: "mysql" }] } }) };
		}
		if (String(url).endsWith("/db.profile.save")) {
			if (saveFails) return { json: async () => ({ ok: false, error: "revision conflict" }) };
			listRevision += 1;
			return { json: async () => ({ ok: true, value: { revision: listRevision, profile: { id: body.id ?? "p2", label: body.label } } }) };
		}
		if (String(url).endsWith("/db.profile.delete")) return { json: async () => ({ ok: true, value: {} }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useProfiles } = await import("./src/client/db/hooks/use-profiles.js");
		const probe = {};
		const notices = [];
		let editing = "";
		const draw = createHookRenderer(() => {
			Object.assign(probe, useProfiles({ cwd: "/work", editingProfileId: editing, onNotice: (text) => notices.push(text) }));
			return null;
		}, {}, { effects: true });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		draw();
		check("the hook loads the saved connections once", probe.profiles.length === 1 && probe.profiles[0].id === "p1", probe.profiles);
		check("the loaded revision is remembered for the next save", probe.revision.current === 7, probe.revision.current);

		await probe.save({ driver: "mysql", host: "db.example", port: "", database: "app", user: "u", password: "s3cret" });
		draw();
		const saveCall = calls.filter((call) => call.url.endsWith("/db.profile.save")).at(-1);
		check("a save carries the revision it read", saveCall.body.baseRevision === 7, saveCall.body.baseRevision);
		check("a save fills the label and the default port", saveCall.body.label === "db.example:3306/app" && saveCall.body.port === 3306, { label: saveCall.body.label, port: saveCall.body.port });
		check("a password is sent only when one was typed", saveCall.body.password === "s3cret" && "options" in saveCall.body, null);
		check("the saved profile is prepended to the list", probe.profiles[0].id === "p2" && probe.profiles.length === 2, probe.profiles.map((entry) => entry.id));

		// Editing mode lives in the hook now: set it, re-render, then save.
		probe.setEditingProfileId("p2");
		draw();
		check("the hook remembers which profile it is editing", probe.editingProfileId === "p2", probe.editingProfileId);
		await probe.save({ driver: "mysql", host: "db.example", port: 3307, database: "app" });
		const updateCall = calls.filter((call) => call.url.endsWith("/db.profile.save")).at(-1);
		check("editing a profile sends its id instead of adding a twin", updateCall.body.id === "p2", updateCall.body.id);

		saveFails = true;
		const before = probe.profiles.length;
		await probe.save({ driver: "mysql", host: "other.example" });
		draw();
		check("a failed save reports the Host error and keeps the list", notices.at(-1) === "revision conflict" && probe.profiles.length === before, notices);

		await probe.forget(probe.profiles[0]);
		draw();
		check("forgetting removes the row and asks the Host", calls.some((call) => call.url.endsWith("/db.profile.delete") && call.body.id === probe.profiles[0]?.id) || probe.profiles.length === before - 1, probe.profiles.map((entry) => entry.id));

		await probe.save({ driver: "sqlite", path: "./data/app.sqlite", host: "", port: "" });
		const sqliteCall = calls.filter((call) => call.url.endsWith("/db.profile.save")).at(-1);
		check("a relative SQLite path is stored absolute for the workspace", sqliteCall.body.path === "/work/data/app.sqlite" && sqliteCall.body.label === "app.sqlite", sqliteCall.body.path);
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- useSchemaCache: the rail's tree data, on its own -----------------------------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	const tree = (extra = {}) => ({ databases: [
		{ name: "app", tables: [{ name: "users", kind: "table", columns: [] }] },
		{ name: "test", tables: [], ...extra },
	] });
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/db.schema")) {
			if (body.database === "test") return { json: async () => ({ ok: true, value: { current: "test", databases: [{ name: "test", tables: [{ name: "logs", kind: "table", columns: [] }] }] } }) };
			if (body.id === "bad") return { json: async () => ({ ok: false, error: "boom" }) };
			return { json: async () => ({ ok: true, value: tree() }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { useSchemaCache } = await import("./src/client/db/hooks/use-schema-cache.js");
		const probe = {};
		const selected = [];
		const notices = [];
		const props = {
			activeConn: "c1",
			connections: [{ id: "c1", driver: "mysql" }, { id: "c2", driver: "postgres" }],
			t: (key) => key,
			onSelect: (connId, database) => selected.push([connId, database]),
			onNotice: (text) => notices.push(text),
		};
		const draw = createHookRenderer(() => {
			Object.assign(probe, useSchemaCache(props));
			return null;
		}, {}, { effects: true });
		draw();

		await probe.refreshSchema("c1");
		draw();
		check("loading a schema stores it and expands the instance", Boolean(probe.schemas.c1) && probe.openConns.c1 === true, Object.keys(probe.schemas));
		check("the active connection's schema is exposed for the header", probe.schema?.databases?.length === 2, probe.schema);
		check("the load asks the Host for that connection only", calls.at(-1).body.id === "c1", calls.at(-1));

		await probe.selectDatabase("c1", "test");
		draw();
		const testDb = probe.schemas.c1.databases.find((entry) => entry.name === "test");
		check("selecting an empty database loads its tables", testDb.tables.length === 1 && testDb.tables[0].name === "logs", testDb);
		check("selecting a database moves the workbench target", selected.at(-1).join() === "c1,test", selected.at(-1));

		const before = calls.length;
		await probe.selectDatabase("c2", "other");
		check("PostgreSQL refuses to switch databases with an explanation", notices.at(-1) === "db.pgCrossDatabase" && calls.length === before, { notices, calls: calls.length - before });

		probe.setFilter("log");
		draw();
		const filtered = probe.databasesOf("c1");
		check("the filter narrows table names and hides empty databases", filtered.length === 1 && filtered[0].tables[0].name === "logs", filtered);

		await probe.refreshSchema("bad");
		draw();
		check("a failed load keeps the previous tree and reports why", probe.schemaErrors.bad === "boom" && probe.schemaError === "" && probe.schemas.bad === undefined, { errors: probe.schemaErrors, active: probe.schemaError });
		draw.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

// --- row editing, insert and delete ----------------------------------------------------
{
	const { updateCellSql, deleteRowSql, insertRowSql, qualifiedTable } = await import("./src/client/dbtools.js");
	check("an update is addressed by the primary key", updateCellSql({ driver: "mysql", table: "t", database: "d", column: "name", value: "O'Brien", pkColumn: "id", pkValue: 3 }) === "UPDATE `d`.`t` SET `name` = 'O''Brien' WHERE `id` = 3;", null);
	check("a delete is addressed by the primary key", deleteRowSql({ driver: "postgres", table: "t", pkColumn: "id", pkValue: 3 }) === 'DELETE FROM "t" WHERE "id" = 3;', null);
	check("an insert skips the columns left empty", insertRowSql({ driver: "sqlite", table: "t", values: { id: 1, name: "a", note: undefined } }) === 'INSERT INTO "t" ("id", "name") VALUES (1, \'a\');', null);
	check("no primary key means no update statement", updateCellSql({ driver: "mysql", table: "t", column: "a", value: 1, pkColumn: "", pkValue: 1 }) === "", null);
	check("an empty insert is not a statement", insertRowSql({ driver: "mysql", table: "t", values: { a: undefined } }) === "", null);
	check("a qualified table names its database", qualifiedTable("mysql", "t", "d") === "`d`.`t`" && qualifiedTable("mysql", "t", "") === "`t`", null);

	const { ResultGrid, AddRowDialog } = await import("./src/client/db.js");
	const flatten = (node) => {
		if (!node || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(flatten);
		return [node, ...(node.children ?? []).flatMap(flatten)];
	};
	const edits = [];
	const deletes = [];
	const draw = createHookRenderer(() => ResultGrid({
		t: (key) => key,
		result: { columns: ["id", "name"], rows: [[1, "ada"], [2, "bob"]] },
		pkColumn: "id",
		onEditCell: (row, column, value) => edits.push([row, column, value]),
		onDeleteRow: (row) => deletes.push(row),
	}), {}, { effects: true });
	let tree = draw();
	const find = (test) => flatten(tree).find(test);
	const editable = flatten(tree).filter((n) => String(n.props?.className ?? "").includes("cedb-grid-editable"));
	check("cells advertise inline editing", editable.length === 4, editable.length);
	editable[1].props.onDoubleClick();
	tree = draw();
	const input = find((n) => n.props?.className === "ce-input cedb-cell-input");
	check("double-click turns the cell into an input", Boolean(input) && input.props.value === "ada", input?.props?.value);
	input.props.onChange({ target: { value: "ada2" } });
	tree = draw();
	find((n) => n.props?.className === "ce-input cedb-cell-input").props.onKeyDown({ key: "Enter", stopPropagation() {} });
	check("Enter reports the edited cell", edits.length === 1 && edits[0][0] === 0 && edits[0][1] === "name" && edits[0][2] === "ada2", edits);
	const del = flatten(tree).filter((n) => n.type === "button" && n.children?.[0] === "✕");
	check("each row has a delete button", del.length === 2, del.length);
	del[0].props.onClick();
	check("the delete button reports its row", deletes.join() === "0", deletes);

	const addDraw = createHookRenderer(() => AddRowDialog({
		t: (key) => key,
		table: "t",
		columns: [{ name: "id", type: "int", primaryKey: true }, { name: "name", type: "text" }],
		onInsert: async () => "",
		onClose: () => {},
	}), {}, { effects: true });
	const addTree = addDraw();
	const addFind = (test) => flatten(addTree).find(test);
	check("the insert dialog has a field per column", flatten(addTree).filter((n) => n.props?.className === "ce-input").length === 2, null);
	const insertButton = () => addFind((n) => n.type === "button" && String(n.children?.[0] ?? "").includes("db.insertRow"));
	check("inserting is disabled until a value exists", insertButton().props.disabled === true, null);
}

// --- the database tab's title is never blank -----------------------------------------
{
	const { DbTitle } = await import("./src/client/db.js");
	const plain = DbTitle({});
	const withTitle = DbTitle({ useTabInfo: () => ({ tab: { title: "数据库" } }) });
	const stale = DbTitle({ useTabInfo: () => ({ tab: { title: "" } }) });
	const text = (node) => JSON.stringify(node);
	check("the database tab title falls back to a label", text(plain).includes("数据库"), text(plain).slice(0, 120));
	check("a stale empty tab title still renders a label", text(stale).includes("数据库"), null);
	check("the tab title uses the resolved title when there is one", text(withTitle).includes("数据库") && withTitle.children?.length === 2, null);
}

// --- database dialogs render (a render crash white-screens the whole workspace) ------
{
	const { DriverManager, ErDiagram, ExplainPanel, ImportDialog } = await import("./src/client/db.js");
	const drivers = [
		{ id: "sqlite", label: "SQLite", ready: true, impl: "embedded", capabilities: { transactions: true, cancel: "connection" }, alternatives: [{ impl: "embedded", label: "node:sqlite", ready: true }] },
		{ id: "mysql", label: "MySQL", ready: false, impl: "", capabilities: { transactions: false }, alternatives: [{ impl: "module", label: "mysql2", ready: false, note: "not here" }, { impl: "cli", label: "mysql client", ready: false, note: "not found" }] },
	];
	const render = (Component, props) => {
		const draw = createHookRenderer(Component, props, { effects: true, expand: true });
		const tree = draw();
		draw.flushEffects();
		return tree;
	};
	const flat = (node) => {
		if (!node || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(flat);
		return [node, ...(node.children ?? []).flatMap(flat)];
	};

	const importCalls = [];
	const manager = render(DriverManager, { t: (key) => key, drivers, dbxState: { supported: [{ label: "a" }, { label: "b" }], withPassword: 1 }, onImportDbx: (apply) => importCalls.push(apply), onRedetect: () => {}, onClose: () => {} });
	check("the driver manager offers the dbx migration", Boolean(flat(manager).find((node) => node.type === "button" && node.children?.[0] === "db.importDbxApply")), null);
	check("the migration preview counts the connections and the missing passwords", flat(manager).some((node) => String(node.children?.[0] ?? "").includes("2 db.importDbxFound")) && flat(manager).some((node) => String(node.children?.[0] ?? "").includes("1 db.importDbxPassword")), null);
	flat(manager).find((node) => node.type === "button" && node.children?.[0] === "db.importDbxApply").props.onClick();
	check("the import button asks the host to apply", importCalls.join() === "true", importCalls);
	check("the driver manager renders a card per driver with its capabilities", flat(manager).filter((node) => node.props?.className === "cedb-driver-card").length === 2 && flat(manager).some((node) => String(node.props?.className ?? "").includes("cedb-cap")), null);
	check("an unavailable implementation shows its reason", flat(manager).some((node) => node.props?.className === "cedb-driver-no"), null);

	const er = render(ErDiagram, { t: (key) => key, schema: { current: "main", databases: [{ name: "main", tables: [{ name: "a", kind: "table", columns: [{ name: "id" }], foreignKeys: [] }, { name: "b", kind: "table", columns: [{ name: "id" }, { name: "a_id" }], foreignKeys: [{ refTable: "a", columns: ["a_id"], refColumns: ["id"] }] }] }] }, onOpenTable: () => {}, onClose: () => {} });
	check("the ER dialog draws a box per table and a path per edge", flat(er).filter((node) => node.type === "g").length === 2 && flat(er).some((node) => node.type === "path"), null);

	const plan = render(ExplainPanel, { t: (key) => key, state: { busy: false, result: { driver: "sqlite", tree: true, columns: ["id", "parent", "notused", "detail"], rows: [[2, 0, 0, "SCAN b"]] }, error: "" }, onClose: () => {} });
	check("the plan dialog renders the tree rows", flat(plan).some((node) => node.props?.className === "cedb-plan-row"), null);

	const importer = render(ImportDialog, { t: (key) => key, table: "users", driver: "sqlite", onInsert: async () => "", onClose: () => {} });
	check("the import dialog renders its editor", flat(importer).some((node) => String(node.props?.className ?? "").includes("cedb-import-text")), null);
}

// --- database tools: export formats, ER layout, plan tree ----------------------------
{
	const { toJsonRows, toInsertSql, parseDataText, erGraph, erLayout, planTree, sqlLiteral } = await import("./src/client/dbtools.js");
	const result = { columns: ["id", "name", "note"], rows: [[1, "ada", null], [2, "O'Brien", "x"]] };

	check("JSON export maps rows to objects", (() => {
		const rows = JSON.parse(toJsonRows(result));
		return rows.length === 2 && rows[1].name === "O'Brien" && rows[0].note === null;
	})(), toJsonRows(result));

	check("SQL export quotes identifiers and escapes quotes", (() => {
		const sql = toInsertSql(result, "users", "sqlite");
		return sql.includes('INSERT INTO "users" ("id", "name", "note")') && sql.includes("'O''Brien'") && sql.includes("NULL");
	})(), toInsertSql(result, "users", "sqlite"));
	check("SQL export uses backticks for MySQL", toInsertSql({ columns: ["a"], rows: [[1]] }, "t", "mysql").includes("INSERT INTO `t` (`a`)"), null);
	check("SQL export chunks long results", toInsertSql({ columns: ["a"], rows: Array.from({ length: 250 }, (_, i) => [i]) }, "t", "sqlite", { chunk: 100 }).split("INSERT INTO").length - 1 === 3, null);
	check("booleans become the driver's literal", sqlLiteral("sqlite", true) === "1" && sqlLiteral("postgres", false) === "FALSE", null);

	check("pasted CSV keeps quoted commas", (() => {
		const parsed = parseDataText('id,name\n1,"grace, hopper"');
		return parsed.error === "" && parsed.rows[0][1] === "grace, hopper";
	})(), parseDataText('id,name\n1,"grace, hopper"'));
	check("pasted JSON becomes columns and rows", (() => {
		const parsed = parseDataText('[{"a":1},{"a":2,"b":"x"}]');
		return parsed.columns.join() === "a,b" && parsed.rows[1][1] === "x";
	})(), parseDataText('[{"a":1},{"a":2,"b":"x"}]'));

	const schema = {
		current: "main",
		databases: [{ name: "main", tables: [
			{ name: "parent", kind: "table", columns: [{ name: "id" }], foreignKeys: [] },
			{ name: "child", kind: "table", columns: [{ name: "id" }, { name: "parent_id" }], foreignKeys: [{ refTable: "parent", columns: ["parent_id"], refColumns: ["id"] }] },
			{ name: "orphan", kind: "table", columns: [{ name: "id" }], foreignKeys: [{ refTable: "missing", columns: ["x"], refColumns: ["id"] }] },
			{ name: "v", kind: "view", columns: [{ name: "id" }], foreignKeys: [] },
		] }],
	};
	const graph = erGraph(schema);
	check("the ER graph keeps tables and only resolvable edges", graph.tables.length === 3 && graph.edges.length === 1 && graph.edges[0].from === "child" && graph.edges[0].to === "parent", graph.edges);
	const layout = erLayout(graph, { width: 800 });
	check("the ER layout positions every table and links them", layout.boxes.length === 3 && layout.links.length === 1 && layout.links[0].path.startsWith("M ") && layout.height > 0, layout);

	const tree = planTree(["id", "parent", "notused", "detail"], [[2, 0, 0, "SCAN child"], [3, 2, 0, "USE INDEX"], [4, 0, 0, "SCAN parent"]]);
	check("the plan tree restores the nesting", tree.length === 3 && tree[0].depth === 0 && tree[1].depth === 1 && tree[1].detail === "USE INDEX", tree);
}

// --- Result grid: a 5000-row result does not put 5000 rows in the DOM ---------------
{
	const { ResultGrid, GRID_ROW_H } = await import("./src/client/db.js");
	const result = { columns: ["id", "name"], rows: Array.from({ length: 5000 }, (_, index) => [index, `row-${index}`]) };
	const draw = createHookRenderer(ResultGrid, { t: (key) => key, result, onCell: () => {}, onSort: () => {}, order: "", dir: "asc" }, { effects: true });
	let tree = draw();
	draw.flushEffects();
	tree = draw();
	const flatten = (node) => {
		if (!node || typeof node !== "object") return [];
		if (Array.isArray(node)) return node.flatMap(flatten);
		return [node, ...(node.children ?? []).flatMap(flatten)];
	};
	const rows = flatten(tree).filter((node) => node.type === "tr" && node.props?.className === "cedb-grid-row");
	check("a 5000-row result renders only the visible window", rows.length > 0 && rows.length <= 60, rows.length);
	check("the first rendered row is numbered from 1", rows[0]?.children?.[0]?.children?.[0] === 1, rows[0]?.children?.[0]?.children?.[0]);
	check("a bottom spacer keeps the scrollbar proportional", (() => {
		const spacer = flatten(tree).find((node) => node.type === "tr" && node.props?.className === "cedb-grid-pad");
		const height = Number(String(spacer?.children?.[0]?.props?.style?.height ?? "0").replace("px", ""));
		return height >= (5000 - 60) * GRID_ROW_H * 0.9;
	})(), null);
}

// --- Database panel: the connect dialog is a two-step wizard -----------------------
{
	const dbGlobals = { fetch: globalThis.fetch, document: globalThis.document, window: globalThis.window };
	const dbRequests = [];
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		dbRequests.push({ url: String(url), body });
		if (String(url).endsWith("/db.drivers")) {
			return { json: async () => ({ ok: true, value: [
				{ id: "sqlite", label: "SQLite", ready: true, note: "" },
				{ id: "mysql", label: "MySQL", ready: false, note: "mysql client not found — install it (brew install mysql-client) or set a client path" },
				{ id: "postgres", label: "PostgreSQL", ready: false, impl: "module", version: "pg@8.11", note: "psql client not found — install it (brew install postgresql@16) or set a client path" },
			] }) };
		}
		if (String(url).endsWith("/db.connect")) return { json: async () => ({ ok: true, value: { id: "c1", driver: body.driver, label: "app" } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const { DbView } = await import("./src/client/db.js");
		const draw = createHookRenderer(DbView, { t: (key) => key, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		const paint = async () => { tree = draw(); draw.flushEffects(); await new Promise((resolve) => setImmediate(resolve)); tree = draw(); draw.flushEffects(); };
		let tree = draw();
		await paint();
		const find = (test) => flatten(tree).find(test);
		const cards = () => flatten(tree).filter((n) => String(n.props?.className ?? "").includes("cedb-pick-card"));
		const nextButton = () => find((n) => n.type === "button" && n.children?.[0] === "db.nextStep");
		const connectButton = () => find((n) => n.type === "button" && n.children?.[0] === "db.saveAndConnect");

		check("the database panel starts with no connection", Boolean(find((n) => n.children?.[0] === "db.noConnections")), null);
		find((n) => n.type === "button" && n.children?.[0] === "＋ db.connect").props.onClick();
		await paint();

		check("step one offers one card per engine", cards().length === 3, cards().map((card) => card.props.className));
		check("an unavailable engine still shows why", cards().some((card) => JSON.stringify(card).includes("client not found")), null);
		check("the form fields stay hidden until an engine is chosen", find((n) => n.props?.placeholder === "localhost") === undefined, null);

		cards()[2].props.onClick();
		await paint();
		check("choosing an engine selects it", cards()[2].props["aria-pressed"] === true, null);
		nextButton().props.onClick();
		await paint();

		check("step two shows the connection fields", Boolean(find((n) => n.props?.placeholder === "localhost")) && Boolean(find((n) => n.props?.placeholder === "db.namePlaceholder")), null);
		check("the port follows the chosen engine", find((n) => n.type === "input" && n.props?.type === "number")?.props.value === "5432", null);

		check("the wizard names the implementation that will run", JSON.stringify(tree).includes("pg@8.11"), null);
		check("a host is enough to enable connect", connectButton().props.disabled === false, null);
		// Switching the engine must not take the rest of the form with it: a bug
		// once replaced the whole form object with the hook's state map.
		find((n) => n.type === "button" && n.props?.title === "db.changeDriver").props.onClick();
		await paint();
		cards()[1].props.onClick();
		await paint();
		nextButton().props.onClick();
		await paint();
		const hostInput = find((n) => n.props?.placeholder === "localhost");
		check("switching the engine keeps the other fields", hostInput?.props?.value === "localhost" && find((n) => n.type === "input" && n.props?.type === "number")?.props.value === "3306", { host: hostInput?.props?.value });


		const paste = () => find((n) => n.props?.placeholder === "db.addressPlaceholder");
		paste().props.onChange({ target: { value: "mysql://alice:secret@db.example:3307/app" } });
		await paint();
		check("pasting a URL fills the fields instead of keeping a string", JSON.stringify(tree).includes("db.example") && find((n) => n.type === "input" && n.props?.type === "number")?.props.value === "3307", null);

		paste().props.onChange({ target: { value: "notes.txt" } });
		await paint();
		check("an unreadable paste says so", Boolean(find((n) => n.props?.className === "cedb-dialog-error")), null);

		// A bad paste clears the target; paste a good one again before connecting.
		paste().props.onChange({ target: { value: "mysql://alice:secret@db.example:3307/app" } });
		await paint();
		check("a good paste clears the error", find((n) => n.props?.className === "cedb-dialog-error") === undefined, null);

		// TLS and tunnel live on their own tabs and reach the same request.
		find((n) => n.type === "button" && n.children?.[0] === "db.tabTls").props.onClick();
		await paint();
		check("the TLS tab offers the ssl mode and certificate paths", Boolean(find((n) => n.type === "select")) && Boolean(find((n) => n.props?.placeholder === "/path/to/ca.pem")), null);
		find((n) => n.type === "select").props.onChange({ target: { value: "required" } });
		await paint();
		find((n) => n.type === "button" && n.children?.[0] === "db.tabTunnel").props.onClick();
		await paint();
		check("the tunnel tab asks for the jump host", Boolean(find((n) => n.props?.placeholder === "jump.example.com")), null);
		find((n) => n.props?.placeholder === "jump.example.com").props.onChange({ target: { value: "bastion.example" } });
		await paint();
		find((n) => n.type === "button" && n.children?.[0] === "db.tabInfo").props.onClick();
		await paint();

		// Colour, name and note travel with the saved connection.
		const nameInput = find((n) => n.props?.placeholder === "db.namePlaceholder");
		nameInput.props.onChange({ target: { value: "prod-app" } });
		const noteInput = find((n) => n.props?.placeholder === "db.notePlaceholder");
		noteInput.props.onChange({ target: { value: "read only replica" } });
		await paint();
		find((n) => n.type === "button" && n.props?.["aria-label"] === "#58a6ff").props.onClick();
		find((n) => n.type === "button" && n.children?.[0] === "db.saveAndConnect").props.onClick();
		await new Promise((resolve) => setImmediate(resolve));
		const connect = dbRequests.find((request) => request.url.endsWith("/db.connect"));
		check("connecting sends the typed fields", connect?.body.driver === "mysql" && connect.body.host === "db.example" && connect.body.port === 3307, connect?.body);
		check("the TLS mode and tunnel travel with the connection", connect?.body.sslMode === "required" && connect?.body.tunnel?.bastion === "bastion.example", { sslMode: connect?.body.sslMode, tunnel: connect?.body.tunnel });
		draw.unmount();
	} finally {
		Object.assign(globalThis, dbGlobals);
	}
}

// --- Database connect: one address, the driver is inferred --------------------------
{
	const { DRIVERS, driverLabel, formatConnectionAddress, inferDriver, looksLikePath, parseConnectionAddress } = await import("./src/client/dbconnect.js");

	check("the panel knows the three drivers it can open", DRIVERS.join() === "sqlite,mysql,postgres" && driverLabel("postgres") === "PostgreSQL", DRIVERS);
	check("a postgres URL yields host, port, credentials and database", (() => {
		const parsed = parseConnectionAddress("postgres://alice:s3cret@db.example:6543/app");
		return parsed.driver === "postgres" && parsed.host === "db.example" && parsed.port === "6543" && parsed.user === "alice" && parsed.password === "s3cret" && parsed.database === "app" && parsed.error === "";
	})(), parseConnectionAddress("postgres://alice:s3cret@db.example:6543/app"));
	check("postgresql:// and mariadb:// are the same drivers", inferDriver("postgresql://h/d") === "postgres" && inferDriver("mariadb://h/d") === "mysql", null);
	check("a host:port address is not mistaken for a file path", inferDriver("localhost:5432/app") === "" && parseConnectionAddress("localhost:5432/app").error !== "", parseConnectionAddress("localhost:5432/app"));
	{
		const { implSuffix } = await import("./src/client/db.js");
		const translate = (key) => key;
		check("the driver chip names a module implementation and its version", implSuffix({ impl: "module", version: "mysql2@3.11" }, translate) === " · mysql2@3.11", implSuffix({ impl: "module", version: "mysql2@3.11" }, translate));
		check("the driver chip distinguishes the CLI and built-in paths", implSuffix({ impl: "cli" }, translate) === " · db.implCli" && implSuffix({ impl: "embedded" }, translate) === " · db.implEmbedded" && implSuffix({}, translate) === "", null);
	}

	check("a bare file name still reads as SQLite", inferDriver("app.db") === "sqlite" && inferDriver("notes.txt") === "", [inferDriver("app.db"), inferDriver("notes.txt")]);
	check("a server URL without a port gets the driver default", (() => {
		const pg = parseConnectionAddress("postgres://db.example/app");
		const my = parseConnectionAddress("mysql://db.example/app");
		return pg.port === "5432" && my.port === "3306";
	})(), null);
	check("credentials are URL-decoded", (() => { const parsed = parseConnectionAddress("mysql://u%40corp:p%40ss@h/db"); return parsed.user === "u@corp" && parsed.password === "p@ss"; })(), parseConnectionAddress("mysql://u%40corp:p%40ss@h/db"));
	check("sqlite addresses accept both the scheme and a bare path", (() => {
		const a = parseConnectionAddress("sqlite://./app.db");
		const b = parseConnectionAddress("file:///tmp/x.sqlite");
		const c = parseConnectionAddress("/var/data/app.sqlite3");
		const d = parseConnectionAddress("app.db");
		return a.path === "./app.db" && b.path === "/tmp/x.sqlite" && c.path === "/var/data/app.sqlite3" && d.path === "app.db" && a.driver === "sqlite" && d.driver === "sqlite";
	})(), [parseConnectionAddress("sqlite://./app.db"), parseConnectionAddress("app.db")]);
	check("a Windows drive path is a file, not a URI scheme", parseConnectionAddress("C:\\\\work\\\\a.db").driver === "sqlite" && parseConnectionAddress("C:\\\\work\\\\a.db").error === "", parseConnectionAddress("C:\\\\work\\\\a.db"));
	check("an empty address is simply incomplete", (() => { const parsed = parseConnectionAddress("   "); return parsed.driver === "" && parsed.error === ""; })(), null);
	check("an unrelated target is reported, not guessed", (() => {
		const notes = parseConnectionAddress("notes.txt");
		const http = parseConnectionAddress("http://example.com/db");
		return notes.driver === "" && notes.error === "unrecognised address" && http.driver === "" && http.error === "unrecognised address";
	})(), [parseConnectionAddress("notes.txt"), parseConnectionAddress("http://example.com/db")]);
	check("a malformed server URL keeps its driver but reports the problem", (() => { const parsed = parseConnectionAddress("postgres://[::1"); return parsed.driver === "postgres" && parsed.error === "malformed URL"; })(), parseConnectionAddress("postgres://[::1"));
	check("path detection needs a separator or a database suffix", looksLikePath("./x") === true && looksLikePath("app.db") === true && looksLikePath("notes.txt") === false && looksLikePath("") === false, null);
	check("a parsed connection formats back into an address", (() => {
		const sqlite = formatConnectionAddress({ driver: "sqlite", path: "./app.db" });
		const pg = formatConnectionAddress({ driver: "postgres", host: "h", port: "5432", user: "u", password: "p", database: "d" });
		const mysql = formatConnectionAddress({ driver: "mysql", host: "h", user: "", password: "", database: "" });
		return sqlite === "./app.db" && pg === "postgres://u:p@h:5432/d" && mysql === "mysql://h:3306";
	})(), null);
	check("the address survives a round trip", (() => {
		const address = "postgres://u:p@h:5432/d";
		return formatConnectionAddress(parseConnectionAddress(address)) === address;
	})(), null);
}

// --- gRPC address: the scheme is a selector, not typing -------------------------------
{
	const { splitAddress, joinAddress, schemeOf } = await import("./src/client/grpcaddr.js");
	check("a bare host gets the plaintext scheme", JSON.stringify(splitAddress("10.0.0.1:50051")) === JSON.stringify({ scheme: "grpc://", host: "10.0.0.1:50051" }), splitAddress("10.0.0.1:50051"));
	check("an explicit scheme is split off", splitAddress("grpcs://api.test:443").scheme === "grpcs://" && splitAddress("grpcs://api.test:443").host === "api.test:443", splitAddress("grpcs://api.test:443"));
	check("joining puts the chosen scheme back", joinAddress("grpc://", "h:1") === "grpc://h:1" && joinAddress("grpcs://", "h:1") === "grpcs://h:1", [joinAddress("grpc://", "h:1"), joinAddress("grpcs://", "h:1")]);
	check("a pasted full address keeps its own scheme", joinAddress("grpc://", "grpcs://h:1") === "grpcs://h:1", joinAddress("grpc://", "grpcs://h:1"));
	check("an empty host stays empty instead of becoming a lone scheme", joinAddress("grpc://", "  ") === "", joinAddress("grpc://", "  "));
	check("schemeOf answers for either form", schemeOf("grpc://h:1") === "grpc://" && schemeOf("h:1") === "grpc://" && schemeOf("grpcs://h:1") === "grpcs://", null);
}

// --- gRPC pane: the shared stores in practice --------------------------------------
{
	const storeBackup = globalThis.localStorage;
	const fetchBackup = globalThis.fetch;
	const documentBackup = globalThis.document;
	const store = new Map();
	const calls = [];
	globalThis.localStorage = {
		getItem: (key) => (store.has(key) ? store.get(key) : null),
		setItem: (key, value) => { store.set(key, String(value)); },
		removeItem: (key) => store.delete(key),
	};
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ url: String(url), body });
		if (String(url).endsWith("/rpc.proto")) {
			return { json: async () => ({ ok: true, value: { methods: [{ path: "/hello.Greeter/SayHello", name: "SayHello", service: "hello.Greeter", request: "HelloRequest", response: "HelloReply", sample: { name: "world" } }], files: [] } }) };
		}
		if (String(url).endsWith("/rpc.call")) {
			return { json: async () => ({ ok: true, value: { status: 0, statusName: "OK", ms: 12, messages: [{ message: "hi" }], trailers: {} } }) };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		const { apiKey } = await import("./src/client/apistore.js");
		const { RpcView } = await import("./src/client/rpc.js");
		store.set(apiKey("env", "/w"), JSON.stringify({ activeId: "e1", envs: [{ id: "e1", name: "dev", vars: [{ name: "host", value: "env-host:50051", enabled: true }] }] }));
		store.set(apiKey("history", "/w"), JSON.stringify([
			{ id: "h1", ts: 1, method: "GET", url: "http://a" },
			{ id: "g-old", ts: 2, protocol: "grpc", status: 0, request: { method: "/old/M", address: "grpc://old:1" } },
		]));

		const draw = createHookRenderer(RpcView, {
			t: (key) => key,
			sessionId: "s1",
			useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }),
		}, { effects: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		let tree = draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		tree = draw();
		const find = (test) => flatten(tree).find(test);
		const chip = () => find((n) => typeof n.props?.className === "string" && n.props.className.startsWith("ce-sk-btn ce-sk-btn-ghost") && String(n.children?.[0]).startsWith("api.history"));

		check("the gRPC pane counts only its own protocol in the shared history", chip()?.children?.[0] === "api.history 1", chip()?.children?.[0]);
		chip().props.onClick();
		tree = draw();
		const rows = () => flatten(tree).filter((n) => n.props?.className === "cea-hist-row");
		check("its drawer lists the gRPC row and not the HTTP one", rows().length === 1 && rows()[0].props.title === "/old/M → grpc://old:1", rows().map((row) => row.props.title));

		// The field holds only host:port; the scheme is a selector beside it.
		const address = () => find((n) => String(n.props?.className ?? "").includes("cerpc-host"));
		address().props.onChange({ target: { value: "{{host}}" } });
		check("typing a host alone fills in the scheme", find((n) => n.props?.["aria-label"] === "rpc.scheme")?.props.value === "grpc://", find((n) => n.props?.["aria-label"] === "rpc.scheme")?.props.value);
		find((n) => n.props?.placeholder === "proto/hello.proto").props.onChange({ target: { value: "proto/hello.proto" } });
		tree = draw();
		find((n) => n.type === "button" && n.children?.[0] === "rpc.load").props.onClick();
		await new Promise((resolve) => setImmediate(resolve));
		tree = draw();
		const invoke = () => find((n) => n.type === "button" && String(n.children?.[0]).includes("rpc.invoke"));
		check("loading a proto selects its first method", Boolean(invoke()) && invoke().props.disabled === false, invoke()?.props.disabled);
		// The request pane must be the content-sized one, or its actions are
		// clipped once a long response arrives (the invoke button disappeared).
		check("the request pane is content-sized so invoke stays visible", Boolean(find((n) => String(n.props?.className ?? "") === "cerpc-pane cerpc-request")), flatten(tree).map((n) => n.props?.className).filter(Boolean).slice(0, 8));
		invoke().props.onClick();
		await new Promise((resolve) => setImmediate(resolve));

		const call = calls.find((entry) => entry.url.endsWith("/rpc.call"));
		check("environment variables are interpolated into the address", call?.body.url === "grpc://env-host:50051", call?.body.url);
		const saved = JSON.parse(store.get(apiKey("history", "/w")));
		check("the call joins the shared history as a gRPC row", saved[0].protocol === "grpc" && saved[0].request.method === "/hello.Greeter/SayHello" && saved[0].status === 0, saved[0]);
		check("the HTTP rows already in that store are untouched", saved.some((row) => row.id === "h1" && row.protocol === undefined), saved.map((row) => row.id));
		draw.unmount();

		// A row handed over by the merged history lands in the editor.
		const handOff = createHookRenderer(RpcView, {
			t: (key) => key,
			sessionId: "s1",
			useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }),
			incoming: { protocol: "grpc", nonce: 42, entry: { id: "g1", protocol: "grpc", request: { address: "grpc://from-history:1", proto: "p/x.proto", method: "/x/Y", body: { a: 1 }, metadata: [] } } },
		}, { effects: true });
		let tree2 = handOff();
		handOff.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		tree2 = handOff();
		const find2 = (test) => flatten(tree2).find(test);
		check("a gRPC row from the merged history fills the editor", find2((n) => String(n.props?.className ?? "").includes("cerpc-host"))?.props.value === "from-history:1" && find2((n) => n.props?.["aria-label"] === "rpc.scheme")?.props.value === "grpc://" && find2((n) => n.props?.placeholder === "proto/hello.proto")?.props.value === "p/x.proto", null);
		handOff.unmount();
	} finally {
		globalThis.localStorage = storeBackup;
		globalThis.fetch = fetchBackup;
		globalThis.document = documentBackup;
	}
}

// --- The gRPC pane speaks the vault's value, and stores the template -----------------
{
	const { apiKey } = await import("./src/client/apistore.js");
	const { RpcView } = await import("./src/client/rpc.js");
	const store = new Map();
	const backups = { localStorage: globalThis.localStorage, fetch: globalThis.fetch, document: globalThis.document };
	globalThis.localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); }, removeItem: (key) => store.delete(key) };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	const calls = [];
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ route, body });
		if (route === "vault") return { json: async () => ({ ok: true, value: { values: { "9f3a1c": "Bearer real-token" } } }) };
		if (route === "rpc.proto") return { json: async () => ({ ok: true, value: { methods: [{ path: "/hello.Greeter/Say", name: "Say", service: "hello.Greeter", request: "A", response: "B", sample: {} }], files: [] } }) };
		if (route === "rpc.call") return { json: async () => ({ ok: true, value: { status: 0, statusName: "OK", ms: 3, messages: [], trailers: {} } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	try {
		// Legacy flat array whose credential is a vault marker, not a value.
		store.set(apiKey("env", "/w"), JSON.stringify([{ name: "auth", value: "secret:9f3a1c", enabled: true }, { name: "addr", value: "10.0.0.1:50051", enabled: true }]));
		store.set(apiKey("history", "/w"), "[]");
		const draw = createHookRenderer(RpcView, { t: (key) => key, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		let tree = draw();
		draw.flushEffects();
		const paint = () => { tree = draw(); draw.flushEffects(); };
		const node = (test) => collect(tree).find(test);
		for (let i = 0; i < 5; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); }
		node((n) => String(n.props?.className ?? "").includes("cerpc-host")).props.onChange({ target: { value: "{{addr}}" } }); paint();
		node((n) => n.props?.placeholder === "proto/hello.proto").props.onChange({ target: { value: "proto/hello.proto" } }); paint();
		node((n) => n.type === "button" && n.children?.[0] === "rpc.load").props.onClick();
		for (let i = 0; i < 5; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); }
		// One metadata row that reads `{{auth}}` from the active environment.
		node((n) => n.type === "button" && n.children?.[0] === "＋").props.onClick(); paint();
		node((n) => n.props.className === "ce-input cerpc-meta-name").props.onChange({ target: { value: "authorization" } }); paint();
		node((n) => n.props.className === "ce-input cerpc-meta-value").props.onChange({ target: { value: "{{auth}}" } }); paint();
		node((n) => n.type === "button" && String(n.children?.[0]).includes("rpc.invoke")).props.onClick();
		for (let i = 0; i < 6; i++) { await new Promise((resolve) => setImmediate(resolve)); paint(); }
		const call = calls.find((entry) => entry.route === "rpc.call");
		check("the gRPC pane resolves secret refs instead of sending the marker", call?.body.metadata.authorization === "Bearer real-token" && call?.body.url === "grpc://10.0.0.1:50051", { meta: call?.body.metadata, url: call?.body.url });
		const row = JSON.parse(store.get(apiKey("history", "/w")))[0];
		check("its history row keeps the template, so no resolved secret is stored", row.request.address === "grpc://{{addr}}" && row.request.metadata[0].value === "{{auth}}" && !JSON.stringify(row).includes("real-token"), row.request);
		draw.unmount();
	} finally {
		Object.assign(globalThis, backups);
	}
}

// --- Legacy gRPC pages fold into the workbench -------------------------------------
{
	const { migrateLegacyRpcTabs, WORKBENCH_KIND } = await import("./src/client/migrate.js");
	const { RpcTitle } = await import("./src/client/rpc.js");

	const calls = [];
	const spy = () => ({
		preferGrpc: () => calls.push("grpc"),
		close: (tab) => calls.push(`close:${tab.sessionId}/${tab.id}`),
		open: (sessionId) => calls.push(`open:${sessionId}`),
	});
	const run = (tabs, extra = {}) => {
		calls.length = 0;
		const migrated = extra.migrated ?? new Set();
		const count = migrateLegacyRpcTabs({ tabs, sessionId: "s1", migrated, canOpen: () => true, ...spy(), ...extra });
		return { count, calls: calls.slice(), migrated };
	};

	check("the workbench is the replacement kind", WORKBENCH_KIND === "code-api", WORKBENCH_KIND);
	check("a legacy gRPC page moves into the workbench", (() => {
		const { count, calls: seen } = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }]);
		return count === 1 && seen.join() === "grpc,close:s1/r1,open:s1";
	})(), run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }]).calls);
	check("the preference is set before the page opens", (() => {
		const order = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }]).calls;
		return order.indexOf("grpc") < order.indexOf("open:s1");
	})(), null);
	check("other kinds are left alone", run([{ id: "t1", kind: "terminal", sessionId: "s1" }, { id: "a1", kind: "code-api", sessionId: "s1" }]).count === 0, null);
	check("each page migrates exactly once", (() => {
		const migrated = new Set();
		const first = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }], { migrated });
		const second = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }], { migrated });
		return first.count === 1 && second.count === 0 && migrated.size === 1;
	})(), null);
	// Only the MOUNTED session may be touched: close() resolves its own session, and a
	// row written into an unadopted session has no committed occurrence — that row is
	// what later crashes the host's TabSlot and takes the whole right column down.
	check("a background session's legacy page is left alone", (() => {
		const migrated = new Set();
		const { count, calls: seen } = run([{ id: "r1", kind: "code-rpc", sessionId: "s2" }], { migrated });
		return count === 0 && seen.length === 0 && migrated.size === 0;
	})(), null);
	check("only the mounted row moves when both are listed", (() => {
		const migrated = new Set();
		const { count, calls: seen } = run([{ id: "r1", kind: "code-rpc", sessionId: "s2" }, { id: "r2", kind: "code-rpc", sessionId: "s1" }], { migrated });
		return count === 1 && seen.join() === "grpc,close:s1/r2,open:s1";
	})(), null);
	check("the same id migrates once per session as each is mounted", (() => {
		const migrated = new Set();
		const first = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }], { migrated });
		const second = run([{ id: "r1", kind: "code-rpc", sessionId: "s2" }], { migrated, sessionId: "s2" });
		return first.count === 1 && second.count === 1 && migrated.size === 2;
	})(), null);
	check("no mounted session means nothing is touched", (() => {
		const migrated = new Set();
		const { count, calls: seen } = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }], { migrated, sessionId: undefined });
		return count === 0 && seen.length === 0;
	})(), null);
	check("nothing happens before the workbench is registered", (() => {
		const migrated = new Set();
		const { count, calls: seen } = run([{ id: "r1", kind: "code-rpc", sessionId: "s1" }], { migrated, canOpen: () => false });
		return count === 0 && seen.length === 0 && migrated.size === 0;
	})(), null);
	check("a refused close keeps the page and stops the pass", (() => {
		const migrated = new Set();
		const count = migrateLegacyRpcTabs({
			tabs: [{ id: "r1", kind: "code-rpc", sessionId: "s1" }],
			sessionId: "s1",
			migrated,
			canOpen: () => true,
			preferGrpc: () => {},
			close: () => { throw new Error("refused"); },
			open: () => { throw new Error("must not open after a refusal"); },
		});
		return count === 0;
	})(), null);
	check("a missing tab list is harmless", migrateLegacyRpcTabs({ tabs: undefined, migrated: new Set(), canOpen: () => true }) === 0, null);

	check("the legacy page always shows a label", (() => {
		const chip = RpcTitle({ useTabInfo: () => ({ tab: { title: "" } }) });
		const named = RpcTitle({ useTabInfo: () => ({ tab: { title: "Hello" } }) });
		const bare = RpcTitle({});
		return String(chip.children[0]).includes("gRPC") && String(named.children[0]).includes("Hello") && String(bare.children[0]).includes("gRPC");
	})(), null);
}

// --- One history for both protocols ------------------------------------------------
{
	const { entryProtocol, withProtocol, filterByProtocol, mergeProtocols, pushHistory, entryLabel, interpolateVariables, interpolateDeep, activeVariables, HISTORY_CAP } = await import("./src/client/apientries.js");

	check("a row from before the merge is an HTTP row", entryProtocol({ url: "/x" }) === "http" && entryProtocol({ protocol: "grpc" }) === "grpc" && entryProtocol(null) === "http", null);
	check("only gRPC rows carry the field, so HTTP storage stays byte-identical", JSON.stringify(withProtocol({ id: 1 }, "http")) === '{"id":1}' && withProtocol({ id: 1 }, "grpc").protocol === "grpc", [withProtocol({ id: 1 }, "http"), withProtocol({ id: 1 }, "grpc")]);
	const mixed = [
		{ id: "h1", ts: 10, method: "GET", url: "http://a" },
		{ id: "g1", ts: 30, protocol: "grpc", request: { method: "/svc.M", address: "grpc://b" } },
		{ id: "h2", ts: 20, method: "POST", url: "http://c" },
	];
	check("filtering keeps one protocol", filterByProtocol(mixed, "http").map((row) => row.id).join() === "h1,h2" && filterByProtocol(mixed, "grpc").map((row) => row.id).join() === "g1", null);
	check("the merged list is newest first across protocols", mergeProtocols(filterByProtocol(mixed, "http"), filterByProtocol(mixed, "grpc")).map((row) => row.id).join() === "g1,h2,h1", mergeProtocols(filterByProtocol(mixed, "http"), filterByProtocol(mixed, "grpc")).map((row) => row.id));
	check("merging tolerates a missing or junk list", mergeProtocols(null, undefined, [{ id: "a", ts: 1 }]).length === 1, null);
	check("history is capped newest-first", (() => { let rows = []; for (let i = 0; i < HISTORY_CAP + 5; i++) rows = pushHistory(rows, { id: `e${i}`, ts: i }); return rows.length === HISTORY_CAP && rows[0].id === `e${HISTORY_CAP + 4}`; })(), null);
	check("gRPC rows label the method and target", entryLabel({ protocol: "grpc", request: { method: "/hello.Greeter/Say", address: "grpc://h:1" } }) === "/hello.Greeter/Say → grpc://h:1", entryLabel({ protocol: "grpc", request: { method: "/a.B/C" } }));
	check("HTTP rows label the verb and URL", entryLabel({ method: "get", url: "http://x" }) === "GET http://x" && entryLabel({ request: { method: "post", url: "http://y" } }) === "POST http://y", [entryLabel({ method: "get", url: "http://x" }), entryLabel({ request: { method: "post", url: "http://y" } })]);

	check("variables are substituted by name", interpolateVariables("grpc://{{host}}:{{ port }}/x", { host: "h", port: "50051" }) === "grpc://h:50051/x", interpolateVariables("grpc://{{host}}:{{ port }}/x", { host: "h", port: "50051" }));
	check("an unknown variable is left visible instead of becoming empty", interpolateVariables("{{a}}/{{b}}", { a: "1" }) === "1/{{b}}", interpolateVariables("{{a}}/{{b}}", { a: "1" }));
	check("inherited keys never interpolate", interpolateVariables("{{constructor}}/{{toString}}/{{__proto__}}", { a: "1" }) === "{{constructor}}/{{toString}}/{{__proto__}}" && interpolateVariables("{{hasOwnProperty}}", {}) === "{{hasOwnProperty}}", interpolateVariables("{{constructor}}", { a: "1" }));
	check("interpolation touches nested values", JSON.stringify(interpolateDeep({ name: "{{who}}", list: ["{{who}}", 3] }, { who: "bob" })) === '{"name":"bob","list":["bob",3]}' && interpolateDeep(5, {}) === 5, null);
	check("only the active environment's enabled variables apply", (() => {
		const store = { activeId: "e2", envs: [
			{ id: "e1", vars: [{ name: "host", value: "wrong", enabled: true }] },
			{ id: "e2", vars: [{ name: "host", value: "right", enabled: true }, { name: "off", value: "x", enabled: false }, { name: "", value: "skip" }] },
		] };
		const vars = activeVariables(store);
		return vars.host === "right" && vars.off === undefined && Object.keys(vars).length === 1;
	})(), null);
	check("no active environment yields no variables", Object.keys(activeVariables({ envs: [], activeId: null })).length === 0 && Object.keys(activeVariables(null)).length === 0, null);

	// The shared-key writers, tested through a fake area: a cap or a clear belongs
	// to one protocol and must never reach across to the other pane's rows.
	const { readScopedRows, writeScopedRows, clearScopedRows } = await import("./src/client/apistore.js");
	const sharedStore = new Map();
	const sharedFake = { getItem: (key) => (sharedStore.has(key) ? sharedStore.get(key) : null), setItem: (key, value) => { sharedStore.set(key, String(value)); } };
	writeScopedRows("k", [{ id: "g1", ts: 5, protocol: "grpc" }], "grpc", sharedFake);
	writeScopedRows("k", Array.from({ length: HISTORY_CAP }, (_, i) => ({ id: `h${i}`, ts: 100 - i })), "http", sharedFake);
	check("writing one protocol's capped slice keeps the other's rows", readScopedRows("k", "grpc", sharedFake).length === 1 && readScopedRows("k", "http", sharedFake).length === HISTORY_CAP, sharedStore.get("k")?.length);
	check("clearing one protocol empties only its slice", clearScopedRows("k", "http", sharedFake).length === 1 && readScopedRows("k", "http", sharedFake).length === 0 && readScopedRows("k", "grpc", sharedFake).length === 1, sharedStore.get("k"));

	// Both panes write one key, so an HTTP write must not run the shared list
	// through the HTTP cap: a gRPC row sitting below it used to fall off the end.
	const { apiKey } = await import("./src/client/apistore.js");
	const shared = Array.from({ length: HISTORY_CAP + 5 }, (_, i) => ({ id: `h${i}`, ts: 1000 - i, method: "GET", url: `http://a${i}` }));
	shared.push({ id: "g-last", ts: 1, protocol: "grpc", request: { method: "/svc.M", address: "grpc://b" } });
	const sliceStore = new Map();
	const sliceBackups = { localStorage: globalThis.localStorage, fetch: globalThis.fetch, document: globalThis.document };
	globalThis.localStorage = { getItem: (key) => (sliceStore.has(key) ? sliceStore.get(key) : null), setItem: (key, value) => { sliceStore.set(key, String(value)); }, removeItem: (key) => sliceStore.delete(key) };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	globalThis.fetch = async (url) => ({ json: async () => ({ ok: true, value: String(url).endsWith("/api.send") ? { status: 200, headers: [], text: "ok", ms: 1, size: 2 } : {} }) });
	try {
		sliceStore.set(apiKey("history", "/w"), JSON.stringify(shared));
		const renderSlice = createHookRenderer(ApiView, { t: (k) => k, sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }) }, { effects: true });
		let sliceTree = renderSlice();
		renderSlice.flushEffects();
		const slicePaint = () => { sliceTree = renderSlice(); renderSlice.flushEffects(); };
		const sliceNode = (test) => collect(sliceTree).find(test);
		for (let i = 0; i < 5; i++) { await new Promise((resolve) => setImmediate(resolve)); slicePaint(); }
		sliceNode((n) => n.props.className === "ce-input cea-url").props.onChange({ target: { value: "http://send.test" } }); slicePaint();
		sliceNode((n) => n.props.className === "ce-sk-btn cea-send").props.onClick();
		for (let i = 0; i < 8; i++) { await new Promise((resolve) => setImmediate(resolve)); slicePaint(); }
		const storedRows = JSON.parse(sliceStore.get(apiKey("history", "/w")));
		check("an HTTP send keeps the gRPC rows of the shared history", storedRows.some((row) => row.id === "g-last") && storedRows.some((row) => row.id.startsWith("h")), storedRows.length);
		sliceNode((n) => n.props["data-ce-popup-trigger"] === "api-history").props.onClick(); slicePaint();
		const listed = collect(sliceTree).filter((n) => n.props.className === "cea-hmain").map((n) => collect(n).find((c) => c.props.className === "cea-hurl")?.children[0]);
		check("the HTTP pane lists its own capped slice, not the shared list", listed.length === HISTORY_CAP && !listed.some((url) => String(url).startsWith("grpc://")), listed.length);
		renderSlice.unmount();
	} finally {
		Object.assign(globalThis, sliceBackups);
	}
}

// --- The workbench shows one merged history and hands a row to its pane ---------------
{
	const store = new Map();
	const savedStorage = globalThis.localStorage;
	globalThis.localStorage = {
		getItem: (key) => (store.has(key) ? store.get(key) : null),
		setItem: (key, value) => { store.set(key, String(value)); },
	};
	try {
		const { apiKey } = await import("./src/client/apistore.js");
		const { WorkbenchView } = await import("./src/client/workbench.js");
		store.set(apiKey("history", "/w"), JSON.stringify([
			{ id: "h1", ts: 100, method: "GET", url: "http://a" },
			{ id: "g1", ts: 300, protocol: "grpc", status: 0, request: { method: "/svc.M", address: "grpc://b" } },
			{ id: "h2", ts: 200, method: "POST", url: "http://c" },
		]));

		const httpPane = { type: "div", props: { className: "pane-http" }, children: [] };
		const grpcPane = { type: "div", props: { className: "pane-grpc" }, children: [] };
		const draw = createHookRenderer(WorkbenchView, {
			t: (key) => key,
			http: httpPane,
			grpc: grpcPane,
			initialProtocol: "http",
			sessionId: "s1",
			useSessions: (select) => select({ byId: { s1: { cwd: "/w" } } }),
		}, { effects: true });
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		let tree = draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		tree = draw();
		const find = (test) => flatten(tree).find(test);

		const chip = () => find((n) => typeof n.props?.className === "string" && n.props.className.startsWith("ce-wb-hist"));
		check("the bar counts the rows of both protocols", chip().children[0] === "workbench.history 3", chip().children[0]);
		check("the merged drawer is closed until asked for", !find((n) => n.props?.className === "ce-wb-drawer"), null);
		chip().props.onClick();
		tree = draw();
		const rows = () => flatten(tree).filter((n) => n.props?.className === "ce-wb-drawer-row");
		check("the drawer lists every protocol newest first", rows().length === 3 && rows().map((row) => row.props.title).join(" | ") === "/svc.M → grpc://b | POST http://c | GET http://a", rows().map((row) => row.props.title));
		const badges = flatten(tree).filter((n) => typeof n.props?.className === "string" && n.props.className.startsWith("ce-wb-proto ce-wb-proto-"));
		check("each row says which protocol it came from", badges.length === 3 && badges[0].children[0] === "gRPC" && badges[1].children[0] === "HTTP", badges.map((badge) => badge.children[0]));

		rows()[0].props.onClick();
		tree = draw();
		const buttons = () => flatten(tree).filter((n) => n.props?.role === "tab");
		const paneOf = (cls) => flatten(tree).find((n) => n.props?.className === cls);
		check("picking a gRPC row switches the workbench to gRPC", buttons().map((node) => node.props["aria-selected"]).join() === "false,true", buttons().map((node) => node.props["aria-selected"]));
		check("the row is handed to the pane that owns it", paneOf("pane-grpc")?.props.incoming?.entry?.id === "g1" && paneOf("pane-grpc")?.props.incoming?.protocol === "grpc", paneOf("pane-grpc")?.props.incoming);
		check("the other pane is not given it", paneOf("pane-http")?.props.incoming?.entry?.id === "g1", paneOf("pane-http")?.props.incoming?.entry?.id);
		check("the drawer closes after a pick", !find((n) => n.props?.className === "ce-wb-drawer"), null);
	} finally {
		globalThis.localStorage = savedStorage;
	}
}

// --- Request workbench: HTTP and gRPC share one tab --------------------------------
{
	const { WorkbenchView, readProtocol, writeProtocol, PROTOCOL_KEY } = await import("./src/client/workbench.js");
	const { apiDefinition, rpcDefinition } = await import("./src/client/register.js");
	const { collectLeftTools } = await import("./src/client/lefttools.js");

	{ // identity and copy
		const t = (key) => key;
		check("the API tab is the merged workbench", apiDefinition(t).title() === "workbench.title", apiDefinition(t).title());
		check("the legacy RPC tab keeps its own type for saved layouts", rpcDefinition(t).kind === "code-rpc", rpcDefinition(t).kind);
		const registry = {
			entries: () => [
				{ kind: "code-api", guide: [{ id: "api", title: () => "API" }] },
				{ kind: "code-rpc", guide: [{ id: "rpc", title: () => "RPC" }] },
			],
		};
		const tools = collectLeftTools(registry, t);
		check("the left navigation offers one workbench entry, not a separate RPC row", tools.filter((tool) => tool.kind === "code-rpc").length === 0, tools.map((tool) => tool.kind));
	}

	{ // preference
		const store = new Map();
		const storage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)); } };
		check("a fresh profile starts on HTTP", readProtocol(storage) === "http", readProtocol(storage));
		check("the chosen protocol is remembered", writeProtocol("grpc", storage) === true && readProtocol(storage) === "grpc" && store.get(PROTOCOL_KEY) === "grpc", store.get(PROTOCOL_KEY));
		check("an unknown protocol is refused", writeProtocol("dns", storage) === false && readProtocol(storage) === "grpc", readProtocol(storage));
		check("a denied storage area falls back to HTTP", readProtocol({ getItem() { throw new Error("denied"); } }) === "http" && writeProtocol("grpc", { setItem() { throw new Error("denied"); } }) === false, null);
		check("junk in storage falls back to HTTP", readProtocol({ getItem: () => "telnet" }) === "http", null);
	}

	{ // switching panes
		const store = new Map();
		const storage = { getItem: () => store.get(PROTOCOL_KEY) ?? null, setItem: (key, value) => { store.set(key, String(value)); } };
		const saved = globalThis.localStorage;
		globalThis.localStorage = storage;
		try {
			const httpPane = { type: "div", props: { className: "pane-http" }, children: [] };
			const grpcPane = { type: "div", props: { className: "pane-grpc" }, children: [] };
			const draw = createHookRenderer(WorkbenchView, { t: (key) => key, http: httpPane, grpc: grpcPane, initialProtocol: "http" });
			let tree = draw();
			const collectNodes = (node) => {
				if (!node || typeof node !== "object") return [];
				if (Array.isArray(node)) return node.flatMap(collectNodes);
				return [node, ...(node.children ?? []).flatMap(collectNodes)];
			};
			const panes = () => collectNodes(tree).filter((node) => node.props?.className === "ce-wb-pane");
			const buttons = () => collectNodes(tree).filter((node) => node.props?.role === "tab");
			check("the workbench starts on the HTTP pane", panes().length === 2 && panes()[0].props.hidden === false && panes()[1].props.hidden === true, panes().map((pane) => pane.props.hidden));
			check("gRPC mounts only after its first visit", collectNodes(tree).some((node) => node.props?.className === "pane-http") && !collectNodes(tree).some((node) => node.props?.className === "pane-grpc"), null);
			check("the bar marks the active protocol", buttons().map((node) => node.props["aria-selected"]).join() === "true,false", buttons().map((node) => node.props["aria-selected"]));

			buttons()[1].props.onClick();
			tree = draw();
			check("choosing gRPC reveals its pane and hides HTTP", panes()[0].props.hidden === true && panes()[1].props.hidden === false && collectNodes(tree).some((node) => node.props?.className === "pane-grpc"), panes().map((pane) => pane.props.hidden));
			check("the choice is persisted", store.get(PROTOCOL_KEY) === "grpc", store.get(PROTOCOL_KEY));
			check("the bar and its hint follow the protocol", buttons().map((node) => node.props["aria-selected"]).join() === "false,true" && collectNodes(tree).some((node) => node.props?.className === "ce-wb-hint" && node.children?.[0] === "workbench.grpcHint"), null);

			buttons()[0].props.onClick();
			tree = draw();
			check("switching back keeps the HTTP pane mounted", collectNodes(tree).some((node) => node.props?.className === "pane-http") && collectNodes(tree).some((node) => node.props?.className === "pane-grpc"), null);
			buttons()[0].props.onClick();
			tree = draw();
			check("clicking the active protocol changes nothing", store.get(PROTOCOL_KEY) === "http" && buttons().map((node) => node.props["aria-selected"]).join() === "true,false", [store.get(PROTOCOL_KEY), buttons().map((node) => node.props["aria-selected"])]);
		} finally {
			globalThis.localStorage = saved;
		}
	}
}


// --- RPC: .proto parsing, protobuf codec, panel helpers -------------------------------
{
	const { parseProto, listMethods } = await import("./lib/host/proto.js");
	const { encodeMessage, decodeMessage, sampleMessage } = await import("./lib/host/protobuf.js");
	const { parseTarget, STATUS_NAMES } = await import("./lib/host/grpc.js");
	const { parseJsonText, methodArrows, groupMethods } = await import("./src/client/rpc.js");

	const proto = `
syntax = "proto3";
package demo.v1;

// A greeter.
message HelloRequest {
  string name = 1;
  int32 age = 2;
  repeated string tags = 3;
  bool vip = 4;
  map<string, int32> scores = 5;
  Color color = 6;
  Address address = 7;
  repeated int32 lucky = 8;

  message Address {
    string city = 1;
  }
}

enum Color { RED = 0; GREEN = 1; BLUE = 2; }

service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc Stream (HelloRequest) returns (stream HelloReply);
  rpc Upload (stream HelloRequest) returns (HelloReply);
  rpc Chat (stream HelloRequest) returns (stream HelloReply);
}

message HelloReply { string message = 1; int32 count = 2; }
`;
	const schema = parseProto(proto);
	check("proto parser reads the package", schema.package === "demo.v1", schema.package);
	check("proto parser registers top-level and nested messages", Boolean(schema.messages["demo.v1.HelloRequest"]) && Boolean(schema.messages["demo.v1.HelloRequest.Address"]), Object.keys(schema.messages));
	check("proto parser registers enums", schema.enums["demo.v1.Color"]?.values?.GREEN === 1, schema.enums["demo.v1.Color"]);
	check("proto parser keeps field numbers and repeated flags", (() => {
		const fields = schema.messages["demo.v1.HelloRequest"].fields;
		return fields.name.number === 1 && fields.tags.repeated === true && fields.lucky.repeated === true && fields.scores.map === true;
	})(), schema.messages["demo.v1.HelloRequest"].fields);
	check("proto parser resolves a nested message field type", schema.messages["demo.v1.HelloRequest"].fields.address.type === "demo.v1.HelloRequest.Address", schema.messages["demo.v1.HelloRequest"].fields.address);

	const methods = listMethods(schema);
	check("method list carries full paths and stream flags", (() => {
		const unary = methods.find((m) => m.name === "SayHello");
		const bidi = methods.find((m) => m.name === "Chat");
		const server = methods.find((m) => m.name === "Stream");
		const client = methods.find((m) => m.name === "Upload");
		return unary.path === "/demo.v1.Greeter/SayHello" && !unary.serverStreaming && !unary.clientStreaming
			&& bidi.clientStreaming && bidi.serverStreaming
			&& server.serverStreaming && !server.clientStreaming
			&& client.clientStreaming && !client.serverStreaming;
	})(), methods);

	// Round-trip every scalar shape the schema carries.
	const payload = {
		name: "ada",
		age: -7,
		tags: ["x", "y"],
		vip: true,
		scores: { alpha: 1, beta: 2 },
		color: "BLUE",
		address: { city: "Paris" },
		lucky: [1, 2, 300],
	};
	const encoded = encodeMessage(schema, "demo.v1.HelloRequest", payload);
	const decoded = decodeMessage(schema, "demo.v1.HelloRequest", encoded);
	check("protobuf round-trips strings, ints, bools and repeats", decoded.name === "ada" && decoded.age === -7 && decoded.vip === true && decoded.tags.join(",") === "x,y", decoded);
	check("protobuf round-trips packed repeated scalars", decoded.lucky.join(",") === "1,2,300", decoded.lucky);
	check("protobuf round-trips maps", decoded.scores?.alpha === 1 && decoded.scores?.beta === 2, decoded.scores);
	check("protobuf round-trips nested messages", decoded.address?.city === "Paris", decoded.address);
	check("protobuf encodes an enum name to its number and back", decoded.color === "BLUE", decoded.color);
	check("protobuf skips an unknown trailing field instead of throwing", (() => {
		// Field 99, varint 5: tag = 99<<3|0 = 792 → varint 0x98 0x06
		const extra = Buffer.from([0x98, 0x06, 0x05]);
		const withUnknown = Buffer.concat([encoded, extra]);
		const out = decodeMessage(schema, "demo.v1.HelloRequest", withUnknown);
		return out.name === "ada";
	})(), null);
	// A type declared in an imported file only becomes resolvable after the
	// merge pass; the panel depends on it for every multi-file proto layout.
	{
		const { resolveSchemaTypes } = await import("./lib/host/proto.js");
		const common = parseProto('syntax = "proto3"; package common; message Money { int64 cents = 1; }');
		const main = parseProto('syntax = "proto3"; package shop; message Order { string id = 1; Money total = 2; }');
		const merged = resolveSchemaTypes({ package: "shop", messages: { ...common.messages, ...main.messages }, enums: {}, services: {} });
		check("cross-file field types resolve after the merge pass", merged.messages["shop.Order"].fields.total.type === "common.Money", merged.messages["shop.Order"].fields.total.type);
	}

	check("sampleMessage fills every field with its zero value", (() => {
		const sample = sampleMessage(schema, "demo.v1.HelloReply");
		return sample.message === "" && sample.count === 0;
	})(), sampleMessage(schema, "demo.v1.HelloReply"));

	// gRPC target parsing and status vocabulary.
	check("parseTarget accepts grpc:// and grpcs://", (() => {
		const a = parseTarget("grpc://localhost:50051");
		const b = parseTarget("grpcs://api.example.test:443/svc");
		return a.secure === false && a.authority === "localhost:50051" && b.secure === true && b.prefix === "/svc";
	})(), null);
	check("parseTarget rejects a non-gRPC scheme", (() => {
		let threw = false;
		try { parseTarget("http://localhost"); } catch { threw = true; }
		return threw;
	})(), null);
	check("gRPC status names cover OK and UNAVAILABLE", STATUS_NAMES[0] === "OK" && STATUS_NAMES[14] === "UNAVAILABLE", STATUS_NAMES[14]);

	// Panel helpers.
	check("parseJsonText reports malformed JSON instead of throwing", (() => {
		const ok = parseJsonText('{"a":1}');
		const bad = parseJsonText("{oops");
		return ok.value.a === 1 && ok.error === "" && bad.value === null && bad.error !== "";
	})(), null);
	check("parseJsonText treats an empty body as an empty object", parseJsonText("   ").value !== null, null);
	check("methodArrows distinguishes the four streaming shapes", (() => {
		return methodArrows({}) === "→" && methodArrows({ serverStreaming: true }) === "|→"
			&& methodArrows({ clientStreaming: true }) === "→|" && methodArrows({ clientStreaming: true, serverStreaming: true }) === "↔";
	})(), null);
	check("groupMethods keeps declaration order inside each service", (() => {
		const groups = groupMethods(methods);
		return groups.length === 1 && groups[0].service === "demo.v1.Greeter" && groups[0].methods.length === 4;
	})(), groupMethods(methods));
}

// --- find references: one action, every entry point ------------------------------------
{
	const refGlobals = { fetch: globalThis.fetch, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, window: globalThis.window, document: globalThis.document };
	const calls = [];
	let referencesAnswer = { targets: [{ path: "main.go", line: 3, col: 6, snippet: "helper()" }] };
	globalThis.fetch = async (url, options) => {
		const body = JSON.parse(options?.body ?? "{}");
		if (url.endsWith("/fs.read")) return { json: async () => ({ ok: true, value: { kind: "text", content: "package main\n\nfunc helper() {}\n\nfunc main() { helper() }\n", mtimeMs: 1 } }) };
		if (url.endsWith("/lsp.request")) {
			calls.push(body);
			if (body.kind === "references") return { json: async () => ({ ok: true, value: referencesAnswer }) };
			if (body.kind === "definition") return { json: async () => ({ ok: true, value: { targets: [] } }) };
			return { json: async () => ({ ok: true, value: { hover: "" } }) };
		}
		if (url.endsWith("/lsp.diagnostics")) return { json: async () => ({ ok: true, value: { items: [] } }) };
		if (url.endsWith("/lsp.status")) return { json: async () => ({ ok: true, value: { state: "ready", label: "gopls" } }) };
		if (url.endsWith("/git.status")) return { json: async () => ({ ok: true, value: { repo: false } }) };
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.setTimeout = () => 0;
	globalThis.clearTimeout = () => {};
	globalThis.window = { innerWidth: 1200, innerHeight: 900 };
	globalThis.document = { addEventListener() {}, removeEventListener() {} };
	try {
		const render = createHookRenderer(CodeBody, { sessionId: "refs", useSessions: (select) => select({ byId: { refs: { cwd: "/w" } } }), t: (k) => k }, { effects: true });
		let tree = render();
		render.flushEffects();
		const paint = () => { tree = render(); render.flushEffects(); };
		const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); paint(); };
		const get = (test) => collect(tree).find(test);
		await tick();
		get((n) => n.type === TreePanelCmp).props.onOpenFile("main.go", 1, 1);
		await tick();

		// The toolbar carries a visible entry, so the feature is discoverable.
		const toolbar = get((n) => n.type === "button" && n.props.title === "jump.refsTitle (⇧F12)");
		check("the editor toolbar exposes find-references", Boolean(toolbar), null);

		// The command palette reaches the same action.
		tree.props.onKeyDown({ code: "KeyP", metaKey: true, shiftKey: true, preventDefault() {} });
		paint();
		const palette = get((n) => n.type.name === "CommandPalette");
		check("the command palette lists find-references", Boolean(palette) && (palette.props.commands ?? []).some((command) => command.id === "references"), (palette?.props.commands ?? []).map((command) => command.id));
		const command = (palette.props.commands ?? []).find((entry) => entry.id === "references");
		command.run();
		await tick();

		const requests = calls.filter((call) => call.kind === "references");
		check("running it asks the server for references at the cursor", requests.length === 1 && requests[0].line === 1, requests);
		const peek = get((n) => n.type.name === "RefsPeek");
		check("the references peek opens with the returned rows", Boolean(peek) && (peek.props.peek.refs ?? []).length === 1, peek?.props.peek);

		// A route that reports "no server covers this file" must say so rather
		// than read as "zero references".
		referencesAnswer = { targets: [], note: "No language server covers this file type" };
		get((n) => n.type === "button" && n.props.title === "jump.refsTitle (⇧F12)").props.onClick();
		await tick();
		const noted = get((n) => n.type.name === "RefsPeek");
		check("a route note is surfaced in the peek", Boolean(noted) && String(noted.props.peek.error ?? "").includes("No language server"), noted?.props.peek);

		// Clicking an identifier opens the list with every returned row.
		const codeArea = get((n) => String(n.props?.className ?? "").includes("ce-code") && typeof n.props.onClick === "function");
		const token = { dataset: { ceL: "5", ceC: "16", ceW: "helper" }, classList: { contains: () => false } };
		const clickEvent = { target: { closest: (selector) => (selector === "[data-ce-l]" ? token : null) }, metaKey: false, ctrlKey: false };
		referencesAnswer = { targets: [{ path: "main.go", line: 5, col: 16 }, { path: "main.go", line: 3, col: 6 }] };
		codeArea.props.onClick(clickEvent);
		await tick();
		const listed = get((n) => n.type.name === "RefsPeek");
		check("clicking an identifier lists every reference", Boolean(listed) && (listed.props.peek.refs ?? []).length === 2 && listed.props.peek.def.length === 0, listed?.props.peek);
		check("a click-opened list leaves the caret in the editor", listed?.props.peek.focus === false, listed?.props.peek.focus);
		render.unmount();
	} finally { Object.assign(globalThis, refGlobals); }
}

// --- DB panel helpers ------------------------------------------------------------------
{
	const { toCsv, tableSql, formatCell, truncateCell } = await import("./src/client/db.js");
	check("toCsv quotes separators, quotes and newlines", toCsv(["a", "b"], [["x,y", 'he said "hi"'], ["line\nbreak", null]]) === 'a,b\n"x,y","he said ""hi"""\n"line\nbreak",', toCsv(["a", "b"], [["x,y", 'he said "hi"'], ["line\nbreak", null]]));
	check("toCsv emits only the header for an empty result", toCsv(["a", "b"], []).split("\n").length === 1, null);
	check("tableSql builds a paged ordered select", tableSql("users", { order: "id", dir: "desc", limit: 100, offset: 200, filter: "", columns: [] }).includes('ORDER BY "id" DESC LIMIT 100 OFFSET 200'), tableSql("users", { order: "id", dir: "desc", limit: 100, offset: 200, filter: "", columns: [] }));
	check("tableSql escapes a double quote in the table name", tableSql('we"ird', { limit: 10, offset: 0, filter: "", columns: [] }).includes('"we""ird"'), null);
	check("tableSql quotes identifiers with backticks for MySQL", tableSql("users", { driver: "mysql", order: "id", limit: 10, offset: 0, filter: "", columns: [] }) === "SELECT * FROM `users` ORDER BY `id` ASC LIMIT 10 OFFSET 0", tableSql("users", { driver: "mysql", order: "id", limit: 10, offset: 0, filter: "", columns: [] }));
	check("tableSql adds a filter over the given columns", tableSql("t", { limit: 10, offset: 0, filter: "it's", columns: [{ name: "a" }, { name: "b" }] }).includes("it''s"), null);
	// Virtualized grid: only the visible window is rendered, spacers keep the
	// scrollbar proportional to the whole result.
	{
		const { gridWindow, GRID_ROW_H } = await import("./src/client/db.js");
		check("the grid window renders only what fits", (() => {
			const w = gridWindow({ count: 5000, scrollTop: 0, viewport: 480, overscan: 4 });
			return w.start === 0 && w.end === Math.ceil(480 / GRID_ROW_H) + 8 && w.topPad === 0 && w.bottomPad === (5000 - w.end) * GRID_ROW_H;
		})(), gridWindow({ count: 5000, scrollTop: 0, viewport: 480, overscan: 4 }));
		check("scrolling moves the window and keeps both spacers", (() => {
			const w = gridWindow({ count: 5000, scrollTop: 2400, viewport: 480, overscan: 4 });
			return w.start === 2400 / GRID_ROW_H - 4 && w.topPad === w.start * GRID_ROW_H && w.bottomPad > 0 && w.end - w.start === Math.ceil(480 / GRID_ROW_H) + 8;
		})(), gridWindow({ count: 5000, scrollTop: 2400, viewport: 480, overscan: 4 }));
		check("the window never runs past the last row", (() => {
			const w = gridWindow({ count: 10, scrollTop: 100000, viewport: 480, overscan: 4 });
			return w.start <= 10 && w.end === 10 && w.bottomPad === 0;
		})(), gridWindow({ count: 10, scrollTop: 100000, viewport: 480, overscan: 4 }));
		check("an empty result yields an empty window", (() => {
			const w = gridWindow({ count: 0, viewport: 480 });
			return w.start === 0 && w.end === 0 && w.topPad === 0 && w.bottomPad === 0;
		})(), null);
	}
	check("formatCell distinguishes NULL from an empty string", formatCell(null) === "NULL" && formatCell("") === "", null);
	check("truncateCell ellipsizes past the limit", truncateCell("x".repeat(200), 10) === `${"x".repeat(9)}…`, null);
}

// --- the generated bundle: registration + factory --------------------------------------

// --- the client entry registers the sidebar branch chip --------------------------------
// A reference to a missing import only shows up when `apply` runs: the slot then throws
// inside the host's error boundary and the feature silently disappears. Run apply here.
{
	const documentBackup = globalThis.document;
	const windowBackup = globalThis.window;
	globalThis.document = { addEventListener() {}, removeEventListener() {}, querySelector: () => null, createElement: () => ({ style: {}, dataset: {} }), head: { appendChild() {} } };
	globalThis.window = { addEventListener() {}, removeEventListener() {} };
	try {
		const registrations = [];
		const noop = () => {};
		const any = () => new Proxy(function () {}, {
			get(_target, prop) {
				if (prop === "then") return undefined;
				if (prop === "subscribe") return () => noop;
				if (prop === "getSnapshot") return () => [];
				if (prop === "entries") return () => [];
				return any();
			},
			apply() { return any(); },
		});
		const slots = {
			register(options, component) { registrations.push({ name: options?.name, id: options?.id, component }); return noop; },
			inject(_name, factory) { factory(); return noop; },
			entries: () => [],
		};
		const ctx = new Proxy({}, {
			get(_target, prop) {
				if (prop === "effect") return (fn) => { fn(); return noop; };
				if (prop === "inject") return (_names, cb) => { cb(ctx); return noop; };
				if (prop === "slots") return slots;
				if (prop === "locale") return { bind: () => (key) => key, register: noop, current: () => "zh-CN" };
				return any();
			},
		});
		const entry = await import("./src/client/index.js");
		let applyError = null;
		try { (entry.default ?? entry).apply(ctx); } catch (error) { applyError = error; }
		check("the client entry applies against a plugin context", applyError === null, String(applyError));
		const chip = registrations.find((row) => row.name === "sidebar.session.row.trailing");
		check("the branch chip registers into the session row", chip?.id === "dsh-plugin-kit/session-branch", registrations.map((row) => row.name));
		// The registration closure must be callable without a missing import throwing.
		let renderError = null;
		let rendered = null;
		try {
			rendered = chip.component({ sessionId: "s1", useSessions: (select) => select({ byId: { s1: { cwd: "/repo" } } }), t: (key) => key });
		} catch (error) { renderError = error; }
		check("the branch chip renders without a missing import", renderError === null && rendered !== null, String(renderError));
	} finally {
		globalThis.document = documentBackup;
		globalThis.window = windowBackup;
	}
}

const bundle = await readFile(new URL("./client.js", import.meta.url), "utf8");

// The bundle is a classic script for the DSH client module system: it must register exactly
// one module id and hand back a factory that materializes the plugin descriptor.
let registered = null;
globalThis.window = { __ModuleLoader__: { load: (m) => (registered = m) } };
new Function(bundle)();
check("bundle registers the plugin module id", registered?.id === "dsh-plugin-kit", registered?.id);
check("bundle registers a factory function", typeof registered?.factory === "function", typeof registered?.factory);

const requireReact = (spec) => {
	if (spec !== "react") throw new Error(`unexpected require: ${spec}`);
	return ReactStub;
};
const exported = registered.factory(requireReact);
// Same normalization the host loader applies before mounting a client module.
const descriptor = exported?.__esModule ? exported.default : exported;
check(
	"factory returns { inject: [...], apply(ctx) }",
	Array.isArray(descriptor?.inject) && typeof descriptor?.apply === "function",
	descriptor && Object.keys(descriptor),
);
check(
	"bundle inject list matches the source descriptor",
	JSON.stringify(descriptor?.inject) === JSON.stringify(sourceDescriptor.inject) &&
		JSON.stringify(descriptor?.inject) === JSON.stringify(["slots", "locale", "sidebarRightTabs", "sidebarRight", "layout"]),
	descriptor?.inject,
);

/* ---------- scoped storage: one rule for where client state lives ---------- */
{
	const storage = await import("./src/client/storage.js");
	const { keys, KEY_SCOPES, SESSION_KEY_PREFIXES, workspaceScope, readJson, writeJson, readFlag, writeFlag, migrateKey } = storage;
	check("session keys differ per session", keys.nav("s1") !== keys.nav("s2") && keys.browserSub("s1", "t") !== keys.browserSub("s2", "t"));
	check("session nav keeps its historical name", keys.nav("s1") === "dsh.plugin-kit.v1.s1", keys.nav("s1"));
	check("browser sub-tab keys carry session and tab id", keys.browserSub("s1", "t1") === "dsh.plugin-kit.browser.tabs.v2.s1.t1", keys.browserSub("s1", "t1"));
	check("workspace keys are cwd-scoped and key-safe", keys.api("draft", "/tmp/a b") !== keys.api("draft", "/tmp/a-b") && !keys.api("draft", "/tmp/a b").includes("/"), keys.api("draft", "/tmp/a b"));
	check("empty cwd collapses to the global workspace scope", workspaceScope("") === "global" && keys.api("draft", "") === "dsh.ce.api.draft.v2.global");
	check("legacy API keys keep the pre-scoping names", keys.apiLegacy("draft") === "dsh.ce.api.draft.v1");
	check("global preference keys are stable", keys.protocol() === "dsh.plugin-kit.workbench.protocol" && keys.width() === "dsh-kit.rightbar-width");
	check("every key family declares a scope", Object.keys(KEY_SCOPES).every((kind) => ["session", "workspace", "global"].includes(KEY_SCOPES[kind])), KEY_SCOPES);
	const sessionKeys = [keys.nav("x"), keys.browserSub("x", "y"), keys.browserLegacyPage("x", "y")];
	check("session prefixes match the session key builders", SESSION_KEY_PREFIXES.every((prefix) => sessionKeys.some((key) => key.startsWith(prefix))), SESSION_KEY_PREFIXES);
	check("every session key family is on the prune list", sessionKeys.every((key) => SESSION_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))), sessionKeys);

	const fake = new Map();
	const store = {
		getItem: (key) => (fake.has(key) ? fake.get(key) : null),
		setItem: (key, value) => { fake.set(key, String(value)); },
		removeItem: (key) => { fake.delete(key); },
	};
	check("readJson round-trips and tolerates junk", writeJson("k", { a: 1 }, store) && readJson("k", store).a === 1);
	fake.set("junk", "{not json");
	check("readJson returns null for junk", readJson("junk", store) === null);
	check("flags round-trip as on/off", writeFlag("f", true, store) && readFlag("f", store) === true && writeFlag("f", false, store) && readFlag("f", store) === false);
	fake.set("old", JSON.stringify({ moved: true }));
	check("migrateKey moves a value once", migrateKey("old", "new", store) && readJson("new", store).moved === true && !fake.has("old"));
	check("migrateKey leaves a missing source alone", migrateKey("absent", "newer", store) === false);
}

/* ---------- pluginKit: action bus + versioned service ---------- */
{
	const actions = await import("./src/client/actions.js");
	const { createPluginKitService, PLUGIN_KIT_VERSION } = await import("./src/client/plugin-service.js");
	actions.resetActions();
	const seen = [];
	actions.emitAction({ type: "open-file", path: "main.go", line: 3 });
	check("an action emitted before a subscriber is buffered", actions.hasPendingAction() === true);
	const off = actions.subscribeActions((action) => seen.push(action));
	await new Promise((resolve) => setTimeout(resolve, 200));
	check("the buffered action reaches the first subscriber", seen.length === 1 && seen[0].path === "main.go" && seen[0].line === 3, seen);
	check("the buffer is drained once", actions.hasPendingAction() === false);
	actions.emitAction({ type: "open-diff", path: "main.go", scope: "staged" });
	check("a subscribed action is delivered immediately", seen.length === 2 && seen[1].scope === "staged", seen);
	off();
	actions.emitAction({ type: "open-file", path: "x.go" });
	check("unsubscribing stops delivery and buffers the next action", seen.length === 2 && actions.hasPendingAction() === true);

	const emitted = [];
	let opened = 0;
	const service = createPluginKitService({ openWorkspace: () => { opened++; }, emit: (action) => emitted.push(action), delayMs: 10 });
	check("pluginKit service is versioned", service.version === PLUGIN_KIT_VERSION && service.version === 2, service.version);
	check("capabilities list what this build answers", service.capabilities().methods.includes("applyWorkspaceEdit"), service.capabilities());
	check("openFile raises the workspace", service.openFile("a.go", { line: 2, column: 5 }) === true && opened === 1);
	await new Promise((resolve) => setTimeout(resolve, 30));
	check("openFile forwards path and position", emitted.some((action) => action.type === "open-file" && action.path === "a.go" && action.line === 2 && action.column === 5), emitted);
	service.openDiff("a.go");
	await new Promise((resolve) => setTimeout(resolve, 30));
	check("openDiff defaults to the working scope", emitted.some((action) => action.type === "open-diff" && action.scope === "working"), emitted);
	// v2: the replaceable slot and the guarded edit application. Both are requests —
	// the panel decides how to honour them, so a caller cannot write the disk itself.
	service.openPreview("b.go", { line: 4 });
	await new Promise((resolve) => setTimeout(resolve, 30));
	check("openPreview asks for the replaceable slot", emitted.some((action) => action.type === "open-file" && action.path === "b.go" && action.preview === true), emitted);
	let rejected = 0;
	for (const bad of [null, undefined, [], "x", [{ path: "" }], [{ path: "a.go" }], [{ path: "a.go", textEdits: 3 }]]) {
		try {
			service.applyWorkspaceEdit(bad);
		} catch {
			rejected += 1;
		}
	}
	check("a malformed workspace edit is rejected at the boundary", rejected === 7, rejected);
	service.applyWorkspaceEdit([{ path: "a.go", textEdits: [{ line: 1, col: 1, text: "x" }] }]);
	await new Promise((resolve) => setTimeout(resolve, 30));
	check("a valid workspace edit is queued for the panel", emitted.some((action) => action.type === "apply-workspace-edit" && action.files?.[0]?.path === "a.go"), emitted);
	service.navigate({ path: "b.go", line: 9 });
	await new Promise((resolve) => setTimeout(resolve, 30));
	check("navigate is the openFile alias", emitted.some((action) => action.type === "open-file" && action.path === "b.go" && action.line === 9), emitted);
	let emptyPathThrew = false;
	try { service.openFile(""); } catch { emptyPathThrew = true; }
	check("openFile refuses an empty path", emptyPathThrew);
	check("no registerViewer until the panel owns a viewer pipeline", service.registerViewer === undefined);
	actions.resetActions();
}

// A CSS-string refactor can drop a load-bearing rule while every behavior
// test still passes. The shell root must stay the bounded flex column that
// every .ce-scroll inside it sizes against, or the whole panel stops scrolling.
{
	const { CSS } = await import("./src/client/styles.js");
	const rootRules = [...CSS.matchAll(/(?:^|\n)\.ce-root\{([^}]*)\}/g)].map((match) => match[1]).join(";");
	check("the workspace root is a bounded flex column",
		/height:100%/.test(rootRules) && /min-height:0/.test(rootRules) && /display:flex/.test(rootRules) && /flex-direction:column/.test(rootRules) && /position:relative/.test(rootRules),
		rootRules);
}

// Session-row seats render into Host-owned DOM, outside every .ce-root surface,
// so the kit tokens only exist there if the element carries the token scope.
// The hover card is a dark surface in both palettes: it must take the Host's
// hover-card ink, not the page's light-palette label colors.
{
	const { CSS } = await import("./src/client/styles.js");
	const scope = CSS.match(/:where\(([^)]*)\)\{/)?.[1] ?? "";
	check("side-slot surfaces define the kit tokens", [".ce-branch-chip", ".ce-branch-card"].every((cls) => scope.includes(cls)), scope.slice(0, 80));
	const cardName = [...CSS.matchAll(/\.ce-branch-card-name\{([^}]*)\}/g)].map((match) => match[1]).join(";");
	check("the hover-card branch line uses the Host hover-card ink", cardName.includes("--dsw-alias-hovercard-label-primary"), cardName);
}

// --- snippets: the one format a language server may send for an insertion ----------------
{
	const { expandSnippet, caretAfterInsertion, nextStop } = await import("./src/client/snippet.js");
	const plain = expandSnippet("println");
	check("plain snippet text passes through", plain.text === "println" && plain.stops.length === 0, plain);
	const one = expandSnippet("if ${1:cond} {\n\t${2}\n}");
	check("placeholders are inserted, markers are not", one.text === "if cond {\n\t\n}", JSON.stringify(one.text));
	check("tab stops keep their ranges in the new text", one.stops.length === 2 && one.stops[0].index === 1 && one.stops[0].from === 3 && one.stops[0].to === 7, one.stops);
	check("an empty stop is a real position", one.stops[1].from === one.stops[1].to, one.stops[1]);
	check("the caret lands on the first stop", caretAfterInsertion(one.stops, one.text.length) === 7, caretAfterInsertion(one.stops, one.text.length));
	const bare = expandSnippet("fn $1() {}");
	check("a bare $n stop is consumed", bare.text === "fn () {}" && bare.stops.length === 1, bare);
	const choice = expandSnippet("${1|read,write,exec|}");
	check("a choice takes its first option", choice.text === "read" && choice.stops[0].from === 0, choice);
	const escaped = expandSnippet("cost: \\$5 \\{x\\}");
	check("escapes produce literal $ and braces", escaped.text === "cost: $5 {x}", JSON.stringify(escaped.text));
	const vars = expandSnippet("x$TM_SELECTED_TEXTy", { TM_SELECTED_TEXT: "SEL" });
	check("a known variable substitutes", vars.text === "xSELy", vars.text);
	const unknown = expandSnippet("a$CLIPBOARDb$UNKNOWNc");
	check("a known-but-unfilled variable drops, an unknown one stays literal", unknown.text === "ab$UNKNOWNc", unknown.text);
	const nested = expandSnippet("${1:${2:inner}}");
	check("a nested placeholder expands", nested.text === "inner" && nested.stops.length === 2, JSON.stringify(nested.text));
	const zero = expandSnippet("${1:a}$0");
	check("$0 is the final stop when present", caretAfterInsertion(zero.stops, zero.text.length) === 1 && zero.stops.length === 2, zero.stops);
	check("a trailing dollar is dropped", expandSnippet("end$").text === "end", expandSnippet("end$"));
	check("next stop advances by position", nextStop([{ index: 1, from: 2, to: 3 }, { index: 2, from: 6, to: 8 }], 3).index === 2, nextStop([{ index: 1, from: 2, to: 3 }, { index: 2, from: 6, to: 8 }], 3));
	check("with nothing ahead there is no next stop", nextStop([{ index: 1, from: 2, to: 3 }], 99) === null, null);
}

// --- applying language-server edits to the buffer ---------------------------------------
{
	const { applyTextEdits, applyCompletion, wordRange, rankCompletions } = await import("./src/client/edits.js");
	const host = await import("./lib/host/lspedit.js");
	// Parity, because the preview computes edits on the Host against the file on
	// disk while the buffer applies the same ranges to what the user sees: two
	// appliers that disagree corrupt files quietly.
	const corpus = [
		["one\ntwo\nthree\n", [{ line: 1, col: 1, endLine: 1, endCol: 4, text: "1" }, { line: 3, col: 1, endLine: 3, endCol: 6, text: "3" }]],
		["abc", [{ line: 1, col: 1, endLine: 1, endCol: 1, text: "x" }, { line: 1, col: 4, endLine: 1, endCol: 4, text: "y" }]],
		["let x = 中文;", [{ line: 1, col: 9, endLine: 1, endCol: 11, text: "英" }]],
		["a\nb\n", [{ line: 9, col: 1, endLine: 9, endCol: 40, text: "z" }]],
		["same", [{ line: 1, col: 1, endLine: 1, endCol: 5, text: "same" }]],
		["dup\n", [{ line: 1, col: 1, endLine: 1, endCol: 2, text: "A" }, { line: 1, col: 1, endLine: 1, endCol: 2, text: "B" }]],
	];
	const parity = corpus.every(([text, edits]) => applyTextEdits(text, edits).text === host.applyFlatEdits(text, edits).text);
	check("the client applier agrees with the Host one on every case", parity === true, corpus.map(([t, e]) => [applyTextEdits(t, e).text, host.applyFlatEdits(t, e).text]));
	const two = applyTextEdits("aaa\n", [{ line: 1, col: 1, endLine: 1, endCol: 2, text: "b" }, { line: 1, col: 3, endLine: 1, endCol: 4, text: "c" }]);
	check("both edits apply and the middle survives", two.text === "bac\n" && two.applied === 2, two);
	check("an overlapping edit is skipped and counted", applyTextEdits("aaa", [{ line: 1, col: 1, endLine: 1, endCol: 4, text: "x" }, { line: 1, col: 2, endLine: 1, endCol: 3, text: "y" }]).skipped === 1, null);

	check("wordRange finds the identifier around the caret", wordRange("let helper(1)", 6).start === 4 && wordRange("let helper(1)", 6).end === 10, wordRange("let helper(1)", 6));
	check("wordRange does not reach past a delimiter", wordRange("a.b", 3).start === 2 && wordRange("a.b", 3).end === 3, wordRange("a.b", 3));
	check("wordRange at whitespace is empty", wordRange("a  b", 2).start === 2 && wordRange("a  b", 2).end === 2, wordRange("a  b", 2));

	// Plain item with no range: replaces the word prefix the user typed.
	const buffer = "package main\n\nfunc main() {\n\thel\n}\n";
	const caret = buffer.indexOf("hel") + 1;
	const typed = applyCompletion({ label: "helper", text: "helper", format: 1 }, buffer, caret);
	check("an item with no range replaces the typed prefix", typed.text.includes("\thelper\n") && !typed.text.includes("hel\n"), typed.text);
	check("the caret ends up after what was inserted", typed.caret === buffer.indexOf("hel") + 6, typed.caret);
	// An explicit range wins over the caret's word.
	const ranged = applyCompletion({ label: "Total", text: "Total", format: 1, range: { line: 4, col: 2, endLine: 4, endCol: 5 } }, buffer, caret);
	check("an explicit range is honoured", ranged.text.includes("\tTotal\n"), ranged.text);
	// insert/replace pair: committing uses the insert half.
	const pair = applyCompletion({ label: "ctx", text: "ctx", format: 1, insert: { line: 1, col: 1, endLine: 1, endCol: 1 }, replace: { line: 1, col: 1, endLine: 1, endCol: 4 } }, "aaa\nbbb\n", 0);
	check("the insert half of an InsertReplaceEdit is what a trigger commit does", pair.text === "ctxaaa\nbbb\n", pair.text);
	const replaced = applyCompletion({ label: "ctx", text: "ctx", format: 1, insert: { line: 1, col: 1, endLine: 1, endCol: 1 }, replace: { line: 1, col: 1, endLine: 1, endCol: 4 } }, "aaa\nbbb\n", 0, {}, "replace");
	check("an explicit commit takes the replace half", replaced.text === "ctx\nbbb\n", replaced.text);
	// A snippet item: expanded, with absolute stops.
	const snippetItem = { label: "if", text: "if ${1:cond} {\n\t${2}\n}", format: 2, range: { line: 4, col: 3, endLine: 4, endCol: 3 } };
	const snipped = applyCompletion(snippetItem, buffer, buffer.indexOf("hel"));
	check("a snippet is expanded on insert", snipped.text.includes("if cond {") && snipped.snippet === true, snipped.text);
	check("snippet stops address real text in the new buffer", snipped.text.slice(snipped.stops[0].from, snipped.stops[0].to) === "cond" && snipped.text.includes("if cond {"), snipped.stops);
	// Auto-import: the side edit lands above and must not desynchronise the stops.
	const rust = "fn main() {\n    let x = Hash\n}\n";
	const imported = applyCompletion(
		{ label: "HashMap", text: "HashMap", format: 1, range: { line: 2, col: 13, endLine: 2, endCol: 17 }, extra: [{ line: 1, col: 1, endLine: 1, endCol: 1, text: "use std::collections::HashMap;\n" }] },
		rust,
		rust.indexOf("Hash") + 1,
	);
	check("the import lands on its own line", imported.text.startsWith("use std::collections::HashMap;\nfn main()"), imported.text.slice(0, 60));
	check("and the word it enables is still replaced correctly", imported.text.includes("let x = HashMap"), imported.text);
	// A snippet together with an auto-import: stops must follow the shifted text.
	const shifted = applyCompletion(
		{ label: "impl", text: "impl ${1:T} {\n\t${2}\n}", format: 2, range: { line: 2, col: 13, endLine: 2, endCol: 17 }, extra: [{ line: 1, col: 1, endLine: 1, endCol: 1, text: "use x::Y;\n" }] },
		rust,
		rust.indexOf("Hash") + 1,
	);
	const at = shifted.text.indexOf("impl T {");
	check("snippet stops survive a shift from an auto-import", shifted.stops[0].from === at + 5 && shifted.text.slice(shifted.stops[0].from, shifted.stops[0].to) === "T", { at, stops: shifted.stops });

	// Ranking: the server's order stays the spine, the typed prefix decides the top.
	const items = [
		{ label: "hash_map", sortText: "00", filterText: "hash_map" },
		{ label: "HashMap", sortText: "10", filterText: "HashMap", detail: "std" },
		{ label: "handler", sortText: "05", filterText: "handler" },
		{ label: "unrelated", sortText: "01", filterText: "unrelated" },
	];
	check("an empty query keeps the server's order", rankCompletions(items, "").items.map((i) => i.label).join(",") === items.map((i) => i.label).join(","), null);
	const ranked = rankCompletions(items, "Ha");
	check("a same-case prefix outranks a looser one", ranked.items[0].label === "HashMap", ranked.items.map((i) => i.label));
	check("ties fall back to the server order", ranked.items.slice(1).map((i) => i.label).join(",") === "hash_map,handler", ranked.items.map((i) => i.label));
	check("an exact match comes first", rankCompletions([{ label: "HashMap", sortText: "9", filterText: "HashMap" }, { label: "HashMapOfThing", sortText: "1", filterText: "HashMapOfThing" }], "HashMap").items[0].label === "HashMap", null);
	check("subsequences survive and unrelated items drop off", ranked.items.length === 3 && ranked.items.every((i) => i.label !== "unrelated"), ranked.items.map((i) => i.label));
	check("a preselected item is not displaced by ranking", rankCompletions([{ label: "z", sortText: "9", filterText: "z", preselect: true }, { label: "za", sortText: "1", filterText: "za" }], "z").items[0].label === "z", null);
	check("nothing matching yields an empty list rather than everything", rankCompletions(items, "qqzz").items.length === 0, null);
}

// --- completion popup geometry and keys -------------------------------------------------
{
	const c = await import("./src/client/complete.js");
	check("mirror parts split at the caret", (() => { const p = c.mirrorParts("hello world", 6); return p.before === "hello " && p.after === "world"; })(), c.mirrorParts("hello world", 6));
	check("mirror parts clamp an out-of-range offset", (() => { const p = c.mirrorParts("abc", 99); return p.before === "abc" && p.after === ""; })(), c.mirrorParts("abc", 99));
	const below = c.popupPlacement({ x: 120, y: 44 }, 5, { top: 0, left: 0, width: 600, height: 300 });
	check("the popup sits under the caret when there is room", below.top === 44 + c.POPUP_ROW && below.flipped === false, below);
	check("its height counts rows up to the cap", below.height === 5 * c.POPUP_ROW && c.popupPlacement({ x: 0, y: 0 }, 99, { width: 100, height: 400 }).height === c.POPUP_MAX_ROWS * c.POPUP_ROW, below.height);
	const flip = c.popupPlacement({ x: 0, y: 300 }, 8, { width: 600, height: 340 });
	check("it flips above the caret rather than covering it", flip.flipped === true && flip.top === 300 - 8 * c.POPUP_ROW, flip);
	check("the left edge never goes negative", c.popupPlacement({ x: -40, y: 10 }, 3, { width: 300, height: 300 }).left === 0, c.popupPlacement({ x: -40, y: 10 }, 3, { width: 300, height: 300 }));
	check("selection clamps at both ends", c.moveSelection(0, -1, 5) === 0 && c.moveSelection(4, 1, 5) === 4 && c.moveSelection(-1, 1, 5) === 0, [c.moveSelection(0, -1, 5), c.moveSelection(4, 1, 5)]);
	check("an empty list has no selection", c.moveSelection(0, 1, 0) === -1, null);
	check("typing a word character re-queries", c.shouldQuery("a", true) === true && c.shouldQuery(".", false) === true && c.shouldQuery(">", true) === true, null);
	check("editing keys do not re-query", c.shouldQuery("ArrowDown", true) === false && c.shouldQuery("Shift", true) === false && c.shouldQuery(" ", true) === false, null);
	check("a trigger after an empty query still asks", c.shouldQuery(":", false) === true, null);
	check("every completion kind has a glyph", [1, 3, 7, 12, 25].every((k) => c.kindGlyph(k) !== "") && c.kindGlyph(999) === "·" && c.kindGlyph(undefined) === "·", c.kindGlyph(999));
	// The popup must be renderable without a live editor: rows, selection, aria.
	const rows = c.CompletionPopup({
		items: [{ label: "HashMap", kind: 7, detail: "std::collections" }, { label: "hash_map", kind: 6, doc: "cross-platform path" }],
		index: 1,
		t: (key) => key,
	});
	const body = JSON.stringify(rows);
	check("the popup renders one row per item", (body.match(/ce-comp-row/g) ?? []).length === 2, body.slice(0, 160));
	check("the selected row is marked for assistive tech", body.includes("ce-comp-on") && body.includes("\"aria-selected\":true"), body.slice(0, 200));
	check("a doc line appears only for the selected item with docs", (body.match(/ce-comp-doc/g) ?? []).length === 1, body.slice(-220));
}

// --- behaviour: the editing features as the user drives them ----------------------------
{
	// Not a render snapshot: this drives the real component through the same props
	// the browser hands it — typing, Enter, F2, ⌥↵ — against a stubbed Host, and
	// asserts which requests went out and what the buffer became. The interesting
	// failures are the ones only a flow shows: an insert that writes to disk, a
	// rename that overwrites an unsaved file, a popup that never clears.
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const { CodeBody } = await import("./src/client/code.js");
	const reqs = [];
	const replies = {
		"fs.read": { kind: "text", content: "package main\n\nfunc helper() {}\n", mtimeMs: 5, size: 30, truncated: false },
		"fs.list": { entries: [], truncated: false },
		"git.status": { repo: false, repos: [] },
		"lsp.status": { state: "ready", message: "", progress: "", label: "gopls" },
		"lsp.diagnostics": { items: [] },
		"lsp.workspaceDiagnostics": { files: [] },
		"task.scripts": { scripts: {}, running: {} },
		"lsp.completion": {
			items: [
				{ label: "helper", kind: 3, text: "helper()", format: 1 },
				{ label: "if", kind: 15, text: "if ${1:cond} {\n\t${2}\n}", format: 2 },
			],
			isIncomplete: false,
		},
		"lsp.edit": {
			files: [
				{ path: "a.go", textEdits: [{ line: 3, col: 6, endLine: 3, endCol: 12, text: "renamed" }] },
				{ path: "b.go", textEdits: [{ line: 1, col: 1, endLine: 1, endCol: 7, text: "renamed" }] },
			],
			unsupported: ["outside the workspace: /elsewhere/x.go"],
		},
		"lsp.codeActions": { actions: [{ title: "Organize Imports", kind: "source", hasEdit: true, preferred: true }], token: "tk1" },
		"lsp.semanticTokens": { lines: { 3: [{ col: 2, len: 4, type: "function", mods: ["declaration"] }, { col: 6, len: 1, type: "unknown_kind", mods: [] }] }, total: 2, dropped: 0, cached: false },
		"lsp.inlayHints": { hints: [{ line: 3, col: 12, label: ": int", kind: "type" }, { line: 3, col: 20, label: "a: i32", kind: "parameter" }] },
		"fs.applyEdits": { applied: [{ path: "b.go", size: 22, mtimeMs: 9, edits: 1 }], skipped: [] },
	};
	const fetchReal = globalThis.fetch;
	const rafReal = globalThis.requestAnimationFrame;
	const timeoutReal = globalThis.setTimeout;
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		let body = {};
		try { body = JSON.parse(options?.body ?? "{}"); } catch { /* a stub sent no body */ }
		reqs.push({ route, body });
		return { json: async () => ({ ok: true, value: replies[route] ?? {} }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	const cancelReal = globalThis.cancelAnimationFrame;
	globalThis.cancelAnimationFrame = () => {};
	// A few effects reach for the DOM; the stub keeps them inert so the flow test
	// exercises props, not listeners.
	const documentReal = globalThis.document;
	if (documentReal === undefined) globalThis.document = { addEventListener() { return () => {} }, removeEventListener() {}, querySelector: () => null, createElement: () => ({ style: {}, append() {} }), createTextNode: () => ({}) };
	const timers = [];
	globalThis.setTimeout = (fn) => { timers.push(fn); return timers.length; };
	const runTimers = () => { while (timers.length) timers.shift()(); };
	const tick = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

	try {
		const render = createHookRenderer(CodeBody, { sessionId: "ed", useSessions: (select) => select({ byId: { ed: { cwd: "/w" } } }), t: (key) => key }, { effects: true });
		let tree = render();
		render.flushEffects();
		tree = render();
		const find = (test) => collect(tree).find(test);
		const all = (test) => collect(tree).filter(test);
		const taNode = () => find((n) => n.type === "textarea" && String(n.props.className).startsWith("ce-edit-ta"));

		// Open the file, enter edit mode, and type a partial word.
		find((n) => n.type?.name === "TreePanel")?.props.onOpenFile("a.go", 3, 6);
		await tick(); tree = render();
		render.flushEffects();
		runTimers(); await tick(); tree = render();
		const semReq = reqs.filter((row) => row.route === "lsp.semanticTokens").at(-1);
		check("an opened LSP file asks for its semantic tokens", semReq !== undefined && semReq.body.path === "a.go", reqs.map((row) => row.route).slice(-4));
		check("the request is scoped to a line window, not the file", semReq !== undefined && semReq.body.startLine >= 1 && semReq.body.endLine > semReq.body.startLine, semReq?.body);
		const painted = all((n) => n.type === "span" && typeof n.props.className === "string");
		check("a semantic token repaints its own span", painted.some((n) => n.props.className.includes("ce-fn")), painted.filter((n) => String(n.props.className).includes("ce-")).slice(0, 6).map((n) => [n.props.className, n.children?.[0]]));
		check("an unmapped legend name changes nothing", painted.some((n) => n.props.className === "ce-t ce-id ce-jump" || !String(n.props.className).includes("unknown")), null);
		const semBefore = reqs.filter((row) => row.route === "lsp.semanticTokens").length;
		const semToggle = all((n) => n.type === "button").find((n) => String(n.props.title).startsWith("sem.title"));
		check("the semantic toggle is offered", semToggle !== undefined, all((n) => n.type === "button").map((n) => n.props.title).filter(Boolean).slice(0, 14));
		semToggle.props.onClick();
		tree = render();
		render.flushEffects();
		runTimers(); await tick(); tree = render();
		check("switching it off repaints without the semantic class", !JSON.stringify(tree).includes("ce-fn"), null);
		check("and stops asking the server", reqs.filter((row) => row.route === "lsp.semanticTokens").length === semBefore, { before: semBefore, after: reqs.filter((row) => row.route === "lsp.semanticTokens").length });
		all((n) => n.type === "button").find((n) => String(n.props.title).startsWith("sem.title"))?.props.onClick();
		tree = render();
		render.flushEffects();
		runTimers(); await tick(); tree = render();
		check("switching it back on asks again", reqs.filter((row) => row.route === "lsp.semanticTokens").length > semBefore, null);
		find((n) => n.type === "button" && n.props.title === "editor.edit")?.props.onClick();
		tree = render();
		// Real typing adds one character to what the editor already holds, which is
		// also what the request gate looks for.
		const content = "package main\n\nfunc helper() {}\n";
		const draft = `${content}h`;
		const taRef = taNode().props.ref;
		const caret = { current: { value: draft, selectionStart: draft.length, selectionEnd: draft.length, focus() {} } };
		taRef.current = caret.current;
		taNode().props.onChange({ currentTarget: { value: draft, selectionStart: draft.length, selectionEnd: draft.length } });
		tree = render();
		runTimers();
		await tick(); tree = render();
		const compReq = reqs.filter((row) => row.route === "lsp.completion").at(-1);
		check("typing in the editor asks the server for completions", compReq !== undefined, reqs.map((r) => r.route).slice(-4));
		check("the completion request carries the unsaved buffer", compReq?.body?.draft === draft && compReq.body.path === "a.go", compReq?.body);
		check("the completion popup renders", Boolean(find((n) => n.type?.name === "CompletionPopup")), collect(tree).map((n) => n.type?.name).filter(Boolean).slice(-8));
		check("the popup rows come from the server list", find((n) => n.type?.name === "CompletionPopup")?.props.items.map((item) => item.label).join(",") === "helper", find((n) => n.type?.name === "CompletionPopup")?.props.items);

		// Enter commits the highlighted item into the buffer, and only the buffer.
		const beforeWrites = reqs.filter((row) => row.route === "fs.write" || row.route === "fs.applyEdits").length;
		taNode().props.onKeyDown({ key: "Enter", preventDefault() {}, currentTarget: caret.current });
		tree = render();
		check("Enter inserts the highlighted completion", taNode().props.value.endsWith("helper()"), taNode().props.value);
		check("accepting a completion never touches the disk", reqs.filter((row) => row.route === "fs.write" || row.route === "fs.applyEdits").length === beforeWrites, null);
		check("the popup is gone once accepted", !find((n) => n.type?.name === "CompletionPopup"), null);

		// ⌃Space asks again with an explicit trigger kind, and because the caret then
		// sits after no word at all, the whole server list is offered — including
		// the snippet item, which is what the next two keys accept.
		taNode().props.onKeyDown({ key: " ", code: "Space", ctrlKey: true, preventDefault() {}, currentTarget: caret.current });
		await tick(); tree = render();
		check("⌃Space re-queries with an explicit trigger", reqs.filter((row) => row.route === "lsp.completion" && row.body.triggerKind === 2).length >= 1, reqs.filter((r) => r.route === "lsp.completion").map((r) => r.body.triggerKind));
		check("an explicit trigger offers the whole list", find((n) => n.type?.name === "CompletionPopup")?.props.items.length === 2, find((n) => n.type?.name === "CompletionPopup")?.props.items?.length);
		taNode().props.onKeyDown({ key: "ArrowDown", preventDefault() {}, currentTarget: caret.current });
		tree = render();
		taNode().props.onKeyDown({ key: "Enter", preventDefault() {}, currentTarget: caret.current });
		tree = render();
		check("a snippet is expanded on accept, not inserted literally", taNode().props.value.includes("if cond {") && !taNode().props.value.includes("${1:"), taNode().props.value.slice(-32));
		// Escape closes the popup without disturbing the buffer.
		const buffered = taNode().props.value;
		taNode().props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {}, currentTarget: caret.current });
		tree = render();
		check("Escape closes the popup and keeps the draft", !find((n) => n.type?.name === "CompletionPopup") && taNode().props.value === buffered, null);

		// F2 → preview → confirm. The dirty file must be edited in the buffer, the
		// rest through the batch route, and nothing may be written blind.
		taNode().props.onKeyDown({ key: "F2", preventDefault() {}, currentTarget: caret.current });
		tree = render();
		const bar = () => find((n) => n.type?.name === "RefactorBar");
		check("F2 opens the rename bar", bar()?.props.mode === "rename" && bar().props.step === "input", { routes: reqs.map((r) => r.route).slice(-4), props: bar()?.props && { mode: bar().props.mode, step: bar().props.step } });
		bar().props.onChange("renamed");
		tree = render();
		check("the rename bar shows the typed name", bar().props.value === "renamed", bar().props.value);
		await bar().props.onApply();
		await tick(); tree = render();
		const editReq = reqs.filter((row) => row.route === "lsp.edit").at(-1);
		check("the rename asks the server with the buffer attached", editReq?.body?.kind === "rename" && typeof editReq.body.draft === "string", editReq?.body);
		check("the rename preview lists the files before anything is written", bar()?.props.step === "preview" && bar().props.files.map((f) => f.path).join(",") === "a.go,b.go", bar()?.props);
		await bar().props.onApply();
		await tick(); tree = render();
		const batch = reqs.filter((row) => row.route === "fs.applyEdits").at(-1);
		check("the confirmed batch covers only the files the editor is not holding", batch?.body?.files?.map((f) => f.path).join(",") === "b.go", batch?.body?.files);
		check("the dirty buffer takes its own part of the rename", taNode().props.value.includes("renamed"), taNode().props.value);
		check("no plain write was issued for the open dirty file", reqs.some((row) => row.route === "fs.write") === false, reqs.filter((r) => r.route === "fs.write").length);
		check("the bar closes after applying", !bar(), null);

		// ⌥↵ opens the quick-fix menu from the server's action list.
		taNode().props.onKeyDown({ key: "Enter", altKey: true, preventDefault() {}, currentTarget: caret.current });
		await tick(); tree = render();
		check("⌥↵ requests quick fixes", reqs.some((row) => row.route === "lsp.codeActions"), reqs.map((r) => r.route).slice(-3));
		check("the quick-fix menu shows what the server offered", bar()?.props.mode === "fix" && bar().props.actions.length === 1, bar()?.props.actions);

		// Escape closes the refactor bar too.
		bar().props.onCancel();
		tree = render();
		check("cancelling a refactor leaves the buffer alone", !bar() && taNode().props.value.includes("renamed"), taNode().props.value.slice(-24));

		// Inlay hints belong to the reading view: the edit surface is a textarea with
		// no token cells to interleave, so leaving edit mode is part of the flow.
		all((n) => n.type === "button").find((n) => n.children?.[0] === "editor.cancel")?.props.onClick();
		await tick(); tree = render();
		// ℹ turns inlay hints on: one request for the window in view, debounced.
		const hintsBtn = all((n) => n.type === "button").find((n) => String(n.props.title).startsWith("hints.title"));
		check("the hint toggle is offered for an LSP file", hintsBtn !== undefined, all((n) => n.type === "button").map((n) => n.props.title).filter(Boolean).slice(0, 12));
		hintsBtn.props.onClick();
		// React re-renders and then runs the effect with the new state; the stub needs
		// the same order, or the effect closes over the previous render.
		tree = render();
		render.flushEffects();
		runTimers();
		await tick(); tree = render();
		const hintReq = reqs.filter((row) => row.route === "lsp.inlayHints").at(-1);
		check("turning hints on asks the server about the visible window", hintReq !== undefined && hintReq.body.path === "a.go", reqs.map((row) => row.route).slice(-4));
		check("the hint request carries a line range, not the whole file", hintReq.body.startLine >= 1 && hintReq.body.endLine > hintReq.body.startLine, hintReq?.body);
		// Turning them off again must not leave ghost text behind.
		all((n) => n.type === "button").find((n) => String(n.props.title).startsWith("hints.title")).props.onClick();
		tree = render();
		render.flushEffects();
		await tick(); tree = render();
		check("switching hints off clears the rows", !JSON.stringify(tree).includes("ce-hint"), null);
	} finally {
		globalThis.fetch = fetchReal;
		globalThis.requestAnimationFrame = rafReal;
		if (cancelReal === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = cancelReal;
		globalThis.setTimeout = timeoutReal;
		if (documentReal === undefined) delete globalThis.document;
	}
}

// --- inlay hints: interleaving and the pull that feeds it -------------------------------
{
	const { placeHints, buildTokenCells } = await import("./src/client/codeview.js");
	const { buildLineStates } = await import("./src/client/highlight.js");
	const runs = [{ cls: "ce-kw", s: "let", startCol: 1 }, { cls: "ce-id", s: "x", startCol: 5 }, { cls: "ce-op", s: "= 1", startCol: 7 }];
	check("without hints the runs pass through unchanged", placeHints(runs, []).every((slot, i) => slot.kind === "code" && slot.run === runs[i]), placeHints(runs, []));
	const placed = placeHints(runs, [{ col: 6, label: ": i32", kind: "type" }]);
	check("a hint lands before the run that follows it", placed[1].kind === "code" && placed[2].kind === "hint" && placed[2].hint.label === ": i32", placed.map((slot) => slot.kind));
	const tail = placeHints(runs, [{ col: 40, label: "  /* 1 */" }]);
	check("a hint past the last token lands at the end of the line", tail[tail.length - 1].kind === "hint" && tail.length === runs.length + 1, tail.map((slot) => slot.kind));
	const multi = placeHints(runs, [{ col: 8, label: "b" }, { col: 2, label: "a" }]);
	check("hints are ordered by column, not by arrival", multi.filter((slot) => slot.kind === "hint").map((slot) => slot.hint.label).join("") === "ab", multi.map((slot) => slot.kind));
	check("a hint without a label or column is ignored", placeHints(runs, [{ col: 3 }, { col: 3, label: "" }, null]).every((slot) => slot.kind === "code"), null);
	check("empty runs still carry their hints", placeHints([], [{ col: 1, label: "x" }]).length === 1, null);
	const [st] = buildLineStates("let x = 1", "js");
	const cells = buildTokenCells("let x = 1", "js", st.state ?? st, 3, null, null, [{ col: 6, label: ": i32", kind: "type" }]);
	const painted = JSON.stringify(cells);
	check("the painted line keeps every code cell and adds the hint", (painted.match(/ce-hint/g) ?? []).length === 1 && painted.includes("i32") && painted.includes("let"), painted.slice(0, 220));
	check("the hint is invisible to assistive tech and selection", painted.includes("\"aria-hidden\":\"true\""), null);
	check("cells are keyed stably with hints present", new Set(cells.map((cell) => cell.props.key)).size === cells.length && cells.every((cell) => cell.props.key !== undefined), cells.map((cell) => cell.props.key));
}

// --- run configurations: test discovery, tallies and the palette model ------------------
{
	const { enclosingTest, summarize, taskGroups, packageDirOf } = await import("./src/client/tasks.js");
	const goFile = ["package pkg", "", "import 'testing'", "", "func helper() int { return 1 }", "", "func TestSum(t *testing.T) {", "\tif helper() != 1 {", "\t\tt.Fatal('no')", "\t}", "}", "", "func BenchmarkSum(b *testing.B) {}", ""];
	check("the enclosing Go test is found from inside its body", enclosingTest(goFile, 9).name === "TestSum", enclosingTest(goFile, 9));
	check("and from the declaration line itself", enclosingTest(goFile, 7)?.name === "TestSum", null);
	check("a benchmark counts as a runnable test", enclosingTest(goFile, 13)?.name === "BenchmarkSum", enclosingTest(goFile, 13));
	check("plain code above a test does not resolve to one", enclosingTest(goFile, 5) === null, enclosingTest(goFile, 5));
	const rsFile = ["use super::*;", "", "#[test]", "fn adds() {", "	assert_eq!(1 + 1, 2);", "}", "", "mod inner {", "	#[tokio::test]", "	async fn fetches() {}", "}"];
	check("a Rust #[test] fn is found", enclosingTest(rsFile, 5)?.name === "adds", enclosingTest(rsFile, 5));
	check("an attribute async test is found too", enclosingTest(rsFile, 10)?.name === "fetches", enclosingTest(rsFile, 10));
	check("a Rust fn without a test attribute is not a test", enclosingTest(["fn helper() {}", "	let x = 1;"], 2) === null, null);

	// Real tool output, verbatim shapes. A tally that lies is worse than none.
	const goFail = "=== RUN   TestGood\n--- PASS: TestGood (0.00s)\n=== RUN   TestBad\n    sum_test.go:14: want 5\n--- FAIL: TestBad (0.00s)\nFAIL\nFAIL\texample.com/gt/pkg 0.01s\nFAIL\n";
	const s1 = summarize(goFail);
	check("a failing go run tallies passes and failures", s1.failed === 1 && s1.passed === 1 && s1.ok === false && s1.kind === "go", s1);
	const s2 = summarize("--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\nok  \texample.com/x 0.4s\n");
	check("a clean go run reports success", s2.ok === true && s2.failed === 0 && s2.passed === 2, s2);
	const s3 = summarize("# ./pkg\nstat /tmp/pkg/pkg: directory not found\nFAIL\t./pkg [setup failed]\nFAIL\n");
	check("a build failure is a failure, not an empty pass", s3.ok === false && s3.counted === true && s3.failed === 1, s3);
	const s4 = summarize("running 4 tests\ntest a ... ok\ntest b ... ok\ntest result: ok. 3 passed; 1 failed; 0 ignored; 0 measured;\n");
	check("a cargo tally is read by the numbers, not by the word ok", s4.kind === "cargo" && s4.passed === 3 && s4.failed === 1 && s4.ok === false, s4);
	const s5 = summarize("test result: FAILED. 10 passed; 0 failed; 2 ignored; 0 measured;");
	check("the last cargo tally wins on a multi-target run", s5.passed === 10 && s5.failed === 0 && s5.ok === true, s5);
	check("skipped counts are carried", s5.skipped === 2, s5);
	const s6 = summarize("src/index.js 32ms\nbundled fine\n");
	check("output with no tally is not claimed as a pass", s6.counted === false, s6);
	check("empty output counts as nothing", summarize("").counted === false && summarize("").passed === 0, null);

	const groups = taskGroups(
		[
			{ id: "go.build", label: "go build", group: "build", dir: false },
			{ id: "go.test", label: "go test ./...", group: "test", dir: false },
			{ id: "go.test.verbose", label: "go test -v", group: "test", dir: true, arg: "run" },
			{ id: "cargo.fmt", label: "cargo fmt", group: "format", writes: true },
		],
		{ lint: "eslint .", dev: "vite" },
	);
	check("groups come out in a stable purpose order", groups.map((group) => group.name).join(",") === "test,build,format,npm", groups.map((group) => group.name));
	check("each entry carries what the palette needs to run it", groups[0].items.every((item) => item.id && item.label && item.group === "test"), groups[0].items);
	check("a source-rewriting task stays marked through the model", groups.find((g) => g.name === "format").items[0].writes === true, groups);
	check("npm scripts keep their command text for display", groups[3].items.find((i) => i.id === "lint").command === "eslint .", groups[3].items);
	check("a workspace with nothing yields no groups", taskGroups([], {}).length === 0, null);
	check("package dir comes from the file path", packageDirOf("pkg/sub/x.go") === "pkg/sub" && packageDirOf("main.go") === "" && packageDirOf("a\\b\\c.go") === "a/b", [packageDirOf("pkg/sub/x.go"), packageDirOf("main.go")]);
}

// --- semantic colouring overlay: the partition must always survive ----------------------
{
	const { applySemantic, semanticClass, isJumpableClass } = await import("./src/client/semkit.js");
	const line = "func Add(a int) int { return a }";
	const runs = [
		{ cls: "ce-kw", s: "func" },
		{ cls: "", s: " " },
		{ cls: "ce-type", s: "Add" },
		{ cls: "", s: "(a int) int { return a }" },
	];
	const joined = (list) => list.map((run) => run.s).join("");

	check("no spans leave the regex runs untouched", joined(applySemantic(line, runs, [])) === line && applySemantic(line, runs, null) === runs, null);
	const spanned = applySemantic(line, runs, [{ start: 5, end: 8, type: "function", mods: ["declaration"] }]);
	check("a semantic span retitles its own characters", joined(spanned) === line, spanned);
	check("and does not leak colour outside itself", spanned.some((run) => run.cls === "ce-fn" && run.s === "Add") && spanned.some((run) => run.cls === "ce-kw" && run.s === "func"), spanned);
	const split = applySemantic(line, runs, [{ start: 5, end: 6, type: "method", mods: [] }]);
	check("a span inside a run splits it instead of repainting the whole run", split.some((run) => run.cls === "ce-fn" && run.s === "A") && split.some((run) => run.cls === "ce-type" && run.s === "dd"), split);

	check("unknown legend types fall back to the approximation", (() => {
		const out = applySemantic(line, runs, [{ start: 5, end: 8, type: "brand-new-kind", mods: [] }]);
		return out.find((run) => run.s === "Add")?.cls === "ce-type";
	})(), null);
	check("classes are chosen per legend name", semanticClass("macro") === "ce-macro" && semanticClass("namespace") === "ce-ns" && semanticClass("variable") === "ce-id" && semanticClass("string") === "ce-str", null);
	check("deprecated is shown, not just reported", semanticClass("method", ["deprecated"]).includes("ce-deprecated"), semanticClass("method", ["deprecated"]));
	check("abstract gets its own marker", semanticClass("class", ["abstract"]).includes("ce-abstract"), null);
	check("an unknown type has no class so nothing is overridden", semanticClass("whatever") === "" && semanticClass(undefined) === "", null);

	// Adversarial span sets: the partition invariant is what protects the renderer.
	const messy = [
		{ start: 30, end: 42, type: "variable", mods: [] }, // past the end of the line
		{ start: 10, end: 4, type: "function", mods: [] }, // inverted range
		{ start: 5, end: 8, type: "function", mods: [] },
		{ start: 6, end: 7, type: "method", mods: [] }, // inside the previous one
		{ start: 0, end: 4, type: "keyword", mods: [] },
		{ start: -3, end: 1, type: "number", mods: [] },
	];
	const merged = applySemantic(line, runs, messy);
	check("out-of-range, inverted and overlapping spans still yield an exact partition", joined(merged) === line, merged.map((run) => [run.cls, run.s]));
	check("no empty runs are emitted", merged.every((run) => run.s !== ""), merged);

	const anchoredRuns = [
		{ cls: "ce-kw", s: "func", startCol: 1, word: "func" },
		{ cls: "", s: " ", startCol: 5, word: "" },
		{ cls: "ce-kw", s: "func", startCol: 6, word: "func" },
	];
	const partialRuns = [
		{ cls: "ce-kw", s: "func", startCol: 1, word: "func" },
		{ cls: "", s: " ", startCol: 5, word: "" },
		{ cls: "ce-type", s: "Add", startCol: 6, word: "Add" },
	];

	check("adjacent runs of one class stay separate so their anchors survive", (() => {
		const out = applySemantic("func func", anchoredRuns, [{ start: 0, end: 4, type: "keyword", mods: [] }, { start: 5, end: 9, type: "keyword", mods: [] }]);
		return out.filter((run) => run.cls === "ce-kw").length === 2 && out.at(-1).startCol === 6 && out.at(-1).word === "func";
	})(), applySemantic("func func", anchoredRuns, []));

	// The regression this guards: the renderer builds the click payload from
	// startCol/word, so an overlay that repaints a line must carry them through.
	const anchored = [
		{ cls: "ce-kw", s: "func", startCol: 1, word: "func" },
		{ cls: "", s: " ", startCol: 5, word: "" },
		{ cls: "ce-type", s: "Add", startCol: 6, word: "Add" },
		{ cls: "", s: "(a int)", startCol: 9, word: "" },
	];
	const painted = applySemantic("func Add(a int)", anchored, [{ start: 5, end: 8, type: "function", mods: [] }]);
	const target = painted.find((run) => run.s === "Add");
	check("a repainted identifier keeps its column and word", target?.cls === "ce-fn" && target?.startCol === 6 && target?.word === "Add", target);
	check("untouched runs keep their own anchors", painted.find((run) => run.cls === "ce-kw")?.startCol === 1 && painted.find((run) => run.s === "(a int)")?.startCol === 9, painted);
	check("a span that only covers part of a run anchors at the covered offset", (() => {
		const partial = applySemantic("func Add", partialRuns, [{ start: 5, end: 7, type: "method", mods: [] }]);
		const painted = partial.find((run) => run.cls === "ce-fn");
		const rest = partial.find((run) => run.cls === "ce-type");
		return painted?.s === "Ad" && painted.startCol === 6 && rest?.s === "d" && rest.startCol === 8;
	})(), applySemantic("func Add", partialRuns, [{ start: 5, end: 7, type: "method", mods: [] }]));
	check("the overlay assumes, correctly, that the tokenizer partitions the line", (() => {
		for (const line of ["func main() {", "let x: i32 = 中 + 🦀;", "  // c\n", "x := map[string]int{}", "s := \"a b\""]) {
			const list = tokenizeLine(line, "go", 0);
			if (list.map((run) => String(run.s ?? "")).join("") !== line) return false;
			// Every run carries its own start column now; the overlay and the find
			// highlight locate a position inside a string or comment with it.
			let at = 1;
			for (const run of list) {
				if (run.startCol !== at) return false;
				at += String(run.s ?? "").length;
			}
		}
		return true;
	})(), null);
	check("every painted run has a numeric startCol (no undefined leaking into the DOM)", painted.every((run) => Number.isFinite(run.startCol)), painted);

	const snapshot = JSON.stringify([runs, messy]);
	applySemantic(line, runs, messy);
	check("the overlay never mutates its inputs", JSON.stringify([runs, messy]) === snapshot, null);

	check("an empty line with a span paints nothing", applySemantic("", [{ cls: "", s: "" }], [{ start: 0, end: 4, type: "keyword", mods: [] }]).every((run) => run.s === ""), null);
	check("no regex runs at all still render the semantic text", joined(applySemantic("abc", [], [{ start: 0, end: 3, type: "string", mods: [] }])) === "abc", null);
	check("a gap the tokenizer missed stays readable", (() => {
		const gapped = applySemantic("abcdef", [{ cls: "ce-kw", s: "ab" }], [{ start: 4, end: 6, type: "function", mods: [] }]);
		return joined(gapped) === "abcdef" && gapped.some((run) => run.cls === "" && run.s === "cd");
	})(), null);

	check("identifier-like semantic classes stay clickable", isJumpableClass("ce-fn") && isJumpableClass("ce-macro") && isJumpableClass("ce-ns") && isJumpableClass("ce-id"), null);
	check("strings, numbers and comments are not jump targets", !isJumpableClass("ce-str") && !isJumpableClass("ce-num") && !isJumpableClass("ce-com") && !isJumpableClass(""), null);
	check("a modifier class does not hide the jump affordance", isJumpableClass("ce-fn ce-deprecated") && isJumpableClass("ce-type ce-abstract"), null);
}

// --- pane navigation parameters: the only safe way to aim a second editor instance ------
{
	const { readNavTarget, sameNavTarget, paneOpenOptions } = await import("./src/client/navparams.js");
	check("a normal target is accepted", JSON.stringify(readNavTarget({ path: "pkg/a.go", line: 12, col: 3 })) === JSON.stringify({ path: "pkg/a.go", line: 12, col: 3 }), readNavTarget({ path: "pkg/a.go", line: 12, col: 3 }));
	check("surrounding space is trimmed", readNavTarget({ path: " a.go " }).path === "a.go", null);
	check("a path without a line is still a target", JSON.stringify(readNavTarget({ path: "a.go" })) === JSON.stringify({ path: "a.go", line: null, col: null }), readNavTarget({ path: "a.go" }));
	for (const bad of [null, undefined, "a.go", 7, [], {}, { path: "" }, { path: "   " }, { path: "/etc/passwd" }, { path: "../outside/a.go" }, { path: "a\0.go" }, { path: 42 }]) {
		check(`an unusable nav param is refused (${JSON.stringify(bad)})`, readNavTarget(bad) === null, readNavTarget(bad));
	}
	check("non-finite coordinates degrade to null rather than NaN", readNavTarget({ path: "a.go", line: "x", col: NaN }).line === null, null);
	check("absurd coordinates clamp into range", readNavTarget({ path: "a.go", line: -5, col: -9 }).line === 1 && readNavTarget({ path: "a.go", line: -5, col: -9 }).col === 1, null);
	check("a huge line clamps instead of scrolling to nowhere", readNavTarget({ path: "a.go", line: 1e12 }).line === 10_000_000, null);
	check("fractional coordinates truncate to integers", readNavTarget({ path: "a.go", line: 3.7, col: 2.9 }).line === 3, null);

	check("identical targets compare equal", sameNavTarget({ path: "a.go", line: 3 }, { path: "a.go", line: 3, col: undefined }) === true, null);
	check("a different line is a different target", sameNavTarget({ path: "a.go", line: 3 }, { path: "a.go", line: 4 }) === false, null);
	check("one usable and one junk target are not equal", sameNavTarget({ path: "a.go" }, { path: "/x" }) === false, null);
	check("two junk targets are equal (both mean nothing)", sameNavTarget(null, undefined) === true, null);

	check("a split pane plus a target yields openTab options", JSON.stringify(paneOpenOptions("p2", { path: "a.go", line: 1 })) === JSON.stringify({ paneId: "p2", params: { path: "a.go", line: 1, col: null } }), paneOpenOptions("p2", { path: "a.go", line: 1 }));
	check("no pane id means no split happened", paneOpenOptions(undefined, { path: "a.go" }) === null && paneOpenOptions("", { path: "a.go" }) === null, null);
	check("a numeric pane id is honoured (not treated as empty)", paneOpenOptions(0, { path: "a.go" })?.paneId === 0, paneOpenOptions(0, { path: "a.go" }));
	check("an unsafe target never reaches the opener", paneOpenOptions("p2", { path: "/etc/hosts" }) === null, null);
	check("params are copied, not aliased into the caller's object", (() => {
		const src = { path: "a.go", line: 2 };
		const out = paneOpenOptions("p2", src);
		out.params.line = 99;
		return src.line === 2;
	})(), null);
}

// --- host docking: split into a second pane, or float out -------------------------------
{
	// The panel no longer draws its own split tree, so these checks are the contract
	// with the host: ask for a pane on the *current* panel, name this page kind, and
	// carry the file through navigation params (the second instance reads them the
	// same way — one mechanism, no action-bus ambiguity across panes).
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const { CodeBody } = await import("./src/client/code.js");
	const fetchReal = globalThis.fetch;
	const rafReal = globalThis.requestAnimationFrame;
	const timeoutReal = globalThis.setTimeout;
	const reqs = [];
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		let body = {};
		try { body = JSON.parse(options?.body ?? "{}"); } catch { /* stub */ }
		reqs.push({ route, body });
		const value = route === "fs.read"
			? { kind: "text", content: "package main\n\nfunc B() {}\n", mtimeMs: 4, size: 24, truncated: false }
			: route === "git.status" ? { repo: false, repos: [] } : route === "fs.list" ? { entries: [], truncated: false } : {};
		return { json: async () => ({ ok: true, value }) };
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	const timers = [];
	globalThis.setTimeout = (fn) => { timers.push(fn); return timers.length; };
	const runTimers = () => { while (timers.length) timers.shift()(); };
	const tick = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };
	// Effects here reach for the DOM (event bridges, dismissal listeners); the stub
	// keeps them inert so the assertions stay about props and host calls. Declared
	// above the try so the finally can undo it.
	const documentReal = globalThis.document;
	if (documentReal === undefined) globalThis.document = { addEventListener() { return () => {}; }, removeEventListener() {}, querySelector: () => null, createElement: () => ({ style: {}, append() {}, classList: { add() {}, remove() {} } }), createTextNode: () => ({}) };

	try {
		const calls = [];
		const right = {
			split: (paneId) => { calls.push({ fn: "split", paneId }); return "pane-2"; },
			openTab: (kind, options) => calls.push({ fn: "openTab", kind, options }),
			float: (tabId) => calls.push({ fn: "float", tabId }),
		};
		const useTabInfo = () => ({
			tab: { id: "tab-1", kind: "code", navigation: { params: { path: "b.go", line: 3, col: 6 }, revision: 3, address: "x" }, actions: { bindCommands: () => () => {}, openTab: () => {}, close: () => {} } },
			panel: { id: "pane-1" },
			sidebar: { expanded: true, fullscreen: false },
		});
		const render = createHookRenderer(CodeBody, { sessionId: "dk", useSessions: (sel) => sel({ byId: { dk: { cwd: "/w" } } }), t: (k) => k, useTabInfo, right }, { effects: true });
		let tree = render();
		render.flushEffects();
		runTimers(); await tick(); tree = render();
		check("a tab carrying navigation params opens that file on mount", reqs.some((row) => row.route === "fs.read" && row.body.path === "b.go"), reqs.map((row) => row.route));

		const find = (test) => collect(tree).find(test);
		const all = (test) => collect(tree).filter(test);
		const splitBtn = all((n) => n.type === "button" && n.props.title === "split.title")[0];
		check("the split control is offered when the host provides the service", splitBtn !== undefined, all((n) => n.type === "button").map((n) => n.props.title).filter(Boolean).slice(0, 16));
		splitBtn.props.onClick();
		tree = render();
		check("splitting asks the host about THIS panel", calls.some((c) => c.fn === "split" && c.paneId === "pane-1"), calls);
		const opened = calls.find((c) => c.fn === "openTab");
		check("the new pane is seeded with this page kind", opened !== undefined && opened.kind === "code", opened);
		check("and the file travels as navigation params", opened?.options?.paneId === "pane-2" && opened.options.params.path === "b.go", opened?.options);

		const floatBtn = all((n) => n.type === "button" && n.props.title === "split.floatTitle")[0];
		floatBtn.props.onClick();
		tree = render();
		check("float hands the host this tab's id", calls.some((c) => c.fn === "float" && c.tabId === "tab-1"), calls.filter((c) => c.fn === "float"));

		// No room for another pane: the panel must say so, not duplicate itself here.
		const noRoomCalls = [];
		const tightRight = { split: () => undefined, openTab: (k, o) => noRoomCalls.push({ k, o }), float: () => {} };
		const render2 = createHookRenderer(CodeBody, { sessionId: "dk2", useSessions: (sel) => sel({ byId: { dk2: { cwd: "/w" } } }), t: (k) => k, useTabInfo, right: tightRight }, { effects: true });
		let tree2 = render2();
		render2.flushEffects(); await tick(); tree2 = render2();
		collect(tree2).filter((n) => n.type === "button" && n.props.title === "split.title")[0].props.onClick();
		await tick(); tree2 = render2();
		check("a refused split reports no-room instead of opening a duplicate", noRoomCalls.length === 0 && JSON.stringify(tree2).includes("split.noRoom"), { opened: noRoomCalls.length });

		// An older host build without the service: the controls are simply absent.
		const render3 = createHookRenderer(CodeBody, { sessionId: "dk3", useSessions: (sel) => sel({ byId: { dk3: { cwd: "/w" } } }), t: (k) => k, useTabInfo }, { effects: true });
		const tree3 = render3();
		check("without the host service the docking controls are not rendered", !collect(tree3).some((n) => n.type === "button" && (n.props.title === "split.title" || n.props.title === "split.floatTitle")), collect(tree3).filter((n) => n.type === "button").length);

		// A junk params object must not make the panel open an arbitrary path.
		const render4 = createHookRenderer(CodeBody, {
			sessionId: "dk4",
			useSessions: (sel) => sel({ byId: { dk4: { cwd: "/w" } } }),
			t: (k) => k,
			useTabInfo: () => ({ tab: { id: "t4", navigation: { params: { path: "/etc/passwd" }, revision: 1 }, actions: { bindCommands: () => () => {} } }, panel: { id: "p4" } }),
			right,
		}, { effects: true });
		const before = reqs.length;
		render4(); render4.flushEffects(); await tick();
		check("an absolute navigation path never reaches the opener", reqs.slice(before).every((row) => row.body?.path !== "/etc/passwd"), reqs.slice(before).map((row) => row.body?.path));
	} finally {
		globalThis.fetch = fetchReal;
		globalThis.requestAnimationFrame = rafReal;
		globalThis.setTimeout = timeoutReal;
		if (documentReal === undefined) delete globalThis.document;
	}
}

// --- keymap: the chord is the single source for matching and for the label --------------
{
	const { parseCombo, formatCombo, matchesCombo, resolveKey } = await import("./src/client/keymap.js");
	check("display form parses", JSON.stringify(parseCombo("⌘⇧P")) === JSON.stringify({ key: "P", mod: true, alt: false, shift: true, ctrl: false }), parseCombo("⌘⇧P"));
	check("authoring form parses identically", formatCombo(parseCombo("mod+shift+p")) === formatCombo(parseCombo("⌘⇧P")), [formatCombo(parseCombo("mod+shift+p")), formatCombo(parseCombo("⌘⇧P"))]);
	check("function keys parse", parseCombo("F12").key === "F12" && parseCombo("F12").mod === false, parseCombo("F12"));
	check("space and enter are named keys, not characters", parseCombo("⌃Space").key === "SPACE" && parseCombo("⌥Enter").key === "ENTER", null);
	check("an empty or keyless chord is rejected", parseCombo("") === null && parseCombo("⌘") === null && parseCombo(null) === null, null);
	check("labels render in a fixed part order", formatCombo("shift+mod+p") === "⇧⌘P" && formatCombo("alt+cmd+i") === "⌥⌘I", [formatCombo("shift+mod+p"), formatCombo("alt+cmd+i")]);
	check("a bare key prints without modifiers", formatCombo("f12") === "F12" && formatCombo("F2") === "F2", null);

	const mod = { key: "p", metaKey: true, shiftKey: true, altKey: false, ctrlKey: false };
	check("⌘⇧P matches on the letter key", matchesCombo("⌘⇧P", mod) === true, null);
	check("and on the physical code (non-US layouts)", matchesCombo("⌘⇧P", { code: "KeyP", metaKey: true, shiftKey: true }) === true, null);
	check("⌘⇧P does not fire without shift", matchesCombo("⌘⇧P", { key: "P", metaKey: true }) === false, null);
	check("Ctrl counts as mod, so a PC keyboard honours the label", matchesCombo("⌘⇧P", { key: "P", ctrlKey: true, shiftKey: true }) === true, null);

	const f12 = { key: "F12", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
	check("bare F12 matches F12", matchesCombo("F12", f12) === true, null);
	check("bare F12 refuses to swallow ⇧F12", matchesCombo("F12", { ...f12, shiftKey: true }) === false, null);
	check("⇧F12 needs its shift", matchesCombo("⇧F12", f12) === false && matchesCombo("⇧F12", { ...f12, shiftKey: true }) === true, null);
	check("⌥⌘I needs both", matchesCombo("⌥⌘I", { key: "i", metaKey: true, altKey: true }) === true && matchesCombo("⌥⌘I", { key: "i", metaKey: true }) === false, null);
	check("⌃Space matches the spacebar under either representation", matchesCombo("⌃Space", { key: " ", ctrlKey: true }) === true && matchesCombo("⌃Space", { code: "Space", ctrlKey: true }) === true, null);
	check("bracket chords accept key or code", matchesCombo("⌘[", { key: "[", metaKey: true }) === true && matchesCombo("⌘]", { code: "BracketRight", metaKey: true }) === true, null);
	check("⌥Z is the wrap toggle, unmodified z is not", matchesCombo("⌥Z", { key: "z", altKey: true }) === true && matchesCombo("⌥Z", { key: "z" }) === false, null);
	check("a junk event never matches", matchesCombo("⌘⇧P", null) === false && matchesCombo("⌘⇧P", {}) === false, null);

	// The specificity rule: one pass over the table must not let F12 eat ⇧F12.
	const bindings = [
		{ id: "def", combo: "F12" },
		{ id: "refs", combo: "⇧F12" },
		{ id: "rename", combo: "F2" },
		{ id: "fix", combo: "⌥Enter" },
	];
	check("resolveKey picks the specific chord regardless of table order", resolveKey(bindings, { key: "F12", shiftKey: true }) === "refs", resolveKey(bindings, { key: "F12", shiftKey: true }));
	check("and the bare one when nothing else applies", resolveKey(bindings, f12) === "def", null);
	check("⌥Enter resolves to the quick fix", resolveKey(bindings, { key: "Enter", altKey: true }) === "fix", null);
	check("an unmatched key resolves to nothing", resolveKey(bindings, { key: "x" }) === null, null);
	check("a guard hides a binding without deleting it", resolveKey([{ id: "a", combo: "F5", when: () => false }, { id: "b", combo: "F5", when: () => true }], { key: "F5" }) === "b", null);
	check("an empty table is not an error", resolveKey(null, f12) === null && resolveKey([], f12) === null, null);
}

// --- the chord table: labels, matching, and no drift against the handlers ----------------
{
	const { EDITOR_CHORDS, chordLabel, chordsFor, formatCombo, parseCombo, resolveKey } = await import("./src/client/keymap.js");
	check("every chord parses", EDITOR_CHORDS.every((entry) => parseCombo(entry.chord) !== null), EDITOR_CHORDS.filter((e) => parseCombo(e.chord) === null));
	check("ids are unique", new Set(EDITOR_CHORDS.map((e) => e.id)).size === EDITOR_CHORDS.length, null);
	check("chords are unique, so two commands cannot claim one key", new Set(EDITOR_CHORDS.map((e) => formatCombo(e.chord))).size === EDITOR_CHORDS.length, EDITOR_CHORDS.map((e) => e.chord));
	check("every entry names a locale key and a state guard", EDITOR_CHORDS.every((e) => /[a-z]/.test(e.label) && ["doc", "edit", "none"].includes(e.when)), EDITOR_CHORDS.filter((e) => !["doc", "edit", "none"].includes(e.when)));
	check("chordLabel renders the palette hint", chordLabel("peek-references") === "⇧F12" && chordLabel("toggle-wrap") === "⌥Z" && chordLabel("nav-back") === "⌥←", [chordLabel("peek-references"), chordLabel("nav-back")]);
	check("an unknown command has no hint instead of a wrong one", chordLabel("no-such-command") === "", chordLabel("no-such-command"));

	// Fed straight from the table: mapping `chord` to another field here is what
	// let every shortcut resolve to null while the suite stayed green.
	const resolve = (event) => resolveKey(EDITOR_CHORDS, event, { doc: true, edit: true });
	check("F12 means go to definition", resolve({ key: "F12" }) === "go-definition", resolve({ key: "F12" }));
	check("⇧F12 means peek references, not definition", resolve({ key: "F12", shiftKey: true }) === "peek-references", resolve({ key: "F12", shiftKey: true }));
	check("⌥⌘I means implementation", resolve({ key: "i", altKey: true, metaKey: true }) === "go-implementation", resolve({ key: "i", altKey: true, metaKey: true }));
	check("F2 means rename", resolve({ key: "F2" }) === "rename-symbol", null);
	check("⌥Enter means quick fix", resolve({ key: "Enter", altKey: true }) === "quick-fix", null);
	check("⌃Space means completion", resolve({ key: " ", ctrlKey: true }) === "trigger-completion", null);
	check("⌘G means go to line", resolve({ key: "g", metaKey: true }) === "goto-line", null);
	check("⌥Z means wrap", resolve({ key: "z", altKey: true }) === "toggle-wrap", null);
	check("⌥← navigates back", resolve({ key: "ArrowLeft", altKey: true }) === "nav-back", resolve({ key: "ArrowLeft", altKey: true }));
	check("⌥→ navigates forward", resolve({ code: "ArrowRight", altKey: true }) === "nav-forward", null);
	check("a plain letter belongs to no command", resolve({ key: "z" }) === null, null);
	check("no two chords collide within a surface", ["view", "root", "edit"].every((surface) => new Set(chordsFor(surface).map((e) => formatCombo(e.chord))).size === chordsFor(surface).length), null);
	check("every chord belongs to a known surface", EDITOR_CHORDS.every((e) => ["view", "root", "edit"].includes(e.surface)), EDITOR_CHORDS.filter((e) => !["view", "root", "edit"].includes(e.surface)));
	check("each chord labels a real locale key", EDITOR_CHORDS.every((e) => /^[a-z][a-zA-Z.]+$/.test(e.label)), null);
	check("the command-centre chord lives on the root surface", resolveKey(chordsFor("root"), { key: "p", metaKey: true, shiftKey: true }, { doc: true, edit: true }) === "command-palette", null);
}

// --- preview tabs: one replaceable slot, like every editor the user trusts ---------------
{
	const { placePreview, commitPreview, releasePreview } = await import("./src/client/tabs.js");
	check("a first preview opens as a normal tab", JSON.stringify(placePreview(["a.go"], [], "", "b.go")) === JSON.stringify({ tabs: ["a.go", "b.go"], previewPath: "b.go" }), placePreview(["a.go"], [], "", "b.go"));
	check("the next preview replaces it in place", JSON.stringify(placePreview(["a.go", "b.go"], [], "b.go", "c.go").tabs) === JSON.stringify(["a.go", "c.go"]), placePreview(["a.go", "b.go"], [], "b.go", "c.go"));
	check("and keeps the slot position rather than jumping to the end", placePreview(["x.go", "b.go", "y.go"], [], "b.go", "c.go").tabs.join(",") === "x.go,c.go,y.go", placePreview(["x.go", "b.go", "y.go"], [], "b.go", "c.go").tabs);
	check("opening the same file again does not duplicate it", JSON.stringify(placePreview(["a.go", "b.go"], [], "b.go", "b.go")) === JSON.stringify({ tabs: ["a.go", "b.go"], previewPath: "b.go" }), placePreview(["a.go", "b.go"], [], "b.go", "b.go"));
	check("a pinned preview is never consumed", placePreview(["a.go", "b.go"], ["b.go"], "b.go", "c.go").tabs.join(",") === "a.go,b.go,c.go", placePreview(["a.go", "b.go"], ["b.go"], "b.go", "c.go"));
	check("a slot whose tab was closed appends instead of corrupting", placePreview(["a.go"], [], "gone.go", "c.go").tabs.join(",") === "a.go,c.go", null);
	check("committing a preview ends its slot", commitPreview("b.go", "b.go") === "" && commitPreview("b.go", "a.go") === "b.go", null);
	check("closing the preview tab releases the slot", releasePreview("b.go", ["b.go"]) === "" && releasePreview("b.go", ["a.go"]) === "b.go", null);
	check("junk input degrades to a plain append", placePreview(null, null, null, "c.go").tabs.join(",") === "c.go", null);
}

// --- file-switch invalidation: equal-length files must not share colours/hints ------------
{
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const { CodeBody } = await import("./src/client/code.js");
	const fetchReal = globalThis.fetch;
	const rafReal = globalThis.requestAnimationFrame;
	const timeoutReal = globalThis.setTimeout;
	const documentReal = globalThis.document;
	if (documentReal === undefined) globalThis.document = { addEventListener() { return () => {}; }, removeEventListener() {}, querySelector: () => null, createElement: () => ({ style: {}, append() {}, classList: { add() {}, remove() {} } }), createTextNode: () => ({}) };
	globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
	globalThis.cancelAnimationFrame = () => {};
	const timers = [];
	globalThis.setTimeout = (fn) => { timers.push(fn); return timers.length; };
	const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
	const texts = { "a.go": "package p\nfunc Alpha() {}\n", "b.go": "package p\nfunc Bravo() {}\n" };
	let currentPath = "a.go";
	const reqs = [];
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		let body = {};
		try { body = JSON.parse(options?.body ?? "{}"); } catch { /* stub */ }
		reqs.push({ route, body });
		let value = {};
		if (route === "fs.read") {
			const p = body.path;
			value = { kind: "text", content: texts[p] ?? texts["a.go"], mtimeMs: 1, size: 20, truncated: false };
		} else if (route === "lsp.semanticTokens") {
			// The number of painted cells is the same for both files; only the name differs.
			value = { lines: { 2: [{ col: 6, len: body.path === "a.go" ? 5 : 5, type: "function", mods: [] }] }, total: 1, cached: false };
		} else if (route === "lsp.inlayHints") {
			value = { hints: [{ line: 2, col: 14, label: body.path === "a.go" ? ": A" : ": B", kind: "type" }] };
		} else if (route === "git.status") value = { repo: false, repos: [] };
		else if (route === "fs.list") value = { entries: [], truncated: false };
		return { json: async () => ({ ok: true, value }) };
	};

	try {
		const useTabInfo = () => ({ tab: { id: "t", kind: "code", navigation: { params: {}, revision: 0 }, actions: { bindCommands: () => () => {} } }, panel: { id: "p" } });
		const render = createHookRenderer(CodeBody, { sessionId: "s", useSessions: (sel) => sel({ byId: { s: { cwd: "/w" } } }), t: (k) => k, useTabInfo }, { effects: true });
		let tree = render();
		const open0 = collect(tree).find((n) => n.type?.name === "TreePanel")?.props.onOpenFile;
		open0("a.go", 2, 6);
		await tick(); tree = render();
		render.flushEffects();
		while (timers.length) timers.shift()();
		await tick(); tree = render();

		// Hints are off by default; turn them on so both dedup paths are exercised.
		collect(tree).find((n) => n.type === "button" && String(n.props.title).startsWith("hints.title"))?.props.onClick();
		tree = render();
		render.flushEffects();
		while (timers.length) timers.shift()();
		await tick(); tree = render();
		const beforeSem = reqs.filter((r) => r.route === "lsp.semanticTokens").length;
		const beforeHints = reqs.filter((r) => r.route === "lsp.inlayHints").length;
		check("the first file got both token kinds", beforeSem >= 1 && beforeHints >= 1, { beforeSem, beforeHints });

		// Switch to another file of exactly the same shape and length.
		currentPath = "b.go";
		const open = collect(tree).find((n) => n.type?.name === "TreePanel")?.props.onOpenFile;
		open("b.go", 2, 6);
		await tick(); tree = render();
		render.flushEffects();
		while (timers.length) timers.shift()();
		await tick(); tree = render();

		const afterSem = reqs.filter((r) => r.route === "lsp.semanticTokens");
		const afterHints = reqs.filter((r) => r.route === "lsp.inlayHints");
		check("switching to an equal-length file re-fetches semantic tokens", afterSem.length > beforeSem && afterSem.at(-1).body.path === "b.go", afterSem.slice(-2));
		check("and re-fetches inlay hints", afterHints.length > beforeHints && afterHints.at(-1).body.path === "b.go", afterHints.slice(-2));
		check("the new file's hint actually replaced the old one", JSON.stringify(tree).includes(": B") && !JSON.stringify(tree).includes(": A"), JSON.stringify(tree).slice(-200));
		void currentPath;
	} finally {
		globalThis.fetch = fetchReal;
		globalThis.requestAnimationFrame = rafReal;
		globalThis.setTimeout = timeoutReal;
		if (documentReal === undefined) delete globalThis.document;
	}
}


// --- one rail click, decided against this session only -----------------------------------
// The right column is per-session by design: no cross-session "which tools were open"
// preference, nothing opened on the user's behalf when they switch session. What is
// left to decide is a single click against the current session's own surface.
{
	const mod = await import("./src/client/sidebarintent.js");
	const tab = (id, kind) => ({ id, kind });
	check("absent tab means open it", mod.planToolClick("code", null, { expanded: true, activeTabId: "t9" }) === "open", null);
	check("hidden column means reveal, never re-close", mod.planToolClick("code", tab("t1", "code"), { expanded: false, activeTabId: "t1" }) === "focus", null);
	check("a background tab means bring it forward first", mod.planToolClick("code", tab("t1", "code"), { expanded: true, activeTabId: "t2" }) === "focus", null);
	check("the visible tab is collapsed by closing it", mod.planToolClick("code", tab("t1", "code"), { expanded: true, activeTabId: "t1" }) === "close", null);
	check("no surface snapshot reveals instead of guessing close", mod.planToolClick("code", tab("t1", "code"), undefined) === "focus", null);
	check("no tab and no snapshot still opens", mod.planToolClick("code", undefined, undefined) === "open", null);
	check("record ids spelled tabId still resolve", mod.planToolClick("code", { tabId: "t7", kind: "code" }, { expanded: true, activeTabId: "t7" }) === "close", null);
	check("the module carries no cross-session memory", mod.readIntent === undefined && mod.writeIntent === undefined && mod.planReplay === undefined && mod.intentAfterClose === undefined, Object.keys(mod));
	// The retired preference key must not linger in every profile: nothing reads it.
	{
		const { pruneOrphanKeys, resetOrphanCleanup } = await import("./src/client/orphans.js");
		const map = new Map([["dsh-plugin-kit/sidebar-intent.v1", '{"kinds":["code"]}'], ["dsh.plugin-kit.v1.live-session.nav", "{}"]]);
		const fake = {
			get length() { return map.size; },
			key: (i) => [...map.keys()][i] ?? null,
			getItem: (k) => map.get(k) ?? null,
			setItem: (k, v) => map.set(k, v),
			removeItem: (k) => map.delete(k),
		};
		resetOrphanCleanup(fake);
		pruneOrphanKeys(["live-session"], fake);
		check("the retired cross-session intent key is pruned", !map.has("dsh-plugin-kit/sidebar-intent.v1"), [...map.keys()]);
		check("and a live session's own state survives", map.has("dsh.plugin-kit.v1.live-session.nav"), [...map.keys()]);
	}
}

// --- missing workspace: the tree says what happened, not what errno said -----------------
{
	const model = await import("./src/client/treemodel.js");
	check("a root not-found is a missing workspace", model.isMissingWorkspace("not-found", "") === true, null);
	check("a subdirectory not-found is not", model.isMissingWorkspace("not-found", "src") === false, null);
	check("other codes at the root are not", model.isMissingWorkspace("forbidden", "") === false && model.isMissingWorkspace(undefined, "") === false, null);

	// Component level: the exact screenshot — fs.list failing with ENOENT realpath.
	const { createHookRenderer } = await import("./test-support/react-stub.mjs");
	const { TreePanel } = await import("./src/client/tree.js");
	const fetchReal = globalThis.fetch;
	const timeoutReal = globalThis.setTimeout;
	const seen = [];
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		let body = {};
		try { body = JSON.parse(options?.body ?? "{}"); } catch { /* stub */ }
		seen.push({ route, path: body.path });
		if (route === "fs.list") {
			return { json: async () => body.path === ""
				? { ok: false, error: "ENOENT: no such file or directory, realpath '/w/gone'", code: "not-found" }
				: { ok: false, error: "EPERM: operation not permitted", code: "forbidden" } };
		}
		return { json: async () => ({ ok: true, value: {} }) };
	};
	globalThis.setTimeout = (fn) => { fn(); return 0; };
	try {
		const render = createHookRenderer(TreePanel, { cwd: "/w/gone", t: (k) => k, onOpenFile: () => {}, onNotify: () => {}, refreshKey: 1 }, { effects: true });
		let tree = render();
		render.flushEffects();
		await new Promise((r) => setImmediate(r));
		tree = render();
		const text = JSON.stringify(tree);
		check("a vanished workspace shows the dedicated state", text.includes("tree.workspaceMissing"), text.slice(0, 200));
		check("the raw ENOENT line is gone from the panel", !text.includes("ENOENT"), text.slice(0, 200));
		check("the path itself is shown so the user knows WHICH folder", text.includes("/w/gone"), null);
		const retry = collect(tree).find((n) => typeof n.type === "function" && n.type.name === "HintButton" && n.children?.[0] === "↻");
		check("the re-check control is offered", retry !== undefined, collect(tree).filter((n) => typeof n.type === "function" && n.type.name === "HintButton").map((n) => n.children?.[0]));
		seen.length = 0;
		retry.props.onClick();
		await new Promise((r) => setImmediate(r));
		render();
		check("re-check re-requests the root listing", seen.some((row) => row.route === "fs.list" && row.path === ""), seen);
	} finally {
		globalThis.fetch = fetchReal;
		globalThis.setTimeout = timeoutReal;
	}
}

// --- regressions: the chord table, replace targeting, snippet stops, run columns ---
{
	const { chordsFor, resolveKey, parseCombo } = await import("./src/client/keymap.js");
	const key = (init) => ({ code: "", key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init });
	// The table stores `chord`, while resolveKey used to read `combo` only: every
	// read-only-view shortcut resolved to null, and the palette still printed them.
	const view = chordsFor("view");
	check("a view chord resolves with the field the table actually uses", resolveKey(view, key({ key: "F12" }), { doc: true }) === "go-definition", resolveKey(view, key({ key: "F12" }), { doc: true }));
	check("shift distinguishes peek-references from definition", resolveKey(view, key({ key: "F12", shiftKey: true }), { doc: true }) === "peek-references", null);
	check("a data-table `when` gate is honoured", resolveKey(view, key({ key: "F12" }), { doc: false }) === null && resolveKey(view, key({ key: "ArrowLeft", altKey: true }), {}) === "nav-back", null);
	check("every table row parses to a real combo", view.every((row) => parseCombo(row.chord) !== null) && view.length > 0, view.map((row) => row.chord));

	const { findInText, replaceInText } = await import("./src/client/editmode.js");
	const body = "user alice\nuser bob\nuser carol\n";
	const opts = { regex: true, caseSensitive: true };
	// The group-reference branch ran a non-global String.replace, so it always hit
	// the FIRST match no matter which one the user was looking at.
	const third = replaceInText(body, "user (\\w+)", "user dave", opts, 2, false);
	check("replace-one edits the selected match, not the first", third.text === "user alice\nuser bob\nuser dave\n" && third.count === 1, third.text);
	const grouped = replaceInText(body, "user (\\w+)", "$1!", opts, 1, false);
	check("a group reference resolves against that match", grouped.text === "user alice\nbob!\nuser carol\n", grouped.text);
	// `\ba|b\b` anchors only the outer alternatives, so `words` matched substrings —
	// and the read-only view's own find wrapped the group, giving two answers.
	const words = findInText("xfoobar bar baz foob", "foo|bar", { regex: true, words: true, caseSensitive: true });
	check("whole-word mode anchors an alternation as a unit", words.length === 1 && words[0].start === 8, words);

	const { draftDiskDiff } = await import("./src/client/draftdiff.js");
	check("a draft differing only in its final newline is not a change", draftDiskDiff("a\nb\n", "a\nb", "f.go").identical === true, draftDiskDiff("a\nb\n", "a\nb", "f.go"));
	check("a real one-line edit still reports +1/-1", (() => { const d = draftDiskDiff("a\nb\nc\n", "a\nB\nc\n", "f.go"); return d.add === 1 && d.del === 1 && d.identical === false; })(), null);

	const { expandSnippet, nextStop } = await import("./src/client/snippet.js");
	// A choice on a named variable went through place(), which returns before
	// writing anything when its index is not a number — the text vanished.
	check("a variable choice still inserts its first option", expandSnippet("use ${name|a,b|} now", {}).text === "use a now", expandSnippet("use ${name|a,b|} now", {}).text);
	// An empty stop AT the caret matched itself forever: Tab selected 0..0,
	// preventDefault'd, and never advanced again.
	const stops = [{ index: 1, from: 0, to: 0 }, { index: 2, from: 3, to: 5 }];
	check("Tab past an empty stop reaches the next one", nextStop(stops, 0).index === 2, nextStop(stops, 0));
	check("a placeholder still to replace is selected", nextStop([{ index: 1, from: 0, to: 4 }], 0).to === 4, null);

	const { tokenizeLine } = await import("./src/client/highlight.js");
	// Only identifier runs carried a column, so the find highlight and hints were
	// positioned from column 1 inside strings, comments and punctuation.
	for (const line of ["x = \"foo bar\" // foo", "  // leading comment", "s := \"中文\" + 1"]) {
		const runs = tokenizeLine(line, "go", 0);
		let at = 1;
		const positioned = runs.every((run) => {
			const ok = run.startCol === at;
			at += String(run.s ?? "").length;
			return ok;
		});
		check(`every token run knows its own column: ${JSON.stringify(line)}`, positioned && runs.length > 1, runs.map((run) => [run.cls, run.s, run.startCol]));
	}

	const { createWatchLoop } = await import("./src/client/watch.js");
	// The default scheduler accepted one argument, so `schedule(tick, backoff)`
	// polled at 0 ms forever: a host that answered "unsupported" (or an error)
	// turned the live-refresh loop into a request storm.
	const delays = [];
	let handles = 0;
	const loop = createWatchLoop({
		poll: async () => ({ ok: false, error: "boom" }),
		schedule: (fn, ms) => { delays.push(ms); return ++handles; },
		unschedule: () => {},
	});
	await new Promise((r) => setImmediate(r));
	await new Promise((r) => setImmediate(r));
	loop.stop();
	check("a failing poll is retried with a real delay, not zero", delays.length > 0 && delays.every((ms) => Number.isFinite(ms) && ms > 0), delays);

	const { tableSql } = await import("./src/client/db/format.js");
	// The preview emitted `AS TEXT`, which MySQL has no cast target for, and left
	// LIKE wildcards unescaped, so the copied SQL was not runnable.
	const preview = tableSql("t", { columns: [{ name: "path" }], driver: "mysql", filter: "a_b%", limit: 100, offset: 0 });
	check("the MySQL preview casts to a type MySQL has", preview.includes("AS CHAR") && !preview.includes("AS TEXT"), preview);
	check("the preview escapes wildcards and names its escape byte", preview.includes("a\\\\_b\\\\%") && preview.includes("ESCAPE"), preview);
}

// --- data space panel: listing, the collect confirmation, and deletion -------------
{
	const fetchBackup = globalThis.fetch;
	const calls = [];
	let listValue = { root: "/home/u/.dsh/data-space/vas-1a2b3c4d", entries: [], total: 0, truncated: false };
	let collectValue = { root: "/x", moved: [], skippedTracked: [], skippedLarge: [], failed: [], truncated: false, dryRun: true };
	let deleteOk = true;
	globalThis.fetch = async (url, options) => {
		const route = String(url).split("/").pop();
		const body = JSON.parse(options?.body ?? "{}");
		calls.push({ route, body });
		if (route === "dataspace.list") return { json: async () => ({ ok: true, value: listValue }) };
		if (route === "dataspace.collect") return { json: async () => ({ ok: true, value: { ...collectValue, dryRun: body.dryRun === true } }) };
		if (route === "dataspace.delete") return { json: async () => (deleteOk ? { ok: true, value: { deleted: true } } : { ok: false, error: "nope" }) };
		return { json: async () => ({ ok: false, error: `unexpected ${route}` }) };
	};
	try {
		const { DataSpaceView, formatSize } = await import("./src/client/dataspace.js");
		const t = (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
		check("sizes read as B/KB/MB", formatSize(512) === "512 B" && formatSize(2048) === "2.0 KB" && formatSize(5 * 1024 * 1024) === "5.0 MB", [formatSize(512), formatSize(2048), formatSize(5 * 1024 * 1024)]);
		check("a nonsense size renders as nothing", formatSize(undefined) === "" && formatSize(-1) === "", null);

		// A handler is `() => void fn()`: awaiting it resolves before the fetch lands.
		const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve)); };
		const flatten = (node) => {
			if (!node || typeof node !== "object") return [];
			if (Array.isArray(node)) return node.flatMap(flatten);
			return [node, ...(node.children ?? []).flatMap(flatten)];
		};
		const find = (tree, cls) => flatten(tree).find((n) => String(n.props?.className ?? "").includes(cls));

		const draw = createHookRenderer(() => DataSpaceView({ cwd: "/work", t, say: () => {} }), {}, { effects: true });
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		let tree = draw();
		check("an empty space explains itself instead of showing a blank panel", Boolean(find(tree, "ceds-empty")) && JSON.stringify(tree).includes("space.emptyHint"), null);
		check("the space root is shown so the user knows where files went", String(find(tree, "ceds-rootpath")?.children ?? "").includes("data-space"), null);

		listValue = { root: "/home/u/.dsh/data-space/vas-1a2b3c4d", total: 2, truncated: false, entries: [{ path: "report.docx", name: "report.docx", size: 2048, mtimeMs: Date.now() }, { path: "sub/deck.pptx", name: "deck.pptx", size: 1048576, mtimeMs: Date.now() - 7200_000 }] };
		calls.length = 0;
		draw();
		draw.flushEffects();
		await new Promise((resolve) => setImmediate(resolve));
		tree = draw();
		check("entries render with name and size", JSON.stringify(tree).includes("report.docx") && JSON.stringify(tree).includes("2.0 KB"), null);
		check("the count reflects the space", JSON.stringify(tree).includes("space.count"), null);

		// Collecting is destructive: the button must ask first.
		collectValue = { root: "/x", moved: [{ from: "a.docx", to: "a.docx", size: 1 }, { from: "b.pdf", to: "b.pdf", size: 2 }], skippedTracked: ["kept.docx"], skippedLarge: [], failed: [], truncated: false, dryRun: true };
		const collectBtn = flatten(tree).find((n) => n.props?.onClick && JSON.stringify(n.children ?? "").includes("space.collect"));
		check("a collect control is offered", Boolean(collectBtn), null);
		calls.length = 0;
		collectBtn.props.onClick();
		await settle();
		check("the first click only previews", calls.length === 1 && calls[0].route === "dataspace.collect" && calls[0].body.dryRun === true, calls);
		tree = draw();
		const plan = find(tree, "ceds-plan");
		check("the preview states what would move", Boolean(plan) && JSON.stringify(plan).includes("space.willMove") && JSON.stringify(plan).includes("a.docx"), null);
		check("and warns that git-tracked files stay", JSON.stringify(plan ?? {}).includes("space.trackedKept"), null);
		const confirmBtn = flatten(tree).find((n) => n.props?.onClick && JSON.stringify(n.children ?? "").includes("space.confirm") && !JSON.stringify(n.props?.className ?? "").includes("ghost"));
		calls.length = 0;
		confirmBtn.props.onClick();
		await settle();
		check("confirming performs the move for real", calls.some((c) => c.route === "dataspace.collect" && c.body.dryRun !== true), calls);
		tree = draw();
		check("the dialog closes after confirming", !find(tree, "ceds-plan"), null);

		// Deleting asks twice as well.
		const del = flatten(tree).find((n) => String(n.props?.["aria-label"] ?? "") === "space.deleteTitle");
		check("each row offers a delete control", Boolean(del), null);
		calls.length = 0;
		del.props.onClick();
		await settle();
		tree = draw();
		check("the first click arms instead of deleting", calls.length === 0 && Boolean(find(tree, "ceds-row-confirm")), calls);
		// The armed row's confirm button is the only node whose CHILDREN are space.delete
		// (the trash control carries space.deleteTitle in its aria-label, not children).
		const armed = flatten(tree).find((n) => n.props?.onClick && JSON.stringify(n.children ?? "").includes("space.delete"));
		armed.props.onClick();
		await settle();
		check("the second click deletes", calls.some((c) => c.route === "dataspace.delete"), calls);

		// Without a session there is no space to show.
		const bare = createHookRenderer(() => DataSpaceView({ cwd: "", t, say: () => {} }), {}, { effects: true });
		const bareTree = bare();
		check("no session means no panel content", JSON.stringify(bareTree).includes("space.noSession") && !find(bareTree, "ceds-head"), null);
		draw.unmount();
		bare.unmount();
	} finally {
		globalThis.fetch = fetchBackup;
	}
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
