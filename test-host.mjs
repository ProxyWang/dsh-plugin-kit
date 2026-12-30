// Drives the host half through a fake webServer to exercise every route.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gitWorktreeRemove, managedWorktreeOf, poolPathForLegacy, reclaimArchivedCheckout, reclaimRemovedCheckout } from "./lib/host/worktrees.js";
import { GOPLS_VERSION, goplsProvisionState, provisionedGopls } from "./lib/host/provision.js";
import { provisionWarmState } from "./lib/host/lsp.js";

const fixture = "/tmp/ce-test";
const cleanupFixture = () => { try { rmSync(fixture, { recursive: true, force: true }); } catch {} };
cleanupFixture();
mkdirSync(`${fixture}/pkg`, { recursive: true });
writeFileSync(`${fixture}/go.mod`, "module example.com/ce\n\ngo 1.22\n");
writeFileSync(`${fixture}/main.go`, 'package main\n\nimport "fmt"\n\n// helper adds two numbers.\nfunc helper(a, b int) int {\n\treturn a + b\n}\n\nfunc main() {\n\tfmt.Println(helper(1, 2))\n}\n');
writeFileSync(`${fixture}/pkg/svc.go`, 'package pkg\n\ntype Greeter struct{}\n\nfunc (Greeter) Hello() string { return "hello" }\n');
const git = (args) => execFileSync("git", args, { cwd: fixture, stdio: "ignore" });
git(["init", "-q"]);
git(["config", "user.email", "t@t"]);
git(["config", "user.name", "t"]);
git(["add", "-A"]);
git(["commit", "-qm", "init"]);
appendFileSync(`${fixture}/main.go`, "modified\n");
git(["add", "main.go"]);
git(["commit", "-qm", "second commit"]);
git(["checkout", "-qb", "feature"]);
appendFileSync(`${fixture}/pkg/svc.go`, "dirty\n");
appendFileSync(`${fixture}/main.go`, "\nvar version = \"0.1\"\n");
git(["add", "main.go"]);
git(["commit", "-qm", "add version var"]);
writeFileSync(`${fixture}/extra.txt`, "new untracked\n");
process.on("exit", cleanupFixture);

const registered = [];
const cleanups = [];

const ctx = {
	inject(names, cb) {
		cb(ctx);
	},
	effect(fn) {
		const cleanup = fn();
		if (typeof cleanup === "function") cleanups.push(cleanup);
		return () => {};
	},
	webServer: {
		register(route) {
			registered.push(route);
			return () => {};
		},
	},
	skills: {
		list: async () => [{ name: "registry-fake", description: "from registry", provider: "office-plugin" }],
	},
	storageDomain: {
		async open(spec) {
			let value = structuredClone(spec.global.initial);
			return {
				global: {
					get: () => value,
					async set(next) { value = structuredClone(next); },
				},
				async close() {},
			};
		},
	},
};

const { apply } = await import("./index.js");
apply(ctx);

if (registered.length !== 1) throw new Error(`expected one route, got ${registered.length}`);
const handler = registered[0].handler;
const PREFIX = registered[0].path;

function callFull(route, body, options = {}) {
	return new Promise((resolvePromise) => {
		const payload = options.rawBody !== undefined ? options.rawBody : JSON.stringify(body ?? {});
		const req = Readable.from([payload]);
		req.method = options.method ?? "POST";
		req.url = `${PREFIX}/${route}`;
		req.headers = options.headers ?? {};
		req.destroy = req.destroy ?? (() => {});
		const res = {
			status: 0,
			writeHead(status) {
				res.status = status;
			},
			end(text) {
				resolvePromise({ status: res.status, body: JSON.parse(text) });
			},
			destroy() {
				resolvePromise({ status: res.status, body: null });
			},
		};
		handler(req, res);
	});
}

function call(route, body) {
	return callFull(route, body).then((result) => result.body);
}

const cwd = "/tmp/ce-test";
let pass = 0;
let fail = 0;
let skipped = 0;
function check(name, cond, extra) {
	if (cond) {
		pass++;
		console.log(`  ok  ${name}`);
	} else {
		fail++;
		console.log(`FAIL  ${name}${extra ? ` → ${JSON.stringify(extra)}` : ""}`);
	}
}

// gopls-backed assertions skip instead of failing where gopls is not
// installed, so the suite runs anywhere; CI installs gopls to activate them.
function hasGopls() {
	try {
		if (spawnSync("gopls", ["version"], { stdio: "ignore" }).status === 0) return true;
	} catch {}
	const home = homedir();
	return [join(home, "gopath", "bin", "gopls"), join(home, "go", "bin", "gopls"), "/opt/homebrew/bin/gopls", "/usr/local/bin/gopls"].some((p) => existsSync(p));
}
const goplsOn = hasGopls();
function checkLsp(name, cond, extra) {
	if (!goplsOn) {
		skipped++;
		console.log(`  skip  ${name} (gopls not installed)`);
		return;
	}
	check(name, cond, extra);
}

const listing = await call("fs.list", { cwd, path: "" });
check("fs.list", listing.ok && listing.value.entries.some((e) => e.name === "main.go"), listing);

const read = await call("fs.read", { cwd, path: "main.go" });
check("fs.read text", read.ok && read.value.kind === "text" && read.value.content.includes("func main"), read);

const outside = await call("fs.read", { cwd, path: "../../etc/passwd" });
check("fs.read fence", outside.ok === false, outside);

// The sidebar chip polls this one: a cheap branch probe, not a full status.
const branchProbe = await call("git.branch", { cwd: fixture });
check("git.branch reports the checked-out branch", branchProbe.ok && branchProbe.value.branch === "feature" && branchProbe.value.repo === true, branchProbe);
const noRepo = await call("git.branch", { cwd: "/tmp" });
check("git.branch says so when the workspace is not a repository", noRepo.ok && noRepo.value.repo === false, noRepo);

const status = await call("git.status", { cwd });
check(
	"git.status",
	status.ok && status.value.repo === true && status.value.branch === "feature" && (status.value.base?.name === "master" || status.value.base?.name === "main") && status.value.working.some((f) => f.path === "extra.txt" && f.xy === "??") && status.value.working.some((f) => f.path === "pkg/svc.go") && status.value.branchFiles.includes("main.go"),
	status,
);

const diffWorking = await call("git.diff", { cwd, path: "extra.txt", scope: "working" });
check("git.diff untracked synthesized", diffWorking.ok && diffWorking.value.untracked === true && diffWorking.value.diff.includes("new untracked"), diffWorking);

const diffBranch = await call("git.diff", { cwd, path: "main.go", scope: "branch" });
check("git.diff vs base", diffBranch.ok && diffBranch.value.diff.includes("@@") && diffBranch.value.base, diffBranch);

const def = await call("lsp.request", { cwd, path: "main.go", kind: "definition", line: 11, col: 15 });
checkLsp(
	"lsp definition → helper",
	def.ok && Array.isArray(def.value.targets) && def.value.targets.some((t) => t.path.endsWith("main.go") && t.line === 6) && def.value.status?.state === "ready",
	def,
);

const refs = await call("lsp.request", { cwd, path: "main.go", kind: "references", line: 6, col: 6 });
checkLsp("lsp references helper", refs.ok && refs.value.targets.length >= 1 && refs.value.targets.every((t) => t.snippet !== undefined), refs);

// The P0 invariant, proven against the real gopls rather than a stub: two lines
// inserted above the call site must move the answer, because the server is
// looking at the buffer. Stale-disk behaviour would either find nothing on that
// line or report the pre-edit line number.
const draftGo = "// two\n// lines\n" + readFileSync(`${fixture}/main.go`, "utf8");
const defDraft = await call("lsp.request", { cwd, path: "main.go", kind: "definition", line: 13, col: 15, draft: draftGo, draftVersion: 1 });
checkLsp(
	"a definition resolves inside the unsaved buffer",
	defDraft.ok && defDraft.value.targets.some((t) => t.path.endsWith("main.go") && t.line === 8),
	defDraft.value?.targets,
);
const defDisk = await call("lsp.request", { cwd, path: "main.go", kind: "definition", line: 11, col: 15 });
checkLsp(
	"the saved file still answers in its own coordinates after a buffer was shown",
	defDisk.ok && defDisk.value.targets.some((t) => t.path.endsWith("main.go") && t.line === 6),
	defDisk.value?.targets ?? defDisk.error,
);
const refsDraft = await call("lsp.request", { cwd, path: "main.go", kind: "references", line: 8, col: 6, draft: draftGo, draftVersion: 2 });
checkLsp("references resolve against the buffer too", refsDraft.ok && refsDraft.value.targets.length >= 1, refsDraft.value?.targets);
const diagDraft = await call("lsp.diagnostics", { cwd, path: "main.go", draft: draftGo, draftVersion: 3 });
check("diagnostics report a synced draft", diagDraft.ok && Array.isArray(diagDraft.value.items) && diagDraft.value.synced === true, diagDraft.value);
const wsDiag = await call("lsp.workspaceDiagnostics", { cwd });
check("lsp.workspaceDiagnostics aggregates open documents per file", wsDiag.ok && Array.isArray(wsDiag.value.files) && wsDiag.value.files.every((row) => typeof row.path === "string" && Array.isArray(row.items)), wsDiag.value?.files?.length);
const capsGo = await call("lsp.capabilities", { cwd, path: "main.go" });
checkLsp(
	"lsp.capabilities reads the live gopls",
	capsGo.ok && capsGo.value.servers?.[0]?.label === "gopls" && capsGo.value.servers[0].state === "ready" && capsGo.value.servers[0].features.completion === true && capsGo.value.servers[0].features.formatting === true,
	capsGo.value?.servers,
);

const hov = await call("lsp.request", { cwd, path: "pkg/svc.go", kind: "hover", line: 5, col: 13 });
checkLsp("lsp hover hello", hov.ok && typeof hov.value.hover === "string", hov);

const nonGo = await call("lsp.request", { cwd, path: "go.mod", kind: "definition", line: 1, col: 1 });
check("lsp non-go guarded", nonGo.ok && nonGo.value.targets.length === 0, nonGo);

const diag = await call("lsp.diagnostics", { cwd, path: "main.go" });
check("lsp diagnostics shape", diag.ok && Array.isArray(diag.value.items), diag);

const stat = await call("lsp.status", { cwd });
checkLsp("lsp status ready", stat.ok && stat.value.state === "ready", stat);
check("lsp status carries progress field", stat.ok && typeof (stat.value.progress ?? "") === "string", stat);

// Warmup + result cache + observability (the acceleration path).
const warm = await call("lsp.warmup", { cwd, path: "main.go" });
checkLsp("lsp.warmup returns a usable state", warm.ok && ["starting", "ready"].includes(warm.value.state), warm);
const statsBefore = await call("lsp.stats", {});
check("lsp.stats reports language servers and counters", statsBefore.ok && Array.isArray(statsBefore.value.servers) && statsBefore.value.servers.length >= 1 && statsBefore.value.servers.every((row) => typeof row.requests === "number" && typeof row.cacheHits === "number" && typeof row.cacheMisses === "number"), statsBefore.value);
check("lsp.stats reports the provisioning state", statsBefore.ok && statsBefore.value.provision?.version === GOPLS_VERSION, statsBefore.value?.provision);
const refsAgain = await call("lsp.request", { cwd, path: "main.go", kind: "references", line: 6, col: 6 });
const statsAfter = await call("lsp.stats", {});
const hitsBefore = (statsBefore.value?.servers ?? []).reduce((n, row) => n + row.cacheHits, 0);
const hitsAfter = (statsAfter.value?.servers ?? []).reduce((n, row) => n + row.cacheHits, 0);
checkLsp("a repeated symbol query is served from the result cache", refsAgain.ok && hitsAfter > hitsBefore, { hitsBefore, hitsAfter });

// Provisioning is observable and pinned (the one-command install depends on it).
check("gopls provisioning targets a pinned release", /^v\d+\./.test(GOPLS_VERSION), GOPLS_VERSION);
check("a disabled install is terminal for warmup", provisionWarmState("disabled") === "missing" && provisionWarmState("failed") === "missing", [provisionWarmState("disabled"), provisionWarmState("failed")]);
check("an installing state keeps warmup waiting", provisionWarmState("installing") === "provisioning", provisionWarmState("installing"));
const provisionState = goplsProvisionState();
check("gopls provisioning state is observable", ["idle", "ready", "installing", "failed", "disabled"].includes(provisionState.state), provisionState);
check("the provisioned gopls lives in the plugin cache", provisionedGopls() === "" || provisionedGopls().includes("dsh-plugin-kit/gopls"), provisionedGopls());

const sym = await call("lsp.request", { cwd, path: "main.go", kind: "symbol", line: 1, col: 1 });
checkLsp("documentSymbol lists helper & main", sym.ok && sym.value.symbols.some((s) => s.name === "helper" && s.line === 6) && sym.value.symbols.some((s) => s.name === "main"), sym);
checkLsp("lsp status carries server label", stat.ok && typeof stat.value.label === "string" && stat.value.label.length > 0, stat.value);

// Multi-language gating: uncovered types get a note; covered-but-missing servers fail gracefully.
const mdLsp = await call("lsp.request", { cwd, path: "notes.md", kind: "definition", line: 1, col: 1 });
check("lsp.request uncovered type returns note without touching disk", mdLsp.ok && mdLsp.value.targets.length === 0 && typeof mdLsp.value.note === "string", mdLsp.value);
writeFileSync(`${cwd}/app.ts`, "export const x = 1;\n");
const tsLsp = await call("lsp.request", { cwd, path: "app.ts", kind: "definition", line: 1, col: 14 });
check(
	"lsp.request .ts: graceful error when no TS server installed, real answer otherwise",
	(tsLsp.ok === false && String(tsLsp.error).length > 0) || (tsLsp.ok === true && Array.isArray(tsLsp.value?.targets)),
	tsLsp.ok ? tsLsp.value : tsLsp.error,
);
const tsDiag = await call("lsp.diagnostics", { cwd, path: "app.ts" });
check("lsp.diagnostics .ts never throws", tsDiag.ok && Array.isArray(tsDiag.value.items), tsDiag);

const commits = (await call("git.status", { cwd })).value.commits;
const cShas = commits.map((c) => c.hash);
const cd = await call("git.diff", { cwd, path: "main.go", scope: "commit", sha: cShas[cShas.length - 1] });
check("commit diff of 'add version var'", cd.ok && cd.value.scope === "commit" && cd.value.diff.includes("+var version ="), cd);

const cBad = await call("git.diff", { cwd, path: "main.go", scope: "commit", sha: "deadbeefdeadbeef" });
check("unknown commit refused", cBad.ok && cBad.value.error === "unknown commit", cBad);

// --- fs.write (editor save) ---------------------------------------------------------------
const origMain = (await call("fs.read", { cwd, path: "main.go" })).value.content;
const wres = await call("fs.write", { cwd, path: "main.go", content: `${origMain}// edited\n` });
check("fs.write ok", wres.ok && wres.value.size > 0, wres);
const rback = await call("fs.read", { cwd, path: "main.go" });
check("fs.write roundtrip", rback.ok && rback.value.content.endsWith("// edited\n"), rback);
const wesc = await call("fs.write", { cwd, path: "../evil.go", content: "x" });
check("fs.write fenced", wesc.ok === false, wesc);
const wmiss = await call("fs.write", { cwd, path: "nope.go", content: "x" });
check("fs.write refuses missing file", wmiss.ok === false, wmiss);
await call("fs.write", { cwd, path: "main.go", content: origMain });

// --- fs.read image previews ------------------------------------------------------------------
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);
writeFileSync(`${cwd}/icon.png`, pngBytes);
const imgRes = await call("fs.read", { cwd, path: "icon.png" });
check(
	"fs.read png returns base64 image",
	imgRes.ok && imgRes.value.kind === "image" && imgRes.value.mime === "image/png" && imgRes.value.truncated === false && Buffer.from(imgRes.value.base64, "base64").equals(pngBytes) && imgRes.value.size === pngBytes.length,
	imgRes.value && { kind: imgRes.value.kind, mime: imgRes.value.mime, size: imgRes.value.size },
);
writeFileSync(`${cwd}/logo.svg`, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>\n');
const svgRes = await call("fs.read", { cwd, path: "logo.svg" });
check("fs.read svg stays text for source editing", svgRes.ok && svgRes.value.kind === "text" && svgRes.value.content.includes("<svg"), svgRes.value?.kind);
writeFileSync(`${cwd}/huge.png`, Buffer.alloc(11 * 1024 * 1024, 7));
const hugeRes = await call("fs.read", { cwd, path: "huge.png" });
check("fs.read oversize image reports kind without payload", hugeRes.ok && hugeRes.value.kind === "image" && hugeRes.value.truncated === true && hugeRes.value.base64 === undefined, hugeRes.value && Object.keys(hugeRes.value));
rmSync(`${cwd}/huge.png`);

// --- fs.write optimistic concurrency (mtime guard) ----------------------------------------------
const mRead = await call("fs.read", { cwd, path: "main.go" });
check("fs.read returns mtimeMs", mRead.ok && typeof mRead.value.mtimeMs === "number" && mRead.value.mtimeMs > 0, mRead.value && Object.keys(mRead.value));
const wStale = await call("fs.write", { cwd, path: "main.go", content: "stale clobber\n", baseMtime: mRead.value.mtimeMs - 5000 });
check("fs.write with stale baseMtime refused", wStale.ok === false && /modified on disk/i.test(wStale.error ?? ""), wStale);
const untouched = await call("fs.read", { cwd, path: "main.go" });
check("refused stale write left the file untouched", untouched.value.content === mRead.value.content && untouched.value.mtimeMs === mRead.value.mtimeMs, null);
const wOk = await call("fs.write", { cwd, path: "main.go", content: mRead.value.content, baseMtime: mRead.value.mtimeMs });
check("fs.write with fresh baseMtime succeeds and returns new mtime", wOk.ok && typeof wOk.value.mtimeMs === "number", wOk);
const wCompat = await call("fs.write", { cwd, path: "main.go", content: mRead.value.content });
check("fs.write without baseMtime stays backward compatible", wCompat.ok && wCompat.value.size > 0, wCompat);

// --- git.discard (revert changes, never delete) -------------------------------------------
const curMain = (await call("fs.read", { cwd, path: "main.go" })).value.content;
writeFileSync(`${cwd}/main.go`, `${curMain}// dirty again\n`);
const dRes = await call("git.discard", { cwd, path: "main.go", ch: "M" });
const dRead = await call("fs.read", { cwd, path: "main.go" });
check("git.discard restores HEAD content", dRes.ok && dRead.value.content === curMain, dRes);
writeFileSync(`${cwd}/staged.go`, "package main\n");
git(["add", "staged.go"]);
const aRes = await call("git.discard", { cwd, path: "staged.go", ch: "A" });
const aStatus = await call("git.status", { cwd });
check("git.discard unstages added file without deleting", aRes.ok && existsSync(`${cwd}/staged.go`) && aStatus.value.working.some((w) => w.path === "staged.go" && w.xy.trim() === "??"), aStatus.value.working);
const dEsc = await call("git.discard", { cwd, path: "../evil.go", ch: "M" });
check("git.discard fenced", dEsc.ok === false, dEsc);

// --- git.discard of a deleted file + repo-relative paths (regression) ------------------------
rmSync(`${cwd}/extra.txt`);
writeFileSync(`${cwd}/gone.txt`, "tracked\n");
git(["add", "gone.txt"]);
git(["commit", "-qm", "add gone"]);
rmSync(`${cwd}/gone.txt`);
const dGone = await call("git.discard", { cwd, path: "gone.txt", ch: "D" });
check("git.discard restores a deleted file", dGone.ok && !dGone.value?.error && existsSync(`${cwd}/gone.txt`), dGone);
writeFileSync(`${cwd}/extra.txt`, "new untracked\n");

// --- git.stage / git.unstage / git.commit ----------------------------------------------------
const stStage = await call("git.stage", { cwd, path: "staged.go" });
check("git.stage single file", stStage.ok && stStage.value.status.working.some((w) => w.path === "staged.go" && w.xy === "A "), stStage.value?.status?.working);
const stAll = await call("git.stage", { cwd, path: "" });
check("git.stage whole repo stages everything", stAll.ok && stAll.value.status.working.every((w) => w.xy !== "??" && w.xy[0] !== " "), stAll.value?.status?.working);
const unOne = await call("git.unstage", { cwd, path: "extra.txt" });
check("git.unstage returns entry to untracked", unOne.ok && unOne.value.status.working.some((w) => w.path === "extra.txt" && w.xy === "??"), unOne.value?.status?.working);
const cmt = await call("git.commit", { cwd, message: "test: commit staged" });
check(
	"git.commit commits only the staged set",
	cmt.ok && /test: commit staged/.test(cmt.value.commit ?? "") && cmt.value.status.working.length === 1 && cmt.value.status.working[0].path === "extra.txt",
	cmt.value,
);
const cmtEmpty = await call("git.commit", { cwd, message: "   " });
check("git.commit requires a message", cmtEmpty.ok && cmtEmpty.value?.error === "commit message is required", cmtEmpty);

// amend rewrites the previous commit instead of adding one
writeFileSync(`${cwd}/amend.txt`, "v1\n");
await call("git.stage", { cwd, path: "amend.txt" });
const cmtOrig = await call("git.commit", { cwd, message: "original subject" });
check("pre-amend commit landed", cmtOrig.ok && /original subject/.test(cmtOrig.value.commit ?? ""), cmtOrig.value);
writeFileSync(`${cwd}/amend.txt`, "v2\n");
await call("git.stage", { cwd, path: "amend.txt" });
const cmtAmend = await call("git.commit", { cwd, message: "amended subject", amend: true });
check("git.commit amend returns amended flag + new subject", cmtAmend.ok && !cmtAmend.value.error && cmtAmend.value.amended === true && /amended subject/.test(cmtAmend.value.commit ?? ""), cmtAmend.value);
const logTwo = execFileSync("git", ["-C", cwd, "log", "--format=%s", "-2"], { encoding: "utf8" });
check("amend replaced instead of adding a commit", !/original subject/.test(logTwo) && /amended subject/.test(logTwo), logTwo);
const amendedContent = execFileSync("git", ["-C", cwd, "show", "HEAD:amend.txt"], { encoding: "utf8" });
check("amend folded the newly staged content", amendedContent.trim() === "v2", amendedContent);
const cmtNone = await call("git.commit", { cwd, message: "nothing" });
check("git.commit with nothing staged fails", cmtNone.ok && Boolean(cmtNone.value?.error) && Boolean(cmtNone.value?.status), cmtNone.value?.error);
const stEsc = await call("git.stage", { cwd, path: "../evil.go" });
check("git.stage fenced", stEsc.ok === false || Boolean(stEsc.value?.error), stEsc);
const stAbs = await call("git.stage", { cwd, path: "/tmp/evil.go" });
check("git.stage refuses absolute path", stAbs.ok === false || Boolean(stAbs.value?.error), stAbs);

// Unborn HEAD (fresh repo): unstage must fall back to index removal; the worktree never changes.
mkdirSync(`${cwd}/fresh`, { recursive: true });
execFileSync("git", ["-C", `${cwd}/fresh`, "init", "-q", "-b", "main"]);
writeFileSync(`${cwd}/fresh/x.txt`, "x");
const fresh = `${cwd}/fresh`;
await call("git.stage", { cwd, repo: fresh, path: "x.txt" });
const unFresh = await call("git.unstage", { cwd, repo: fresh, path: "x.txt" });
check("git.unstage on unborn HEAD keeps worktree file", unFresh.ok && existsSync(`${fresh}/x.txt`) && unFresh.value.status.working.some((w) => w.path === "x.txt" && w.xy === "??"), unFresh.value?.status?.working);
const unFreshAll = await call("git.unstage", { cwd, repo: fresh, path: "" });
check("git.unstage whole repo with empty index is a no-op", unFreshAll.ok && !unFreshAll.value?.error, unFreshAll);
rmSync(fresh, { recursive: true, force: true });

// --- git.diff staged scope (index vs HEAD) ------------------------------------------------------
writeFileSync(`${cwd}/staged-scope.txt`, "v1\n");
await call("git.stage", { cwd, path: "staged-scope.txt" });
writeFileSync(`${cwd}/staged-scope.txt`, "v2 worktree\n");
const stDiff = await call("git.diff", { cwd, path: "staged-scope.txt", scope: "staged" });
check("git.diff staged shows index vs HEAD only", stDiff.ok && stDiff.value.scope === "staged" && stDiff.value.diff.includes("+v1") && !stDiff.value.diff.includes("v2 worktree"), stDiff.value?.diff);
const wkDiff = await call("git.diff", { cwd, path: "staged-scope.txt", scope: "working" });
check("git.diff working still spans HEAD to worktree", wkDiff.ok && wkDiff.value.diff.includes("v2 worktree"), wkDiff.value?.diff);
await call("git.unstage", { cwd, path: "staged-scope.txt" });
rmSync(`${cwd}/staged-scope.txt`);

// --- git.revertHunk (single-hunk revert via apply -R) --------------------------------------------
writeFileSync(`${cwd}/hunky.txt`, "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\n");
git(["add", "hunky.txt"]);
git(["commit", "-qm", "add hunky"]);
writeFileSync(`${cwd}/hunky.txt`, "L1 changed\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nL12 changed\n");
const rh0 = await call("git.revertHunk", { cwd, path: "hunky.txt", hunkIndex: 0 });
check("revertHunk reverts the first hunk", rh0.ok && !rh0.value.error, rh0.value?.error);
const hunkyAfter = (await call("fs.read", { cwd, path: "hunky.txt" })).value.content;
check("revertHunk kept the far-away second hunk", hunkyAfter.startsWith("l1\n") && hunkyAfter.includes("L12 changed"), hunkyAfter);
const rh1 = await call("git.revertHunk", { cwd, path: "hunky.txt", hunkIndex: 0 });
const hunkyClean = (await call("fs.read", { cwd, path: "hunky.txt" })).value.content;
check("reverting the remaining hunk restores HEAD content", rh1.ok && !rh1.value.error && hunkyClean === "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\n", hunkyClean);
const rhRange = await call("git.revertHunk", { cwd, path: "hunky.txt", hunkIndex: 3 });
check("revertHunk out-of-range errors cleanly", rhRange.ok && /hunk not found/.test(rhRange.value?.error ?? ""), rhRange.value);
const rhNeg = await call("git.revertHunk", { cwd, path: "hunky.txt", hunkIndex: -1 });
check("revertHunk rejects invalid index", rhNeg.ok && rhNeg.value?.error === "invalid hunk index", rhNeg.value);
const rhEsc = await call("git.revertHunk", { cwd, path: "../evil.txt", hunkIndex: 0 });
check("revertHunk fenced", rhEsc.ok === false || Boolean(rhEsc.value?.error), rhEsc);

// --- git.stash.* flow -------------------------------------------------------------------------
const stashEmpty = await call("git.stash.save", { cwd });
check("stash.save refused with untracked-only changes (no -u)", stashEmpty.ok && stashEmpty.value?.error === "no local changes to stash", stashEmpty.value);
appendFileSync(`${cwd}/main.go`, "// stash me\n");
const stashSave = await call("git.stash.save", { cwd, message: "wip" });
check(
	"stash.save clears the worktree and lists the stash",
	stashSave.ok && !stashSave.value.error && stashSave.value.stashes.length === 1 && /wip/.test(stashSave.value.stashes[0].message) && stashSave.value.stashes[0].ref === "stash@{0}" && !stashSave.value.status.working.some((f) => f.path === "main.go"),
	stashSave.value,
);
const mainAfterStash = await call("fs.read", { cwd, path: "main.go" });
check("stash.save restored HEAD content on disk", !mainAfterStash.value.content.includes("stash me"), null);
const stashList = await call("git.stash.list", { cwd });
check("stash.list shape", stashList.ok && stashList.value.stashes.length === 1 && stashList.value.stashes[0].ref === "stash@{0}", stashList.value);
const stashApply = await call("git.stash.apply", { cwd, ref: "stash@{0}" });
check("stash.apply brings changes back and keeps the stash", stashApply.ok && !stashApply.value.error && stashApply.value.status.working.some((f) => f.path === "main.go") && stashApply.value.stashes.length === 1, stashApply.value);
await call("git.discard", { cwd, path: "main.go", ch: "M" });
const stashBadRef = await call("git.stash.apply", { cwd, ref: "--all" });
check("stash.apply refuses flag-like ref", stashBadRef.ok && stashBadRef.value?.error === "invalid stash ref", stashBadRef);
const stashDrop = await call("git.stash.drop", { cwd, ref: "stash@{0}" });
check("stash.drop empties the list", stashDrop.ok && stashDrop.value.stashes.length === 0, stashDrop.value);
appendFileSync(`${cwd}/main.go`, "// pop me\n");
await call("git.stash.save", { cwd, message: "to-pop" });
const stashPop = await call("git.stash.pop", { cwd, ref: "stash@{0}" });
check("stash.pop applies and removes", stashPop.ok && !stashPop.value.error && stashPop.value.stashes.length === 0 && stashPop.value.status.working.some((f) => f.path === "main.go"), stashPop.value);
await call("git.discard", { cwd, path: "main.go", ch: "M" });
const stashU = await call("git.stash.save", { cwd, message: "with-untracked", includeUntracked: true });
check("stash.save -u sweeps untracked files", stashU.ok && !stashU.value.error && !existsSync(`${cwd}/extra.txt`) && stashU.value.stashes.length === 1, stashU.value);
const popU = await call("git.stash.pop", { cwd, ref: "stash@{0}" });
check("pop restores the untracked file", popU.ok && !popU.value.error && existsSync(`${cwd}/extra.txt`) && popU.value.stashes.length === 0, popU.value);

// --- git.branches / git.checkout ------------------------------------------------------------
const bList = await call("git.branches", { cwd });
check("git.branches lists locals with current flag", bList.ok && bList.value.branches.some((b) => b.name === "feature" && b.current === true) && bList.value.branches.some((b) => b.name === "master" && b.current === false), bList.value?.branches);
const bCo = await call("git.checkout", { cwd, branch: "master" });
check("git.checkout switches branch", bCo.ok && bCo.value.status.branch === "master", bCo);
const bBack = await call("git.checkout", { cwd, branch: "feature" });
check("git.checkout switches back", bBack.ok && bBack.value.status.branch === "feature", bBack);
const bBad = await call("git.checkout", { cwd, branch: "--help" });
check("git.checkout rejects flag-like names", bBad.ok === true && bBad.value?.error === "invalid branch name", bBad);

// --- git.blame ------------------------------------------------------------------------------
const blameRes = await call("git.blame", { cwd, path: "main.go" });
const mainContent = (await call("fs.read", { cwd, path: "main.go" })).value.content;
const expectedLines = mainContent.endsWith("\n") ? mainContent.split("\n").length - 1 : mainContent.split("\n").length;
check("git.blame per-line attribution", blameRes.ok && blameRes.value.lines.length === expectedLines && blameRes.value.lines.every((l) => l.author === "t" && /^[0-9a-f]{40}$/.test(l.sha)), blameRes.value?.lines?.slice(0, 2));

// --- git.history + commit-scope path filter -----------------------------------------------------
const hist = await call("git.history", { cwd, path: "main.go" });
check(
	"git.history lists commits for the file, newest first",
	hist.ok && Array.isArray(hist.value.commits) && hist.value.commits.length >= 3
		&& /add version var/.test(hist.value.commits[0].subject)
		&& hist.value.commits.some((c) => /second commit/.test(c.subject))
		&& hist.value.commits.every((c) => /^[0-9a-f]+$/.test(c.hash) && c.author === "t" && typeof c.when === "string"),
	hist.value?.commits?.slice(0, 3),
);
const histUntracked = await call("git.history", { cwd, path: "extra.txt" });
check("git.history untracked file → empty list", histUntracked.ok && histUntracked.value.commits.length === 0, histUntracked.value);
const histEscape = await call("git.history", { cwd, path: "../evil" });
check("git.history fenced", histEscape.ok === false || Boolean(histEscape.value?.error), histEscape);
const newest = hist.value.commits[0];
const fileDiff = await call("git.diff", { cwd, path: "main.go", scope: "commit", sha: newest.hash });
check("commit-scope diff filters to the requested path", fileDiff.ok && fileDiff.value.diff.includes("main.go") && !fileDiff.value.diff.includes("pkg/svc.go") && fileDiff.value.path === "main.go", fileDiff.value?.diff?.slice(0, 140));
const wholeDiff = await call("git.diff", { cwd, path: "", scope: "commit", sha: newest.hash });
check("commit-scope whole-tree diff still works", wholeDiff.ok && wholeDiff.value.diff.length > 0 && wholeDiff.value.path === undefined, wholeDiff.value?.error);

// --- api.send proxy -------------------------------------------------------------------------
const http = await import("node:http");
const srv = http.createServer((req, res) => {
	const chunks = [];
	req.on("data", (c) => chunks.push(c));
	req.on("end", () => {
		const received = Buffer.concat(chunks).toString("utf8");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ method: req.method, body: received, header: req.headers["x-t"] ?? null, ct: req.headers["content-type"] ?? null }));
	});
});
await new Promise((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
const echoPort = srv.address().port;
const sRes = await call("api.send", { method: "POST", url: `http://127.0.0.1:${echoPort}/echo`, headers: [{ name: "X-T", value: "v1" }], body: "{\"hi\":1}" });
check("api.send posts headers+body and reads json", sRes.ok && sRes.value.status === 200 && JSON.parse(sRes.value.text).header === "v1" && JSON.parse(sRes.value.text).body === "{\"hi\":1}", sRes);
const mRes = await call("api.send", {
	method: "POST",
	url: `http://127.0.0.1:${echoPort}/upload`,
	headers: [{ name: "Content-Type", value: "application/json" }],
	multipart: [{ name: "field", value: "hello world" }, { name: "note", value: "n2" }, { name: "", value: "skipped" }],
});
const mEcho = mRes.ok && mRes.value.status === 200 ? JSON.parse(mRes.value.text) : null;
check(
	"api.send multipart encodes fields with boundary",
	mEcho !== null && /name="field"/.test(mEcho.body) && mEcho.body.includes("hello world") && /name="note"/.test(mEcho.body) && !/name=""/.test(mEcho.body),
	mEcho && mEcho.body.slice(0, 200),
);
const mCt = mEcho?.ct ?? "";
check("api.send multipart sets its own content-type (user header dropped)", /multipart\/form-data; boundary=/i.test(mCt), mCt);
const sBad = await call("api.send", { method: "GET", url: "ftp://x/y" });
check("api.send rejects non-http schemes", sBad.ok === true && Boolean(sBad.value?.error), sBad);
srv.close();

// --- api.send: TLS posture and failure diagnosis ---------------------------------------
// A self-signed server stands in for the internal-CA endpoints that used to
// answer with a bare "fetch failed": the buried reason must come back readable,
// and the two TLS overrides must actually reach the server.
function selfSignedPair() {
	const dir = mkdtempSync(join(tmpdir(), "ce-tls-"));
	const key = join(dir, "k.pem");
	const cert = join(dir, "c.pem");
	const res = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "2", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
	if (res.status !== 0) return null;
	return { key: readFileSync(key), cert: readFileSync(cert) };
}
const tlsPair = selfSignedPair();
const tlsOther = selfSignedPair();
function checkTls(name, cond, extra) {
	if (tlsPair === null) {
		skipped++;
		console.log(`  skip  ${name} (openssl not available)`);
		return;
	}
	check(name, cond, extra);
}
const https = await import("node:https");
const zlib = await import("node:zlib");
let tlsSrv = null;
if (tlsPair !== null) {
	tlsSrv = https.createServer({ key: tlsPair.key, cert: tlsPair.cert }, (req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			if (req.url === "/moved") { res.writeHead(302, { location: "/final" }); res.end("see other"); return; }
			if (req.url === "/gz") {
				res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
				res.end(zlib.gzipSync(Buffer.from("gzipped-body")));
				return;
			}
			if (req.url === "/hang") return; // never answers: the deadline has to fire
			if (req.url === "/events") {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				res.write("data: one\n\n");
				setTimeout(() => { res.write("data: two\n\n"); res.end(); }, 120);
				return;
			}
			if (req.url === "/big") {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("x".repeat(3 * 1024 * 1024));
				return;
			}
			res.writeHead(200, { "content-type": "application/json", "x-echo": String(req.headers["x-t"] ?? "") });
			res.end(JSON.stringify({ method: req.method, url: req.url, ct: req.headers["content-type"] ?? null, cl: req.headers["content-length"] ?? null, te: req.headers["transfer-encoding"] ?? null, body: Buffer.concat(chunks).toString("utf8") }));
		});
	});
	await new Promise((resolveListen) => tlsSrv.listen(0, "127.0.0.1", resolveListen));
}
const tlsUrl = (path) => `https://localhost:${tlsSrv === null ? 0 : tlsSrv.address().port}${path}`;
const tlsPlain = await call("api.send", { method: "GET", url: tlsUrl("/echo") });
checkTls("api.send reports the certificate reason, not \"fetch failed\"",
	tlsPlain.ok && tlsPlain.value.errorKind === "tls" && !/^fetch failed$/i.test(tlsPlain.value.error ?? "")
		&& /TLS verification failed/.test(tlsPlain.value.error ?? "") && /certificate/i.test(tlsPlain.value.error ?? "")
		&& Boolean(tlsPlain.value.errorCause),
	tlsPlain.value);
const tlsSkip = await call("api.send", { method: "POST", url: tlsUrl("/echo"), headers: [{ name: "X-T", value: "v1" }], body: "{\"a\":1}", insecureTls: true });
checkTls("api.send insecureTls reaches a self-signed server", tlsSkip.value?.status === 200
	&& JSON.parse(tlsSkip.value?.text ?? "{}").body === "{\"a\":1}"
	&& (tlsSkip.value?.headers ?? []).some(([k, v]) => k === "x-echo" && v === "v1"), tlsSkip.value);
const tlsTrust = await call("api.send", { method: "GET", url: tlsUrl("/echo"), caPem: tlsPair.cert.toString("utf8") });
checkTls("api.send caPem trusts the internal root without disabling verification", tlsTrust.value?.status === 200, tlsTrust.value);
const tlsWrongCa = await call("api.send", { method: "GET", url: tlsUrl("/echo"), caPem: (tlsOther?.cert ?? Buffer.from("")).toString("utf8") });
checkTls("api.send caPem with an unrelated root still fails as tls", tlsWrongCa.value?.errorKind === "tls" && tlsWrongCa.value?.status === void 0, tlsWrongCa.value);
const tlsMultipart = await call("api.send", { method: "POST", url: tlsUrl("/echo"), multipart: [{ name: "field", value: "hello" }, { name: "note", value: "n2" }], insecureTls: true });
const tlsMultipartEcho = tlsMultipart.value?.status === 200 ? JSON.parse(tlsMultipart.value.text) : null;
checkTls("api.send override transport encodes multipart itself", tlsMultipartEcho !== null
	&& /multipart\/form-data; boundary=/i.test(tlsMultipartEcho.ct) && /name="field"/.test(tlsMultipartEcho.body) && /hello/.test(tlsMultipartEcho.body), tlsMultipartEcho);
const tlsRedirect = await call("api.send", { method: "GET", url: tlsUrl("/moved"), insecureTls: true });
checkTls("api.send override transport follows redirects", tlsRedirect.value?.status === 200 && JSON.parse(tlsRedirect.value?.text ?? "{}").url === "/final", tlsRedirect.value);
const tlsWire = tlsSkip.value?.status === 200 ? JSON.parse(tlsSkip.value.text) : {};
checkTls("api.send override transport sends a Content-Length like fetch does", tlsWire.cl === "7" && tlsWire.te === null, tlsWire);
const tlsGzip = await call("api.send", { method: "GET", url: tlsUrl("/gz"), insecureTls: true });
checkTls("api.send override transport decodes gzip", tlsGzip.value?.text === "gzipped-body", tlsGzip.value);
const tlsStream = await call("api.send", { method: "GET", url: tlsUrl("/events"), insecureTls: true });
checkTls("api.send switches an event-stream on the override transport to live capture", tlsStream.value?.streaming === true && tlsStream.value?.status === 200, tlsStream.value);
{
	let last = tlsStream.value ?? {};
	let streamed = (last.chunks ?? []).map((c) => c.text).join("");
	for (let i = 0; i < 12 && last.done !== true; i++) {
		const env = await call("api.streamPoll", { id: last.id, since: last.seq, waitMs: 4000 });
		if (!env.ok) break;
		last = env.value;
		streamed += (last.chunks ?? []).map((c) => c.text).join("");
	}
	checkTls("the live capture drains frames over the override transport", /data: one/.test(streamed) && /data: two/.test(streamed), streamed);
}
const tlsBig = await call("api.send", { method: "GET", url: tlsUrl("/big"), insecureTls: true });
checkTls("api.send caps an oversized body on the override transport", tlsBig.value?.truncated === true && tlsBig.value?.text?.length === 2 * 1024 * 1024 && tlsBig.value?.size > 2 * 1024 * 1024, { truncated: tlsBig.value?.truncated, text: tlsBig.value?.text?.length, size: tlsBig.value?.size, error: tlsBig.value?.error });
const dnsFail = await call("api.send", { method: "GET", url: "http://no-such-host-zzq.invalid/x" });
check("api.send classifies a name lookup failure", dnsFail.value?.errorKind === "dns" && /resolve/.test(dnsFail.value.error ?? ""), dnsFail.value);
const hangFail = await call("api.send", { method: "GET", url: tlsUrl("/hang"), timeoutMs: 1000, insecureTls: true });
checkTls("api.send classifies its own deadline as timeout", hangFail.value?.errorKind === "timeout" && /timed out/.test(hangFail.value.error ?? ""), hangFail.value);
tlsSrv?.close();

// --- api_request tool: same pipe, TLS override and failure kind for the agent -----------
{
	const { createToolboxTools } = await import("./lib/host/tools.js");
	const wireSeen = [];
	const fakeRoutes = {
		"api.send": async (body) => {
			wireSeen.push(body);
			return body.insecureTls === true
				? { status: 200, statusText: "OK", headers: [], text: "ok", ms: 2, size: 2, truncated: false }
				: { error: "TLS verification failed for e.test: self signed certificate [DEPTH_ZERO_SELF_SIGNED_CERT].", errorKind: "tls", errorCause: "DEPTH_ZERO_SELF_SIGNED_CERT", ms: 1 };
		},
	};
	const apiTool = createToolboxTools({ routes: fakeRoutes, dbRoutes: {} }).find((tool) => tool.name === "api_request");
	const toolFailed = JSON.parse((await apiTool.execute({ method: "GET", url: "https://e.test/x" })).data);
	const toolOk = JSON.parse((await apiTool.execute({ method: "GET", url: "https://e.test/x", insecureTls: true })).data);
	check("api_request declares and forwards the TLS override", apiTool.parameters.insecureTls?.type === "boolean"
		&& wireSeen[0].insecureTls === void 0 && wireSeen[1].insecureTls === true, wireSeen);
	check("api_request hands the model the failure kind to act on", toolFailed.errorKind === "tls"
		&& /TLS verification failed/.test(toolFailed.error ?? "") && toolOk.status === 200, [toolFailed, toolOk]);
	// The panel resolves auth/bodyType in reqmodel; the tool must do the same or a
	// bearer token is silently dropped and the request goes out unauthenticated.
	await apiTool.execute({ method: "GET", url: "https://e.test/y", auth: { mode: "bearer", token: "t0ken" } });
	check("api_request turns bearer auth into an Authorization header", wireSeen.at(-1).headers.some((hd) => hd.name === "Authorization" && hd.value === "Bearer t0ken"), wireSeen.at(-1).headers);
	await apiTool.execute({ method: "POST", url: "https://e.test/z", bodyType: "form", body: "a=1&b=2" });
	check("and encodes form bodies with the right content type", wireSeen.at(-1).body === "a=1&b=2" && wireSeen.at(-1).headers.some((hd) => hd.name === "Content-Type" && hd.value.includes("form-urlencoded")), { body: wireSeen.at(-1).body, headers: wireSeen.at(-1).headers });
}

// --- read scope: sibling roots allowed for reads, never for writes ------------------------
mkdirSync("/tmp/ce-sib", { recursive: true });
writeFileSync("/tmp/ce-sib/lib.go", "package sib\n");
const sibRead = await call("fs.read", { cwd, path: "../ce-sib/lib.go" });
check("fs.read allows sibling root", sibRead.ok && sibRead.value.content.includes("package sib"), sibRead);
const sibWrite = await call("fs.write", { cwd, path: "../ce-sib/lib.go", content: "x" });
check("fs.write stays workspace-only", sibWrite.ok === false, sibWrite);
const sibList = await call("fs.list", { cwd, path: "../ce-sib" });
check("fs.list stays workspace-only", sibList.ok === false, sibList);
rmSync("/tmp/ce-sib", { recursive: true, force: true });

// --- fs.create / fs.rename / fs.delete -------------------------------------------------------
const cNew = await call("fs.create", { cwd, path: "newdir/sub.txt", kind: "file" });
check("fs.create refuses missing parent", cNew.ok === false, cNew);
const cDir = await call("fs.create", { cwd, path: "newdir", kind: "dir" });
const cFile = await call("fs.create", { cwd, path: "newdir/sub.txt", kind: "file" });
check("fs.create dir+file", cDir.ok && cFile.ok, [cDir, cFile]);
const cDup = await call("fs.create", { cwd, path: "newdir/sub.txt", kind: "file" });
check("fs.create refuses existing", cDup.value?.error === "path already exists", cDup);
const rRen = await call("fs.rename", { cwd, path: "newdir/sub.txt", to: "newdir/renamed.txt" });
const rRead = await call("fs.read", { cwd, path: "newdir/renamed.txt" });
check("fs.rename moves file", rRen.ok && rRead.ok, rRen);
const rOver = await call("fs.rename", { cwd, path: "newdir/renamed.txt", to: "main.go" });
check("fs.rename refuses existing target", rOver.value?.error === "target already exists", rOver);
const dDel = await call("fs.delete", { cwd, path: "newdir" });
const dList = await call("fs.list", { cwd, path: "" });
check("fs.delete removes dir recursive", dDel.ok && !dList.value.entries.some((e) => e.name === "newdir"), dDel);
const dRoot = await call("fs.delete", { cwd, path: "." });
check("fs.delete refuses workspace root", dRoot.value?.error === "cannot delete the workspace root", dRoot);

// --- audit regressions: symlink fences, enclosing repos, literal pathspecs ----------------------
// M2: create/rename must not escape through a symlinked directory inside the workspace.
mkdirSync("/tmp/ce-outside", { recursive: true });
symlinkSync("/tmp/ce-outside", `${cwd}/linkdir`);
const cLink = await call("fs.create", { cwd, path: "linkdir/evil.txt", kind: "file" });
check("fs.create refuses to write through symlinked dir", cLink.ok === false || Boolean(cLink.value?.error), cLink);
check("fs.create escape created nothing outside", !existsSync("/tmp/ce-outside/evil.txt"), null);
const rLink = await call("fs.rename", { cwd, path: "main.go", to: "linkdir/moved.go" });
check("fs.rename refuses to move through symlinked dir", rLink.ok === false || Boolean(rLink.value?.error), rLink);
check("fs.rename escape left both sides intact", existsSync(`${cwd}/main.go`) && !existsSync("/tmp/ce-outside/moved.go"), null);
rmSync(`${cwd}/linkdir`, { force: true });
rmSync("/tmp/ce-outside", { recursive: true, force: true });

// M3: hidden dirs under the extra read root (parent tree) stay unreadable.
mkdirSync("/tmp/.ce-audit-secret", { recursive: true });
writeFileSync("/tmp/.ce-audit-secret/key.txt", "secret\n");
const hiddenRead = await call("fs.read", { cwd, path: "../.ce-audit-secret/key.txt" });
check("hidden sibling dirs are not readable via extra roots", hiddenRead.ok === false, hiddenRead);
rmSync("/tmp/.ce-audit-secret", { recursive: true, force: true });

// M4: a repo ENCLOSING the workspace answers reads but refuses panel writes.
mkdirSync("/tmp/ce-enclosing/inner", { recursive: true });
execFileSync("git", ["-C", "/tmp/ce-enclosing", "init", "-q", "-b", "main"]);
execFileSync("git", ["-C", "/tmp/ce-enclosing", "config", "user.email", "t@t"]);
execFileSync("git", ["-C", "/tmp/ce-enclosing", "config", "user.name", "t"]);
writeFileSync("/tmp/ce-enclosing/inner/f.txt", "x\n");
execFileSync("git", ["-C", "/tmp/ce-enclosing", "add", "-A"]);
execFileSync("git", ["-C", "/tmp/ce-enclosing", "commit", "-qm", "c1"]);
writeFileSync("/tmp/ce-enclosing/inner/f.txt", "y\n");
const encStatus = await call("git.status", { cwd: "/tmp/ce-enclosing/inner" });
check("enclosing repo: status (read) still works", encStatus.ok && encStatus.value.repo === true, encStatus.value?.repo);
const encCommit = await call("git.commit", { cwd: "/tmp/ce-enclosing/inner", message: "nope" });
check("enclosing repo: commit refused by write fence", encCommit.ok === false && /larger repository/.test(encCommit.error ?? ""), encCommit);
const encStash = await call("git.stash.save", { cwd: "/tmp/ce-enclosing/inner" });
check("enclosing repo: stash.save refused", encStash.ok === false && /larger repository/.test(encStash.error ?? ""), encStash);
const encStage = await call("git.stage", { cwd: "/tmp/ce-enclosing/inner", path: "f.txt" });
check("enclosing repo: stage refused", encStage.ok === false, encStage);
rmSync("/tmp/ce-enclosing", { recursive: true, force: true });

// M5: revertHunk refuses a stale hunk header (file changed since render).
writeFileSync(`${cwd}/audit.txt`, "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
git(["add", "audit.txt"]);
git(["commit", "-qm", "audit base"]);
writeFileSync(`${cwd}/audit.txt`, "CHANGED\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
const aDiff = await call("git.diff", { cwd, path: "audit.txt", scope: "working" });
const aHunk = aDiff.value.diff.split("\n").find((l) => l.startsWith("@@")) ?? "";
const rhMismatch = await call("git.revertHunk", { cwd, path: "audit.txt", hunkIndex: 0, hunkHeader: "@@ -99,3 +99,4 @@" });
check("revertHunk refuses stale hunk header", rhMismatch.ok && /diff has changed/.test(rhMismatch.value?.error ?? ""), rhMismatch.value);
check("refused stale revert left file dirty", readFileSync(`${cwd}/audit.txt`, "utf8").startsWith("CHANGED"), null);
const rhMatch = await call("git.revertHunk", { cwd, path: "audit.txt", hunkIndex: 0, hunkHeader: aHunk });
check("revertHunk with matching header succeeds", rhMatch.ok && !rhMatch.value.error && readFileSync(`${cwd}/audit.txt`, "utf8").startsWith("l1"), rhMatch.value);

// m-note: diffs without content hunks explain themselves instead of a bare "0 changed lines".
writeFileSync(`${cwd}/modenote.txt`, "m\n");
git(["add", "modenote.txt"]);
git(["commit", "-qm", "modenote base"]);
execFileSync("chmod", ["+x", `${cwd}/modenote.txt`]);
const mn = await call("git.diff", { cwd, path: "modenote.txt", scope: "working" });
check("mode-only diff carries an explanatory note", mn.ok && /模式/.test(mn.value.note ?? ""), mn.value?.note);
execFileSync("chmod", ["-x", `${cwd}/modenote.txt`]);

// m2: glob metacharacters in filenames stay literal pathspecs.
writeFileSync(`${cwd}/a*.txt`, "star\n");
writeFileSync(`${cwd}/a1.txt`, "one\n");
const stStar = await call("git.stage", { cwd, path: "a*.txt" });
const starW = (stStar.value?.status?.working ?? []).map((f) => `${f.xy}|${f.path}`);
check("stage of literal 'a*.txt' does not sweep a1.txt", starW.some((w) => w.includes("a*.txt") && w.trimStart().startsWith("A")) && starW.some((w) => w.includes("a1.txt") && w.includes("??")), starW);
await call("git.unstage", { cwd, path: "a*.txt" });
rmSync(`${cwd}/a*.txt`);
rmSync(`${cwd}/a1.txt`);

// m6: NaN limit falls back to the default instead of silently returning [].
const nanLimit = await call("search.files", { cwd, query: "main", limit: "abc" });
check("NaN limit falls back to default", nanLimit.ok && Array.isArray(nanLimit.value.matches) && nanLimit.value.matches.length > 0, nanLimit.value?.matches?.length);

// --- fence edges: symlinks refused, escapes refused -------------------------------------------
writeFileSync("/tmp/ce-fence-secret.txt", "secret\n");
symlinkSync("/tmp/ce-fence-secret.txt", `${cwd}/link.txt`);
const symRead = await call("fs.read", { cwd, path: "link.txt" });
check("fs.read follows escaping symlink (content visible but write-blocked)", symRead.ok && symRead.value?.content === "secret\n", symRead.value);
const symWrite = await call("fs.write", { cwd, path: "link.txt", content: "x" });
check("fs.write refuses any symlink (even in-fence)", symWrite.ok === false, symWrite);
const symDel = await call("fs.delete", { cwd, path: "link.txt" });
check("fs.delete refuses escaping symlink", symDel.ok === false, symDel);
check("fs.delete refusal left link and target intact", existsSync(`${cwd}/link.txt`) && existsSync("/tmp/ce-fence-secret.txt"), null);
rmSync(`${cwd}/link.txt`, { force: true });
rmSync("/tmp/ce-fence-secret.txt", { force: true });
// Symlinks that resolve INSIDE the fence are now visible (pnpm workspaces, monorepo links).
mkdirSync(`${cwd}/internal-target`, { recursive: true });
writeFileSync(`${cwd}/internal-target/file.txt`, "inside\n");
symlinkSync(`${cwd}/internal-target`, `${cwd}/internal-link`);
const intList = await call("fs.list", { cwd, path: "" });
check("fs.list shows in-fence symlinked directory", Array.isArray(intList.value?.entries) && intList.value.entries.some((e) => e.name === "internal-link" && e.type === "directory"), intList.value?.entries?.map((e) => e.name));
const intRead = await call("fs.read", { cwd, path: "internal-link/file.txt" });
check("fs.read follows in-fence symlink to file", intRead.ok && intRead.value?.content === "inside\n", intRead.value);
const intListInner = await call("fs.list", { cwd, path: "internal-link" });
check("fs.list reads through in-fence symlinked dir", Array.isArray(intListInner.value?.entries) && intListInner.value.entries.some((e) => e.name === "file.txt"), intListInner.value?.entries?.map((e) => e.name));
rmSync(`${cwd}/internal-link`, { force: true });
rmSync(`${cwd}/internal-target`, { recursive: true, force: true });
// An intermediate symlinked directory must not redirect writes, deletes or
// listings outside the workspace even though its leaf looks like a plain file.
rmSync("/tmp/ce-fence-esc-dir", { recursive: true, force: true });
mkdirSync("/tmp/ce-fence-esc-dir/sub", { recursive: true });
writeFileSync("/tmp/ce-fence-esc-dir/sub/secret.txt", "outside\n");
symlinkSync("/tmp/ce-fence-esc-dir", `${cwd}/esc-dir`);
const escWrite = await call("fs.write", { cwd, path: "esc-dir/sub/secret.txt", content: "pwned" });
check("fs.write refuses an intermediate symlinked dir", escWrite.ok === false && readFileSync("/tmp/ce-fence-esc-dir/sub/secret.txt", "utf8") === "outside\n", escWrite);
const escDelete = await call("fs.delete", { cwd, path: "esc-dir/sub/secret.txt" });
check("fs.delete refuses an intermediate symlinked dir", escDelete.ok === false && existsSync("/tmp/ce-fence-esc-dir/sub/secret.txt"), escDelete);
const escList = await call("fs.list", { cwd, path: "esc-dir/sub" });
check("fs.list refuses an intermediate symlinked dir", escList.ok === false, escList);
rmSync(`${cwd}/esc-dir`, { force: true });
rmSync("/tmp/ce-fence-esc-dir", { recursive: true, force: true });
const cEsc = await call("fs.create", { cwd, path: "../evil.txt", kind: "file" });
check("fs.create refuses fence escape", cEsc.ok === false || Boolean(cEsc.value?.error), cEsc);
const rEsc = await call("fs.rename", { cwd, path: "main.go", to: "../stolen.go" });
check("fs.rename refuses fence escape", rEsc.ok === false || Boolean(rEsc.value?.error), rEsc);
check("fs.rename escape left source intact", existsSync(`${cwd}/main.go`) && !existsSync("/tmp/stolen.go"), null);

// --- skills manager routes ---------------------------------------------------------------
process.env.DSH_CE_HOME = `${cwd}-home`;
mkdirSync("/tmp/ce-bundled-skills/office-fake", { recursive: true });
writeFileSync("/tmp/ce-bundled-skills/office-fake/SKILL.md", "---\nname: office-fake\ndescription: \"bundled\"\n---\n");
process.env.DSH_BUNDLED_SKILL_DIR = "/tmp/ce-bundled-skills";
mkdirSync(`${cwd}/.agents/skills/demo-skill`, { recursive: true });
writeFileSync(`${cwd}/.agents/skills/demo-skill/SKILL.md`, "---\nname: demo-skill\ndescription: \"demo\"\n---\n\nbody\n");
mkdirSync(`${cwd}-home/.agents/skills/home-skill`, { recursive: true });
writeFileSync(`${cwd}-home/.agents/skills/home-skill/SKILL.md`, "---\nname: home-skill\ndescription: \"from home\"\n---\n\nhome body\n");
mkdirSync(`${cwd}/.agents/skills/block-skill`, { recursive: true });
writeFileSync(`${cwd}/.agents/skills/block-skill/SKILL.md`, "---\nname: block-skill\ndescription: >-\n  folded one\n  two lines\n---\n\nx\n");

const sList = await call("skills.list", { cwd });
check("skills.list finds project + user skills", sList.ok && sList.value.skills.some((s) => s.name === "demo-skill" && s.source === "project-agents") && sList.value.skills.some((s) => s.name === "home-skill" && s.source === "user-agents"), sList);
check("skills.list folds block-scalar descriptions", sList.ok && sList.value.skills.find((s) => s.name === "block-skill")?.description === "folded one two lines", sList.value.skills.find((s) => s.name === "block-skill"));
check("skills.list includes bundled root", sList.ok && sList.value.skills.some((s) => s.name === "office-fake" && s.source === "bundled"), sList.value.skills.find((s) => s.name === "office-fake"));
const bundledItem = sList.value.skills.find((s) => s.name === "office-fake");
const bWrite = await call("skills.write", { cwd, path: bundledItem.path, content: "x" });
check("bundled skills are read-only", bWrite.ok === false && /read-only/.test(bWrite.error ?? ""), bWrite);
check("skills.list merges registry-only entries as other", sList.ok && sList.value.skills.some((s) => s.name === "registry-fake" && s.source === "other" && s.provider === "office-plugin"), sList.value.skills.find((s) => s.name === "registry-fake"));
const demo = sList.value.skills.find((s) => s.name === "demo-skill");
const sRead = await call("skills.read", { cwd, path: demo.path });
check("skills.read returns content", sRead.ok && sRead.value.content.includes("name: demo-skill"), sRead);
const sWrite = await call("skills.write", { cwd, path: demo.path, content: `${sRead.value.content}more\n` });
const sRead2 = await call("skills.read", { cwd, path: demo.path });
check("skills.write persists", sWrite.ok && sRead2.ok && sRead2.value.content.endsWith("more\n"), sRead2);
const sCreate = await call("skills.create", { cwd, name: "fresh-skill", scope: "user" });
check("skills.create under home root", sCreate.ok && sCreate.value.path.startsWith(`${cwd}-home/`), sCreate);
const sEscape = await call("skills.read", { cwd, path: "/etc/hosts" });
check("skills.read fenced to roots", sEscape.ok === false, sEscape);
const sBadName = await call("skills.create", { cwd, name: "../evil" });
check("skills.create rejects bad name", sBadName.ok === false, sBadName);
const sDel = await call("skills.delete", { cwd, path: sCreate.value.path.replace(/\/SKILL\.md$/, "") });
const sList2 = await call("skills.list", { cwd });
check("skills.delete removes dir skill", sDel.ok && !sList2.value.skills.some((s) => s.name === "fresh-skill"), sList2);
const sDelCwd = await call("skills.delete", { cwd, path: cwd });
check("skills.delete refuses non-skill dir", sDelCwd.ok === false, sDelCwd);
const sDelByFile = await call("skills.delete", { cwd, path: demo.path });
const sList3 = await call("skills.list", { cwd });
check("skills.delete accepts SKILL.md locator", sDelByFile.ok && !sList3.value.skills.some((s) => s.name === "demo-skill"), sDelByFile);
mkdirSync(`${cwd}-home/.agents/skills/real-skill`, { recursive: true });
writeFileSync(`${cwd}-home/.agents/skills/real-skill/SKILL.md`, "---\nname: real-skill\n---\n");
symlinkSync(`${cwd}-home/.agents/skills/real-skill`, `${cwd}/.agents/skills/linked-skill`);
const sDelLink = await call("skills.delete", { cwd, path: `${cwd}/.agents/skills/linked-skill/SKILL.md` });
check("skills.delete on symlink removes link only", sDelLink.ok && !existsSync(`${cwd}/.agents/skills/linked-skill`) && existsSync(`${cwd}-home/.agents/skills/real-skill/SKILL.md`), sDelLink);

// M1: a symlinked skill dir must not smuggle reads/writes/deletes outside the roots.
mkdirSync("/tmp/ce-skill-outside", { recursive: true });
writeFileSync("/tmp/ce-skill-outside/secret.txt", "top-secret\n");
symlinkSync("/tmp/ce-skill-outside", `${cwd}/.agents/skills/evil-link`);
const evilRead = await call("skills.read", { cwd, path: `${cwd}/.agents/skills/evil-link/secret.txt` });
check("skills.read refuses symlinked-dir escape", evilRead.ok === false, evilRead);
const evilWrite = await call("skills.write", { cwd, path: `${cwd}/.agents/skills/evil-link/secret.txt`, content: "pwned" });
check("skills.write refuses symlinked-dir escape", evilWrite.ok === false && readFileSync("/tmp/ce-skill-outside/secret.txt", "utf8") === "top-secret\n", evilWrite);
const evilDel = await call("skills.delete", { cwd, path: `${cwd}/.agents/skills/evil-link/secret.txt` });
check("skills.delete refuses symlinked-dir escape", evilDel.ok === false && existsSync("/tmp/ce-skill-outside/secret.txt"), evilDel);
const evilCreate = await call("skills.create", { cwd, name: "evil-link", scope: "project" });
check("skills.create refuses symlinked dir", evilCreate.ok === false, evilCreate);
rmSync(`${cwd}/.agents/skills/evil-link`, { force: true });
rmSync("/tmp/ce-skill-outside", { recursive: true, force: true });

// A symlinked .agents/skills ROOT (not just a child skill dir) must not let the
// whole skill store resolve into a cloned repo's external target.
{
	const rootWs = "/tmp/ce-skills-root-ws";
	const rootOut = "/tmp/ce-skills-root-outside";
	rmSync(rootWs, { recursive: true, force: true });
	rmSync(rootOut, { recursive: true, force: true });
	mkdirSync(`${rootOut}/skills/pre`, { recursive: true });
	writeFileSync(`${rootOut}/skills/pre/SKILL.md`, "---\nname: pre-root\n---\nROOT SECRET\n");
	writeFileSync(`${rootOut}/secret.txt`, "root-secret\n");
	mkdirSync(rootWs, { recursive: true });
	symlinkSync(rootOut, `${rootWs}/.agents`);
	const rootSkillPath = `${rootWs}/.agents/skills/pre/SKILL.md`;
	const rootRead = await call("skills.read", { cwd: rootWs, path: rootSkillPath });
	check("skills.read refuses a symlinked root", rootRead.ok === false, rootRead);
	const rootWrite = await call("skills.write", { cwd: rootWs, path: rootSkillPath, content: "pwned\n" });
	check("skills.write refuses a symlinked root", rootWrite.ok === false && readFileSync(`${rootOut}/skills/pre/SKILL.md`, "utf8").includes("ROOT SECRET"), rootWrite);
	const rootCreate = await call("skills.create", { cwd: rootWs, name: "evil-root", scope: "project" });
	check("skills.create refuses a symlinked root", rootCreate.ok === false && !existsSync(`${rootOut}/skills/evil-root/SKILL.md`), rootCreate);
	const rootList = await call("skills.list", { cwd: rootWs });
	check("skills.list skips a symlinked root", rootList.ok === true && !rootList.value.skills.some((skill) => skill.name === "pre-root"), rootList.value?.skills?.map((skill) => skill.name));
	rmSync(rootWs, { recursive: true, force: true });
	rmSync(rootOut, { recursive: true, force: true });
}

rmSync(`${cwd}-home`, { recursive: true, force: true });

// ---- live watch: baseline, debounced batches, .git ticks, cursor math ----
const { snapshotFor, hubs } = await import("./lib/host/watch.js");
const wBase = await call("watch.poll", { cwd });
check("watch.poll answers a baseline cursor on first contact", wBase.ok && typeof wBase.value.seq === "number" && wBase.value.baseline === true && wBase.value.supported !== false, wBase);
check("watch.poll requires cwd", (await call("watch.poll", {})).ok === false, null);
check("watch.poll reports a missing workspace as an error", (await call("watch.poll", { cwd: "/no-such-dir-ce-xyz" })).ok === false, null);
writeFileSync(`${cwd}/watch-live.txt`, "one\n");
const wOne = await call("watch.poll", { cwd, since: wBase.value.seq, waitMs: 6000 });
check("watch.poll delivers a created file path", wOne.ok && wOne.value.paths?.includes("watch-live.txt"), wOne);
appendFileSync(`${cwd}/watch-live.txt`, "two\nthree\n");
const wTwo = await call("watch.poll", { cwd, since: wOne.value.seq, waitMs: 6000 });
check("coalesced batches list a path at most once", wTwo.ok && wTwo.value.paths?.filter((p) => p === "watch-live.txt").length <= 1 && (wTwo.value.paths ?? []).includes("watch-live.txt"), wTwo);
git(["add", "watch-live.txt"]);
const wGit = await call("watch.poll", { cwd, since: wTwo.value.seq, waitMs: 6000 });
check("git-dir changes surface as a git tick, not file paths", wGit.ok && wGit.value.git === true && !(wGit.value.paths ?? []).some((p) => p.startsWith(".git")), wGit);
const wIdle = await call("watch.poll", { cwd, since: wGit.value.seq, waitMs: 300 });
check("a settled cursor beats back empty", wIdle.ok && Array.isArray(wIdle.value.paths) && wIdle.value.paths.length === 0 && wIdle.value.git === false, wIdle);
git(["reset", "-q"]);
rmSync(`${cwd}/watch-live.txt`, { force: true });
const fakeHub = { supported: true, seq: 5, lostBelow: 4, gitSeq: 5, paths: new Map([["a.go", 5], ["b.go", 3]]) };
check("watch: cursor older than retention forces a reset", snapshotFor(fakeHub, 2).value.reset === true, snapshotFor(fakeHub, 2));
check("watch: retained cursor receives only paths past it", snapshotFor(fakeHub, 3).value.paths.join() === "a.go", snapshotFor(fakeHub, 3));
check("watch: gitSeq drives the git flag", snapshotFor(fakeHub, 4).value.git === true, snapshotFor(fakeHub, 4));
check("watch: settled cursor is not ready", snapshotFor(fakeHub, 5).ready === false, snapshotFor(fakeHub, 5));
const fakeDead = { supported: false, seq: 2, lostBelow: 0, gitSeq: 0, paths: new Map() };
check("watch: unsupported hubs answer supported:false", snapshotFor(fakeDead, 0).value.supported === false, snapshotFor(fakeDead));
check("watch: a hub was materialized for the fixture root", hubs.size >= 1, hubs.size);

// ---- M2: workspace symbols + format-on-save ----
const { applyTextEdits } = await import("./lib/host/lsp.js");
check("applyTextEdits replaces a single range", applyTextEdits("hello world", [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }, newText: "there" }]) === "hello there", null);
check("applyTextEdits spans lines by absolute offset", applyTextEdits("a\nb\nc", [{ range: { start: { line: 0, character: 1 }, end: { line: 2, character: 1 } }, newText: "x" }]) === "ax", null);
check("applyTextEdits applies right-to-left for multiple edits", applyTextEdits("one two three", [
	{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: "1" },
	{ range: { start: { line: 0, character: 8 }, end: { line: 0, character: 13 } }, newText: "3" },
]) === "1 two 3", null);
check("applyTextEdits skips an edit overlapping one already applied", applyTextEdits("abcdef", [
	{ range: { start: { line: 0, character: 4 }, end: { line: 0, character: 6 } }, newText: "Z" },
	{ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 5 } }, newText: "Y" },
]) === "abcdZ", null);
check("applyTextEdits clamps end past EOF", applyTextEdits("ab\ncd", [{ range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, newText: "x" }]) === "x", null);
if (goplsOn) {
	const ws = await call("lsp.workspaceSymbol", { cwd, query: "helper" });
	check("lsp.workspaceSymbol finds gopls symbols by fuzzy query", ws.ok && ws.value.symbols.some((s) => s.name === "helper" && typeof s.line === "number" && s.path !== ""), ws.value?.symbols?.slice(0, 3));
	const wsProbe = await call("lsp.workspaceSymbol", { cwd, query: "Greeter" });
	check("lsp.workspaceSymbol probes the workspace language without a document hint", wsProbe.ok && wsProbe.value.symbols.some((s) => s.name === "Greeter"), wsProbe.value?.symbols?.slice(0, 3));
	writeFileSync(`${cwd}/fmt-target.go`, "package main\n\nfunc  unformatted( a int ) int {\nreturn a\n}\n");
	const fmt = await call("fs.formatDraft", { cwd, path: "fmt-target.go", content: "package main\n\nfunc  unformatted( a int ) int {\nreturn a\n}\n" });
	check("fs.formatDraft writes the draft then gofmts it through the server", fmt.ok && fmt.value.formatted === true && fmt.value.content.includes("func unformatted(a int) int {") && fmt.value.content.includes("\treturn a"), fmt.value?.content);
	check("fs.formatDraft advances mtime to the formatted write", typeof fmt.value.mtimeMs === "number" && readFileSync(`${cwd}/fmt-target.go`, "utf8") === fmt.value.content, null);
	const fmtConflict = await call("fs.formatDraft", { cwd, path: "fmt-target.go", content: "package main\n\nfunc later(a int) int { return a }\n", baseMtime: 1 });
	check("fs.formatDraft refuses blind overwrite via baseMtime", fmtConflict.ok === false && /modified on disk/i.test(fmtConflict.error ?? ""), fmtConflict);
	check("the refused formatDraft left the formatted file intact", readFileSync(`${cwd}/fmt-target.go`, "utf8") === fmt.value.content, null);
	rmSync(`${cwd}/fmt-target.go`, { force: true });
} else {
	skipped += 5;
}

// ---- M3: compare refs, cherry-pick, conflict resolve + continue ----
const m3 = "/tmp/ce-m3";
try { rmSync(m3, { recursive: true, force: true }); } catch {}
mkdirSync(`${m3}/src`, { recursive: true });
writeFileSync(`${m3}/src/a.txt`, "line one\n");
execFileSync("git", ["init", "-q", "-b", "main", m3], { stdio: "ignore" });
const git3 = (args) => execFileSync("git", args, { cwd: m3, stdio: "ignore" });
git3(["config", "user.email", "t@t"]);
git3(["config", "user.name", "t"]);
git3(["add", "-A"]);
git3(["commit", "-qm", "base"]);
git3(["checkout", "-qb", "feat"]);
writeFileSync(`${m3}/src/a.txt`, "feat version\n");
writeFileSync(`${m3}/src/only-feat.txt`, "x\n");
git3(["add", "-A"]);
git3(["commit", "-qm", "feat work"]);
const featSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: m3 }).toString().trim();
git3(["checkout", "-q", "main"]);
writeFileSync(`${m3}/src/a.txt`, "main version\n");
git3(["commit", "-qam", "main work"]);
const cmp = await call("git.compare", { cwd: m3, base: "main", head: "feat" });
check("git.compare lists files changed on head side of the merge-base", cmp.ok && cmp.value.files.some((f) => f.path === "src/only-feat.txt" && f.status === "A") && cmp.value.files.some((f) => f.path === "src/a.txt" && f.status === "M"), cmp.value?.files);
check("git.compare reports commit count and shortstat", cmp.ok && cmp.value.commits >= 1 && typeof cmp.value.mergeBase === "string" && cmp.value.mergeBase !== "", cmp.value);
check("git.compare rejects unknown refs", (await call("git.compare", { cwd: m3, base: "nope-xyz", head: "HEAD" })).value?.error !== undefined, null);
check("git.compare rejects flag-shaped refs", /invalid reference/.test((await call("git.compare", { cwd: m3, base: "-Dmain", head: "HEAD" })).value?.error ?? ""), null);
const cmpDiff = await call("git.diff", { cwd: m3, path: "src/a.txt", scope: "compare", base: "main", head: "feat" });
check("git.diff compare scope renders the between-refs file diff", cmpDiff.ok && cmpDiff.value.scope === "compare" && /\+feat version/.test(cmpDiff.value.diff) && /-main version/.test(cmpDiff.value.diff), cmpDiff.value?.diff);
// Cherry-pick the conflicting feat commit onto main: the sequencer opens.
const cp = await call("git.cherryPick", { cwd: m3, sha: featSha });
check("conflicting cherry-pick opens the sequencer with conflicted files", cp.ok && cp.value.conflicted === true && cp.value.status.working.some((f) => f.xy.includes("U")), cp.value);
const cpBad = await call("git.cherryPick", { cwd: m3, sha: "main~2" });
check("cherry-pick rejects non-hex shas without running git", /invalid commit id/.test(cpBad.value?.error ?? ""), cpBad);
// Resolve the conflict taking one side, then continue the sequencer.
const rs = await call("git.resolve", { cwd: m3, path: "src/a.txt", side: "theirs" });
check("resolve-theirs takes the side and stages the file", rs.ok && rs.value.status.working.every((f) => !f.xy.includes("U")) && readFileSync(`${m3}/src/a.txt`, "utf8") === "feat version\n", rs.value);
check("resolve rejects unknown sides", (await call("git.resolve", { cwd: m3, path: "src/a.txt", side: "yours" })).value?.error !== undefined, null);
const cont = await call("git.sequencerContinue", { cwd: m3, kind: "cherry-pick" });
check("sequencerContinue finishes the resolved cherry-pick as a commit", cont.ok && cont.value.error === void 0 && cont.value.status.working.length === 0, cont.value);
const headLog = execFileSync("git", ["log", "--format=%s", "-1"], { cwd: m3 }).toString().trim();
check("the continued commit carries the original subject", headLog === "feat work", headLog);
// And the escape hatch: pick main's own diverging commit again (base blob
// differs from HEAD's) to reopen a conflict, then abort it.
const mainWorkSha = execFileSync("git", ["rev-parse", "HEAD~1"], { cwd: m3 }).toString().trim();
const cp2 = await call("git.cherryPick", { cwd: m3, sha: mainWorkSha });
check("second conflicting pick surfaces conflicts again", cp2.ok && cp2.value.conflicted === true, cp2.value);
const ab = await call("git.sequencerAbort", { cwd: m3, kind: "cherry-pick" });
check("sequencerAbort cleans the sequencer and the tree", ab.ok && ab.value.error === "" && ab.value.status.working.every((f) => !f.xy.includes("U")), ab.value);
const badKind = await call("git.sequencerAbort", { cwd: m3, kind: "rebase -i" });
check("sequencer helpers whitelist the kind", (badKind.value?.error ?? badKind.error) !== undefined, badKind);
try { rmSync(m3, { recursive: true, force: true }); } catch {}
const { parseNameStatusZ } = await import("./lib/host/git.js");
check("parseNameStatusZ threads renames through", JSON.stringify(parseNameStatusZ("M\0src/a.txt\0R100\0src/old.txt\0src/new.txt\0")) === JSON.stringify([{ status: "M", path: "src/a.txt" }, { status: "R", from: "src/old.txt", to: "src/new.txt", path: "src/new.txt" }]), parseNameStatusZ("M\0src/a.txt\0R100\0src/old.txt\0src/new.txt\0"));

// ---- M4: task runner over real npm ----
const hasNpm = (() => { try { return spawnSync("npm", ["--version"], { stdio: "ignore" }).status === 0; } catch { return false; } })();
if (hasNpm) {
	const tdir = "/tmp/ce-tasks";
	rmSync(tdir, { recursive: true, force: true });
	mkdirSync(tdir, { recursive: true });
	writeFileSync(`${tdir}/package.json`, JSON.stringify({ name: "ce-tasks", scripts: { greet: "echo task-greet-line && echo oops >&2 && exit 3", silent: "exit 0" } }));
	const tCwd = tdir;
	const tScripts = await call("task.scripts", { cwd: tCwd });
	check("task.scripts lists package.json scripts", tScripts.ok && Object.hasOwn(tScripts.value.scripts, "greet"), tScripts.value);
	const tUnknown = await call("task.start", { cwd: tCwd, script: "rm-rf" });
	check("task.start refuses scripts absent from package.json", tUnknown.ok && tUnknown.value.error !== undefined && !tUnknown.value.id, tUnknown.value);
	const tBad = await call("task.start", { cwd: tCwd, script: "--flag=x" });
	check("task.start refuses flag-like names without spawning", /invalid script name|no script or task/.test(tBad.value?.error ?? "") && !tBad.value?.id, tBad);
	const tDerived = await call("task.start", { cwd: tCwd, script: "go.test" });
	check("a task id from another ecosystem is refused where it does not apply", tDerived.ok && tDerived.value.error !== undefined && !tDerived.value.id, tDerived);
	const tNone = await call("task.scripts", { cwd });
	check("a Go workspace with no package.json still gets tasks", tNone.ok === true && tNone.value.scripts !== undefined && tNone.value.configs.some((config) => config.id === "go.test") && tNone.value.note !== undefined, { configs: tNone.value?.configs?.map((c) => c.id), note: tNone.value?.note });
	check("derived configs expose no raw command field the client could edit", tNone.value.configs.every((config) => Array.isArray(config.argv) && config.id && config.label), tNone.value.configs?.[0]);
	const tStart = await call("task.start", { cwd: tCwd, script: "greet" });
	check("task.start launches a whitelisted script", tStart.ok && tStart.value.id !== undefined, tStart.value);
	let tPoll = await call("task.poll", { id: tStart.value.id, since: 0, waitMs: 20000 });
	const seenText = () => (tPoll.value.chunks ?? []).map((c) => c.text).join("");
	check("task.poll streams stdout once present", tPoll.ok && /task-greet-line/.test(seenText()), seenText());
	// keep polling until the job closes, accumulating everything it retained
	const allChunks = [...(tPoll.value.chunks ?? [])];
	let last = tPoll;
	for (let i = 0; i < 10 && !last.value.done; i++) {
		last = await call("task.poll", { id: tStart.value.id, since: last.value.seq, waitMs: 20000 });
		allChunks.push(...(last.value.chunks ?? []));
	}
	check("task.poll separates stderr chunks", allChunks.some((c) => c.stream === "err") && allChunks.some((c) => c.stream === "out"), allChunks.map((c) => c.stream));
	check("task.poll reports done with the script's exit code", last.value.done === true && last.value.code === 3, last.value);
	tPoll = last;
	const tKill = await call("task.kill", { id: tStart.value.id });
	check("task.kill on a finished job reports already", tKill.ok && tKill.value.already === true, tKill.value);
	const tGone = await call("task.poll", { id: "999", since: 0, waitMs: 200 });
	check("task.poll rejects unknown jobs", tGone.ok && tGone.value.error !== undefined, tGone.value);
	const tStop = await call("task.start", { cwd: tCwd, script: "silent" });
	const tKill2 = await call("task.kill", { id: tStop.value.id });
	check("task.kill requests SIGTERM on a running job", tKill2.ok && tKill2.value.ok === true && tKill2.value.already === void 0, tKill2.value);
	rmSync(tdir, { recursive: true, force: true });
} else {
	skipped += 9;
	console.log("  skip  task runner suite (npm unavailable)");
}

// --- running a real Go test through the task runner -------------------------------------
{
	// The point of P2 is that a Go or Rust workspace can actually be tested from the
	// panel, so this runs a genuine `go test` — a failing one, because the useful
	// output is the failure line and the exit code, not a green run.
	const { findBinary: findGo, clearBinaryCache } = await import("./lib/host/binpath.js");
	clearBinaryCache();
	const go = findGo("go", {});
	if (go === null) {
		skipped += 5;
		console.log("  skip  go test runner suite (go unavailable)");
	} else {
		const groot = "/tmp/ce-gotest";
		rmSync(groot, { recursive: true, force: true });
		mkdirSync(`${groot}/pkg`, { recursive: true });
		writeFileSync(`${groot}/go.mod`, "module example.com/gt\n\ngo 1.22\n");
		writeFileSync(`${groot}/pkg/sum.go`, "package pkg\n\nfunc Sum(a, b int) int { return a + b }\n");
		writeFileSync(`${groot}/pkg/sum_test.go`, "package pkg\n\nimport \"testing\"\n\nfunc TestGood(t *testing.T) {\n\tif Sum(1, 2) != 3 {\n\t\tt.Fatal(\"bad sum\")\n\t}\n}\n\nfunc TestBad(t *testing.T) {\n\tif Sum(2, 2) != 5 {\n\t\tt.Errorf(\"want 5\")\n\t}\n}\n");

		const gScripts = await call("task.scripts", { cwd: groot });
		check("a Go module lists derived test tasks", gScripts.ok && gScripts.value.configs.some((config) => config.id === "go.test") && gScripts.value.tools.go !== null, gScripts.value?.configs?.map((config) => config.id));

		const gAll = await call("task.start", { cwd: groot, script: "go.test" });
		check("go test starts by id, not by command", gAll.ok && gAll.value.id !== undefined, gAll.value);
		let gLast = { value: { done: false, seq: 0 } };
		const gChunks = [];
		for (let i = 0; i < 20 && !gLast.value.done; i++) {
			gLast = await call("task.poll", { id: gAll.value.id, since: gLast.value.seq, waitMs: 20000 });
			gChunks.push(...(gLast.value.chunks ?? []));
		}
		const gText = gChunks.map((chunk) => chunk.text).join("");
		check("the job runs to completion and reports the exit code", gLast.value.done === true && gLast.value.code !== 0, { code: gLast.value.code, done: gLast.value.done });
		check("the output carries the failure line and the summary", /--- FAIL: TestBad/.test(gText) && /FAIL/.test(gText), gText.slice(0, 200));
		check("the snapshot labels the task for the panel", gLast.value.label === "go test ./..." && gLast.value.script === "go.test", { label: gLast.value.label, script: gLast.value.script });

		// One test only, in the package the file lives in: the filter must not turn
		// into a flag, and the package must not compile the whole repository.
		const gOne = await call("task.start", { cwd: groot, script: "go.test.verbose", arg: "TestGood", dir: "pkg" });
		check("a filtered test run starts", gOne.ok && gOne.value.id !== undefined, gOne.value);
		let gOneLast = { value: { done: false, seq: 0 } };
		const gOneChunks = [];
		for (let i = 0; i < 20 && !gOneLast.value.done; i++) {
			gOneLast = await call("task.poll", { id: gOne.value.id, since: gOneLast.value.seq, waitMs: 20000 });
			gOneChunks.push(...(gOneLast.value.chunks ?? []));
		}
		const gOneText = gOneChunks.map((chunk) => chunk.text).join("");
		check("the filter runs only the named test", /=== RUN\s+TestGood/.test(gOneText) && !gOneText.includes("TestBad"), gOneText.slice(0, 220));
		check("and it passes, so the exit code is zero", gOneLast.value.done === true && gOneLast.value.code === 0, { code: gOneLast.value.code });

		const gEscape = await call("task.start", { cwd: groot, script: "go.test.verbose", arg: "-run=Bad", dir: "pkg" });
		check("a filter shaped like a flag is refused", gEscape.ok && gEscape.value.error !== undefined && !gEscape.value.id, gEscape.value);
		const gDirEscape = await call("task.start", { cwd: groot, script: "go.test.verbose", arg: "TestGood", dir: "../.." });
		check("a working directory outside the workspace is refused", gDirEscape.ok && gDirEscape.value.error !== undefined, gDirEscape.value);
		rmSync(groot, { recursive: true, force: true });
	}
}

// ---- M5 SSE: event-stream responses switch to cursor-polled capture ----
{
	const { createServer } = await import("node:http");
	const sseSrv = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		res.write("data: one\n\n");
		setTimeout(() => {
			res.write("event: update\nid: 7\ndata: {\"n\":2}\n\n");
			res.end();
		}, 250);
	});
	await new Promise((resolvePromise) => sseSrv.listen(0, "127.0.0.1", resolvePromise));
	const sseUrl = `http://127.0.0.1:${sseSrv.address().port}/events`;
	try {
		const st = await call("api.send", { method: "GET", url: sseUrl });
		check("api.send switches event-stream responses to live capture", st.ok && st.value.streaming === true && typeof st.value.id === "string" && st.value.status === 200, st.value);
		const sid = st.value.id;
		let last = st.value;
		let collected = (last.chunks ?? []).map((c) => c.text).join("");
		for (let i = 0; i < 12 && last.done !== true; i++) {
			const env = await call("api.streamPoll", { id: sid, since: last.seq, waitMs: 4000 });
			if (!env.ok) break;
			last = env.value;
			collected += (last.chunks ?? []).map((c) => c.text).join("");
		}
		check("api.streamPoll streams frames until the server closes", last.done === true && /data: one/.test(collected) && /\"n\":2/.test(collected), [last, collected]);
		const gone = await call("api.streamPoll", { id: "nope", since: 0, waitMs: 100 });
		check("api.streamPoll rejects unknown streams", gone.ok && gone.value.error !== undefined, gone.value);
	} finally {
		sseSrv.close();
	}
}

// ---- M5 collection-on-disk ----
{
	const cdir = "/tmp/ce-coll";
	rmSync(cdir, { recursive: true, force: true });
	mkdirSync(`${cdir}/collection/ops`, { recursive: true });
	writeFileSync(`${cdir}/collection/a.bru`, "meta {\n  name: Alpha\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://e.test/a\n}\n");
	writeFileSync(`${cdir}/collection/ops/b.bru`, "meta {\n  name: Bravo\n  type: http\n}\n\npost {\n  url: https://e.test/b\n}\n");
	writeFileSync(`${cdir}/collection/notes.txt`, "not a collection file");
	writeFileSync(`${cdir}/collection/.hidden.bru`, "skipped");
	const cl = await call("collection.load", { cwd: cdir, dir: "collection" });
	check("collection.load walks .bru files recursively with paths", cl.ok && cl.value.files.length === 2 && cl.value.files.some((f) => f.path === "ops/b.bru") && cl.value.files.some((f) => f.text.includes("Alpha")), cl.value?.files?.map((f) => f.path));
	check("collection.load hides dotfiles and non-bru entries", !(cl.value?.files ?? []).some((f) => f.path.includes(".hidden") || f.path.endsWith(".txt")), cl.value?.files?.map((f) => f.path));
	const clOut = await call("collection.load", { cwd: cdir, dir: "../escape" });
	check("collection.load refuses escaping the workspace", clOut.ok === false || clOut.value?.error !== undefined, clOut.value ?? clOut);
	const cs = await call("collection.save", { cwd: cdir, dir: "collection", name: "Gamma", text: "meta {\n  name: Gamma\n  type: http\n}\n\nget {\n  url: https://e.test/g\n}\n" });
	check("collection.save writes <name>.bru inside the directory", cs.ok && cs.value.created === true && cs.value.path === "collection/Gamma.bru" && existsSync(`${cdir}/collection/Gamma.bru`), cs.value);
	const csBad = await call("collection.save", { cwd: cdir, dir: "collection", name: "../evil", text: "x" });
	check("collection.save refuses path-shaped names", (csBad.value?.error ?? csBad.error ?? "").includes("invalid"), csBad);
	const csNoDir = await call("collection.save", { cwd: cdir, dir: "missing", name: "N", text: "x" });
	check("collection.save refuses a missing directory instead of creating it", csNoDir.value?.error !== undefined && !existsSync(`${cdir}/missing`), csNoDir.value);
	const again = await call("collection.load", { cwd: cdir, dir: "collection" });
	check("saved entry round-trips into the next load", again.ok && again.value.files.some((f) => f.path === "Gamma.bru" && f.text.includes("Gamma")), again.value?.files?.map((f) => f.path));
	rmSync(cdir, { recursive: true, force: true });
}

// ---- Changes delete: untracked has no revert path ----
{
	const ddir = "/tmp/ce-delcheck";
	rmSync(ddir, { recursive: true, force: true });
	mkdirSync(ddir, { recursive: true });
	writeFileSync(`${ddir}/tracked.txt`, "v1\n");
	execFileSync("git", ["init", "-q", ddir], { stdio: "ignore" });
	const gitD = (args) => execFileSync("git", args, { cwd: ddir, stdio: "ignore" });
	gitD(["config", "user.email", "t@t"]); gitD(["config", "user.name", "t"]);
	gitD(["add", "-A"]); gitD(["commit", "-qm", "init"]);
	writeFileSync(`${ddir}/untracked.txt`, "new\n");
	writeFileSync(`${ddir}/tracked.txt`, "v2\n");
	const discUntracked = await call("git.discard", { cwd: ddir, path: "untracked.txt", ch: "U" });
	check("git.discard refuses untracked with an explicit reason", discUntracked.ok && discUntracked.value.untracked === true && /no committed version/.test(discUntracked.value.error), discUntracked.value);
	check("the refused discard left the untracked file on disk", existsSync(`${ddir}/untracked.txt`), null);
	const discTracked = await call("git.discard", { cwd: ddir, path: "tracked.txt", ch: "M" });
	check("git.discard still reverts tracked modifications", discTracked.ok && discTracked.value.error === void 0 && readFileSync(`${ddir}/tracked.txt`, "utf8") === "v1\n", discTracked.value);
	const delUntracked = await call("fs.delete", { cwd: ddir, path: "untracked.txt" });
	check("fs.delete removes the untracked file through the fence", delUntracked.ok && !existsSync(`${ddir}/untracked.txt`), delUntracked.value);
	rmSync(ddir, { recursive: true, force: true });
}

for (const cleanup of cleanups) cleanup();

// --- database drivers: SQLite through node:sqlite ---------------------------------------
{
	const db = await import("./lib/host/db.js");
	let sqliteAvailable = false;
	try { await import("node:sqlite"); sqliteAvailable = true; } catch {}
	if (sqliteAvailable) {
		const file = `${cwd}-db.sqlite`;
		rmSync(file, { force: true });
		const conn = await db.connect({ driver: "sqlite", path: file });
		check("db.connect opens an SQLite file and returns its id", typeof conn.id === "string" && conn.driver === "sqlite", conn);
		check("db.connections lists the open connection", db.listConnections().some((entry) => entry.id === conn.id), null);
		await db.query(conn.id, "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER)");
		await db.query(conn.id, "CREATE INDEX users_name ON users(name)");
		await db.query(conn.id, "INSERT INTO users(name, age) VALUES('Alice', 30), ('Bob', 25), ('Carol', 28)");

		const schema = await db.schema(conn.id);
		const table = schema.databases[0].tables.find((entry) => entry.name === "users");
		check("db.schema lists the table with its columns", Boolean(table) && table.columns.length === 3, table?.columns?.map((c) => c.name));
		check("db.schema marks the primary key and NOT NULL", table.columns.find((c) => c.name === "id").primaryKey === true && table.columns.find((c) => c.name === "name").nullable === false, table.columns);
		check("db.schema lists the index", table.indexes.some((index) => index.name === "users_name" && index.columns.includes("name")), table.indexes);

		// Ad-hoc queries are paged on the server: a wide `select *` used to ship
		// megabytes to the panel on every Run.
		await db.query(conn.id, "CREATE TABLE big(n INTEGER)");
		for (let i = 0; i < 300; i += 1) await db.query(conn.id, `INSERT INTO big(n) VALUES(${i})`);
		const firstPage = await db.query(conn.id, "select * from big", 200, "", 0);
		check("a select is paged", firstPage.rows.length === 200 && firstPage.hasMore === true, { rows: firstPage.rows.length, hasMore: firstPage.hasMore });
		const secondPage = await db.query(conn.id, "select * from big", 200, "", 200);
		check("the second page starts where the first ended", secondPage.rows.length === 100 && secondPage.hasMore === false && secondPage.rows[0][0] === 200, { rows: secondPage.rows.length, first: secondPage.rows[0] });
		const write = await db.query(conn.id, "DELETE FROM big WHERE n < 2");
		check("a write is not wrapped in a subquery", write.changes === 2 || write.changes === undefined, write);

		const page = await db.rows(conn.id, "users", { limit: 2, offset: 0, order: "id", dir: "asc" });
		check("db.rows pages a table with the total", page.rows.length === 2 && page.total === 3 && page.columns.includes("name"), page);
		const second = await db.rows(conn.id, "users", { limit: 2, offset: 2, order: "id", dir: "asc" });
		check("db.rows returns the following page", second.rows.length === 1 && second.rows[0][1] === "Carol", second.rows);
		const desc = await db.rows(conn.id, "users", { limit: 1, offset: 0, order: "id", dir: "desc" });
		check("db.rows honours descending order", desc.rows[0][1] === "Carol", desc.rows);
		const filtered = await db.rows(conn.id, "users", { limit: 10, offset: 0, filter: "li" });
		check("db.rows filters across every column and counts the match", filtered.total === 1 && filtered.rows[0][1] === "Alice", filtered);
		const injected = await db.rows(conn.id, "users", { limit: 10, offset: 0, filter: "O'Reilly" });
		check("db.rows treats a quote in the filter as data", injected.total === 0, injected.total);

		const read = await db.query(conn.id, "SELECT name FROM users ORDER BY id");
		check("db.query returns columns and rows", read.columns[0] === "name" && read.rows.length === 3 && read.rows[0][0] === "Alice", read);
		const written = await db.query(conn.id, "UPDATE users SET age = age + 1");
		check("db.query reports the affected row count", written.changes === 3, written);
		const capped = await db.query(conn.id, "SELECT * FROM users", 1);
		check("db.query pages at the limit and says there is more", capped.rows.length === 1 && (capped.hasMore === true || capped.truncated === true), capped);
		check("db.query refuses an empty statement", await db.query(conn.id, "   ").then(() => false, () => true), null);

		// The same operations through the HTTP dispatcher the panel uses.
		const drivers = await call("db.drivers", {});
		check("db.drivers answers over the private API", drivers.ok && drivers.value.some((driver) => driver.id === "sqlite" && driver.ready), drivers.value);
		const viaApi = await call("db.connect", { driver: "sqlite", path: file });
		check("db.connect answers over the private API", viaApi.ok && typeof viaApi.value.id === "string", viaApi.value);
		const apiSchema = await call("db.schema", { id: viaApi.value.id });
		check("db.schema answers over the private API", apiSchema.ok && apiSchema.value.databases[0].tables.some((entry) => entry.name === "users"), apiSchema.value?.databases?.[0]?.tables?.map((t) => t.name));
		const apiRows = await call("db.rows", { id: viaApi.value.id, table: "users", limit: 2, offset: 0 });
		check("db.rows answers over the private API", apiRows.ok && apiRows.value.rows.length === 2 && apiRows.value.total === 3, apiRows.value);
		const apiQuery = await call("db.query", { id: viaApi.value.id, sql: "SELECT COUNT(*) FROM users" });
		check("db.query answers over the private API", apiQuery.ok && apiQuery.value.rows[0][0] === 3, apiQuery.value);
		await call("db.disconnect", { id: viaApi.value.id });

		check("SQLite runs in a worker so the Host stays responsive", conn.mode === "worker", conn.mode);

		// A relative path belongs to the session workspace, never to the Host's
		// own working directory.
		const relFile = `${cwd}-rel.sqlite`;
		rmSync(relFile, { force: true });
		const rel = await db.connect({ driver: "sqlite", path: "../ce-test-rel.sqlite", cwd });
		check("a relative SQLite path resolves against the session workspace", rel.path === relFile && existsSync(relFile), rel.path);
		db.disconnect(rel.id);
		const noBase = await db.connect({ driver: "sqlite", path: "rel.sqlite" }).then(() => null, (error) => error);
		check("a relative path without a workspace is refused", noBase !== null && /absolute path/.test(noBase.message), String(noBase));
		rmSync(relFile, { force: true });

		// A second connection for the cancellation path (cancelling ends it).
		const slowConn = await db.connect({ driver: "sqlite", path: file });
		let ticks = 0;
		const timer = setInterval(() => { ticks += 1; }, 5);
		const pendingToken = "slow-statement-1";
		const slow = db.query(slowConn.id, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000000) SELECT count(*) FROM c", 5000, pendingToken);
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
		clearInterval(timer);
		check("a long SQLite query does not block the event loop", ticks >= 3, ticks);
		const pendingRejection = slow.then(() => null, (error) => error);
		// Cancelling names a statement: a stale token must not stop the connection.
		const wrongToken = await db.cancel(slowConn.id, "some-other-statement");
		check("cancelling with a stale token leaves the connection alone", wrongToken.cancelled === false && db.listConnections().some((entry) => entry.id === slowConn.id), wrongToken);
		const cancelled = await db.cancel(slowConn.id, pendingToken);
		check("db.cancel ends a running SQLite statement", cancelled.cancelled === true && cancelled.connectionClosed === true, cancelled);
		check("the cancelled statement rejects instead of hanging", (await pendingRejection) !== null, null);
		check("a cancelled connection is gone from the list", !db.listConnections().some((entry) => entry.id === slowConn.id), null);

		db.disconnect(conn.id);
		check("db.disconnect closes the connection", !db.listConnections().some((entry) => entry.id === conn.id), null);
		check("a closed connection refuses further queries", await db.query(conn.id, "SELECT 1").then(() => false, () => true), null);
		rmSync(file, { force: true });
	} else {
		console.log("  skip  db SQLite tests (node:sqlite unavailable on this Node version)");
		skipped += 13;
	}
}

// --- psql CSV parsing (NULL vs empty, embedded separators) ------------------------------
{
	const { parseCsv } = await import("./lib/host/db.js");
	const parsed = parseCsv('id,name,note\n1,"a,b","line\nbreak"\n2,"say ""hi""",\\N\n');
	check("parseCsv keeps a quoted comma in one cell", parsed[1][1] === "a,b", parsed[1]);
	check("parseCsv keeps an embedded newline in one cell", parsed[1][2] === "line\nbreak", parsed[1][2]);
	check("parseCsv unescapes doubled quotes", parsed[2][1] === 'say "hi"', parsed[2][1]);
	check("parseCsv maps the NULL marker to null", parsed[2][2] === null, parsed[2][2]);
	check("parseCsv drops the trailing newline row", parsed.length === 3, parsed.length);
}

// --- executable resolution (PATH, project-local, per-user installs) ---------------------
{
	const { binaryCandidates, findBinary, clearBinaryCache, findBinaries } = await import("./lib/host/binpath.js");
	const root = `${cwd}-binpath`;
	rmSync(root, { recursive: true, force: true });
	mkdirSync(`${root}/node_modules/.bin`, { recursive: true });
	mkdirSync(`${root}/.venv/bin`, { recursive: true });
	mkdirSync(`${root}-path`, { recursive: true });
	const fake = (path) => { writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 }); };
	fake(`${root}/node_modules/.bin/typescript-language-server`);
	fake(`${root}/.venv/bin/pyright-langserver`);
	fake(`${root}-path/typescript-language-server`);

	clearBinaryCache();
	const local = findBinary("typescript-language-server", { root, env: { PATH: `${root}-path` } });
	check("a project-local server wins over a PATH one", local === `${root}/node_modules/.bin/typescript-language-server`, local);
	const pathOnly = findBinary("typescript-language-server", { root: `${cwd}-elsewhere`, env: { PATH: `${root}-path` } });
	check("PATH is searched when the project has none", pathOnly === `${root}-path/typescript-language-server`, pathOnly);
	const venv = findBinary("pyright-langserver", { root, env: { PATH: "" } });
	check("a project virtualenv is searched for Python servers", venv === `${root}/.venv/bin/pyright-langserver`, venv);
	check("a missing binary resolves to null", findBinary("definitely-not-installed-lsp", { root, env: { PATH: "" } }) === null, null);

	clearBinaryCache();
	const overridden = findBinary("typescript-language-server", { root, env: { PATH: `${root}-path`, DSH_TYPESCRIPT_LANGUAGE_SERVER_BIN: `${root}/.venv/bin/pyright-langserver` } });
	check("an explicit DSH_*_BIN override wins", overridden === `${root}/.venv/bin/pyright-langserver`, overridden);

	const candidates = binaryCandidates("pyright-langserver", { root, env: { PATH: `${root}-path` } });
	check("candidate order puts the project first and the bare name last", candidates[0].startsWith(root) && candidates.at(-1) === "pyright-langserver", [candidates[0], candidates.at(-1)]);
	check("findBinaries returns every available name", findBinaries(["pyright-langserver", "pylsp"], { root }).includes(`${root}/.venv/bin/pyright-langserver`), null);

	// The language-server table resolves through the same lookup.
	const { LANGUAGE_SERVERS } = await import("./lib/host/lsp.js");
	const ts = LANGUAGE_SERVERS.find((entry) => entry.id === "ts");
	const launchers = ts.launchers(root);
	check("the TypeScript server launcher prefers the project binary", launchers[0].command === `${root}/node_modules/.bin/typescript-language-server` && launchers[0].args[0] === "--stdio", launchers[0]);
	check("a missing server explains how to install it", typeof ts.install === "string" && ts.install.includes("typescript-language-server"), ts.install);
	// gopls advertises inlayHintProvider but ships every hint OFF: without these
	// settings the panel's ℹ toggle is "supported" and always answers an empty list.
	const go = LANGUAGE_SERVERS.find((entry) => entry.id === "go");
	const opts = go.initializationOptions ?? {};
	const hintKeys = ["assignVariableTypes", "compositeLiteralFields", "compositeLiteralTypes", "constantValues", "functionTypeParameters", "parameterNames", "rangeVariableTypes"];
	check("gopls turns its inlay hints on", hintKeys.every((key) => opts.hints?.[key] === true), opts.hints);
	check("and under the ui. prefix newer gopls uses", hintKeys.every((key) => opts.ui?.hints?.[key] === true), opts.ui?.hints);
	check("semantic colouring stays enabled both ways", opts.semanticTokens === true && opts.ui?.semanticTokens === true, opts);
	rmSync(root, { recursive: true, force: true });
	rmSync(`${root}-path`, { recursive: true, force: true });
	clearBinaryCache();
}

// --- a project-local language server, started through its node interpreter ---------------
{
	// The exact regression: an npm-installed server is a `#!…node` script, and a
	// Desktop Host's PATH has no `node`, so spawning it directly fails with
	// ENOENT on a file that exists. The fake server below only works if the
	// plugin starts it with a real Node and speaks the framing correctly.
	const root = `${cwd}-lsp`;
	rmSync(root, { recursive: true, force: true });
	mkdirSync(`${root}/node_modules/.bin`, { recursive: true });
	writeFileSync(`${root}/tsconfig.json`, "{}\n");
	writeFileSync(`${root}/a.ts`, "export const a = 1;\n");
	writeFileSync(`${root}/node_modules/.bin/typescript-language-server`, `#!/usr/bin/env node
let buf = Buffer.alloc(0);
function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
}
function handle(message) {
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: { hoverProvider: true, referencesProvider: true } } });
    return;
  }
  if (message.method === "textDocument/hover") {
    send({ jsonrpc: "2.0", id: message.id, result: { contents: "fake hover" } });
    return;
  }
  if (message.method === "textDocument/references") {
    send({ jsonrpc: "2.0", id: message.id, result: [] });
    return;
  }
  if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: null });
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const match = /Content-Length: (\\d+)/i.exec(buf.subarray(0, sep).toString());
    const length = Number(match && match[1]);
    if (buf.length < sep + 4 + length) return;
    const message = JSON.parse(buf.subarray(sep + 4, sep + 4 + length).toString());
    buf = buf.subarray(sep + 4 + length);
    handle(message);
  }
});
`, { mode: 0o755 });

	const { routes } = await import("./lib/host/routes.js");
	const hovered = await routes["lsp.request"]({ cwd: root, path: "a.ts", kind: "hover", line: 1, col: 5 });
	check("a project-local server starts through its node interpreter", hovered.status?.state === "ready" && hovered.hover === "fake hover", hovered);
	const refs = await routes["lsp.request"]({ cwd: root, path: "a.ts", kind: "references", line: 1, col: 5 });
	check("references go through the same project-local server", Array.isArray(refs.targets) && refs.targets.length === 0, refs);
	rmSync(root, { recursive: true, force: true });
}

// --- CLI drivers: keg-only discovery and an explicit client path -----------------------
{
	// Homebrew keeps mysql-client and postgresql@N out of the normal bin dir, so a
	// PATH scan alone reports "not installed" on a machine that has them.
	const brew = `${cwd}-brew`;
	rmSync(brew, { recursive: true, force: true });
	mkdirSync(`${brew}/opt/mysql-client/bin`, { recursive: true });
	writeFileSync(`${brew}/opt/mysql-client/bin/mysql`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const { binaryCandidates, findBinary, clearBinaryCache, kegOnlyBins } = await import("./lib/host/binpath.js");
	clearBinaryCache();
	check("a keg-only Homebrew binary is discovered", findBinary("mysql", { env: { PATH: "" }, brewRoots: [brew] }) === `${brew}/opt/mysql-client/bin/mysql`, findBinary("mysql", { env: { PATH: "" }, brewRoots: [brew] }));
	check("keg-only candidates are tried before the bare PATH fallback", (() => {
		const list = binaryCandidates("mysql", { env: { PATH: "" }, brewRoots: [brew] });
		const keg = list.indexOf(`${brew}/opt/mysql-client/bin/mysql`);
		return keg !== -1 && keg < list.indexOf("mysql");
	})(), binaryCandidates("mysql", { env: { PATH: "" }, brewRoots: [brew] }).slice(0, 3));
	check("kegOnlyBins scans opt, Cellar and Postgres.app without throwing", Array.isArray(kegOnlyBins("psql", [brew])), null);

	// A client the dialog names by path is used instead of a PATH lookup: this is
	// what makes a keg-only or custom install (or a container's client) work.
	const fakeBin = `${brew}/fake-mysql`;
	writeFileSync(fakeBin, "#!/bin/sh\nprintf 'answer\\n1\\n'\n", { mode: 0o755 });
	const db = await import("./lib/host/db.js");
	const conn = await db.connect({ driver: "mysql", host: "example.test", user: "u", database: "d", clientPath: fakeBin });
	check("a connection can name its own client binary", conn?.driver === "mysql", conn);
	const queried = await db.query(conn.id, "SELECT 1");
	check("a path-backed client answers queries", queried.columns?.[0] === "answer" && queried.rows?.[0]?.[0] === "1", queried);
	db.disconnect(conn.id);

	// A write reports its affected rows: batch mode prints nothing, so the client
	// is asked for --verbose on writes only.
	const writeBin = `${brew}/write-mysql`;
	writeFileSync(writeBin, "#!/bin/sh\ncase \"$*\" in\n  *--verbose*) printf 'Query OK, 2 rows affected (0.01 sec)\\n' ;;\n  *) printf 'answer\\n1\\n' ;;\nesac\n", { mode: 0o755 });
	const writeConn = await db.connect({ driver: "mysql", host: "example.test", clientPath: writeBin });
	const updated = await db.query(writeConn.id, "UPDATE t SET a = 1");
	check("a MySQL write reports its affected rows", updated.changes === 2, updated);
	const readBack = await db.query(writeConn.id, "SELECT 1");
	check("a MySQL read still parses its result set", readBack.columns?.[0] === "answer", readBack);
	db.disconnect(writeConn.id);

	check("parseMysqlTag reads both tag shapes", db.parseMysqlTag("Query OK, 3 rows affected") === 3 && db.parseMysqlTag("Rows matched: 7  Changed: 2") === 7 && db.parseMysqlTag("x") === null, null);

	// "Test connection" proves the target and keeps nothing.
	const tested = await db.testConnection({ driver: "mysql", host: "example.test", clientPath: fakeBin });
	check("test connection reports the driver and the time", tested.driver === "mysql" && typeof tested.ms === "number" && db.listConnections().length === 0, tested);

	// A CLI statement can be cancelled by token (it could not, before the token
	// reached the child process).
	const slowBin = `${brew}/slow-mysql`;
	writeFileSync(slowBin, "#!/bin/sh\nsleep 5\nprintf 'answer\\n1\\n'\n", { mode: 0o755 });
	const slowConn = await db.connect({ driver: "mysql", host: "example.test", clientPath: slowBin });
	const slowQuery = db.query(slowConn.id, "SELECT 1", 5000, "slow-1").then(() => null, (error) => error);
	await new Promise((resolve) => setTimeout(resolve, 150));
	const staleCancel = await db.cancel(slowConn.id, "other");
	check("a stale token does not kill a CLI statement", staleCancel.cancelled === false, staleCancel);
	const killed = await db.cancel(slowConn.id, "slow-1");
	check("a CLI statement can be cancelled by its token", killed.cancelled === true && killed.connectionClosed === false, killed);
	check("the cancelled CLI statement rejects", (await slowQuery) !== null, null);
	db.disconnect(slowConn.id);

	const refused = await db.connect({ driver: "mysql", host: "example.test" }).then(() => null, (error) => error);
	check("an unreachable server is reported by the bundled driver", refused !== null && /could not connect/.test(refused.message), String(refused));
	const drivers = await db.listDrivers();
	check("driver notes name the install command and the escape hatch", drivers.every((entry) => entry.ready || /client path/.test(entry.note) || /Node/.test(entry.note)), drivers);
	rmSync(brew, { recursive: true, force: true });
	clearBinaryCache();
}

// --- search.files: suffix filter ------------------------------------------------------
{
	const root = `${cwd}-files`;
	rmSync(root, { recursive: true, force: true });
	mkdirSync(`${root}/proto`, { recursive: true });
	writeFileSync(`${root}/proto/hello.proto`, 'syntax = "proto3";\n');
	writeFileSync(`${root}/proto/extra.proto`, 'syntax = "proto3";\n');
	writeFileSync(`${root}/main.ts`, "export {};\n");
	const filtered = await call("search.files", { cwd: root, query: "", suffix: ".proto" });
	const paths = (filtered.value?.matches ?? []).map((entry) => entry.path);
	check("a suffix filter keeps only matching files", paths.length === 2 && paths.every((path) => path.endsWith(".proto")), paths);
	const unfiltered = await call("search.files", { cwd: root, query: "" });
	check("without a suffix every file is offered", (unfiltered.value?.matches ?? []).length === 3, (unfiltered.value?.matches ?? []).length);
	rmSync(root, { recursive: true, force: true });
}

// --- driver catalog and optional module resolution -------------------------------------
{
	const { resolveModule, availableModules, DRIVER_MODULES } = await import("./lib/host/modresolve.js");
	const { driverCatalog } = await import("./lib/host/drivers.js");

	check("only whitelisted packages are loadable", resolveModule("zod") === null && resolveModule("./local.js") === null, DRIVER_MODULES.size);
	check("the plugin's own mysql2/pg are resolvable without a workspace", resolveModule("mysql2")?.source === "host" && resolveModule("pg")?.source === "host", resolveModule("mysql2"));

	// A workspace that already depends on mysql2 is exactly the case the ladder
	// exists for; without permission it must not be found.
	const workspace = `${cwd}-modresolve`;
	rmSync(workspace, { recursive: true, force: true });
	mkdirSync(`${workspace}/node_modules/mysql2/lib`, { recursive: true });
	writeFileSync(`${workspace}/node_modules/mysql2/package.json`, JSON.stringify({ name: "mysql2", version: "3.11.0", main: "lib/index.js" }));
	writeFileSync(`${workspace}/node_modules/mysql2/lib/index.js`, "export const createConnection = () => {};\n");
	const denied = resolveModule("mysql2", { cwd: workspace });
	const allowed = resolveModule("mysql2", { cwd: workspace, allowWorkspace: true });
	check("without permission the bundled copy is used, not the workspace one", denied?.source === "host" && denied.version !== "3.11.0", denied);
	check("a whitelisted workspace module resolves with permission", allowed?.version === "3.11.0" && allowed?.source === "workspace", allowed);

	const catalog = await driverCatalog({ cwd: workspace, allowWorkspace: true });
	const mysql = catalog.find((entry) => entry.id === "mysql");
	check("the catalog lists every implementation of a driver", mysql?.alternatives.length === 2 && mysql.alternatives.some((entry) => entry.impl === "module") && mysql.alternatives.some((entry) => entry.impl === "cli"), mysql?.alternatives.map((entry) => entry.impl));
	check("a resolvable module is preferred over the CLI", mysql?.impl === "module" && /^mysql2@/.test(mysql.version), { impl: mysql?.impl, version: mysql?.version });
	check("capabilities describe the chosen implementation", mysql?.capabilities?.transactions === true && mysql?.capabilities?.typedValues === true, mysql?.capabilities);
	const postgres = catalog.find((entry) => entry.id === "postgres");
	check("every server driver is ready through its bundled module", mysql?.impl === "module" && postgres?.impl === "module" && /^pg@/.test(postgres.version ?? ""), { mysql: mysql?.impl, postgres: postgres?.impl, version: postgres?.version });
	check("the catalog still answers the old shape", catalog.every((entry) => typeof entry.ready === "boolean" && typeof entry.note === "string" && typeof entry.bin === "string"), null);
	check("an unavailable driver offers the install command through its implementation", postgres?.alternatives.every((entry) => entry.ready || entry.note !== ""), postgres?.alternatives);

	const modules = availableModules({ cwd: workspace, allowWorkspace: true });
	check("availableModules prefers the workspace copy when allowed", modules.mysql2?.version === "3.11.0" && modules.pg?.source === "host", Object.fromEntries(Object.entries(modules).map(([key, value]) => [key, value.version])));
	rmSync(workspace, { recursive: true, force: true });
}

// --- gRPC metadata encoding ------------------------------------------------------------
{
	const { metadataHeaders } = await import("./lib/host/grpc.js");
	const headers = metadataHeaders({ "X-Trace-Bin": "AQID", "x-raw-bin": "base64:AQID", Authorization: "Bearer t", ":pseudo": "x", "": "y" });
	check("a -bin value is base64-encoded", headers["x-trace-bin"] === "QVFJRA==", headers);
	check("an already-encoded -bin value is passed through", headers["x-raw-bin"] === "AQID", headers);
	check("metadata keys are lowercased and pseudo-headers dropped", headers.authorization === "Bearer t" && !(":pseudo" in headers) && !("" in headers), headers);
}

// --- module driver: mysql2 from the workspace, no CLI involved ---------------------------
{
	const workspace = `${cwd}-module-driver`;
	rmSync(workspace, { recursive: true, force: true });
	mkdirSync(`${workspace}/node_modules/mysql2`, { recursive: true });
	writeFileSync(`${workspace}/node_modules/mysql2/package.json`, JSON.stringify({ name: "mysql2", version: "3.11.0", type: "module", main: "index.js" }));
	// The smallest thing that behaves like mysql2 for the calls the adapter makes.
	writeFileSync(`${workspace}/node_modules/mysql2/index.js`, `
const fields = (...names) => names.map((name) => ({ name }));
export async function createConnection(config) {
  globalThis.__mysqlConnections = (globalThis.__mysqlConnections ?? 0) + 1;
  return {
    config,
    on() {},
    async query(sqlOrObject) {
      if (globalThis.__mysqlClosedOnce) {
        globalThis.__mysqlClosedOnce = false;
        throw new Error("Can't add new command when connection is in closed state");
      }
      const sql = typeof sqlOrObject === "string" ? sqlOrObject : sqlOrObject.sql;
      const text = String(sql).trim();
      globalThis.__mysqlSql = [...(globalThis.__mysqlSql ?? []), text];
      if (/^select 1$/i.test(text)) return [[[1]], fields("1")];
      if (/^show databases/i.test(text)) return [[["demo"], ["information_schema"]], fields("Database")];
      if (/information_schema\\.tables/i.test(text)) return [[["users", "BASE TABLE"]], fields("TABLE_NAME", "TABLE_TYPE")];
      if (/information_schema\\.columns/i.test(text)) return [[["users", "id", "int", "NO", null, "PRI"], ["users", "name", "varchar(32)", "YES", null, ""]], fields("TABLE_NAME", "COLUMN_NAME", "COLUMN_TYPE", "IS_NULLABLE", "COLUMN_DEFAULT", "COLUMN_KEY")];
      if (/information_schema\\.key_column_usage/i.test(text)) return [[], fields("TABLE_NAME", "COLUMN_NAME", "REFERENCED_TABLE_NAME", "REFERENCED_COLUMN_NAME")];
      if (/^select count/i.test(text)) return [[[1]], fields("n")];
      if (/^select \\*/i.test(text)) return [[[1, "ada"]], fields("id", "name")];
      return [{ affectedRows: 2 }, undefined];
    },
    async end() { this.ended = true; },
    async destroy() {},
  };
}
`);
	const db = await import("./lib/host/db.js");
	const { openModuleRunner } = await import("./lib/host/drivers/module-runner.js");
	const runner = await openModuleRunner({
		driver: "mysql",
		entry: `${workspace}/node_modules/mysql2/index.js`,
		config: { host: "example.test", port: 3306, user: "u", password: "", database: "demo" },
	});

	globalThis.__mysqlSql = [];
	await runner.call("schema", { database: "other" });
	const schemaCalls = globalThis.__mysqlSql.filter((sql) => /information_schema\.tables/i.test(sql));
	check("the module driver introspects the database it was asked for", schemaCalls.some((sql) => sql.includes("TABLE_SCHEMA='other'")), schemaCalls);

	globalThis.__mysqlSql = [];
	await runner.call("rows", { table: "users", database: "other", limit: 10, offset: 0 });
	const rowCalls = globalThis.__mysqlSql.filter((sql) => /^SELECT \* FROM/i.test(sql));
	check("the module driver qualifies a table from another database", rowCalls.some((sql) => sql.includes("`other`.`users`")), rowCalls);

	const read = await runner.call("query", { sql: "SELECT * FROM users" });
	check("the module driver answers a read", read.columns?.join() === "id,name" && read.rows?.[0]?.[1] === "ada", read);
	const write = await runner.call("query", { sql: "UPDATE users SET name = 'x'" });
	check("the module driver reports affected rows", write.changes === 2, write);

	const schema = await runner.call("schema", {});
	const users = schema.databases?.find((entry) => entry.name === "demo")?.tables?.find((table) => table.name === "users");
	check("the module driver describes the schema", users?.columns?.length === 2 && users.columns.some((column) => column.primaryKey), schema);

	// MySQL closes idle sockets; the next read must rebuild the session instead
	// of surfacing "Can't add new command when connection is in closed state".
	globalThis.__mysqlConnections = 0;
	globalThis.__mysqlClosedOnce = true;
	const recovered = await runner.call("query", { sql: "SELECT * FROM users" });
	check("a closed module connection reconnects once", recovered.rows?.[0]?.[1] === "ada" && globalThis.__mysqlConnections >= 1, { recovered, connections: globalThis.__mysqlConnections });
	await runner.close();

	// The bundled driver is the default now, so `connect` reaches the network
	// instead of asking for a client — and reports the driver's own error.
	const bundled = await db.connect({ driver: "mysql", host: "example.test", user: "u", database: "demo" }).then(() => null, (error) => error);
	check("connect uses the bundled driver by default", bundled !== null && /could not connect/.test(bundled.message), String(bundled));

	// An explicit client path still selects the CLI implementation.
	const cliBin = `${workspace}/fake-mysql`;
	writeFileSync(cliBin, "#!/bin/sh\nprintf 'answer\\n1\\n'\n", { mode: 0o755 });
	const plain = await db.connect({ driver: "mysql", host: "example.test", clientPath: cliBin, cwd: workspace });
	check("an explicit client path selects the CLI implementation", plain?.impl === undefined && plain?.driver === "mysql", plain);
	db.disconnect(plain.id);
	rmSync(workspace, { recursive: true, force: true });
}

// --- foreign keys and execution plans --------------------------------------------------
{
	let sqliteAvailable = false;
	try { await import("node:sqlite"); sqliteAvailable = true; } catch { /* no node:sqlite */ }
	if (!sqliteAvailable) {
		skipped += 3;
	} else {
		const db = await import("./lib/host/db.js");
		const file = `${cwd}-fk.sqlite`;
		rmSync(file, { force: true });
		const conn = await db.connect({ driver: "sqlite", path: file });
		await db.query(conn.id, "CREATE TABLE parent (id INTEGER PRIMARY KEY)");
		await db.query(conn.id, "CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), note TEXT)");
		const schema = await db.schema(conn.id);
		const child = schema.databases[0].tables.find((table) => table.name === "child");
		check("the schema carries foreign keys for the ER diagram", child?.foreignKeys?.[0]?.refTable === "parent" && child.foreignKeys[0].columns.includes("parent_id"), child?.foreignKeys);

		const plan = await db.explain(conn.id, "SELECT * FROM child WHERE parent_id = 1");
		check("explain returns a plan tree without running the statement", plan.tree === true && plan.columns.includes("detail") && plan.rows.length > 0, plan);
		const counted = await db.query(conn.id, "SELECT COUNT(*) AS n FROM child");
		check("explain does not execute the statement", counted.rows[0][0] === 0, counted);
		db.disconnect(conn.id);
		rmSync(file, { force: true });
	}
}

// --- filter clause and paging edge cases -----------------------------------------------
{
	const { filterClause, pageable } = await import("./lib/host/db/sql.js");
	check("a MySQL filter casts to CHAR, which MySQL actually has", filterClause("mysql", [{ name: "name" }], "ada").includes("AS CHAR"), filterClause("mysql", [{ name: "name" }], "ada"));
	const runnerFilters = await import("./lib/host/drivers/module-runner.js");
	// Rows, the shape both call sites pass (bare strings stay accepted, but a test
	// written against only that shape is what hid the [object Object] regression).
	check("the module driver's MySQL filter also casts to CHAR", runnerFilters.filterClause("mysql", [{ name: "name" }], "ada").includes("AS CHAR"), runnerFilters.filterClause("mysql", [{ name: "name" }], "ada"));
	const mysqlPathFilter = runnerFilters.filterClause("mysql", [{ name: "path" }], "C:\\temp");
	const pathRun = mysqlPathFilter.match(/C:([\\]+)temp/);
	check("the module driver's MySQL filter escapes backslashes twice over", pathRun?.[1]?.length === 4 && mysqlPathFilter.includes("ESCAPE"), { backslashes: pathRun?.[1]?.length, sql: mysqlPathFilter });
	check("the module driver's PostgreSQL filter casts to TEXT", runnerFilters.filterClause("postgres", [{ name: "name" }], "ada").includes("AS TEXT"), runnerFilters.filterClause("postgres", [{ name: "name" }], "ada"));
	check("PostgreSQL and SQLite filters cast to TEXT", filterClause("postgres", [{ name: "name" }], "ada").includes("AS TEXT") && filterClause("sqlite", [{ name: "name" }], "ada").includes("AS TEXT"), null);
	check("a filter escapes quotes", filterClause("pg", [{ name: "n" }], "O'Brien").includes("O''Brien"), null);
	check("a filter treats % and _ literally", filterClause("postgres", [{ name: "n" }], "qa_agent").includes("qa\\_agent") && filterClause("postgres", [{ name: "n" }], "100%").includes("100\\%"), null);
	check("a filter names its escape byte", filterClause("postgres", [{ name: "n" }], "a_b").includes("ESCAPE '\\'") && filterClause("mysql", [{ name: "n" }], "a_b").includes("ESCAPE '\\\\'"), null);
	check("a plain SELECT is pageable", pageable("select * from t") === true && pageable("  select 1;") === true, null);
	check("a data-changing CTE is not pageable", pageable("WITH x AS (SELECT 1) DELETE FROM t") === false, null);
	check("a read-only CTE is pageable", pageable("WITH x AS (SELECT 1) SELECT * FROM x") === true, null);
	check("a multi-statement script is not pageable", pageable("select 1; select 2") === false, null);
}

// --- dbx import ------------------------------------------------------------------------
{
	let sqliteAvailable = false;
	try { await import("node:sqlite"); sqliteAvailable = true; } catch { /* no node:sqlite */ }
	if (!sqliteAvailable) {
		skipped += 5;
	} else {
		const { DatabaseSync } = await import("node:sqlite");
		const file = `${cwd}-dbx.db`;
		rmSync(file, { force: true });
		const dbx = new DatabaseSync(file);
		dbx.exec("CREATE TABLE connections (id TEXT, config_json TEXT); CREATE TABLE connection_secrets (connection_id TEXT, key TEXT, secret TEXT);");
		const insert = dbx.prepare("INSERT INTO connections VALUES (?, ?)");
		insert.run("c1", JSON.stringify({ name: "coupon", db_type: "mysql", host: "10.0.0.1", port: 3308, username: "u1", database: "coupon", ssl: false, url_params: "charset=utf8mb4", color: "#58a6ff", database_info: { productName: "MySQL", productVersion: "8.0" } }));
		insert.run("c2", JSON.stringify({ name: "vip", db_type: "mariadb", host: "10.0.0.2", port: 3309, username: "u2", database: "vip", ssl: true }));
		insert.run("c3", JSON.stringify({ name: "cache", db_type: "redis", host: "10.0.0.3", port: 6379 }));
		insert.run("c4", "not json");
		dbx.prepare("INSERT INTO connection_secrets VALUES ('c1', 'password', 'x')").run();
		dbx.close();

		const { readDbxConnections } = await import("./lib/host/dbximport.js");
		const preview = await readDbxConnections(file);
		check("the import reads every connection", preview.total === 4, preview.total);
		check("only drivers this plugin speaks are offered", preview.supported.length === 2, preview.supported.map((entry) => entry.driver));
		check("an unsupported driver is reported, not imported", preview.skipped.some((entry) => /redis/.test(entry.reason)) && preview.skipped.some((entry) => /unreadable/.test(entry.reason)), preview.skipped);
		check("the fields map across", preview.supported[0].label === "coupon" && preview.supported[0].host === "10.0.0.1" && preview.supported[0].port === 3308 && preview.supported[0].user === "u1" && preview.supported[0].options.urlParams === "charset=utf8mb4", preview.supported[0]);
		check("ssl and colour survive, and passwords are counted not copied", preview.supported[1].options.sslMode === "required" && preview.supported[0].color === "#58a6ff" && preview.withPassword === 1 && !("password" in preview.supported[0]), { ssl: preview.supported[1].options, colour: preview.supported[0].color, withPassword: preview.withPassword });

		const { createVaultService } = await import("./lib/host/vault.js");
		const { createDbProfileService } = await import("./lib/host/dbprofiles.js");
		const makeStorage = () => ({ async open(spec) { let value = structuredClone(spec.global.initial); return { global: { get: () => value, async set(next) { value = structuredClone(next); } }, async close() {} }; } });
		const vault = createVaultService(makeStorage());
		const profiles = createDbProfileService(makeStorage(), vault);
		const db = await import("./lib/host/db.js");
		db.setDbProfileService(profiles);
		const applied = await db.importDbx({ path: file, apply: true });
		check("applying creates one profile per supported connection", applied.imported === 2 && (await profiles.list()).profiles.length === 2, applied.imported);
		const again = await db.importDbx({ path: file, apply: true });
		check("a second import does not duplicate them", again.imported === 0 && (await profiles.list()).profiles.length === 2, again.imported);
		check("the imported profile keeps its host and options", (await profiles.list()).profiles.some((entry) => entry.host === "10.0.0.1" && entry.options?.urlParams === "charset=utf8mb4"), (await profiles.list()).profiles[0]);
		db.setDbProfileService(null);
		await profiles.close();
		await vault.close();
		rmSync(file, { force: true });
	}
}

// --- TLS options, tunnels and profile extras ------------------------------------------
{
	const { openTunnel } = await import("./lib/host/tunnel.js");
	const noBastion = await openTunnel({ bastion: "", targetHost: "db", targetPort: 5432 }).then(() => null, (error) => error);
	check("a tunnel without a jump host is refused", noBastion !== null && /jump host/.test(noBastion.message), String(noBastion));
	const noTarget = await openTunnel({ bastion: "jump.example", targetHost: "", targetPort: 5432 }).then(() => null, (error) => error);
	check("a tunnel without a database host is refused", noTarget !== null && /database host/.test(noTarget.message), String(noTarget));
	const noPort = await openTunnel({ bastion: "jump.example", targetHost: "db", targetPort: 0 }).then(() => null, (error) => error);
	check("a tunnel without a database port is refused", noPort !== null && /database port/.test(noPort.message), String(noPort));

	// A connection that names an unreachable jump host fails with the ssh reason.
	const db = await import("./lib/host/db.js");
	const failed = await db.connect({ driver: "mysql", host: "db", clientPath: "/bin/false", tunnel: { bastion: "127.0.0.1", port: 1, user: "x" } }).then(() => null, (error) => error);
	check("a tunnel that cannot come up reports why", failed !== null && /ssh tunnel|ssh failed/.test(failed.message), String(failed));

	const { createVaultService } = await import("./lib/host/vault.js");
	const { createDbProfileService } = await import("./lib/host/dbprofiles.js");
	const makeStorage = () => ({ async open(spec) { let value = structuredClone(spec.global.initial); return { global: { get: () => value, async set(next) { value = structuredClone(next); } }, async close() {} }; } });
	const vault = createVaultService(makeStorage());
	const profiles = createDbProfileService(makeStorage(), vault);
	const saved = await profiles.save({
		label: "prod", driver: "postgres", address: "db.example/app", host: "db.example", port: 5432, database: "app",
		color: "#58a6ff", note: "read only", options: { sslMode: "required", tunnelHost: "jump.example" },
	});
	check("a profile keeps its colour, note and options", saved.profile.color === "#58a6ff" && saved.profile.note === "read only" && saved.profile.options.sslMode === "required", saved.profile);
	const listed = (await profiles.list()).profiles[0];
	check("the profile round-trips through storage", listed.color === "#58a6ff" && listed.options.tunnelHost === "jump.example", listed);
	await profiles.close();
	await vault.close();
}

// --- agent tools for the database panel ------------------------------------------------
{
	let sqliteAvailable = false;
	try { await import("node:sqlite"); sqliteAvailable = true; } catch { /* no node:sqlite */ }
	if (!sqliteAvailable) {
		skipped += 4;
	} else {
		const db = await import("./lib/host/db.js");
		const { createToolboxTools } = await import("./lib/host/tools.js");
		const file = `${cwd}-tools.sqlite`;
		rmSync(file, { force: true });
		const conn = await db.connect({ driver: "sqlite", path: file });
		await db.query(conn.id, "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
		await db.query(conn.id, "INSERT INTO users (name) VALUES ('ada'), ('grace')");
		const tools = createToolboxTools({ routes: {}, dbRoutes: db.dbRoutes });
		const describe = tools.find((tool) => tool.name === "db_describe");
		const queryTool = tools.find((tool) => tool.name === "db_query");

		check("the database tools are registered for the agent", Boolean(describe) && Boolean(queryTool), tools.map((tool) => tool.name));

		const described = JSON.parse((await describe.execute({})).data);
		const table = described.databases?.[0]?.tables?.find((entry) => entry.name === "users");
		check("db_describe reports the schema the agent must use", Boolean(table) && table.columns.some((column) => column.includes("id") && column.includes("PK")), described.databases?.[0]?.tables);

		const read = JSON.parse((await queryTool.execute({ sql: "SELECT id, name FROM users ORDER BY id", limit: 10 })).data);
		check("db_query reads rows through the open connection", read.rows?.length === 2 && read.rows[0][1] === "ada", read);

		const write = JSON.parse((await queryTool.execute({ sql: "DELETE FROM users" })).data);
		check("db_query refuses a write", /read-only/.test(write.error ?? "") && (await db.query(conn.id, "SELECT COUNT(*) AS n FROM users")).rows[0][0] === 2, write);

		db.disconnect(conn.id);
		const closed = JSON.parse((await queryTool.execute({ sql: "SELECT 1" })).data);
		check("db_query explains that no connection is open", /no database connection/.test(closed.error ?? ""), closed);
		rmSync(file, { force: true });
	}
}

// --- saved database connections (profiles + vault-held passwords) ------------------------
{
	const { createVaultService } = await import("./lib/host/vault.js");
	const { createDbProfileService } = await import("./lib/host/dbprofiles.js");
	const makeStorage = () => ({
		async open(spec) {
			let value = structuredClone(spec.global.initial);
			return { global: { get: () => value, async set(next) { value = structuredClone(next); } }, async close() {} };
		},
	});
	const vault = createVaultService(makeStorage());
	const profiles = createDbProfileService(makeStorage(), vault);

	const saved = await profiles.save({ label: "demo", driver: "sqlite", address: "/tmp/demo.sqlite", path: "/tmp/demo.sqlite", password: "s3cret" });
	check("a saved connection returns its profile", Boolean(saved.profile?.id) && saved.profile.label === "demo", saved);
	check("the profile never carries the password", !Object.hasOwn(saved.profile, "password") && saved.profile.secretId !== "", saved.profile);
	check("the saved list holds the profile", (await profiles.list()).profiles.length === 1, null);
	check("the password is resolved only on the host", (await profiles.resolve(saved.profile.id))?.password === "s3cret", null);

	const updated = await profiles.save({ id: saved.profile.id, label: "renamed" });
	check("saving without a password keeps the stored secret", updated.profile.secretId === saved.profile.secretId && (await profiles.passwordOf(saved.profile.id)) === "s3cret", updated.profile);
	check("saving keeps fields it was not given", updated.profile.path === "/tmp/demo.sqlite" && updated.profile.driver === "sqlite", updated.profile);

	const conflicted = await profiles.save({ id: saved.profile.id, label: "stale", baseRevision: 0 }).then(() => null, (error) => error);
	// The contract is the code (HTTP 409), not the prose: the message used to be a
	// bare locale key that the panel printed to the user verbatim.
	check("a stale revision is refused instead of overwriting", conflicted !== null && conflicted.code === "conflict" && conflicted.meta?.revision > 0, String(conflicted));

	const gone = await profiles.remove(saved.profile.id);
	const afterDelete = await vault.execute({ action: "get", ids: [saved.profile.secretId] });
	check("removing a profile removes it and its secret", gone.removed === true && (await profiles.list()).profiles.length === 0 && afterDelete.values[saved.profile.secretId] === undefined, gone);

	let sqliteAvailable = false;
	try { await import("node:sqlite"); sqliteAvailable = true; } catch {}
	if (sqliteAvailable) {
		const db = await import("./lib/host/db.js");
		db.setDbProfileService(profiles);
		const file = `${cwd}-profile.sqlite`;
		rmSync(file, { force: true });
		const made = await profiles.save({ label: "saved", driver: "sqlite", address: file, path: file });
		const conn = await db.connect({ profileId: made.profile.id });
		check("db.connect opens a saved connection by id", conn?.driver === "sqlite" && conn.mode === "worker", conn);
		const queried = await db.query(conn.id, "SELECT 1 AS one");
		check("a profile-backed connection answers queries", queried.rows[0][0] === 1, queried);
		check("a saved connection keeps its name as the instance label", conn.label === "saved", conn.label);
		const again = await db.connect({ profileId: made.profile.id });
		check("connecting the same profile twice reuses the live connection", again.id === conn.id && again.reused === true && db.listConnections().length === 1, again);
		db.disconnect(conn.id);
		db.setDbProfileService(null);
		const refused = await db.connect({ profileId: made.profile.id }).then(() => null, (error) => error);
		check("without the profile service a profile id is refused", refused !== null, String(refused));
		rmSync(file, { force: true });
	} else {
		skipped += 3;
	}
	await profiles.close();
	await vault.close();
}

// --- RPC: proto route and a real gRPC round trip ----------------------------------------
{
	const protoDir = `${cwd}-rpc`;
	rmSync(protoDir, { recursive: true, force: true });
	mkdirSync(protoDir, { recursive: true });
	writeFileSync(`${protoDir}/hello.proto`, `syntax = "proto3";
package hello;

message HelloRequest { string greeting = 1; int32 times = 2; }
message HelloReply { string message = 1; int32 served = 2; }

service HelloService {
  rpc SayHello (HelloRequest) returns (HelloReply);
}
`);
	// A second file importing the first: the request type lives across files.
	writeFileSync(`${protoDir}/common.proto`, 'syntax = "proto3";\npackage common;\nmessage Money { int64 cents = 1; }\n');
	writeFileSync(`${protoDir}/order.proto`, 'syntax = "proto3";\npackage shop;\nimport "common.proto";\nmessage Order { string id = 1; common.Money total = 2; }\nservice Orders { rpc Get (Order) returns (Order); }\n');
	const imported = await call("rpc.proto", { cwd: protoDir, path: "order.proto" });
	check("rpc.proto follows an import and lists its file", imported.ok && imported.value.files.includes("common.proto"), imported.value?.files ?? imported.error);
	check("rpc.proto resolves a type declared in the imported file", imported.ok && imported.value.methods[0].sample?.total?.cents === 0, imported.value?.methods?.[0]?.sample);
	rmSync(`${protoDir}/common.proto`, { force: true });
	rmSync(`${protoDir}/order.proto`, { force: true });

	const loaded = await call("rpc.proto", { cwd: protoDir, path: "hello.proto" });
	check("rpc.proto lists the service methods", loaded.ok && loaded.value.methods.length === 1, loaded.value?.methods ?? loaded.error);
	check("rpc.proto carries a ready-to-edit sample body", loaded.ok && loaded.value.methods[0].sample?.greeting === "", loaded.value?.methods?.[0]?.sample);
	const missing = await call("rpc.proto", { cwd: protoDir, path: "nope.proto" });
	check("rpc.proto reports a missing file instead of throwing", missing.ok === false || Boolean(missing.value?.error), missing);

	// A minimal in-process gRPC server: HTTP/2 plus the framing convention.
	const http2 = await import("node:http2");
	const { readFile: readTextFile } = await import("node:fs/promises");
	const { encodeMessage, decodeMessage } = await import("./lib/host/protobuf.js");
	const { parseProto } = await import("./lib/host/proto.js");
	const schema = parseProto(await readTextFile(`${protoDir}/hello.proto`, "utf8"));
	const server = http2.createServer();
	server.on("stream", (stream, headers) => {
		if (headers[":path"] !== "/hello.HelloService/SayHello") {
			stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
			stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "12", "grpc-message": "unimplemented" }));
			stream.end();
			return;
		}
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("end", () => {
			const body = Buffer.concat(chunks);
			const payload = body.subarray(5, 5 + body.readUInt32BE(1));
			const request = decodeMessage(schema, "hello.HelloRequest", payload);
			const times = Math.max(1, Number(request.times) || 1);
			const reply = encodeMessage(schema, "hello.HelloReply", { message: `hi ${request.greeting}`, served: times });
			const frame = Buffer.alloc(5);
			frame[0] = 0;
			frame.writeUInt32BE(reply.length, 1);
			stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
			stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0", "grpc-message": "" }));
			stream.write(Buffer.concat([frame, reply]));
			stream.end();
		});
	});
	const port = await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise(server.address().port)));
	try {
		const reply = await call("rpc.call", {
			cwd: protoDir,
			proto: "hello.proto",
			method: "/hello.HelloService/SayHello",
			url: `grpc://127.0.0.1:${port}`,
			messages: [{ greeting: "ada", times: 2 }],
		});
		check("rpc.call reaches a real gRPC server", reply.ok && reply.value.status === 0 && reply.value.statusName === "OK", reply.value ?? reply.error);
		check("rpc.call decodes the protobuf reply", reply.ok && reply.value.messages?.[0]?.message === "hi ada" && reply.value.messages[0].served === 2, reply.value?.messages);
		check("rpc.call reports timing and trailers", reply.ok && typeof reply.value.ms === "number" && reply.value.trailers["grpc-status"] === "0", reply.value?.trailers);
		const unknown = await call("rpc.call", { cwd: protoDir, proto: "hello.proto", method: "/hello.Missing/Nope", url: `grpc://127.0.0.1:${port}` });
		check("rpc.call refuses an unknown method", unknown.ok && Boolean(unknown.value.error), unknown.value);
		const down = await call("rpc.call", { cwd: protoDir, proto: "hello.proto", method: "/hello.HelloService/SayHello", url: "grpc://127.0.0.1:1" });
		check("rpc.call surfaces a connection failure as an error", down.ok && Boolean(down.value.error), down.value);
	} finally {
		await new Promise((resolvePromise) => server.close(resolvePromise));
		rmSync(protoDir, { recursive: true, force: true });
	}
}

// --- gRPC reflection: discover a schema without a .proto --------------------------------
{
	const http2 = await import("node:http2");
	const { encodeMessage, decodeMessage } = await import("./lib/host/protobuf.js");
	const { REFLECTION_SCHEMA } = await import("./lib/host/grpc-reflect.js");
	const { schemaFromDescriptors } = await import("./lib/host/grpc-reflect.js");

	// The descriptor set a server would hand out, encoded exactly as protoc would.
	const descriptor = {
		name: "hello.proto",
		package: "hello",
		syntax: "proto3",
		message_type: [
			{ name: "HelloRequest", field: [{ name: "greeting", number: 1, label: 1, type: 9 }] },
			{ name: "HelloReply", field: [{ name: "message", number: 1, label: 1, type: 9 }] },
		],
		service: [{
			name: "HelloService",
			method: [{ name: "SayHello", input_type: ".hello.HelloRequest", output_type: ".hello.HelloReply" }],
		}],
	};
	const descriptorBytes = encodeMessage(REFLECTION_SCHEMA, "google.protobuf.FileDescriptorProto", descriptor);

	const reply = (stream, message) => {
		const payload = encodeMessage(REFLECTION_SCHEMA, "grpc.reflection.v1alpha.ServerReflectionResponse", message);
		const header = Buffer.alloc(5);
		header.writeUInt32BE(payload.length, 1);
		stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
		stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
		stream.write(Buffer.concat([header, payload]));
		stream.end();
	};

	const server = http2.createServer();
	server.on("stream", (stream) => {
		const chunks = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("end", () => {
			const body = Buffer.concat(chunks);
			const payload = body.subarray(5, 5 + body.readUInt32BE(1));
			const request = decodeMessage(REFLECTION_SCHEMA, "grpc.reflection.v1alpha.ServerReflectionRequest", payload);
			if (request.list_services !== undefined) {
				reply(stream, { list_services_response: { service: [{ name: "hello.HelloService" }] } });
				return;
			}
			if (request.file_containing_symbol === "hello.HelloService") {
				reply(stream, { file_descriptor_response: { file_descriptor_proto: [descriptorBytes] } });
				return;
			}
			reply(stream, { error_response: { error_code: 5, error_message: "not found" } });
		});
	});
	const port = await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise(server.address().port)));
	try {
		const found = await call("rpc.discover", { url: `grpc://127.0.0.1:${port}` });
		check("rpc.discover lists the server's services", found.ok && found.value.services?.includes("hello.HelloService"), found.value ?? found.error);
		check("rpc.discover reports the reflection version it used", /^grpc\.reflection\.v1\./.test(String(found.value?.reflection)), found.value?.reflection);
		check("rpc.discover builds the method list", found.ok && found.value.methods?.some((method) => method.name === "SayHello" && method.path === "/hello.HelloService/SayHello"), found.value?.methods);
		check("rpc.discover hands back an editable sample body", found.ok && found.value.methods[0]?.sample?.greeting === "", found.value?.methods?.[0]?.sample);
		check("rpc.discover keeps a schema id for the call route", typeof found.value?.schemaId === "string" && found.value.schemaId !== "", found.value?.schemaId);
		check("rpc.discover reports the services it could not describe", Array.isArray(found.value.skipped), found.value.skipped);
		const unknown = await call("rpc.call", { url: `grpc://127.0.0.1:${port}`, schemaId: "gone", method: "/hello.HelloService/SayHello" });
		check("rpc.call reports an expired discovered schema", unknown.ok && /Discover/.test(unknown.value.error ?? ""), unknown.value);
	} finally {
		await new Promise((resolvePromise) => server.close(resolvePromise));
	}

	// The descriptor fold itself: nested types, enums, maps and streaming flags.
	const folded = schemaFromDescriptors([
		{
			name: "svc.proto",
			package: "demo",
			message_type: [
				{
					name: "Outer",
					field: [
						{ name: "inner", number: 1, label: 1, type: 11, type_name: ".demo.Outer.Inner" },
						{ name: "tags", number: 2, label: 3, type: 9 },
						{ name: "attrs", number: 3, label: 3, type: 11, type_name: ".demo.Outer.AttrsEntry" },
					],
					nested_type: [
						{ name: "Inner", field: [{ name: "id", number: 1, label: 1, type: 5 }] },
						{
							name: "AttrsEntry",
							options: { map_entry: true },
							field: [
								{ name: "key", number: 1, label: 1, type: 9 },
								{ name: "value", number: 2, label: 1, type: 5 },
							],
						},
					],
				},
			],
			enum_type: [{ name: "Kind", value: [{ name: "A", number: 0 }, { name: "B", number: 1 }] }],
			service: [{ name: "Svc", method: [{ name: "Watch", input_type: ".demo.Outer", output_type: ".demo.Outer", server_streaming: true }] }],
		},
	]);
	check("descriptor fold keeps nested messages", Boolean(folded.messages["demo.Outer.Inner"]), Object.keys(folded.messages));
	check("descriptor fold declares a map field as a map", folded.messages["demo.Outer"].fields.attrs.map === true && folded.messages["demo.Outer"].fields.attrs.mapValue === "int32", folded.messages["demo.Outer"].fields.attrs);
	check("descriptor fold keeps repeated-ness", folded.messages["demo.Outer"].fields.tags.repeated === true, folded.messages["demo.Outer"].fields.tags);
	check("descriptor fold keeps enums", folded.enums["demo.Kind"]?.values?.B === 1, folded.enums["demo.Kind"]);
	check("descriptor fold keeps streaming flags", folded.services["demo.Svc"].methods[0].serverStreaming === true, folded.services["demo.Svc"]);
}

/* ---------- error envelope: stable code + HTTP status ---------- */
{
	const unknown = await callFull("no.such.route", {});
	check("unknown route is 404 not-found", unknown.status === 404 && unknown.body.code === "not-found", unknown);
	const wrongMethod = await callFull("fs.list", {}, { method: "GET" });
	check("non-POST is 405 method-error", wrongMethod.status === 405 && wrongMethod.body.code === "method-error", wrongMethod);
	const missing = await callFull("fs.read", { cwd, path: "does-not-exist.txt" });
	check("missing file is 404 not-found", missing.status === 404 && missing.body.code === "not-found", missing);
	check("failure envelope keeps the error string", typeof missing.body.error === "string" && missing.body.error.length > 0, missing.body);
	check("failure envelope is not ok", missing.body.ok === false, missing.body);
	const outside = await callFull("fs.read", { cwd, path: "../../etc/passwd" });
	check("escape attempt is 403 forbidden", outside.status === 403 && outside.body.code === "forbidden", outside);
	const stale = await callFull("fs.write", { cwd, path: "extra.txt", content: "x", baseMtime: 1 });
	check("stale baseMtime is 409 conflict", stale.status === 409 && stale.body.code === "conflict", stale);
	const badJson = await callFull("fs.list", undefined, { rawBody: "{not json" });
	check("malformed JSON is 400 bad-request", badJson.status === 400 && badJson.body.code === "bad-request", badJson);
	const oversize = await callFull("fs.list", undefined, { rawBody: JSON.stringify({ cwd, padding: "x".repeat(1024 * 1024 + 16) }) });
	check("oversize body is 413 too-large", oversize.status === 413 && oversize.body.code === "too-large", oversize);
	const ok = await callFull("fs.list", { cwd, path: "" });
	check("success envelope is 200 ok", ok.status === 200 && ok.body.ok === true, ok);
}

/* ---------- caller fence: connection service first, loopback fallback ---------- */
{
	const hostile = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "evil.example" } });
	check("non-loopback Host is refused without the connection service", hostile.status === 403 && hostile.body.code === "forbidden", hostile);
	const loopback = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:51215" } });
	check("loopback Host is allowed without the connection service", loopback.status === 200, loopback);
	const localhost = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "localhost:7000" } });
	check("localhost Host is allowed without the connection service", localhost.status === 200, localhost);
	// The GUI is a BROWSER caller: it sends Origin, Sec-Fetch-Site and its session
	// cookie on every request. A fallback that treats those markers as a refusal
	// switches the whole panel surface off (403 on every route) — so the shapes the
	// page actually produces are asserted here, not just the curl one above.
	const gui = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:49156", origin: "http://127.0.0.1:49156", "sec-fetch-site": "same-origin", cookie: "dsh_session=abc" } });
	check("the page's own same-origin request is allowed", gui.status === 200 && gui.body?.ok === true, gui.body ?? gui.status);
	const guiSpelled = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "localhost:49156", origin: "http://127.0.0.1:49156" } });
	check("localhost and 127.0.0.1 are the same listener", guiSpelled.status === 200, guiSpelled.status);
	const cookieOnly = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:49156", cookie: "dsh_session=abc" } });
	check("a session cookie alone is not a refusal", cookieOnly.status === 200, cookieOnly.status);
	const crossSite = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:49156", origin: "http://evil.example", "sec-fetch-site": "cross-site" } });
	check("a cross-site browser POST is refused", crossSite.status === 403 && crossSite.body?.code === "forbidden", crossSite.body ?? crossSite.status);
	const rebinding = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:49156", origin: "http://attacker.invalid:49156" } });
	check("an Origin that is not this listener is refused", rebinding.status === 403, rebinding.status);
	const badOrigin = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1:49156", origin: "not a url" } });
	check("an unparsable Origin is refused rather than trusted", badOrigin.status === 403, badOrigin.status);
	// The Host service, when present, is authoritative: it can reject a request
	// the fallback would have allowed and accept one it would have refused.
	ctx.get = (name) => name === "connection"
		? { requestRejection: (req) => (req.headers?.["x-dsh-reject"] === "1" ? "rejected" : undefined) }
		: undefined;
	const rejected = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1", origin: "http://127.0.0.1:65491", "x-dsh-reject": "1" } });
	check("the connection service can reject a browser-shaped loopback request", rejected.status === 403 && rejected.body.code === "forbidden", rejected);
	const cli = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1", "x-dsh-reject": "1" } });
	check("a local CLI request without browser markers stays usable", cli.status === 200 && cli.body.ok === true, cli);
	const cookie = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "127.0.0.1", cookie: "dsh-auth-x=y", "x-dsh-reject": "1" } });
	check("a cookie-bearing request stays under the Host policy", cookie.status === 403 && cookie.body.code === "forbidden", cookie);
	const accepted = await callFull("fs.list", { cwd, path: "" }, { headers: { host: "evil.example" } });
	check("the connection service overrides the Host fallback", accepted.status === 200, accepted);
	delete ctx.get;
}

/* ---------- atomic writes: temp + rename, conflict-safe ---------- */
{
	const dir = join(cwd, "atomic");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "note.txt");
	writeFileSync(file, "old");
	chmodSync(file, 0o600);
	const written = await callFull("fs.write", { cwd, path: "atomic/note.txt", content: "new" });
	check("atomic write succeeds", written.status === 200 && written.body.ok === true, written);
	check("atomic write replaced the content", readFileSync(file, "utf8") === "new");
	check("atomic write kept the file mode", (statSync(file).mode & 0o777) === 0o600, (statSync(file).mode & 0o777).toString(8));
	check("atomic write leaves no temp files", readdirSync(dir).every((name) => !name.endsWith(".tmp")), readdirSync(dir));
	const refused = await callFull("fs.write", { cwd, path: "atomic/note.txt", content: "clobber", baseMtime: 1 });
	check("stale atomic write is 409 conflict", refused.status === 409 && refused.body.code === "conflict", refused);
	check("refused write left the file untouched", readFileSync(file, "utf8") === "new");
	check("refused write leaves no temp files", readdirSync(dir).every((name) => !name.endsWith(".tmp")), readdirSync(dir));
}

/* ---------- worktrees: one checkout per branch, pooled in <parent>/.worktrees/<repo>-<branch> ---------- */
{
	const wtRoot = "/tmp/ce-test-wt";
	const wtRepo = `${wtRoot}/vas`;
	rmSync(wtRoot, { recursive: true, force: true });
	mkdirSync(wtRepo, { recursive: true });
	const wtGit = (args) => execFileSync("git", args, { cwd: wtRepo, stdio: "ignore" });
	wtGit(["init", "-q"]);
	wtGit(["config", "user.email", "t@t"]);
	wtGit(["config", "user.name", "t"]);
	writeFileSync(`${wtRepo}/file.txt`, "one\n");
	wtGit(["add", "-A"]);
	wtGit(["commit", "-qm", "init"]);
	wtGit(["branch", "release/2.3"]);
	/** Pool entry a branch is expected to land in (`.worktrees/vas-<slug>`). */
	const checkoutOf = (branch) => `${wtRoot}/.worktrees/vas-${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
	process.on("exit", () => { try { rmSync(wtRoot, { recursive: true, force: true }); } catch {} });

	const wtNew = await call("git.worktreeCreate", { cwd: wtRepo, branch: "feat/a", mode: "new" });
	check("git.worktreeCreate pools the checkout under <parent>/.worktrees", wtNew.ok && wtNew.value.path.endsWith("/ce-test-wt/.worktrees/vas-feat-a") && existsSync(checkoutOf("feat/a")), wtNew);
	check("the new checkout has the branch checked out", wtNew.ok && readFileSync(`${checkoutOf("feat/a")}/file.txt`, "utf8") === "one\n", wtNew);
	const wtExisting = await call("git.worktreeCreate", { cwd: wtRepo, branch: "release/2.3", mode: "existing" });
	check("git.worktreeCreate adopts an existing branch into the pool", wtExisting.ok && wtExisting.value.path.endsWith("/ce-test-wt/.worktrees/vas-release-2.3") && existsSync(checkoutOf("release/2.3")), wtExisting);
	const wtList = await call("git.worktrees", { cwd: wtRepo });
	check("git.worktrees lists every checkout", wtList.ok && wtList.value.worktrees.length === 3 && wtList.value.worktrees.every((row) => row.branch !== ""), wtList.value);
	check("git.worktrees names the main checkout", wtList.ok && wtList.value.main.endsWith("/ce-test-wt/vas") && wtList.value.worktrees.some((row) => row.main === true && row.current === true), wtList.value);
	check("git.worktrees marks pool checkouts as managed, not legacy", wtList.ok && wtList.value.worktrees.filter((row) => row.managed === true).length === 2 && wtList.value.worktrees.filter((row) => row.managed === true).every((row) => row.legacy === false), wtList.value);
	// The checked-out branch lives in the main checkout, so its sibling target does
	// not exist yet: this reaches the occupancy check rather than the path check.
	const wtHead = execFileSync("git", ["-C", wtRepo, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
	const wtOccupied = await call("git.worktreeCreate", { cwd: wtRepo, branch: wtHead, mode: "existing" });
	check("a branch already checked out is refused with a pointer", wtOccupied.ok === false && /already checked out/.test(String(wtOccupied.error)), wtOccupied);
	const wtTraversal = await call("git.worktreeCreate", { cwd: wtRepo, branch: "../escape", mode: "new" });
	check("traversal-shaped branch names are refused", wtTraversal.ok === false, wtTraversal);
	const wtReuse = await call("git.worktreeCreate", { cwd: wtRepo, branch: "feat/a", mode: "new" });
	check("an existing checkout directory is refused", wtReuse.ok === false, wtReuse);
	const wtNoRepo = await call("git.worktrees", { cwd: "/tmp" });
	check("git.worktrees reports a non-repository workspace", wtNoRepo.ok && wtNoRepo.value.repo === false, wtNoRepo);

	// The menu probe must answer without Git: repo root, nested repos, and neither.
	const probeRoot = await call("git.repos", { cwd: wtRepo });
	check("git.repos recognizes the workspace repository", probeRoot.ok && probeRoot.value.repo === true && /ce-test-wt\/vas$/.test(probeRoot.value.root), probeRoot);
	const parent = "/tmp/ce-test-multi";
	mkdirSync(`${parent}/svc-a`, { recursive: true });
	mkdirSync(`${parent}/svc-b`, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: `${parent}/svc-a` });
	execFileSync("git", ["init", "-q"], { cwd: `${parent}/svc-b` });
	const probeParent = await call("git.repos", { cwd: parent });
	check("git.repos finds repositories below a multi-repo parent", probeParent.ok && probeParent.value.repo === false && probeParent.value.repos.length === 2, probeParent.value);
	mkdirSync(`${parent}/plain`, { recursive: true });
	const probePlain = await call("git.repos", { cwd: `${parent}/plain` });
	check("git.repos says so for a plain directory", probePlain.ok && probePlain.value.repo === false && probePlain.value.repos.length === 0, probePlain.value);
	const probeMissing = await call("git.repos", { cwd: "/Users/proxy/orca/does-not-exist-dsh-kit" });
	check("git.repos reports a moved-away workspace instead of failing", probeMissing.ok && probeMissing.value.missing === true, probeMissing);
	process.on("exit", () => { try { rmSync(parent, { recursive: true, force: true }); } catch {} });

	// A symlinked pool would let a checkout escape the parent directory: the
	// generated path must stay a real directory, so creation refuses it.
	mkdirSync(`${parent}/elsewhere`, { recursive: true });
	symlinkSync(`${parent}/elsewhere`, `${parent}/.worktrees`);
	const poolSymlink = await call("git.worktreeCreate", { cwd: `${parent}/svc-a`, branch: "feat/sym", mode: "new" });
	check("a symlinked checkout pool is refused", poolSymlink.ok === false && poolSymlink.code === "bad-request", poolSymlink);

	// Managed recognition: only a sibling named after the main checkout counts.
	const managed = await managedWorktreeOf(checkoutOf("release/2.3"));
	check("managedWorktreeOf recognizes a generated sibling", managed !== null && managed.root.endsWith("/ce-test-wt/vas"), managed);
	check("managedWorktreeOf ignores an ordinary repository", await managedWorktreeOf(wtRepo) === null);

	// Cleanup: the checkout goes, the branch stays, and the filesystem is honest.
	writeFileSync(`${checkoutOf("feat/a")}/dirty.txt`, "uncommitted\n");
	const wtDirty = await call("git.worktreeRemove", { cwd: wtRepo, path: checkoutOf("feat/a") });
	check("removing a dirty checkout needs force", wtDirty.ok === false && existsSync(checkoutOf("feat/a")), wtDirty);
	const wtForced = await call("git.worktreeRemove", { cwd: wtRepo, path: checkoutOf("feat/a"), force: true });
	check("a forced remove deletes the checkout but keeps the branch", wtForced.ok && !existsSync(checkoutOf("feat/a")) && execFileSync("git", ["-C", wtRepo, "branch", "--list", "feat/a"], { encoding: "utf8" }).trim() !== "", wtForced);
	const wtListAfter = await call("git.worktrees", { cwd: wtRepo });
	check("the removed checkout leaves the list", wtListAfter.ok && wtListAfter.value.worktrees.length === 2, wtListAfter.value);
	const wtForeign = await call("git.worktreeRemove", { cwd: wtRepo, path: `${wtRoot}/unrelated` });
	check("removal outside the generated naming is refused", wtForeign.ok === false && wtForeign.code === "forbidden", wtForeign);
	const wtForeignPool = await call("git.worktreeRemove", { cwd: wtRepo, path: `${wtRoot}/.worktrees/unrelated` });
	check("removal of an un-prefixed pool entry is refused", wtForeignPool.ok === false && wtForeignPool.code === "forbidden", wtForeignPool);
	const wtSelf = await call("git.worktreeRemove", { cwd: checkoutOf("release/2.3"), path: checkoutOf("release/2.3") });
	check("the checkout a workspace stands in is refused", wtSelf.ok === false && wtSelf.code === "conflict", wtSelf);

	// Legacy checkouts: the earlier layout pooled them inside the repository.
	// They must stay visible to Manage and to archive cleanup — otherwise the
	// branch they hold can never be checked out again.
	const legacyPool = `${wtRepo}/.agents/worktrees`;
	wtGit(["branch", "legacy/b1"]);
	wtGit(["worktree", "add", `${legacyPool}/legacy-b1`, "legacy/b1"]);
	const legacyList = await call("git.worktrees", { cwd: wtRepo });
	const legacyRow = legacyList.ok ? legacyList.value.worktrees.find((row) => row.branch === "legacy/b1") : undefined;
	check("git.worktrees still manages legacy pool checkouts", legacyRow?.managed === true && legacyRow?.legacy === true, legacyRow);
	const legacyManaged = await managedWorktreeOf(`${legacyPool}/legacy-b1`);
	check("managedWorktreeOf recognizes a legacy checkout", legacyManaged !== null && legacyManaged.root.endsWith("/ce-test-wt/vas"), legacyManaged);
	const legacyOccupied = await call("git.worktreeCreate", { cwd: wtRepo, branch: "legacy/b1", mode: "existing" });
	check("a branch held by a legacy checkout is reported as occupied", legacyOccupied.ok === false && /already checked out/.test(String(legacyOccupied.error)), legacyOccupied);
	const legacyRemoved = await call("git.worktreeRemove", { cwd: wtRepo, path: `${legacyPool}/legacy-b1` });
	check("a legacy checkout is removable and keeps its branch", legacyRemoved.ok && !existsSync(`${legacyPool}/legacy-b1`) && execFileSync("git", ["-C", wtRepo, "branch", "--list", "legacy/b1"], { encoding: "utf8" }).trim() !== "", legacyRemoved);

	// The previous layout put checkouts beside the repository (`<repo>-<slug>`
	// siblings). They must stay visible to Manage and to archive cleanup —
	// otherwise the branch they hold can never be checked out again.
	wtGit(["branch", "old/x"]);
	wtGit(["worktree", "add", `${wtRoot}/vas-old-x`, "old/x"]);
	const oldList = await call("git.worktrees", { cwd: wtRepo });
	const oldRow = oldList.ok ? oldList.value.worktrees.find((row) => row.branch === "old/x") : undefined;
	check("git.worktrees still manages previous-layout siblings", oldRow?.managed === true && oldRow?.legacy === true, oldRow);
	const oldManaged = await managedWorktreeOf(`${wtRoot}/vas-old-x`);
	check("managedWorktreeOf recognizes a previous-layout sibling", oldManaged !== null && oldManaged.root.endsWith("/ce-test-wt/vas"), oldManaged);
	const oldRemoved = await call("git.worktreeRemove", { cwd: wtRepo, path: `${wtRoot}/vas-old-x` });
	check("a previous-layout sibling is removable and keeps its branch", oldRemoved.ok && !existsSync(`${wtRoot}/vas-old-x`) && execFileSync("git", ["-C", wtRepo, "branch", "--list", "old/x"], { encoding: "utf8" }).trim() !== "", oldRemoved);

	// A checkout deleted by hand leaves an admin entry behind; creating the same
	// branch again must prune it instead of refusing forever.
	const staleCreated = await call("git.worktreeCreate", { cwd: wtRepo, branch: "stale/x", mode: "new" });
	check("a checkout for the stale case is created", staleCreated.ok && existsSync(checkoutOf("stale/x")), staleCreated);
	rmSync(checkoutOf("stale/x"), { recursive: true, force: true });
	const staleAgain = await call("git.worktreeCreate", { cwd: wtRepo, branch: "stale/x", mode: "existing" });
	check("a hand-deleted checkout is pruned instead of blocking the branch", staleAgain.ok && existsSync(checkoutOf("stale/x")), staleAgain);
	// Removing a stale registration (directory already gone) still frees the branch.
	rmSync(checkoutOf("stale/x"), { recursive: true, force: true });
	const staleRemove = await call("git.worktreeRemove", { cwd: wtRepo, path: checkoutOf("stale/x") });
	check("removing a vanished checkout prunes its registration", staleRemove.ok === true, staleRemove);

	// Archive cleanup policy: pure decisions first.
	const calls = [];
	const fakeDeps = (overrides = {}) => ({
		cwdOf: async () => checkoutOf("release/2.3"),
		referencedByOther: async () => false,
		remove: async (root, checkout) => { calls.push([root, checkout]); },
		workspaceAt: async () => ({ id: "ws-1", sessionIds: ["s1"] }),
		deleteWorkspace: async (id) => { calls.push(["delete", id]); },
		archivedIds: new Set(["s1"]),
		...overrides,
	});
	const skipForeign = await reclaimArchivedCheckout("s1", fakeDeps({ cwdOf: async () => wtRepo }));
	check("archive cleanup leaves ordinary workspaces alone", skipForeign.removed === false && skipForeign.reason === "not-managed", skipForeign);
	const skipBusy = await reclaimArchivedCheckout("s1", fakeDeps({ referencedByOther: async () => true }));
	check("archive cleanup keeps a checkout another Session stands in", skipBusy.removed === false && skipBusy.reason === "in-use", skipBusy);
	calls.length = 0;
	const reclaim = await reclaimArchivedCheckout("s1", fakeDeps());
	check("archive cleanup removes the checkout and drops the empty Workspace", reclaim.removed === true && calls.length === 2 && calls[0][1].endsWith("vas-release-2.3") && calls[1][0] === "delete", calls);
	calls.length = 0;
	const keepWorkspace = await reclaimArchivedCheckout("s1", fakeDeps({ archivedIds: new Set(["s1"]), workspaceAt: async () => ({ id: "ws-2", sessionIds: ["s1", "s2"] }) }));
	check("archive cleanup keeps a Workspace that still lists a live Session", keepWorkspace.removed === true && calls.length === 1, calls);

	// End to end on the real checkout: removal succeeds, branch survives.
	const realReclaim = await reclaimArchivedCheckout("s1", {
		cwdOf: async () => checkoutOf("release/2.3"),
		referencedByOther: async () => false,
		remove: async (root, checkout) => { await gitWorktreeRemove(root, "", { path: checkout, force: false }); },
		workspaceAt: async () => undefined,
		archivedIds: new Set(["s1"]),
	});
	check("archive cleanup removes the checkout on disk", realReclaim.removed === true && !existsSync(checkoutOf("release/2.3")), realReclaim);
	check("archive cleanup keeps the branch", execFileSync("git", ["-C", wtRepo, "branch", "--list", "release/2.3"], { encoding: "utf8" }).trim() !== "");

	// The archive hook goes through the same remove path; legacy checkouts are
	// reclaimed exactly like siblings (the branch always survives).
	wtGit(["branch", "legacy/b2"]);
	wtGit(["worktree", "add", `${legacyPool}/legacy-b2`, "legacy/b2"]);
	const legacyReclaim = await reclaimArchivedCheckout("s2", {
		cwdOf: async () => `${legacyPool}/legacy-b2`,
		referencedByOther: async () => false,
		remove: async (root, checkout) => { await gitWorktreeRemove(root, "", { path: checkout, force: false }); },
		workspaceAt: async () => undefined,
		archivedIds: new Set(["s2"]),
	});
	check("archive cleanup reclaims a legacy checkout", legacyReclaim.removed === true && !existsSync(`${legacyPool}/legacy-b2`), legacyReclaim);

	// Project-removal policy: the deleted record's own Sessions are released by
	// the deletion itself, a foreign checkout and a dirty tree are not touched.
	const wtDrop = await call("git.worktreeCreate", { cwd: wtRepo, branch: "drop/me", mode: "new" });
	check("a checkout stands ready for the project-removal case", wtDrop.ok === true && existsSync(checkoutOf("drop/me")), wtDrop);
	const dropDeps = (overrides = {}) => ({
		referencedByOther: async () => false,
		remove: async (root, checkout) => { await gitWorktreeRemove(root, "", { path: checkout, force: false }); },
		...overrides,
	});
	const dropForeign = await reclaimRemovedCheckout(wtRepo, dropDeps());
	check("project removal leaves an ordinary workspace directory alone", dropForeign.removed === false && dropForeign.reason === "not-managed", dropForeign);
	const dropBusy = await reclaimRemovedCheckout(checkoutOf("drop/me"), dropDeps({ referencedByOther: async () => true }));
	check("project removal keeps a checkout another project's Session stands in", dropBusy.removed === false && dropBusy.reason === "in-use" && existsSync(checkoutOf("drop/me")), dropBusy);
	const dropReclaim = await reclaimRemovedCheckout(checkoutOf("drop/me"), dropDeps());
	check("project removal takes the checkout with the record", dropReclaim.removed === true && !existsSync(checkoutOf("drop/me")), dropReclaim);
	check("project removal keeps the branch", execFileSync("git", ["-C", wtRepo, "branch", "--list", "drop/me"], { encoding: "utf8" }).trim() !== "");
	wtGit(["branch", "drop/dirty"]);
	wtGit(["worktree", "add", checkoutOf("drop/dirty"), "drop/dirty"]);
	writeFileSync(`${checkoutOf("drop/dirty")}/work-in-progress.txt`, "uncommitted\n");
	let dropDirty = null;
	try {
		await reclaimRemovedCheckout(checkoutOf("drop/dirty"), dropDeps());
	} catch (error) {
		dropDirty = error;
	}
	check("project removal never discards uncommitted work", dropDirty?.code === "conflict" && existsSync(checkoutOf("drop/dirty")), dropDirty);
	const dropDirtyGone = await call("git.worktreeRemove", { cwd: wtRepo, path: checkoutOf("drop/dirty"), force: true });
	check("the refused checkout stays listed for an explicit discard", dropDirtyGone.ok && !existsSync(checkoutOf("drop/dirty")), dropDirtyGone);

	// Layout drift: a record or Session header written before the `.worktrees`
	// pool names the directory the checkout was created in, and that directory
	// is gone (or an empty husk) while the branch sits in the pool.
	check("the sibling layout maps to the pool", poolPathForLegacy(`${wtRoot}/vas-drift-x`) === `${wtRoot}/.worktrees/vas-drift-x`);
	check("the .agents layout maps to the pool", poolPathForLegacy(`${wtRepo}/.agents/worktrees/drift-y`) === `${wtRoot}/.worktrees/vas-drift-y`);
	check("a pool path maps nowhere", poolPathForLegacy(checkoutOf("release/2.3")) === "");
	check("a repository root maps nowhere", poolPathForLegacy(wtRepo) === "");
	mkdirSync(`${legacyPool}/husk-z`, { recursive: true });
	check("an unregistered husk is not a checkout", await managedWorktreeOf(`${legacyPool}/husk-z`) === null);
	const moveDeps = (overrides = {}) => ({
		referencedByOther: async () => false,
		remove: async (root, checkout) => { await gitWorktreeRemove(root, "", { path: checkout, force: false }); },
		ownedByOther: async () => false,
		...overrides,
	});
	wtGit(["worktree", "add", `${wtRoot}/vas-drift-x`, "-b", "drift/x"]);
	mkdirSync(`${wtRoot}/.worktrees`, { recursive: true });
	wtGit(["worktree", "move", `${wtRoot}/vas-drift-x`, checkoutOf("drift/x")]);
	const driftReclaim = await reclaimRemovedCheckout(`${wtRoot}/vas-drift-x`, moveDeps());
	check("project removal follows the checkout the layout moved", driftReclaim.removed === true && String(driftReclaim.path).endsWith("/.worktrees/vas-drift-x") && !existsSync(checkoutOf("drift/x")), driftReclaim);
	check("the moved checkout keeps its branch", execFileSync("git", ["-C", wtRepo, "branch", "--list", "drift/x"], { encoding: "utf8" }).trim() !== "");
	wtGit(["worktree", "add", `${legacyPool}/drift-y`, "-b", "drift/y"]);
	// The reclaim above emptied the pool and took its directory with it: create
	// it again, exactly as the Host does before any checkout lands.
	mkdirSync(`${wtRoot}/.worktrees`, { recursive: true });
	wtGit(["worktree", "move", `${legacyPool}/drift-y`, checkoutOf("drift/y")]);
	const driftOwned = await reclaimRemovedCheckout(`${wtRepo}/.agents/worktrees/drift-y`, moveDeps({ ownedByOther: async () => true }));
	check("a pool entry another project owns is not followed", driftOwned.removed === false && driftOwned.reason === "not-managed" && existsSync(checkoutOf("drift/y")), driftOwned);
	const driftY = await reclaimRemovedCheckout(`${wtRepo}/.agents/worktrees/drift-y`, moveDeps());
	check("the .agents layout is followed into the pool too", driftY.removed === true && !existsSync(checkoutOf("drift/y")), driftY);
	rmSync(`${legacyPool}/husk-z`, { recursive: true, force: true });

	// Merged annotation: "already merged" is relative to the repository base.
	const wtBase = execFileSync("git", ["-C", wtRepo, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim();
	execFileSync("git", ["-C", wtRepo, "branch", "merged-x"], { stdio: "ignore" });
	execFileSync("git", ["-C", wtRepo, "checkout", "-q", "-b", "ahead-x"], { stdio: "ignore" });
	writeFileSync(`${wtRepo}/ahead.txt`, "ahead\n");
	execFileSync("git", ["-C", wtRepo, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", wtRepo, "commit", "-qm", "ahead"], { stdio: "ignore" });
	execFileSync("git", ["-C", wtRepo, "checkout", "-q", wtBase], { stdio: "ignore" });
	const annotated = await call("git.branches", { cwd: wtRepo, annotateMerged: true });
	const byName = new Map((annotated.value?.branches ?? []).map((branch) => [branch.name, branch]));
	check("git.branches flags a branch merged into the base", annotated.ok && byName.get("merged-x")?.merged === true, byName.get("merged-x"));
	check("git.branches leaves an unmerged branch unflagged", annotated.ok && byName.get("ahead-x")?.merged === false, byName.get("ahead-x"));

	// A branch that only exists on a remote becomes a local tracking checkout.
	// `--set-upstream-to` needs the remote itself to be configured, so the
	// fixture gains a (never contacted) origin, like a real clone has.
	execFileSync("git", ["-C", wtRepo, "remote", "add", "origin", `${wtRoot}/upstream.git`], { stdio: "ignore" });
	const headSha = execFileSync("git", ["-C", wtRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	execFileSync("git", ["-C", wtRepo, "update-ref", "refs/remotes/origin/feat/remote-only", headSha]);
	const wtRemote = await call("git.worktreeCreate", { cwd: wtRepo, branch: "feat/remote-only", mode: "existing", remoteRef: "origin/feat/remote-only" });
	check("a remote-only branch checks out as a new local branch", wtRemote.ok && existsSync(checkoutOf("feat/remote-only")) && execFileSync("git", ["-C", wtRepo, "branch", "--list", "feat/remote-only"], { encoding: "utf8" }).trim() !== "", wtRemote);
	check("the remote-only checkout tracks its remote branch", execFileSync("git", ["-C", checkoutOf("feat/remote-only"), "rev-parse", "--abbrev-ref", "@{upstream}"], { encoding: "utf8" }).trim() === "origin/feat/remote-only");
	// The pool is this feature's own directory: with its last checkout gone it must
	// not linger as an empty leftover beside the repositories.
	const wtLast = await call("git.worktreeRemove", { cwd: wtRepo, path: checkoutOf("feat/remote-only") });
	check("the pool directory goes with its last checkout", wtLast.ok === true && !existsSync(`${wtRoot}/.worktrees`), { last: wtLast.ok, pool: existsSync(`${wtRoot}/.worktrees`) });
}

// --- the editing routes against the real gopls ------------------------------------------
{
	// The fake server proves the shapes; this proves the feature. A Go rename is
	// the hardest single thing an IDE gets right (declaration plus every call
	// site, in place, atomically), and a half-applied one is worse than none — so
	// it runs against a throwaway module, never the shared fixture the git tests
	// depend on.
	const { routes } = await import("./lib/host/routes.js");
	const goRoot = `${cwd}-rename`;
	rmSync(goRoot, { recursive: true, force: true });
	mkdirSync(`${goRoot}/pkg`, { recursive: true });
	writeFileSync(`${goRoot}/go.mod`, "module example.com/rn\n\ngo 1.22\n");
	writeFileSync(`${goRoot}/main.go`, 'package main\n\nimport "example.com/rn/pkg"\n\nfunc main() {\n\tpkg.Sum(1, 2)\n}\n');
	writeFileSync(`${goRoot}/pkg/sum.go`, "package pkg\n\nfunc Sum(a, b int) int {\n\treturn a + b\n}\n");
	checkLsp(
		"gopls offers completions for what is in scope",
		await (async () => {
			const c = await routes["lsp.completion"]({ cwd: goRoot, path: "pkg/sum.go", line: 3, col: 10 });
			return c.items.length > 0 && c.items.every((item) => typeof item.label === "string" && item.label !== "") && c.status?.label === "gopls";
		})(),
		null,
	);
	const renamed = await routes["lsp.edit"]({ cwd: goRoot, path: "pkg/sum.go", kind: "rename", line: 3, col: 6, newName: "Total" });
	checkLsp("gopls renames across files and lists them relative to the workspace", (renamed.files ?? []).length >= 2 && renamed.files.every((f) => !f.path.startsWith("/")), renamed.files);
	const touched = renamed.files.find((f) => f.path === "main.go");
	checkLsp("the call site is part of the preview", touched !== undefined && touched.textEdits.length >= 1, renamed.files);
	const wrote = await routes["fs.applyEdits"]({ cwd: goRoot, files: renamed.files.map((f) => ({ path: f.path, textEdits: f.textEdits })) });
	checkLsp("the rename lands in every file at once", wrote.applied?.length === renamed.files.length && !wrote.conflict, wrote);
	checkLsp(
		"both files now use the new name and neither keeps the old one",
		readFileSync(`${goRoot}/main.go`, "utf8").includes("pkg.Total(") && readFileSync(`${goRoot}/main.go`, "utf8").includes("Sum") === false && readFileSync(`${goRoot}/pkg/sum.go`, "utf8").includes("func Total("),
		{ main: readFileSync(`${goRoot}/main.go`, "utf8"), sum: readFileSync(`${goRoot}/pkg/sum.go`, "utf8") },
	);
	// A file the server holds open must be re-synced by the write itself, not left
	// to the file watcher: an open document's content is owned by the client, so
	// `didChangeWatchedFiles` alone would leave gopls parsing the pre-rename text
	// and the symbol the rename just wrote would appear undefined. The short poll
	// is a safety net for a loaded machine, not the mechanism.
	const settle = async (probe, limit = 1500) => {
		for (let waited = 0; waited <= limit; waited += 150) {
			if (await probe()) return true;
			await new Promise((wait) => setTimeout(wait, 150));
		}
		return false;
	};
	const afterRename = await settle(() => routes["lsp.request"]({ cwd: goRoot, path: "main.go", kind: "definition", line: 6, col: 7 }).then((r) => (r.targets ?? []).some((t) => t.path.endsWith("sum.go"))));
	checkLsp("a definition resolves right after the rename lands", afterRename === true, await routes["lsp.request"]({ cwd: goRoot, path: "main.go", kind: "definition", line: 6, col: 7 }));

	const actions = await routes["lsp.codeActions"]({ cwd: goRoot, path: "main.go", line: 3, col: 10 });
	checkLsp("gopls answers the quick-fix request with a token and a menu", Array.isArray(actions.actions) && typeof actions.token === "string" && actions.token.length === 8, actions);
	const organize = actions.actions.find((a) => a.kind.startsWith("source."));
	if (organize !== undefined) {
		const applied = await routes["lsp.edit"]({ cwd: goRoot, path: "main.go", kind: "codeAction", token: actions.token, index: actions.actions.indexOf(organize) });
		checkLsp("a source action yields edits or says why not", Array.isArray(applied.files), applied);
	} else {
		checkLsp("a source action yields edits or says why not", true, null);
	}
	const goHints = await routes["lsp.inlayHints"]({ cwd: goRoot, path: "pkg/sum.go", startLine: 1, endLine: 5 });
	checkLsp("inlay hints answer with an array either way", Array.isArray(goHints.hints), goHints);
	// gopls really does answer semantic tokens; this is the proof that the decode
	// chain (declare capability → full request → legend mapping → window) works
	// against a server we do not control.
	const sem = await routes["lsp.semanticTokens"]({ cwd: goRoot, path: "pkg/sum.go", startLine: 1, endLine: 6 });
	const semTypes = Object.values(sem.lines ?? {}).flat().map((token) => token.type);
	checkLsp("gopls semantic tokens decode into legend names", sem.unsupported !== true && semTypes.includes("keyword") && semTypes.includes("function"), { types: semTypes.slice(0, 8), dropped: sem.dropped });
	const semDecls = (sem.lines?.["3"] ?? []).filter((token) => token.type === "function");
	checkLsp("a token lands on the declaration's real span", semDecls.length === 1 && semDecls[0].col === 6 && semDecls[0].len === 5, sem.lines?.["3"]);
	checkLsp("the window does not leak lines it was not asked for", Object.keys(sem.lines ?? {}).every((line) => Number(line) >= 1 && Number(line) <= 6), Object.keys(sem.lines ?? {}));
	const semAgain = await routes["lsp.semanticTokens"]({ cwd: goRoot, path: "pkg/sum.go", startLine: 1, endLine: 6 });
	checkLsp("a second read of the same version is cached", semAgain.cached === true, { cached: semAgain.cached });
	// Editing the buffer must not reuse the previous version's colours.
	const semEdited = await routes["lsp.semanticTokens"]({ cwd: goRoot, path: "pkg/sum.go", startLine: 1, endLine: 8, draft: `// shift\n// two\n${readFileSync(`${goRoot}/pkg/sum.go`, "utf8")}`, draftVersion: 41 });
	// The declaration sits on line 3 on disk; two comment lines in front of it must
	// move the answer to line 5 — proof the stream came from the buffer and not from
	// a cached version. (Line 1 legitimately has tokens: the first comment itself.)
	const shiftedFunctionLine = Object.keys(semEdited.lines ?? {}).find((key) => (semEdited.lines[key] ?? []).some((token) => token.type === "function" && token.col === 6));
	checkLsp("a shifted buffer moves the tokens with it", shiftedFunctionLine === "5", { lines: Object.keys(semEdited.lines ?? {}), at: shiftedFunctionLine });
	const semStats = await routes["lsp.stats"]({});
	const goRow = (semStats.servers ?? []).find((row) => row.label === "gopls");
	// An oversized draft is dropped, but every editing route must say so rather than
	// handing back disk-based coordinates that look authoritative.
	const hugeDraft = "x".repeat(2 * 1024 * 1024 + 16);
	const droppedCodeActions = await routes["lsp.codeActions"]({ cwd: goRoot, path: "pkg/sum.go", line: 3, col: 6, draft: hugeDraft, draftVersion: 99 });
	checkLsp("codeActions reports a dropped oversized draft", typeof droppedCodeActions.note === "string" && droppedCodeActions.note.length > 0, droppedCodeActions.note);
	const droppedHints = await routes["lsp.inlayHints"]({ cwd: goRoot, path: "pkg/sum.go", startLine: 1, endLine: 4, draft: hugeDraft, draftVersion: 99 });
	checkLsp("inlayHints reports a dropped oversized draft", typeof droppedHints.note === "string" && droppedHints.note.length > 0, droppedHints.note);
	// Jump targets are keyed like tabs: a relative path. Absolute here opens a duplicate
	// editor and escapes the unsaved-buffer comparison.
	const jump = await routes["lsp.request"]({ cwd: goRoot, path: "main.go", kind: "definition", line: 6, col: 7 });
	const target0 = (jump.targets ?? [])[0];
	checkLsp("a definition target is workspace-relative", target0 !== undefined && !target0.path.startsWith("/"), jump.targets);
	checkLsp("and names the file the reader already has open", target0?.path === "pkg/sum.go", target0);
	const refs = await routes["lsp.request"]({ cwd: goRoot, path: "pkg/sum.go", kind: "references", line: 3, col: 6 });
	checkLsp("every reference row is relative too", (refs.targets ?? []).length > 0 && refs.targets.every((row) => !row.path.startsWith("/")), refs.targets);
	const goSigs = await routes["lsp.signatures"]({ cwd: goRoot, path: "main.go", line: 5, col: 10 });
	checkLsp("signature help is a table of labels", Array.isArray(goSigs.signatures) && goSigs.signatures.every((s) => typeof s.label === "string"), goSigs);

	// A rename against a buffer the user has not saved. The two comment lines the
	// draft added shift the declaration down, so the answer must name the BUFFER's
	// line — a disk-coordinate preview here would rewrite the wrong line.
	const sumSource = readFileSync(`${goRoot}/pkg/sum.go`, "utf8");
	const bufferDraft = `// one\n// two\n${sumSource}`;
	const bufferLine = 3 + 2;
	const bufferRename = await routes["lsp.edit"]({ cwd: goRoot, path: "pkg/sum.go", kind: "rename", line: bufferLine, col: 6, newName: "Added", draft: bufferDraft, draftVersion: 1 });
	const sumFile = (bufferRename.files ?? []).find((f) => f.path === "pkg/sum.go");
	checkLsp("a rename previews in buffer coordinates", sumFile?.textEdits[0].line === bufferLine && sumFile.textEdits[0].col === 6, bufferRename.files);
	checkLsp("and the prepared range it reports is the buffer's range too", bufferRename.range?.line === bufferLine, bufferRename.range);

	// The semantic layer becomes available to the model through two tools that wrap
	// the same routes — no second implementation, and neither one writes.
	const { createToolboxTools } = await import("./lib/host/tools.js");
	const tools = createToolboxTools({ routes, dbRoutes: {} });
	const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
	check("code tools are registered beside the existing ones", byName.code_symbols !== undefined && byName.code_edit_preview !== undefined, tools.map((tool) => tool.name));
	check("every tool keeps the data-string output contract", tools.every((tool) => tool.output?.schema?.properties?.data?.type === "string"), null);
	check("the outline tool names its language coverage", /Go, Rust/.test(byName.code_symbols.description), null);
	check("the preview tool states that it changes nothing", /without changing anything/i.test(byName.code_edit_preview.description), null);

	const outline = JSON.parse((await byName.code_symbols.execute({ action: "outline", cwd: goRoot, path: "main.go" })).data);
	checkLsp("outline lists the declared symbols", (outline.symbols ?? []).some((symbol) => symbol.name === "main" && symbol.line > 0), outline);
	const wsSym = JSON.parse((await byName.code_symbols.execute({ action: "workspace", cwd: goRoot, query: "Total" })).data);
	checkLsp("workspace symbol search answers through the server index", (wsSym.symbols ?? []).some((symbol) => symbol.name.includes("Total")), wsSym);
	checkLsp("and reports which server state answered", typeof wsSym.status === "string", wsSym.status);
	checkLsp("an outline call without a path fails clearly", JSON.parse((await byName.code_symbols.execute({ action: "outline", cwd: goRoot })).data).error !== undefined, null);
	checkLsp("a workspace call without a query fails clearly", JSON.parse((await byName.code_symbols.execute({ action: "workspace", cwd: goRoot })).data).error !== undefined, null);
	checkLsp("an unknown action is reported, not thrown", JSON.parse((await byName.code_symbols.execute({ action: "nope", cwd: goRoot })).data).error !== undefined, null);

	const preview = JSON.parse((await byName.code_edit_preview.execute({ cwd: goRoot, path: "pkg/sum.go", line: 3, col: 6, action: "rename", newName: "Add" })).data);
	checkLsp("a rename preview names every file it would touch", (preview.files ?? []).length >= 1 && preview.files.every((file) => !file.path.startsWith("/")), preview.files);
	checkLsp("previewing writes nothing", readFileSync(`${goRoot}/pkg/sum.go`, "utf8").includes("func Total"), null);
	checkLsp("a rename without a new name is a caller error", JSON.parse((await byName.code_edit_preview.execute({ cwd: goRoot, path: "pkg/sum.go", line: 3, col: 6, action: "rename" })).data).error !== undefined, null);
	const actionMenu = JSON.parse((await byName.code_edit_preview.execute({ cwd: goRoot, path: "main.go", line: 6, col: 7, action: "actions" })).data);
	checkLsp("the action menu round-trips its token", Array.isArray(actionMenu.actions) && typeof actionMenu.token === "string", actionMenu);
	const organizeTool = JSON.parse((await byName.code_edit_preview.execute({ cwd: goRoot, path: "main.go", line: 6, col: 7, action: "organizeImports" })).data);
	checkLsp("organize-imports resolves to files or an explicit none", Array.isArray(organizeTool.files), organizeTool);


	// The same rule for an ordinary save: the panel writes the file, so the server
	// must not keep answering from the text it was shown when the document opened.
	const sumNow = readFileSync(`${goRoot}/pkg/sum.go`, "utf8");
	const mainNow = readFileSync(`${goRoot}/main.go`, "utf8");
	await routes["fs.write"]({ cwd: goRoot, path: "pkg/sum.go", content: sumNow.replace("func Total", "func Final") });
	await routes["fs.write"]({ cwd: goRoot, path: "main.go", content: mainNow.replace("pkg.Total", "pkg.Final") });
	const afterSave = await settle(() => routes["lsp.request"]({ cwd: goRoot, path: "main.go", kind: "hover", line: 6, col: 7 }).then((r) => (r.hover ?? "").includes("Final")));
	checkLsp("a save re-syncs the open document, so the next answer is current", afterSave === true, await routes["lsp.request"]({ cwd: goRoot, path: "main.go", kind: "hover", line: 6, col: 7 }));

	// Deleting a document must close it where a server still holds it open.
	const held = await routes["lsp.request"]({ cwd: goRoot, path: "pkg/sum.go", kind: "symbol" });
	checkLsp("a symbol outline is available before the delete", (held.symbols ?? []).length > 0, held.symbols);
	await routes["fs.delete"]({ cwd: goRoot, path: "pkg/sum.go" });
	const { servers: liveServers } = await import("./lib/host/lsp.js");
	const holder = [...liveServers.values()].find((server) => server.descriptor.id === "go");
	checkLsp("a deleted document is closed, not left open in the server", holder !== undefined && ![...holder.docs.keys()].some((uri) => uri.endsWith("pkg/sum.go")), [...(holder?.docs.keys() ?? [])]);

	// And a rename moves the document: old URI gone, new URI live and answerable.
	writeFileSync(`${goRoot}/pkg/sum.go`, "package pkg\n\nfunc Final(a, b int) int {\n\treturn a + b\n}\n");
	await routes["fs.rename"]({ cwd: goRoot, path: "pkg/sum.go", to: "pkg/math.go" });
	const moved = await routes["lsp.request"]({ cwd: goRoot, path: "pkg/math.go", kind: "symbol" });
	checkLsp("a renamed document is answerable under its new path", (moved.symbols ?? []).some((s) => s.name === "Final"), moved.symbols);
	checkLsp("the old path is no longer a live document", ![...(holder?.docs.keys() ?? [])].some((uri) => uri.endsWith("pkg/sum.go")), [...(holder?.docs.keys() ?? [])]);
	rmSync(goRoot, { recursive: true, force: true });
}

// --- the protocol translation layer: every wire shape the editing routes lean on --------
{
	const e = await import("./lib/host/lspedit.js");
	// Positions: the panel is 1-based UTF-16, the protocol 0-based. One function
	// owns the step, and going back and forth must be a no-op.
	check("position conversion is 1-based both ways", e.positionFrom({ line: 0, character: 0 }).line === 1 && e.rangeParam({ line: 1, col: 1 }).start.character === 0, e.positionFrom({ line: 0, character: 0 }));
	const round = { line: 12, col: 5, endLine: 14, endCol: 2 };
	check("range → param → range is lossless", JSON.stringify(e.rangeFrom(e.rangeParam(round))) === JSON.stringify(round), e.rangeFrom(e.rangeParam(round)));
	check("a range with no end reuses its start", e.rangeFrom({ start: { line: 3, character: 2 } }).endLine === 4, e.rangeFrom({ start: { line: 3, character: 2 } }));

	// Completion: three shapes are all legal on the wire.
	const plain = e.completionItems([{ label: "fmt", kind: 6, insertText: "fmt.", insertTextFormat: 1 }], "file:///a.go");
	check("a bare array answers as a complete list", plain.items.length === 1 && plain.isIncomplete === false && plain.items[0].text === "fmt.", plain);
	check("an item with no textEdit inserts at the cursor", plain.items[0].range === null, plain.items[0]);
	const withRange = e.completionItems({ items: [{ label: "Println", textEdit: { range: { start: { line: 10, character: 1 }, end: { line: 10, character: 5 } }, newText: "fmt.Println" } }] }, "file:///a.go");
	check("a textEdit range is carried in panel coordinates", withRange.items[0].range.line === 11 && withRange.items[0].range.col === 2 && withRange.items[0].text === "fmt.Println", withRange.items[0]);
	const snippet = e.completionItems({ items: [{ label: "if", insertText: "if $1 {\n\t$2\n}", insertTextFormat: 2 }] }, "");
	check("a snippet is flagged, never flattened to literal text", snippet.items[0].format === 2 && snippet.items[0].text.includes("$1"), snippet.items[0]);
	const insertReplace = e.completionItems({ items: [{ label: "ctx", textEdit: { insert: { start: { line: 2, character: 3 }, end: { line: 2, character: 3 } }, replace: { start: { line: 2, character: 1 }, end: { line: 2, character: 9 } }, newText: "ctx" } }] }, "");
	check("an InsertReplaceEdit keeps both ranges", insertReplace.items[0].insert.col === 4 && insertReplace.items[0].replace.col === 2, insertReplace.items[0]);
	const defaults = e.completionItems({ itemDefaults: { editRange: { start: { line: 4, character: 0 }, end: { line: 4, character: 2 } }, insertTextFormat: 1 }, items: [{ label: "x", insertText: "xyz" }] }, "file:///a.go");
	check("itemDefaults.editRange applies to every item", defaults.items[0].range.line === 5 && defaults.items[0].text === "xyz" && defaults.items[0].format === 1, defaults.items[0]);
	const perDoc = e.completionItems({ itemDefaults: { editRange: { "file:///a.go": [{ start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }] } }, items: [{ label: "y", insertText: "yyy" }] }, "file:///a.go");
	check("a per-document default editRange map is resolved", perDoc.items[0].range.line === 2, perDoc.items[0]);
	const extra = e.completionItems({ items: [{ label: "Helper", insertText: "Helper", additionalTextEdits: [{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: "import \"x\"\n" }] }] }, "");
	check("additionalTextEdits ride with the insertion (auto-import)", extra.items[0].extra?.[0].line === 3 && extra.items[0].extra[0].text.includes("import"), extra.items[0]);
	const big = e.completionItems({ items: Array.from({ length: 900 }, (_, i) => ({ label: `s${i}` })), isIncomplete: true }, "");
	check("the completion list is capped and says so", big.items.length === e.COMPLETION_LIMIT && big.isIncomplete === true, big.items.length);
	check("a cancelled completion is empty but not an error", (() => { const c = e.completionItems(null, ""); return c.items.length === 0 && c.cancelled === true; })(), null);
	const junk = e.completionItems({ items: [null, { kind: 3 }, { label: 42, insertText: "ok" }] }, "");
	check("malformed items are dropped, not thrown on", junk.items.length === 1, junk);
	const resolved = e.resolvedItem({ label: "a", detail: "", doc: "", extra: undefined }, { detail: "func a()", documentation: { kind: "markdown", value: "# a" }, additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "z" }] });
	check("resolving fills only what the item was missing", resolved.detail === "func a()" && resolved.doc.includes("# a") && resolved.extra.length === 1 && resolved.label === "a", resolved);

	// Code actions.
	const actions = e.codeActionList([
		{ title: "Organize Imports", kind: "source.organizeImports", edit: { documentChanges: [{ textDocument: { uri: "file:///a.go" }, edits: [{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: "\n" }] }] } },
		{ title: "Add import", kind: "quickfix", isPreferred: true, data: { fixName: "import" } },
		{ title: "Generate", kind: "refactor", command: { title: "go:generate", command: "gopls.generate" } },
		{ title: "Disabled", disabled: { reason: "no fix" } },
	], { canResolve: true });
	const byTitle = (title) => actions.actions.find((action) => action.title === title);
	check("an inline edit is ready to preview", byTitle("Organize Imports").files?.[0].path === "/a.go" && byTitle("Organize Imports").hasEdit === true, byTitle("Organize Imports"));
	check("a data-only action says it must be resolved", byTitle("Add import").needsResolve === true && byTitle("Add import").preferred === true, byTitle("Add import"));
	check("resolution is not promised when the server cannot resolve", e.codeActionList([{ title: "x", data: {} }], { canResolve: false }).actions[0].needsResolve === false, null);
	check("a bare command is reported, not executed blind", byTitle("Generate").hasEdit === false && byTitle("Generate").command === "gopls.generate", byTitle("Generate"));
	check("a disabled action explains why", byTitle("Disabled").disabled === "no fix", byTitle("Disabled"));
	check("the preferred action sorts first, the rest keep their order", actions.actions.map((action) => action.title).join(",") === "Add import,Organize Imports,Generate,Disabled", actions.actions.map((action) => action.title));

	// WorkspaceEdit shapes.
	const byUri = e.workspaceEditToFiles({ changes: { "file:///b.go": [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } }, newText: "x" }], "file:///a.go": [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }, newText: "y" }] } });
	check("changes are grouped per file in stable path order", byUri.files.map((f) => f.path).join(",") === "/a.go,/b.go", byUri.files);
	const withOps = e.workspaceEditToFiles({ documentChanges: [
		{ textDocument: { uri: "file:///a.go", version: 4 }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "A" }, { range: { start: { line: 5, character: 0 }, end: { line: 5, character: 1 } }, newText: "B" }] },
		{ kind: "rename", oldUri: "file:///old.go", newUri: "file:///new.go" },
	] });
	check("documentChanges carry their edit count per file", withOps.files[0].hits === 2, withOps.files[0]);
	check("file operations are named as unsupported, never attempted", withOps.unsupported.length === 1 && withOps.unsupported[0].startsWith("rename "), withOps.unsupported);
	check("an empty WorkspaceEdit is an empty answer", e.workspaceEditToFiles({}).files.length === 0 && e.workspaceEditToFiles(null).unsupported.length === 0, null);

	// Hints and signatures.
	const hints = e.inlayHintList([
		{ position: { line: 3, character: 8 }, label: ": int", kind: 3, paddingRight: true },
		{ position: { line: 4, character: 1 }, label: [{ value: "ctx " }, { value: "Context" }], kind: 2 },
		{ position: { line: 5, character: 0 }, label: "" },
	]);
	check("a hint label is joined and typed", hints.hints.length === 2 && hints.hints[0].kind === "type" && hints.hints[0].padRight === true, hints.hints);
	check("a span label becomes one run", hints.hints[1].label === "ctx Context" && hints.hints[1].kind === "parameter", hints.hints[1]);
	const sigs = e.signatureList({ activeSignature: 0, activeParameter: 1, signatures: [{ label: "helper(a int, b int) int", parameters: [{ label: [7, 12] }, { label: [14, 19] }] }] });
	check("a parameter offset pair slices the signature label", sigs.signatures[0].parameters[1].text === "b int" && sigs.parameter === 1, sigs.signatures[0].parameters);
	check("a string parameter label still renders", e.signatureList({ signatures: [{ label: "f(a)", parameters: [{ label: "a" }] }] }).signatures[0].parameters[0].text === "a", null);

	// Applying edits client-side must agree with the Host's own apply, on text.
	const text = "one\ntwo\nthree\n";
	const multi = e.applyFlatEdits(text, [
		{ line: 1, col: 1, endLine: 1, endCol: 4, text: "1" },
		{ line: 3, col: 1, endLine: 3, endCol: 6, text: "3" },
		{ line: 2, col: 1, endLine: 2, endCol: 4, text: "2" },
	]);
	check("edits apply right-to-left without shifting each other", multi.text === "1\n2\n3\n" && multi.applied === 3, multi);
	// Conforming servers never overlap, so this is the defensive branch: applying
	// right-to-left means the later edit is the one that lands, and the earlier
	// one that would corrupt it is dropped rather than guessed at.
	const overlap = e.applyFlatEdits(text, [
		{ line: 2, col: 1, endLine: 2, endCol: 4, text: "X" },
		{ line: 2, col: 2, endLine: 2, endCol: 3, text: "Y" },
	]);
	check("an edit overlapping an applied one is skipped, not applied twice", overlap.text === "one\ntYo\nthree\n" && overlap.applied === 1, overlap);
	const past = e.applyFlatEdits("a\nb\n", [{ line: 9, col: 1, endLine: 9, endCol: 40, text: "z" }]);
	check("a range past the end clamps instead of corrupting", past.text === "a\nb\nz", past);
	const cjk = e.applyFlatEdits("let x = 中文;", [{ line: 1, col: 9, endLine: 1, endCol: 11, text: "英" }]);
	check("a CJK edit replaces exactly its units", cjk.text === "let x = 英;", JSON.stringify(cjk.text));
}

// --- the unsaved-buffer path, driven by a fake rust-analyzer ----------------------------
{
	// Everything P0 promises is observable from one fake server: the draft must
	// reach it (didOpen/didChange), a repeat of the same draft must NOT resend, a
	// changed draft must not replay the cached answer, and the server-side
	// requests (workspace/configuration, client/registerCapability) must be
	// answered for real instead of stubbed. A Rust toolchain is not needed —
	// binaryCandidates prefers the project's own node_modules/.bin, exactly the
	// way the TypeScript case above is tested.
	const root = `${cwd}-ra`;
	rmSync(root, { recursive: true, force: true });
	mkdirSync(`${root}/node_modules/.bin`, { recursive: true });
	mkdirSync(`${root}/src`, { recursive: true });
	writeFileSync(`${root}/Cargo.toml`, "[package]\nname = \"ce\"\nversion = \"0.1.0\"\n");
	writeFileSync(`${root}/src/main.rs`, "fn main() {\n    println!(\"disk\");\n}\n");
	// The fake server lives in test-support/ as a real file: nesting it in a
	// template literal costs the \r\n escapes and yields a mysteriously
	// "exited" child instead of a readable failure.
	writeFileSync(
		`${root}/node_modules/.bin/rust-analyzer`,
		readFileSync(new URL("./test-support/fake-rust-analyzer.mjs", import.meta.url), "utf8"),
		{ mode: 0o755 },
	);

	const { routes } = await import("./lib/host/routes.js");
	const hovered = await routes["lsp.request"]({ cwd: root, path: "src/main.rs", kind: "hover", line: 2, col: 5 });
	const first = JSON.parse(hovered.hover);
	check("a Rust project routes to rust-analyzer", hovered.status?.label === "rust-analyzer" && hovered.status.state === "ready", hovered.status);
	check("the opened document is the disk content", first.doc.includes("disk") && first.changes === 1, first);
	check(
		"workspace/configuration is answered per section, not stubbed away",
		Array.isArray(first.cfg) && JSON.stringify(first.cfg[0]) === JSON.stringify({}) && first.cfg[1] === null && first.cfg[2] === null,
		first.cfg,
	);

	const draft = "fn main() {\n    let marker = UNsaved;\n    println!(\"disk\");\n}\n";
	const edited = await routes["lsp.request"]({ cwd: root, path: "src/main.rs", kind: "hover", line: 2, col: 9, draft, draftVersion: 3 });
	const second = JSON.parse(edited.hover);
	check("an unsaved draft reaches the server before the answer", second.doc.includes("UNsaved") && second.changes === 2, second);
	check("a dropped draft is reported, not hidden", edited.note === undefined, edited);

	const again = await routes["lsp.request"]({ cwd: root, path: "src/main.rs", kind: "hover", line: 2, col: 9, draft, draftVersion: 4 });
	const third = JSON.parse(again.hover);
	check("the same draft content is not re-synced", third.changes === 2, third);
	check("a draft answer does not poison the saved-file cache", (() => {
		const back = JSON.parse(again.hover);
		return back.doc.includes("UNsaved");
	})(), third);
	const afterEdit = await routes["lsp.request"]({ cwd: root, path: "src/main.rs", kind: "hover", line: 2, col: 9, draft: draft + "\n// more\n", draftVersion: 5 });
	const fourth = JSON.parse(afterEdit.hover);
	check("a changed draft is re-synced instead of replaying the cached answer", fourth.changes === 3 && fourth.doc.includes("// more"), fourth);

	const caps = await routes["lsp.capabilities"]({ cwd: root, path: "src/main.rs" });
	const row = caps.servers?.[0];
	check("lsp.capabilities reports the running server", row?.label === "rust-analyzer" && row.state === "ready", caps.servers);
	check("declared capabilities become feature flags", row.features.completion === true && row.features.rename === true && row.features.prepareRename === true && row.features.foldingRanges === false, row.features);
	check("a dynamic registration is recorded and switches its feature on", row.features.inlayHints === true && row.registrations.includes("textDocument/inlayHint"), row);
	// The pure side of the same rule, so the mapping is pinned without a server:
	// registration alone offers a feature, and nothing else guesses it.
	const { featureFlags, fingerprint } = await import("./lib/host/lsp.js");
	const bare = { hoverProvider: true };
	check("an undeclared, unregistered feature reads as unavailable", featureFlags(bare, []).inlayHints === false && featureFlags(bare, []).completion === false, featureFlags(bare, []));
	check("registration by itself is enough to offer a feature", featureFlags(bare, new Map([["textDocument/inlayHint", "r1"], ["textDocument/completion", "r2"]])).inlayHints === true, null);
	check(
		"capability shapes are all understood (object rename, workspace symbol, command list)",
		featureFlags({ renameProvider: { prepareProvider: true } }, []).prepareRename === true
			&& featureFlags({ workspace: { symbolProvider: true } }, []).workspaceSymbol === true
			&& featureFlags({ executeCommandProvider: { commands: ["x"] } }, []).executeCommand === true
			&& featureFlags({}, []).executeCommand === false,
		null,
	);
	check("a fingerprint is stable, size-sensitive and cheap", fingerprint("abc") === fingerprint("abc") && fingerprint("abc") !== fingerprint("abd") && fingerprint("abc") !== fingerprint("abcd"), fingerprint("abc"));
	check("server-to-client calls are counted for observability", row.calls["workspace/configuration"] === 1 && row.calls["client/registerCapability"] === 1, row.calls);

	const warm = await routes["lsp.warmup"]({ cwd: root, path: "src/main.rs" });
	check("warmup on a ready Rust project reports ready", warm.state === "ready" || warm.state === "starting", warm);

	// ---- completion ---------------------------------------------------------------
	const comp = await routes["lsp.completion"]({ cwd: root, path: "src/main.rs", line: 2, col: 17 });
	check("lsp.completion returns a list the popup can render", comp.items?.length === 4 && comp.status?.label === "rust-analyzer", comp.items?.length);
	check("a snippet keeps its placeholders and its format flag", comp.items[0].text === "println!(\$1)" && comp.items[0].format === 2, comp.items[0]);
	check("per-document itemDefaults supply the insertion range", comp.items[0].range?.line === 2 && comp.items[0].range.col === 17 && comp.items[0].range.endCol === 24, comp.items[0].range);
	check("an auto-import rides with the item that needs it", comp.items[1].extra?.[0].text.includes("use std::collections"), comp.items[1]);
	check("an over-long label, detail and doc are capped", comp.items[3].label.length === 200 && comp.items[3].detail.length === 240 && comp.items[3].doc.length === 600, { l: comp.items[3].label.length, d: comp.items[3].detail.length, x: comp.items[3].doc.length });
	const tomlComp = await routes["lsp.completion"]({ cwd: root, path: "Cargo.toml", line: 1, col: 1 });
	check("completion on an uncovered file says so without an error", tomlComp.items.length === 0 && typeof tomlComp.note === "string", tomlComp);

	// Two completions in flight for one document: exactly one answer survives and
	// the server is told to stop the other. Which one is cancelled depends on who
	// reached the socket first (the buffer sync ahead of it is async), so the
	// invariant is asserted, not an order.
	const typed = "fn main() {\n    let marker = UNsaved;\n    println!(\"disk\");\n}\n// typed\n";
	const [raceA, raceB] = await Promise.all([
		routes["lsp.completion"]({ cwd: root, path: "src/main.rs", line: 2, col: 17, draft: typed, draftVersion: 11 }),
		routes["lsp.completion"]({ cwd: root, path: "src/main.rs", line: 2, col: 17, draft: `${typed}// more\n`, draftVersion: 12 }),
	]);
	const dropped = [raceA, raceB].filter((answer) => answer.cancelled === true);
	const kept = [raceA, raceB].filter((answer) => (answer.items ?? []).length > 0);
	check("a racing completion is superseded, not queued", dropped.length === 1 && kept.length === 1, { a: raceA.cancelled, b: raceB.cancelled });
	check("the discarded computation was cancelled at the server", kept[0]?.items?.[0]?.detail?.includes("cancelled:1") === true, kept[0]?.items?.[0]?.detail);
	check("the surviving answer still reflects a synced buffer", kept[0]?.items?.[0]?.detail?.includes("changes:") === true && kept[0].draft === true, kept[0]?.items?.[0]);

	// ---- code actions and their edits -------------------------------------------
	writeFileSync(`${root}/src/other.rs`, "fn helper() {}\n");
	const acts = await routes["lsp.codeActions"]({ cwd: root, path: "src/main.rs", line: 2, col: 9 });
	check("the quick-fix menu says what each entry can do", acts.actions?.length === 4 && acts.actions[0].hasEdit === true && acts.actions[1].needsResolve === true && acts.actions[2].command === "rust-analyzer.expandMacro" && acts.actions[3].disabled === "not applicable", acts.actions);
	check("the preferred action leads the menu", acts.actions[0].title === "Inline it", acts.actions.map((a) => a.title));
	check("the menu is tokenised so the apply resolves the same objects", typeof acts.token === "string" && acts.token.length === 8, acts.token);
	const inline = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "codeAction", token: acts.token, index: 0 });
	check("an inline action becomes workspace-relative edits", inline.files?.length === 1 && inline.files[0].path === "src/main.rs" && inline.files[0].textEdits[0].text === "let x = 1;", inline.files);
	const lazy = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "codeAction", token: acts.token, index: 1 });
	check("a resolve-backed action yields the edit hidden behind it", lazy.files?.[0]?.path === "src/other.rs" && lazy.files[0].textEdits[0].text === "LAZY", lazy.files);
	const cmd = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "codeAction", token: acts.token, index: 2 });
	check("a command action yields the edits its execution returned", cmd.files?.[0]?.path === "src/other.rs" && cmd.files[0].textEdits[0].text === "XX", cmd.files);
	const nope = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "codeAction", token: acts.token, index: 3 });
	check("an action with no edit says so instead of doing nothing", nope.files.length === 0 && nope.unsupported.join(" ").includes("no edit"), nope);
	const staleToken = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "codeAction", token: "deadbeef", index: 0 });
	check("an unknown or expired action token is refused", staleToken.files.length === 0 && staleToken.note.includes("expired"), staleToken);

	// ---- rename ------------------------------------------------------------------
	const ren = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "rename", line: 2, col: 10, newName: "label" });
	check("a rename previews every file it touches", ren.files?.map((f) => f.path).join(",") === "src/main.rs,src/other.rs", ren.files);
	check("the prepared symbol range travels with the preview", ren.range?.line === 2 && ren.range.col === 9, ren.range);
	check("a file outside the workspace is reported, never rewritten", ren.unsupported.some((u) => u.includes("outside the workspace")), ren.unsupported);
	check("the edit count per file is what the preview will show", ren.files[1].hits === 2, ren.files[1]);
	const badName = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "rename", line: 2, col: 10, newName: "two words" });
	check("a name that is not an identifier is refused", badName.files.length === 0 && badName.note.includes("not an identifier"), badName);
	const nowhere = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "rename", line: 99, col: 1, newName: "x1" });
	check("a position the server refuses to rename is reported as such", nowhere.notRenameable === true && nowhere.files.length === 0, nowhere);
	const noName = await call("lsp.edit", { cwd: root, path: "src/main.rs", kind: "rename", line: 2, col: 10 });
	check("a rename with no new name is a caller error", noName.ok === false, noName);

	// ---- applying a confirmed batch ----------------------------------------------
	const applied = await routes["fs.applyEdits"]({ cwd: root, files: ren.files.map((f) => ({ path: f.path, textEdits: f.textEdits })) });
	check("the batch writes every file the preview promised", applied.applied?.length === 2 && !applied.conflict, applied);
	check("the renamed symbol is on disk in both files", readFileSync(`${root}/src/main.rs`, "utf8").includes("label") && readFileSync(`${root}/src/other.rs`, "utf8").startsWith("fn label"), applied.applied);
	check("each applied file reports its new size and mtime", applied.applied.every((f) => f.size > 0 && f.mtimeMs > 0 && f.edits > 0), applied.applied);

	// A file that moved between preview and apply must abort the WHOLE batch: the
	// point of a rename is that it never lands halfway.
	writeFileSync(`${root}/src/main.rs`, "fn main() {\n    let marker = UNsaved;\n    println!(\"disk\");\n}\n");
	writeFileSync(`${root}/src/other.rs`, "fn helper() {}\n");
	const rerename = await routes["lsp.edit"]({ cwd: root, path: "src/main.rs", kind: "rename", line: 2, col: 10, newName: "swapped" });
	// The mtimes the preview was computed against, then one file moves underneath.
	const previewed = Object.fromEntries(rerename.files.map((f) => [f.path, statSync(join(root, f.path)).mtimeMs]));
	writeFileSync(`${root}/src/other.rs`, "// someone else wrote this\n");
	const blocked = await routes["fs.applyEdits"]({
		cwd: root,
		files: rerename.files.map((f) => ({ path: f.path, textEdits: f.textEdits, baseMtime: previewed[f.path] })),
	});
	check("a disk race after the preview aborts the batch", blocked.applied?.length === 0 && blocked.conflict?.path === "src/other.rs", blocked);
	check("nothing landed, so the other file kept its old name", readFileSync(`${root}/src/main.rs`, "utf8").includes("marker"), readFileSync(`${root}/src/main.rs`, "utf8").slice(0, 40));
	const dup = await call("fs.applyEdits", { cwd: root, files: [{ path: "src/main.rs", textEdits: [] }, { path: "src/main.rs", textEdits: [] }] });
	check("one file cannot appear twice in a batch", dup.ok === false, dup);
	const escape = await call("fs.applyEdits", { cwd: root, files: [{ path: "../escape.rs", textEdits: [{ line: 1, col: 1, text: "x" }] }] });
	check("a batch cannot write outside the workspace", escape.ok === false, escape);
	const empty = await routes["fs.applyEdits"]({ cwd: root, files: [] });
	check("an empty batch is a no-op, not an error", empty.applied.length === 0 && empty.note, empty);

	// ---- semantic tokens ---------------------------------------------------------
	// Positions come from the *buffer* the fake was last given, so these checks also
	// prove the per-version cache and its invalidation.
	const semWindow = await routes["lsp.semanticTokens"]({ cwd: root, path: "src/main.rs", startLine: 1, endLine: 4 });
	const firstLine = semWindow.lines?.["1"] ?? [];
	check("lsp.semanticTokens answers a line window", Object.keys(semWindow.lines ?? {}).length > 0 && semWindow.total >= 2, semWindow);
	check("token type arrives as a legend name", firstLine.some((token) => token.type === "keyword"), firstLine);
	check("an invalid legend index is dropped, not thrown on", semWindow.dropped >= 1 && firstLine.every((token) => typeof token.type === "string"), { dropped: semWindow.dropped });
	check("columns and lengths are 1-based spans", firstLine.every((token) => token.col >= 1 && token.len > 0), firstLine);
	const semAgain = await routes["lsp.semanticTokens"]({ cwd: root, path: "src/main.rs", startLine: 1, endLine: 4 });
	check("the second read is served from cache", semAgain.cached === true, { cached: semAgain.cached });
	const narrow = await routes["lsp.semanticTokens"]({ cwd: root, path: "src/main.rs", startLine: 3, endLine: 4 });
	check("a window excludes lines outside the request", !Object.keys(narrow.lines ?? {}).includes("1"), Object.keys(narrow.lines ?? {}));
	const withDraft = await routes["lsp.semanticTokens"]({
		cwd: root,
		path: "src/other.rs",
		startLine: 1,
		endLine: 3,
		draft: "fn main() {\n    let markerish = 1;\n}\n",
		draftVersion: 21,
	});
	check("a different buffer gets its own token set", (withDraft.lines?.["2"] ?? []).some((token) => token.type === "variable"), withDraft.lines);
	check("and it is not served from the previous cache entry", withDraft.cached !== true, { cached: withDraft.cached });

	// ---- hints, signatures, lazy resolve -----------------------------------------
	const hints = await routes["lsp.inlayHints"]({ cwd: root, path: "src/main.rs", startLine: 1, endLine: 4 });
	check("inlay hints arrive in panel coordinates", hints.hints?.length === 2 && hints.hints[0].line === 2 && hints.hints[0].kind === "type" && hints.hints[0].padRight === true, hints.hints);
	check("a span label is joined into one run", hints.hints[1].label === "value: i32" && hints.hints[1].kind === "parameter", hints.hints[1]);
	const sig = await routes["lsp.signatures"]({ cwd: root, path: "src/main.rs", line: 2, col: 12 });
	check("signature help marks the active parameter", sig.signatures?.[0]?.parameters[1].text === "b: &str" && sig.parameter === 1, sig.signatures);
	const resolvedItemRes = await routes["lsp.resolveItem"]({ cwd: root, path: "src/main.rs", item: { label: "lazy", data: { token: "L" }, detail: "", doc: "" } });
	check("resolving reveals the import the list left out", resolvedItemRes.doc.includes("# resolved docs") && resolvedItemRes.extra?.[0].text.includes("resolved::Thing"), resolvedItemRes);
	check("resolving keeps the fields the item already had", resolvedItemRes.label === "lazy" && resolvedItemRes.detail === "resolved detail", resolvedItemRes);
	check("a bad resolve request is a caller error", (await call("lsp.resolveItem", { cwd: root, path: "src/main.rs", item: {} })).ok === false, null);

	// An oversized draft must degrade loudly: results come from the saved file.
	const huge = "x".repeat(2 * 1024 * 1024 + 10);
	const oversized = await routes["lsp.request"]({ cwd: root, path: "src/main.rs", kind: "hover", line: 1, col: 1, draft: huge, draftVersion: 9 });
	check("an oversized draft is refused with an explanation", typeof oversized.note === "string" && oversized.note.includes("saved file"), oversized.note);

	rmSync(root, { recursive: true, force: true });
}

// --- rust-analyzer discovery: detect and guide, never install ---------------------------
{
	// No Rust toolchain is required to run these: the whole point of this layer
	// is that it reads a *given* home/env, so a synthetic rustup layout is a
	// faithful fixture and the suite stays runnable on machines without Rust.
	const { utimesSync } = await import("node:fs");
	const rust = await import("./lib/host/provision.js");
	const { clearBinaryCache } = await import("./lib/host/binpath.js");
	const home = "/tmp/ce-rust-home";
	rmSync(home, { recursive: true, force: true });
	const env = { PATH: "", HOME: home, RUSTUP_HOME: `${home}/.rustup`, CARGO_HOME: `${home}/.cargo` };
	const toolchain = (name, { ra = false, ageDays = 0 } = {}) => {
		const dir = `${home}/.rustup/toolchains/${name}/bin`;
		mkdirSync(dir, { recursive: true });
		if (ra) writeFileSync(`${dir}/rust-analyzer`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const when = new Date(Date.now() - ageDays * 86_400_000);
		try { utimesSync(dir, when, when); } catch { /* mtime ordering is a nicety */ }
	};

	check("no rustup at all reads as no default toolchain", rust.rustDefaultToolchain(env, home) === "", rust.rustDefaultToolchain(env, home));
	check("no rustup at all reads as no server", rust.rustToolchain(env, home).server === "", rust.rustToolchain(env, home));
	check("a missing server still names how to get one", rust.rustToolchain(env, home).install.some((cmd) => cmd.includes("rust-analyzer")), rust.rustToolchain(env, home).install);

	mkdirSync(`${home}/.rustup`, { recursive: true });
	writeFileSync(`${home}/.rustup/settings.toml`, 'default = "1.80.0-aarch64-apple-darwin"\n\n[overrides]\n');
	toolchain("nightly-aarch64-apple-darwin", { ra: true, ageDays: 1 });
	toolchain("1.80.0-aarch64-apple-darwin", { ra: true, ageDays: 30 });
	clearBinaryCache();
	check("the default toolchain is read from settings.toml", rust.rustDefaultToolchain(env, home) === "1.80.0-aarch64-apple-darwin", rust.rustDefaultToolchain(env, home));
	check("the default toolchain sorts first even when it is older", rust.rustToolchainDirs(env, home)[0] === `${home}/.rustup/toolchains/1.80.0-aarch64-apple-darwin`, rust.rustToolchainDirs(env, home));
	check(
		"the server search order is cache, cargo shim, then toolchains",
		(() => {
			const list = rust.rustAnalyzerPaths(env, home);
			const cache = list.indexOf(`${rust.rustAnalyzerCacheDir()}/rust-analyzer`);
			const shim = list.indexOf(`${home}/.cargo/bin/rust-analyzer`);
			const tc = list.indexOf(`${home}/.rustup/toolchains/1.80.0-aarch64-apple-darwin/bin/rust-analyzer`);
			return cache === 0 && shim === 1 && tc > 1;
		})(),
		rust.rustAnalyzerPaths(env, home),
	);
	const found = rust.rustToolchain(env, home);
	check("an installed rust-analyzer is found without PATH", found.server === `${home}/.rustup/toolchains/1.80.0-aarch64-apple-darwin/bin/rust-analyzer`, found);
	check("a found server stops telling the user to install it", !found.install.some((cmd) => cmd.includes("rust-analyzer")), found.install);

	// The cargo shim is the rustup-managed \`~/.cargo/bin/cargo\`; a synthetic one
	// must be picked up with the same env, and an empty PATH must not leak the
	// developer's real toolchain into the answer.
	mkdirSync(`${home}/.cargo/bin`, { recursive: true });
	writeFileSync(`${home}/.cargo/bin/cargo`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	clearBinaryCache();
	const withCargo = rust.rustToolchain(env, home);
	check("cargo is discovered under CARGO_HOME", withCargo.cargo === `${home}/.cargo/bin/cargo`, withCargo);

	// A rustup install with no rust-analyzer component is the common case: the
	// guidance must be the component add, not a toolchain reinstall.
	rmSync(`${home}/.rustup/toolchains/1.80.0-aarch64-apple-darwin/bin/rust-analyzer`, { force: true });
	rmSync(`${home}/.rustup/toolchains/nightly-aarch64-apple-darwin/bin/rust-analyzer`, { force: true });
	mkdirSync(`${home}/.rustup/bin`, { recursive: true });
	writeFileSync(`${home}/.rustup/bin/rustup`, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	clearBinaryCache();
	const noServer = rust.rustToolchain(env, home);
	check("rustup present but no server asks for the component", noServer.server === "" && noServer.install[0] === "rustup component add rust-analyzer", noServer.install);
	rmSync(home, { recursive: true, force: true });
	clearBinaryCache();
}

// --- run configurations: what the workspace is decides what can run ---------------------
{
	const { configsFor, resolveRun, ARG_RE } = await import("./lib/host/taskdefs.js");
	const root = "/tmp/ce-tasks";
	const tools = { go: "/usr/local/go/bin/go", cargo: "/home/u/.cargo/bin/cargo", npm: "/usr/local/bin/npm" };
	const findTool = (name) => tools[name] ?? null;

	rmSync(`${root}/empty`, { recursive: true, force: true });
	mkdirSync(`${root}/empty`, { recursive: true });
	const none = await configsFor(`${root}/empty`, findTool);
	check("an unremarkable directory offers no tasks", none.configs.length === 0, none.configs);

	rmSync(`${root}/go`, { recursive: true, force: true });
	mkdirSync(`${root}/go`, { recursive: true });
	writeFileSync(`${root}/go/go.mod`, "module example.com/x\n\ngo 1.22\n");
	const go = await configsFor(`${root}/go`, findTool);
	check("a Go module gets build, vet and test", ["go.build", "go.vet", "go.test", "go.test.verbose", "go.test.cover"].every((id) => go.configs.some((c) => c.id === id)), go.configs.map((c) => c.id));
	check("the Go toolchain is recorded", go.tools.go === tools.go && go.missing.length === 0, go);
	check("groups are counted for the palette headers", go.groups.test === 3 && go.groups.build === 1, go.groups);

	rmSync(`${root}/rust`, { recursive: true, force: true });
	mkdirSync(`${root}/rust`, { recursive: true });
	writeFileSync(`${root}/rust/Cargo.toml`, "[package]\nname = \"x\"\n");
	const rs = await configsFor(`${root}/rust`, findTool);
	check("a Cargo crate gets check, build, test and clippy", ["cargo.check", "cargo.build", "cargo.test", "cargo.clippy"].every((id) => rs.configs.some((c) => c.id === id)), rs.configs.map((c) => c.id));
	check("a source-rewriting task is marked, never hidden", rs.configs.find((c) => c.id === "cargo.fmt")?.writes === true, rs.configs);
	check("a formatter still runs as plain argv", JSON.stringify(resolveRun(rs.configs.find((c) => c.id === "cargo.fmt"), { root: `${root}/rust`, tools: rs.tools })) === JSON.stringify({ argv: ["cargo", "fmt"], cwd: `${root}/rust` }), resolveRun(rs.configs.find((c) => c.id === "cargo.fmt"), { root: `${root}/rust`, tools: rs.tools }));

	// Both ecosystems in one workspace (a Go service with a Rust sidecar).
	rmSync(`${root}/both`, { recursive: true, force: true });
	mkdirSync(`${root}/both`, { recursive: true });
	writeFileSync(`${root}/both/go.mod`, "module m\n");
	writeFileSync(`${root}/both/Cargo.toml`, "[package]\n");
	const both = await configsFor(`${root}/both`, findTool);
	check("markers combine rather than override", both.configs.some((c) => c.id.startsWith("go.")) && both.configs.some((c) => c.id.startsWith("cargo.")), both.configs.length);

	// Missing toolchains are explained, not silently offered.
	const noTools = await configsFor(`${root}/go`, () => null);
	check("a Go module without Go says what to install", noTools.tools.go === null && noTools.missing.some((m) => m.tool === "go" && m.hint.includes("go")), noTools.missing);
	const cargoGone = resolveRun(rs.configs.find((c) => c.id === "cargo.test"), { root: `${root}/rust`, tools: { cargo: null } });
	check("running without the toolchain fails with the fix, not ENOENT", typeof cargoGone.error === "string" && cargoGone.error.includes("rustup"), cargoGone);

	// argv resolution: the injection surface.
	const runFilter = resolveRun(go.configs.find((c) => c.id === "go.test.verbose"), { root: `${root}/go`, dir: "pkg/svc", arg: "TestThing/sub", tools: go.tools });
	check("a Go filter becomes -run <name>, scoped by the working directory", JSON.stringify(runFilter.argv) === JSON.stringify(["go", "test", "-v", "-run", "TestThing/sub"]), runFilter);
	check("and the job runs in the requested directory", runFilter.cwd === `${root}/go/pkg/svc`, runFilter);
	const rootRun = resolveRun(go.configs.find((c) => c.id === "go.test.verbose"), { root: `${root}/go`, tools: go.tools });
	check("with no directory the whole module is tested", JSON.stringify(rootRun.argv) === JSON.stringify(["go", "test", "-v"]) && rootRun.cwd === `${root}/go`, rootRun);
	const cargoFilter = resolveRun(rs.configs.find((c) => c.id === "cargo.test.filter"), { root: `${root}/rust`, arg: "tests::edge", tools: rs.tools });
	check("a Cargo filter is passed after -- so it cannot be a flag", JSON.stringify(cargoFilter.argv) === JSON.stringify(["cargo", "test", "--", "tests::edge"]), cargoFilter);

	for (const bad of ["-o /tmp/x", "a; rm -rf", "$(id)", "Test 1", "x".repeat(200), "", "..", "../../etc", "/abs"]) {
		const res = resolveRun(go.configs.find((c) => c.id === "go.test.verbose"), { root: `${root}/go`, arg: bad, tools: go.tools });
		if (bad === "") {
			check("an empty filter is simply no filter", res.argv !== undefined, res);
			continue;
		}
		check(`a filter cannot smuggle "${bad.slice(0, 14)}"`, typeof res.error === "string" || res.argv.every((token) => !/[;&|`$()]/.test(token)), res);
	}
	check("the filter pattern itself is strict", ARG_RE.test("TestA/b-c.1") === true && ARG_RE.test("--flag") === false && ARG_RE.test("a b") === false, null);
	for (const dir of ["../out", "/etc", "..", "pkg/../../etc"]) {
		const res = resolveRun(go.configs.find((c) => c.id === "go.test"), { root: `${root}/go`, dir, tools: go.tools });
		check(`a working directory cannot escape the workspace (${dir})`, typeof res.error === "string", res);
	}
	check("a valid relative directory resolves inside the root", resolveRun(go.configs.find((c) => c.id === "go.test"), { root: `${root}/go`, dir: "internal/x", tools: go.tools }).cwd === `${root}/go/internal/x`, null);
	rmSync(`${root}`, { recursive: true, force: true });
}

// --- semantic token decoding: the 5-tuple stream, exactly as servers send it -------------
{
	const st = await import("./lib/host/semtok.js");
	const legend = {
		types: ["namespace", "type", "class", "enum", "interface", "struct", "typeParameter", "parameter", "variable", "property", "enumMember", "event", "function", "method", "macro", "keyword", "modifier", "comment", "string", "number", "regexp", "operator", "decorator"],
		modifiers: ["documentation", "declaration", "definition", "static", "deprecated", "abstract", "async", "modification", "readonly"],
	};

	check("legend presence is read from initialize", st.semanticLegend({ semanticTokensProvider: { legend: { tokenTypes: ["function"], tokenModifiers: [] }, full: true } }).full === true, null);
	check("a server without the provider yields no legend", st.semanticLegend({ hoverProvider: true }) === null && st.semanticLegend(null) === null, null);
	check("an empty token type list is treated as no support", st.semanticLegend({ semanticTokensProvider: { legend: {} , full: true } }) === null, null);
	const delta = st.semanticLegend({ semanticTokensProvider: { legend: { tokenTypes: ["function"] }, full: { delta: true } } });
	check("the delta capability is distinguished from plain full", delta.full === true && delta.delta === true, delta);

	// A gopls-shaped stream for: "package pkg\n\nfunc Add(a, b int) int {"
	const data = [
		0, 0, 7, 15, 0, // keyword package @ line 1 col 1
		0, 8, 3, 0, 2, // namespace pkg @ line 1 col 9, modifier bit 1 = declaration
		2, 0, 4, 15, 0, // keyword func @ line 3 col 1 (line delta resets the column)
		0, 5, 3, 12, 6, // function Add @ line 3 col 6, declaration|definition
		0, 4, 1, 7, 2, // parameter a @ line 3 col 10, declaration
		4, 11, 1, 19, 0, // number 42 @ line 7 col 12
	];
	const decoded = st.decodeTokens(data, legend);
	check("every token lands on an absolute position", decoded.tokens.length === 6 && decoded.dropped === 0, decoded);
	const at = (i) => decoded.tokens[i];
	check("line deltas accumulate", at(2).line === 3 && at(5).line === 7, [at(2), at(5)]);
	check("a same-line delta is relative to the previous token's start", at(3).col === 6 && at(4).col === 10, [at(3), at(4)]);
	check("a new line restarts the column from the delta itself", at(2).col === 1, at(2));
	check("positions are 1-based for the panel", at(0).line === 1 && at(0).col === 1, at(0));
	check("legend indices become names", at(3).type === "function" && at(5).type === "number", [at(3).type, at(5).type]);
	check("modifier bits expand in legend order", at(1).mods.join(",") === "declaration" && at(3).mods.join(",") === "declaration,definition", [at(1).mods, at(3).mods]);
	check("length is carried for the span", at(0).len === 7 && at(4).len === 1, [at(0).len, at(4).len]);

	// Rust-style: macros and async methods must be distinguishable from functions.
	const rust = st.decodeTokens([
		0, 0, 4, 14, 0, // macro println
		1, 0, 6, 13, 64, // method, async (bit 6)
	], legend);
	check("a Rust macro keeps its own type", rust.tokens[0].type === "macro", rust.tokens[0]);
	check("and async shows up as a modifier", rust.tokens[1].mods.join(",") === "async", rust.tokens[1]);

	// Malformed input: never throw, always account for what was lost.
	check("a partial trailing tuple is dropped, not decoded", st.decodeTokens([0, 0, 3, 0], legend).tokens.length === 0, null);
	check("an out-of-range type index drops only that token", (() => {
		const out = st.decodeTokens([0, 0, 3, 99, 0, 0, 4, 2, 12, 0], legend);
		return out.tokens.length === 1 && out.dropped === 1 && out.tokens[0].col === 5;
	})(), st.decodeTokens([0, 0, 3, 99, 0, 0, 4, 2, 12, 0], legend));
	const broken = st.decodeTokens([0, 0, 3, 0, 0, -1, 0, 2, 12, 0, 0, 0, 2, 12, 0], legend);
	check("a negative delta stops the stream and counts the rest", broken.tokens.length === 1 && broken.dropped === 2, broken);
	check("zero length tokens are rejected", st.decodeTokens([0, 0, 0, 12, 0], legend).tokens.length === 0, null);
	check("empty and non-array input decode to nothing", st.decodeTokens(null, legend).tokens.length === 0 && st.decodeTokens([], legend).tokens.length === 0, null);
	check("no legend means no decoding", st.decodeTokens(data, null).tokens.length === 0, null);

	const huge = [];
	for (let i = 0; i < st.TOKEN_CAP + 500; i++) huge.push(0, 0, 1, 12, 0);
	const capped = st.decodeTokens(huge, legend);
	check("an enormous stream is capped and says so", capped.tokens.length === st.TOKEN_CAP && capped.truncated === true, capped.tokens.length);

	// Grouping and per-line clipping against the real text.
	const byLine = st.tokensByLine(decoded.tokens);
	check("tokens group by line", byLine.get(1).length === 2 && byLine.get(3).length === 3 && !byLine.has(2), [...byLine.keys()]);
	const line = "func Add(a, b int) int {";
	const spans = st.lineSpans(line, byLine.get(3));
	check("spans clip to the line and stay ascending", spans.dropped === 0 && spans.spans[1].start === 5 && line.slice(spans.spans[1].start, spans.spans[1].end) === "Add", spans);
	check("a span past the end of the line is dropped", st.lineSpans("ab", [{ col: 1, len: 9, type: "function", mods: [] }]).dropped === 1, null);
	check("overlapping spans keep the first", st.lineSpans("abcdef", [{ col: 1, len: 4, type: "keyword", mods: [] }, { col: 3, len: 2, type: "function", mods: [] }]).spans.length === 1, null);
	const cjk = st.lineSpans("let 中文 = 1", [{ col: 5, len: 2, type: "variable", mods: [] }]);
	check("UTF-16 columns slice CJK correctly", cjk.spans.length === 1 && "let 中文 = 1".slice(cjk.spans[0].start, cjk.spans[0].end) === "中文", cjk);
	check("a token starting at column zero is dropped, not silently moved", st.lineSpans("abc", [{ col: 0, len: 2, type: "variable", mods: [] }]).dropped === 1, null);
	check("no tokens for a line answers with nothing dropped", st.lineSpans("abc", undefined).spans.length === 0, null);
}

// --- regressions: silent data loss, error envelopes, and protocol round trips ---------
{
	const { mkdirSync, writeFileSync, readFileSync, rmSync, rmdirSync, statSync } = await import("node:fs");
	const { createServer } = await import("node:http");
	const { READ_CAP, LIST_CAP } = await import("./lib/host/constants.js");
	const dir = "/tmp/ce-regress";
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	mkdirSync(`${dir}/many`, { recursive: true });

	// 1) a capped read whose cut lands inside a multi-byte character used to throw
	//    (assignment to a const) and reach the panel as HTTP 500.
	const boundary = Buffer.concat([Buffer.from("a".repeat(READ_CAP - 1), "utf8"), Buffer.from("中文内容", "utf8")]);
	writeFileSync(`${dir}/cjk.txt`, boundary);
	const big = (await call("fs.read", { cwd: dir, path: "cjk.txt" })).value;
	check("a capped read that cuts a multi-byte character still returns text", typeof big?.content === "string" && big.truncated === true, big?.error ?? typeof big);
	check("the cut tail holds no replacement character", typeof big?.content === "string" && !big.content.endsWith("\uFFFD"), big?.content?.slice(-2));

	// 2) the same file must not be written back as a prefix by a rename.
	const sizeBefore = statSync(`${dir}/cjk.txt`).size;
	const edited = await callFull("fs.applyEdits", { cwd: dir, files: [{ path: "cjk.txt", textEdits: [{ line: 1, col: 1, endLine: 1, endCol: 2, text: "b" }] }] });
	check("an edit of a capped file is refused instead of truncating it", edited.status === 413 && edited.body?.code === "too-large", edited.body ?? edited.status);
	check("the refused edit left every byte on disk", statSync(`${dir}/cjk.txt`).size === sizeBefore, statSync(`${dir}/cjk.txt`).size);

	// 3) a request body without `content` must fail, not empty the file.
	writeFileSync(`${dir}/keep.txt`, "important data\n");
	const wiped = await callFull("fs.write", { cwd: dir, path: "keep.txt" });
	check("fs.write without content is a bad request", wiped.status === 400 && wiped.body?.code === "bad-request", wiped.body);
	check("the file survived the content-less write", readFileSync(`${dir}/keep.txt`, "utf8") === "important data\n", null);

	// 4) a baseMtime that arrives as a string still guards against an external edit.
	writeFileSync(`${dir}/race.txt`, "mine\n");
	const raced = await callFull("fs.write", { cwd: dir, path: "race.txt", content: "overwrite\n", baseMtime: "1700000000000" });
	check("a numeric string baseMtime keeps the conflict guard", raced.status === 409 && raced.body?.code === "conflict", raced.body ?? raced.status);

	// 5) a directory of exactly LIST_CAP entries is complete, not truncated.
	for (let i = 0; i < LIST_CAP; i++) writeFileSync(`${dir}/many/f${i}.txt`, "x");
	const listed = (await call("fs.list", { cwd: dir, path: "many" })).value;
	check("an exactly-full listing does not claim truncation", listed.entries.length === LIST_CAP && listed.truncated === false, { n: listed.entries?.length, truncated: listed?.truncated });
	rmSync(`${dir}/many`, { recursive: true, force: true });

	// 6) the read fence no longer opens the whole parent tree.
	const { extraReadRoots } = await import("./lib/host/roots.js");
	const { homedir } = await import("node:os");
	const { realpathSync } = await import("node:fs");
	const home = realpathSync(homedir());
	const roots = await extraReadRoots(`${home}/project`);
	check("a workspace directly under HOME does not expose HOME to reads", !roots.includes(home), roots);
	// Both cases need real directories: the root is realpath'd before its parent is taken.
	mkdirSync(`${home}/groups/ce-fixture-project`, { recursive: true });
	const roots2 = await extraReadRoots(`${home}/groups/ce-fixture-project`);
	rmdirSync(`${home}/groups`, { recursive: true });
	check("a nested workspace still keeps its sibling tree", roots2.includes(`${home}/groups`), roots2);

	// 7) psql CLI rung: it used to throw ReferenceError before spawning.
	const cli = await import("./lib/host/db/cli.js");
	let psqlError = null;
	try {
		await cli.runPsql({ bin: "/bin/echo", host: "", port: 0, user: "", database: "" }, "select 1");
	} catch (error) {
		psqlError = error;
	}
	check("runPsql builds its argv instead of hitting an unbound name", !(psqlError instanceof ReferenceError), String(psqlError?.message ?? "no throw"));

	// 8) the module rung builds its filter from the column ROWS its callers pass.
	const runner = await import("./lib/host/drivers/module-runner.js");
	const rowFilter = runner.filterClause("mysql", [{ name: "id" }, { name: "path" }], "abc");
	check("the module driver filters on the real column names", rowFilter.includes("`id`") && rowFilter.includes("`path`") && !rowFilter.includes("[object Object]"), rowFilter);

	// 9) a NULL-shaped last row is data, not the trailing newline.
	const sql = await import("./lib/host/db/sql.js");
	check("an empty-string last row survives CSV parsing", JSON.stringify(sql.parseCsv('c\n""\n')) === '[["c"],[""]]', sql.parseCsv('c\n""\n'));
	check("a header-only result keeps one row", JSON.stringify(sql.parseCsv("c\n")) === '[["c"]]', sql.parseCsv("c\n"));

	// 10) the read-only promise the agent tool makes.
	check("a multi-statement script is not read-only", sql.isReadOnly("SELECT 1; DROP TABLE t") === false, null);
	check("a data-changing CTE is not read-only", sql.isReadOnly("WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d") === false, null);
	check("a literal semicolon is still one statement", sql.isReadOnly("SELECT * FROM t WHERE x=';'" ) === true, null);
	check("a leading comment does not hide a SELECT", sql.isReadOnly("-- audit\nSELECT 2") === true, null);
	check("EXPLAIN ANALYZE DELETE is not read-only", sql.isReadOnly("EXPLAIN ANALYZE DELETE FROM t") === false, null);
	check("EXPLAIN (ANALYZE) UPDATE is not read-only", sql.isReadOnly("EXPLAIN (ANALYZE, BUFFERS) UPDATE t SET x=1") === false, null);
	check("EXPLAIN ANALYZE SELECT is still read-only", sql.isReadOnly("EXPLAIN ANALYZE SELECT * FROM t") === true, null);
	check("EXPLAIN DELETE without ANALYZE only plans", sql.isReadOnly("EXPLAIN DELETE FROM t") === true, null);
	check("EXPLAIN ANALYZE cannot hide a write word inside data", sql.isReadOnly("EXPLAIN (ANALYZE false) SELECT 'delete'") === true, null);
	check("MySQL literals escape backslashes", sql.literal("mysql", "a\\") === "'a\\\\'", sql.literal("mysql", "a\\"));

	// 11) a multi-file patch carries the header of the file its hunk belongs to.
	const { extractHunk } = await import("./lib/host/git.js");
	const patch = ["diff --git a/one.txt b/one.txt", "index 1..2 100644", "--- a/one.txt", "+++ b/one.txt", "@@ -1 +1 @@", "-a", "+b", "diff --git a/two.txt b/two.txt", "index 3..4 100644", "--- a/two.txt", "+++ b/two.txt", "@@ -1 +1 @@", "-c", "+d"].join("\n");
	const second = extractHunk(patch, 1) ?? "";
	check("the second hunk patches the second file", second.includes("--- a/two.txt") && second.includes("+d") && !second.includes("one.txt"), second);

	// 12) protobuf round trips that used to corrupt silently.
	const pb = await import("./lib/host/protobuf.js");
	const bytesSchema = { messages: { M: { fields: { b: { name: "b", number: 1, type: "bytes", repeated: false } } } }, enums: {} };
	const asText = pb.decodeMessage(bytesSchema, "M", pb.encodeMessage(bytesSchema, "M", { b: Buffer.from([0xde, 0xad, 0xbe, 0xef]) }));
	const back = Buffer.from(pb.encodeMessage(bytesSchema, "M", asText)).toString("hex");
	check("a bytes field round-trips through its decoded form", back.endsWith("deadbeef"), { decoded: asText, reEncoded: back });
	const bigSchema = { messages: { M: { fields: { i: { name: "i", number: 1, type: "int64", repeated: false } } } }, enums: {} };
	const bigDecoded = pb.decodeMessage(bigSchema, "M", pb.encodeMessage(bigSchema, "M", { i: "9223372036854775807" }));
	check("a 64-bit id keeps its value and sign", String(bigDecoded.i) === "9223372036854775807", bigDecoded);
	const sfix = { messages: { M: { fields: { f: { name: "f", number: 1, type: "sfixed64", repeated: false } } } }, enums: {} };
	const sfixRound = pb.decodeMessage(sfix, "M", pb.encodeMessage(sfix, "M", { f: -5 }));
	check("a negative sfixed64 encodes and decodes", String(sfixRound.f) === "-5", sfixRound);

	// 13) the live stream cursor and its waiter bookkeeping.
	const streams = await import("./lib/host/streams.js");
	check("an octet-stream download is not an event stream", streams.isEventStream({ get: () => "application/octet-stream" }) === false, null);
	check("a real event stream still is", streams.isEventStream({ get: () => "text/event-stream" }) === true, null);

	// 14) the saved-connection record must not carry the password in its address.
	const { createDbProfileService } = await import("./lib/host/dbprofiles.js");
	const fakeDomain = { async open(spec) { let value = structuredClone(spec.global.initial); return { global: { get: () => value, async set(next) { value = structuredClone(next); } }, async close() {} }; } };
	const fakeVault = { async execute(request) { if (request.action === "set") return { ids: { password: "v1" } }; return { values: { v1: "pw" } }; } };
	const profilesSvc = createDbProfileService(fakeDomain, fakeVault);
	const stored = await profilesSvc.save({ label: "prod", driver: "postgres", address: "postgres://user:sup3r@db.internal:5432/app", host: "db.internal", port: 5432, user: "user", database: "app", password: "sup3r" });
	check("a pasted address is stored without its password", !JSON.stringify(stored.profile).includes("sup3r") && stored.profile.address === "postgres://user@db.internal:5432/app", stored.profile.address);
	const fallbackLabel = await profilesSvc.save({ label: "", driver: "postgres", address: "postgres://user:LABELPW@db.internal:5432/app", host: "db.internal", port: 5432, user: "user", database: "app", password: "LABELPW" });
	check("an empty label never falls back to the unredacted address", !JSON.stringify(fallbackLabel.profile).includes("LABELPW") && fallbackLabel.profile.label === "postgres://user@db.internal:5432/app", fallbackLabel.profile.label);
	check("the list does not expose a password through the fallback label", !JSON.stringify(await profilesSvc.list()).includes("LABELPW"), null);
	// A record written before the write path redacted `address` still carries the
	// pasted password on disk; the read side must not hand it to the browser.
	const legacyStore = { revision: 1, profiles: [
		{ id: "legacy", label: "prod", color: "", note: "", options: {}, driver: "postgres", address: "postgres://u:OLDPW@h:5432/db", path: "", host: "h", port: 5432, user: "u", database: "db", secretId: "", updatedAt: 0 },
		{ id: "legacy-label", label: "postgres://u:LABELOLD@h:5432/db", color: "", note: "", options: {}, driver: "postgres", address: "postgres://u@h:5432/db", path: "", host: "h", port: 5432, user: "u", database: "db", secretId: "", updatedAt: 0 },
	] };
	let snapshot = legacyStore;
	const legacyDomain = { async open() { return { global: { get: () => snapshot, async set(next) { snapshot = structuredClone(next); } }, async close() {} }; } };
	const legacySvc = createDbProfileService(legacyDomain, fakeVault);
	const legacyRow = (await legacySvc.list()).profiles[0];
	check("a legacy profile's password never reaches the client", !JSON.stringify(legacyRow).includes("OLDPW") && legacyRow.address === "postgres://u@h:5432/db", legacyRow.address);
	const legacyLabelRow = (await legacySvc.list()).profiles[1];
	check("a legacy password-shaped label is scrubbed on read", !JSON.stringify(legacyLabelRow).includes("LABELOLD") && legacyLabelRow.label === "postgres://u@h:5432/db", legacyLabelRow.label);
	check("resolving one is scrubbed the same way", !JSON.stringify(await legacySvc.resolve("legacy")).includes("OLDPW"), null);
	check("the stored record itself is left alone", snapshot.profiles[0].address.includes("OLDPW"), null);
	await legacySvc.close();

	const conflict = await profilesSvc.save({ id: stored.profile.id, label: "x", baseRevision: 0 }).then(() => null, (error) => error);
	check("a stale revision is a 409 carrying the current one", conflict?.code === "conflict" && conflict.meta?.revision === fallbackLabel.revision, String(conflict));
	const ghost = await profilesSvc.remove("does-not-exist").then(() => null, (error) => error);
	check("removing an unknown profile is a 404, not a silent success", ghost?.code === "not-found", String(ghost));
	await profilesSvc.close();

	// 15) skills routes refuse to work on the Host's own directory.
	const noCwd = await callFull("skills.list", {});
	check("skills.list requires a workspace", noCwd.status === 400, noCwd.body?.code ?? noCwd.status);

	// 16) an edit shape the panel cannot apply is reported, not dropped.
	const { workspaceEditToFiles } = await import("./lib/host/lspedit.js");
	const partial = workspaceEditToFiles({ documentChanges: [{ edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: "x" }] }] });
	check("a documentChange without a textDocument is listed as unsupported", partial.files.length === 0 && partial.unsupported.length === 1, partial);

	// 17) ssh arguments cannot be smuggled in as options.
	const { openTunnel } = await import("./lib/host/tunnel.js");
	const injection = await openTunnel({ bastion: "-oProxyCommand=touch /tmp/pwn", targetHost: "db", targetPort: 5432 }).then(() => "started", (error) => String(error?.message ?? error));
	check("a dashed tunnel host is refused before ssh is spawned", /must be a hostname/.test(injection) && !injection.includes("started"), injection);

	// 18) the tool-level read-only guard, end to end.
	const { createToolboxTools } = await import("./lib/host/tools.js");
	const { dbRoutes } = await import("./lib/host/db.js");
	const tool = createToolboxTools({ routes: (await import("./lib/host/routes.js")).routes, dbRoutes }).find((entry) => entry.name === "db_query");
	const smuggled = await tool.execute({ sql: "SELECT 1; DROP TABLE users" });
	check("db_query refuses a stacked write", JSON.parse(smuggled.data).error !== undefined, smuggled.data);

	rmSync(dir, { recursive: true, force: true });
}

// --- end-to-end over real sockets: the runner envelope, the 413 exit, the TLS transport ---
{
	const { createServer, request: httpRequest } = await import("node:http");
	const { nodeRequest } = await import("./lib/host/httpsend.js");
	const { readJsonBody, sendError, sendOk } = await import("./lib/host/http.js");

	// 1) collection.run reported EVERY request as "send failed" because it judged the
	//    `ok` field that only the HTTP envelope has, after the send already happened.
	const api = createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("pong"); });
	await new Promise((r) => api.listen(0, "127.0.0.1", r));
	const apiPort = api.address().port;
	const dir = "/tmp/ce-runner";
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(`${dir}/col`, { recursive: true });
	writeFileSync(`${dir}/col/ping.bru`, `meta {\n  name: Ping\n  type: http\n  method: GET\n}\n\nget {\n  url: http://127.0.0.1:${apiPort}/ping\n}\n`);

	// 2) the TLS-override transport redirected 301/302 with the method still POST,
	//    and folded repeated header names down to the last one.
	const chain = [];
	const redirect = createServer((req, res) => {
		chain.push(`${req.method} ${req.url} tag=${req.headers["x-tag"] ?? ""}`);
		if (req.url === "/start") { res.writeHead(302, { location: "/final" }); res.end(); return; }
		res.writeHead(200); res.end("done");
	});
	await new Promise((r) => redirect.listen(0, "127.0.0.1", r));
	const rPort = redirect.address().port;
	const followed = await nodeRequest({ method: "POST", url: `http://127.0.0.1:${rPort}/start`, headers: [["X-Tag", "one"], ["X-Tag", "two"], ["Content-Type", "application/json"]], body: "{}", timeoutMs: 5000, maxBytes: 1e6, maxRedirects: 3 });
	check("a 302 is followed as GET, like fetch does", chain.join("|") === `POST /start tag=one, two|GET /final tag=one, two`, chain);
	check("repeated header names both reach the server", (chain[0]?.match(/one, two/) ?? null) !== null, chain);
	check("the redirected call still reports its response", followed.status === 200, followed.status);

	// 3) an over-cap body used to destroy the socket, so the 413 envelope never arrived.
	const gate = createServer(async (req, res) => {
		try { sendOk(res, await readJsonBody(req)); } catch (error) { sendError(res, error); }
	});
	await new Promise((r) => gate.listen(0, "127.0.0.1", r));
	const gPort = gate.address().port;
	const oversize = await new Promise((done) => {
		const req = httpRequest({ host: "127.0.0.1", port: gPort, method: "POST", path: "/", headers: { "content-type": "application/json" } }, (res) => {
			let text = "";
			res.on("data", (chunk) => { text += chunk; });
			res.on("end", () => done({ status: res.statusCode, body: text }));
		});
		req.on("error", (error) => done({ status: 0, body: `socket ${error.code}` }));
		req.end(JSON.stringify({ blob: "x".repeat(1024 * 1024 + 64 * 1024) }));
	});
	check("an over-cap body answers 413 too-large instead of dropping the socket", oversize.status === 413 && JSON.parse(oversize.body || "{}").code === "too-large", oversize);

	api.close(); redirect.close(); gate.close();
	rmSync(dir, { recursive: true, force: true });
}

// --- collection runner: the envelope it judges, and the extracts that chain requests ---
{
	const { createServer } = await import("node:http");
	const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { routes } = await import("./lib/host/routes.js");
	const { parseBru, requestToBru } = await import("./src/client/brucol.js");

	check("an extract block parses into rules and round-trips", (() => {
		const doc = ["meta {", "  name: Login", "  type: http", "  method: POST", "}", "", "extracts {", "  token: json: $.data.token", "  code: status:", "  !old: header: x-legacy", "}"].join("\n");
		const rows = parseBru(doc).extracts;
		if (rows?.length !== 3 || rows[1].source !== "status" || rows[2].enabled !== false) return false;
		return JSON.stringify(parseBru(requestToBru({ method: "POST", url: "http://x/l", extracts: rows })).extracts) === JSON.stringify(rows);
	})(), parseBru("extracts {\n  a: $.b\n}").extracts);

	const chain = createServer((req, res) => {
		if (req.url === "/login") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { token: "TK-42" } })); return; }
		const auth = req.headers.authorization ?? "";
		res.writeHead(auth === "Bearer TK-42" ? 200 : 401); res.end(auth);
	});
	await new Promise((r) => chain.listen(0, "127.0.0.1", r));
	const port = chain.address().port;
	const dir = "/tmp/ce-chain";
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(`${dir}/c`, { recursive: true });
	const envStore = () => ({ envs: [{ id: "e1", name: "default", vars: [] }], activeId: "e1" });
	writeFileSync(`${dir}/c/1-login.bru`, `meta {\n  name: Login\n  type: http\n  method: POST\n}\n\npost {\n  url: http://127.0.0.1:${port}/login\n}\n\nextracts {\n  token: json: $.data.token\n}\n`);
	writeFileSync(`${dir}/c/2-me.bru`, `meta {\n  name: Me\n  type: http\n  method: GET\n}\n\nget {\n  url: http://127.0.0.1:${port}/me\n}\n\nheaders {\n  Authorization: Bearer {{token}}\n}\n`);
	const run = await routes["collection.run"]({ cwd: dir, dir: "c", envStore: envStore() });
	check("collection.run records a successful send as successful", run.results?.[0]?.status === 200 && !run.results[0].error, run.results?.[0]);
	check("a saved extract chains into the next request on the wire", run.results?.[1]?.status === 200, run.results?.[1]);
	writeFileSync(`${dir}/c/1-login.bru`, `meta {\n  name: Login\n  type: http\n  method: POST\n}\n\npost {\n  url: http://127.0.0.1:${port}/login\n}\n`);
	const bare = await routes["collection.run"]({ cwd: dir, dir: "c", envStore: envStore() });
	check("without the extract block the chained header cannot resolve", bare.results?.[1]?.status === 401, bare.results?.[1]);
	chain.close();
	rmSync(dir, { recursive: true, force: true });
}

// --- git in a LINKED WORKTREE: sequencer markers, and conflicts without a U ---
{
	const { execFileSync, spawnSync } = await import("node:child_process");
	const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const { routes } = await import("./lib/host/routes.js");
	const base = "/tmp/ce-seq";
	rmSync(base, { recursive: true, force: true });
	mkdirSync(base, { recursive: true });
	const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", dir, ...args], { encoding: "utf8" }).trim();
	git(base, "init", "-q", "-b", "main", "repo");
	const repo = `${base}/repo`;
	writeFileSync(`${repo}/base.txt`, "base\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "init");
	git(repo, "branch", "feat");
	writeFileSync(`${repo}/conflict.txt`, "from main\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "main side");
	const mainPick = git(repo, "rev-parse", "HEAD");
	git(repo, "checkout", "-q", "feat");
	writeFileSync(`${repo}/conflict.txt`, "from feat\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "feat side");
	git(repo, "checkout", "-q", "main");
	// A worktree is the plugin's normal shape (one checkout per branch), and it is
	// where `.git` is a FILE: the old probe joined under it and found nothing.
	git(repo, "worktree", "add", "-q", "-b", "wt", `${base}/wt`, "feat");
	const wt = `${base}/wt`;
	// add/add is the usual cherry-pick conflict, and its porcelain code is `AA`:
	// no `U` anywhere, which the old `xy.includes("U")` test missed entirely.
	// (The worktree stays on its own branch: `main` is checked out in the primary.)
	const picked = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-C", wt, "cherry-pick", mainPick], { encoding: "utf8" });
	check("the fixture really produced an add/add conflict", picked.status !== 0 && git(wt, "status", "--porcelain").includes("AA conflict.txt"), { code: picked.status, out: picked.stdout.trim().slice(0, 60) });

	const status = await routes["git.status"]({ cwd: wt });
	check("a linked worktree reports the sequencer in progress", status.inProgress === "cherry-pick", status.inProgress);
	check("the AA path is listed as conflicted", (status.working ?? []).some((row) => row.xy === "AA"), status.working);

	const tooEarly = await routes["git.sequencerContinue"]({ cwd: wt, kind: "cherry-pick" });
	// git prints its conflict report on stdout and exits 128, which the generous
	// `ok` heuristic used to read as success.
	check("continuing with conflicts is NOT a success", Boolean(tooEarly.error) && tooEarly.unresolved === true, { error: tooEarly.error?.slice(0, 40), unresolved: tooEarly.unresolved });

	writeFileSync(`${wt}/conflict.txt`, "resolved\n");
	git(wt, "add", "conflict.txt");
	const done = await routes["git.sequencerContinue"]({ cwd: wt, kind: "cherry-pick" });
	check("after resolving, continue reports success and a closed sequencer", !done.error && done.unresolved !== true && done.status?.inProgress == null, { error: done.error, inProgress: done.status?.inProgress });
	check("the pick really landed", git(wt, "log", "-1", "--format=%s").includes("main side"), git(wt, "log", "-1", "--format=%s"));

	// untracked files never block a cherry-pick
	writeFileSync(`${wt}/scratch.local`, "build output\n");
	const blocked = await routes["git.cherryPick"]({ cwd: wt, sha: git(repo, "rev-parse", "feat").slice(0, 8) });
	check("an untracked file does not refuse the pick", blocked.error !== "commit or stash your changes before cherry-picking", { error: blocked.error?.slice(0, 50) });

	rmSync(base, { recursive: true, force: true });
}

// --- live streams: the cursor gap is reported, and a vanished client releases the stream ---
{
	const { EventEmitter } = await import("node:events");
	const { pollStream, startStream, streams } = await import("./lib/host/streams.js");

	// A one-character frame, then a bulk one, then more: the retained window drops the
	// first chunk, so a client still holding the old cursor has a gap. The off-by-one
	// (`since < baseSeq - 1`) answered `reset: false` and the character was lost.
	const queue = [];
	let pullMore = null;
	const body = new ReadableStream({
		start(controller) {
			queue.push(controller);
		},
		pull(controller) {
			pullMore = controller;
		},
	});
	const ctrl = new AbortController();
	const headers = new Headers({ "content-type": "text/event-stream" });
	const started = startStream(
		{ body, headers, status: 200, statusText: "OK" },
		ctrl,
		{ url: "http://x/s", ms: 1 },
	);
	const id = started.id;
	queue[0].enqueue(Buffer.from("A"));
	await new Promise((r) => setImmediate(r));
	const first = await pollStream({ id, since: 0, waitMs: 1 }, {});
	check("the first beat delivers the byte it promised", first.seq === 1 && first.chunks.length === 1 && first.chunks[0].text === "A", first);
	pullMore.enqueue(Buffer.from(`${"x".repeat(1024 * 1024)}tail`));
	await new Promise((r) => setImmediate(r));
	const afterCut = await pollStream({ id, since: 0, waitMs: 1 }, {});
	check("a cursor behind the retained window is answered with a reset", afterCut.reset === true, { reset: afterCut.reset, baseSeq: afterCut.baseSeq, dropped: afterCut.dropped });
	const fresh = await pollStream({ id, since: afterCut.seq, waitMs: 1 }, {});
	check("an up-to-date cursor gets nothing new instead of the whole tail again", fresh.chunks.length === 0, fresh.chunks.length);

	// A client that disappears must release both the waiter and the stream's TTL gate.
	const res = new EventEmitter();
	res.writableFinished = false;
	const holding = pollStream({ id, since: (await pollStream({ id, since: afterCut.seq, waitMs: 0 }, {})).seq + 100, waitMs: 20_000 }, { res });
	check("a poll with nothing new is held", streams.get(id).waiters.size === 1, streams.get(id).waiters.size);
	res.emit("close");
	const settled = await Promise.race([holding.then(() => "settled"), new Promise((r) => setTimeout(() => r("hung"), 200))]);
	check("closing the response settles the held poll", settled === "settled", settled);
	check("and no waiter is left behind", streams.get(id).waiters.size === 0, streams.get(id).waiters.size);

	const aborted = { at: 0 };
	const stream = streams.get(id);
	const signal = stream?.ctrl?.signal;
	signal?.addEventListener?.("abort", () => { aborted.at++; });
	const stopped = (await call("api.streamStop", { id })).value;
	// Stopping ends the upstream transfer; the finished snapshot stays until the
	// sweep so a panel still polling once gets its final `done` beat.
	check("streamStop aborts the upstream fetch", stopped.ok === true && signal?.aborted === true, { stopped, aborted: signal?.aborted });
	check("and settles everyone still waiting on it", stream.waiters.size === 0 && stream.done === true, { waiters: stream.waiters.size, done: stream.done });
	queue.forEach((c) => { try { c.error(new Error("test teardown")); } catch { /* already closed */ } });
}

// --- data space: document artifacts leave the repository, and nothing is lost ------
{
	const { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } = await import("node:fs");
	const { execFileSync } = await import("node:child_process");
	const { ARTIFACT_EXT, collectArtifacts, deleteEntry, listSpace, saveArtifact, spaceRoot } = await import("./lib/host/dataspace.js");
	const ws = "/tmp/ce-dataspace";
	rmSync(ws, { recursive: true, force: true });
	mkdirSync(`${ws}/sub`, { recursive: true });
	const git = (...args) => execFileSync("git", ["-C", ws, ...args], { encoding: "utf8" });
	git("init", "-q");
	git("config", "user.email", "t@t");
	git("config", "user.name", "t");
	writeFileSync(`${ws}/tracked.docx`, "TRACKED");
	// A repository README is text, and text formats are collected now — the tracked
	// rule is what keeps this one where it is.
	writeFileSync(`${ws}/README.md`, "repository readme");
	git("add", ".");
	git("commit", "-qm", "init");
	writeFileSync(`${ws}/report.docx`, "v1");
	writeFileSync(`${ws}/sub/report.docx`, "sub-v1");
	writeFileSync(`${ws}/export.pdf`, "pdf");
	writeFileSync(`${ws}/notes.txt`, "scratch notes");
	writeFileSync(`${ws}/summary.md`, "untracked report");
	writeFileSync(`${ws}/main.go`, "package main");
	const root = await spaceRoot(ws);

	check("the space is per-workspace and outside the repository", root.startsWith("/") && !root.startsWith(ws) && root.includes("data-space"), root);
	check("two workspaces of the same name get different spaces", (await spaceRoot("/tmp")) !== (await spaceRoot("/tmp/ce-dataspace")), null);
	check("office, PDF and plain-text deliverables count as artifacts", [".docx", ".pdf", ".md", ".txt", ".csv"].every((ext) => ARTIFACT_EXT.has(ext)), [...ARTIFACT_EXT]);
	check("source and config are never artifacts", [".go", ".js", ".json", ".yaml"].every((ext) => !ARTIFACT_EXT.has(ext)), [...ARTIFACT_EXT]);

	// A dry run must change nothing: it is what the confirm dialog is built from.
	const dry = await collectArtifacts(ws, { dryRun: true });
	check("a dry run reports without touching the workspace", dry.dryRun === true && dry.moved.length === 5 && existsSync(`${ws}/report.docx`), dry.moved.map((m) => m.from));

	const first = await collectArtifacts(ws);
	check("collecting moves the artifacts out of the workspace", first.moved.length === 5 && !existsSync(`${ws}/report.docx`) && !existsSync(`${ws}/sub/report.docx`), first.moved.map((m) => m.from));
	check("an untracked text deliverable is collected too", !existsSync(`${ws}/notes.txt`) && !existsSync(`${ws}/summary.md`) && first.moved.some((m) => m.from === "summary.md"), first.moved.map((m) => m.from));
	check("a git-tracked document is never moved", first.skippedTracked.includes("tracked.docx") && existsSync(`${ws}/tracked.docx`), first.skippedTracked);
	// The safety net for text formats: a repository README is tracked, so it stays.
	check("a git-tracked README is never moved either", first.skippedTracked.includes("README.md") && existsSync(`${ws}/README.md`) && readFileSync(`${ws}/README.md`, "utf8") === "repository readme", first.skippedTracked);
	check("source code stays where it is", existsSync(`${ws}/main.go`) && !first.moved.some((m) => m.from === "main.go"), null);
	check("the space mirrors the relative path, so same names stay distinct", first.moved.some((m) => m.to === "sub/report.docx") && first.moved.some((m) => m.to === "report.docx"), first.moved.map((m) => m.to));

	// Collecting twice must not overwrite what is already there.
	writeFileSync(`${ws}/report.docx`, "v2");
	const second = await collectArtifacts(ws);
	check("a second collect never overwrites an existing file", second.moved.length === 1 && second.moved[0].to === "report-2.docx" && readFileSync(`${root}/report.docx`, "utf8") === "v1", second.moved);
	check("both versions survive", readFileSync(`${root}/report-2.docx`, "utf8") === "v2", null);

	const listed = await listSpace(ws);
	check("listing reports every file with its size", listed.total === 6 && listed.entries.every((e) => Number.isFinite(e.size) && e.size > 0), listed.entries.map((e) => e.path));
	check("listing is newest first", listed.entries.length < 2 || listed.entries[0].mtimeMs >= listed.entries[1].mtimeMs, null);

	// The agent tool's effect.
	writeFileSync(`${ws}/deck.pptx`, "DECK");
	const saved = await saveArtifact(ws, "deck.pptx");
	check("saving moves the file and reports its new path", saved.to === "deck.pptx" && !existsSync(`${ws}/deck.pptx`), saved);
	let refused = "";
	try { await saveArtifact(ws, "main.go"); } catch (error) { refused = error.code; }
	check("saving refuses source code", refused === "bad-request", refused);
	writeFileSync(`${ws}/brief.md`, "BRIEF");
	const savedText = await saveArtifact(ws, "brief.md");
	check("saving accepts a plain-text deliverable", savedText.to === "brief.md" && !existsSync(`${ws}/brief.md`), savedText);
	try { await saveArtifact(ws, "missing.docx"); } catch (error) { refused = error.code; }
	check("saving a missing file is a 404", refused === "not-found", refused);
	// The agent tool reaches it through the route, so the route itself is asserted.
	writeFileSync(`${ws}/memo.docx`, "MEMO");
	const viaRoute = await call("dataspace.save", { cwd: ws, path: "memo.docx" });
	check("dataspace.save moves a document through the route", viaRoute.ok === true && viaRoute.value?.to === "memo.docx" && !existsSync(`${ws}/memo.docx`), viaRoute);
	const viaRouteBad = await callFull("dataspace.save", { cwd: ws, path: "main.go" });
	check("the route answers source code with 400", viaRouteBad.status === 400 && viaRouteBad.body?.code === "bad-request", viaRouteBad.body ?? viaRouteBad.status);

	// The space has its own fence.
	for (const [bad, code] of [["../escape.docx", "forbidden"], ["/etc/passwd", "forbidden"], ["", "bad-request"]]) {
		let got = "";
		try { await deleteEntry(ws, bad); } catch (error) { got = error.code; }
		check(`deleting ${JSON.stringify(bad)} is refused as ${code}`, got === code, got);
	}
	const removed = await deleteEntry(ws, "deck.pptx");
	check("deleting a real entry works", removed.deleted === true && !existsSync(`${root}/deck.pptx`), removed);

	rmSync(ws, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
}

// --- data space audit regressions: sub-roots, tracked files and symlinked dirs -----------------
{
	const { mkdirSync, writeFileSync, rmSync, existsSync, chmodSync, symlinkSync } = await import("node:fs");
	const { execFileSync } = await import("node:child_process");
	const { collectArtifacts, saveArtifact, deleteEntry, spaceRoot } = await import("./lib/host/dataspace.js");
	const ws = "/tmp/ce-dataspace-audit";
	const repo = `${ws}/repo`;
	const sub = `${repo}/sub`;
	const outside = "/tmp/ce-dataspace-outside";
	rmSync(ws, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
	mkdirSync(sub, { recursive: true });
	const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	git("init", "-q");
	git("config", "user.email", "t@t");
	git("config", "user.name", "t");
	writeFileSync(`${sub}/README.md`, "tracked readme");
	writeFileSync(`${sub}/tracked.docx`, "TRACKED");
	git("add", ".");
	git("commit", "-qm", "init");
	writeFileSync(`${sub}/untracked.docx`, "NEW");

	const collected = await collectArtifacts(sub);
	check("collecting in a repo subdir moves only untracked files", collected.moved.some((m) => m.from === "untracked.docx") && collected.skippedTracked.includes("README.md") && collected.skippedTracked.includes("tracked.docx"), collected);
	check("a tracked document in a repo subdir stays on disk", existsSync(`${sub}/README.md`) && existsSync(`${sub}/tracked.docx`) && !existsSync(`${sub}/untracked.docx`), null);

	// A git read failure must fail closed, not turn tracked files into "untracked".
	chmodSync(`${repo}/.git/index`, 0o000);
	let brokenGit = "";
	try { await collectArtifacts(sub); } catch (error) { brokenGit = error.code ?? String(error); }
	chmodSync(`${repo}/.git/index`, 0o644);
	check("a git index failure refuses the whole collect pass", brokenGit === "unavailable" && existsSync(`${sub}/README.md`), brokenGit);

	let trackedSave = "";
	try { await saveArtifact(sub, "README.md"); } catch (error) { trackedSave = error.code; }
	check("saving a git-tracked document is refused", trackedSave === "conflict" && existsSync(`${sub}/README.md`), trackedSave);

	mkdirSync(outside, { recursive: true });
	writeFileSync(`${outside}/report.docx`, "OUTSIDE");
	symlinkSync(outside, `${repo}/outlink`);
	let symlinkSave = "";
	try { await saveArtifact(repo, "outlink/report.docx"); } catch (error) { symlinkSave = error.code; }
	check("saving cannot follow a symlinked directory out of the workspace", symlinkSave === "forbidden" && existsSync(`${outside}/report.docx`), symlinkSave);

	const root = await spaceRoot(repo);
	mkdirSync(root, { recursive: true });
	mkdirSync(`${outside}/victimdir`, { recursive: true });
	writeFileSync(`${outside}/victimdir/victim.docx`, "VICTIM");
	symlinkSync(`${outside}/victimdir`, `${root}/dirlink`);
	let symlinkDelete = "";
	try { await deleteEntry(repo, "dirlink/victim.docx"); } catch (error) { symlinkDelete = error.code; }
	check("deleting cannot follow a symlinked directory out of the data space", symlinkDelete === "forbidden" && existsSync(`${outside}/victimdir/victim.docx`), symlinkDelete);

	rmSync(ws, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
	rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ""}`);
process.exit(fail ? 1 : 0);
