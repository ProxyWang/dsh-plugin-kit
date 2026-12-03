#!/usr/bin/env node
/**
 * Live HTTP smoke for the editing routes (P0 + P1), against a running Host.
 *
 * `pnpm test` drives the route table through a fake webServer, which covers the
 * handlers but not the wire: a route that is registered, named and reachable over
 * real HTTP only shows up here. It also exercises a REAL language server (gopls by
 * default), so the answers are the ones the panel actually gets.
 *
 * Usage:
 *   node scripts/smoke-editing.mjs                        # scratch Go module, live port
 *   node scripts/smoke-editing.mjs --base http://127.0.0.1:PORT
 *   node scripts/smoke-editing.mjs --repo /abs/go/project --language go
 *   DSH_LSP_DEBUG=1 node scripts/smoke-editing.mjs
 *
 * The scratch run creates its own module under $TMPDIR and deletes it afterwards;
 * `--repo` is only read (a rename is previewed, never applied, unless --apply).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback = "") => {
	const at = args.indexOf(`--${name}`);
	return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const base = flag("base", process.env.DSH_BASE || "http://127.0.0.1:49189");
const repo = flag("repo", "");
const apply = args.includes("--apply");
const API = `${base.replace(/\/$/, "")}/code-explorer/api`;

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
	if (ok) {
		pass += 1;
		console.log(`  ok  ${name}`);
	} else {
		fail += 1;
		console.log(`FAIL  ${name}${detail !== undefined ? ` → ${JSON.stringify(detail).slice(0, 300)}` : ""}`);
	}
};

const call = async (route, body) => {
	const res = await fetch(`${API}/${route}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const text = await res.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 120)}` };
	}
	if (!res.ok && json.ok !== false) return { ok: false, error: `HTTP ${res.status} without an envelope`, json };
	return json;
};

/** Wait for a language server to reach `ready` (cold gopls can take a while). */
const waitReady = async (cwd, path, limitMs = 180_000) => {
	const started = Date.now();
	let last = null;
	while (Date.now() - started < limitMs) {
		const status = await call("lsp.status", { cwd });
		last = status.value ?? status;
		if (last.state === "ready") return last;
		if (last.state === "error" || last.state === "missing") return last;
		await new Promise((r) => setTimeout(r, 1500));
	}
	return last;
};

const scratch = repo === "";
const root = scratch ? mkdtempSync(join(tmpdir(), "ce-smoke-")) : repo;
const file = (rel) => join(root, rel);

try {
	if (scratch) {
		mkdirSync(file("pkg"), { recursive: true });
		writeFileSync(file("go.mod"), "module example.com/smoke\n\ngo 1.22\n");
		writeFileSync(file("main.go"), 'package main\n\nimport "example.com/smoke/pkg"\n\nfunc main() {\n\tpkg.Add(1, 2)\n}\n');
		writeFileSync(file("pkg/add.go"), "package pkg\n\n// Add sums two numbers.\nfunc Add(a, b int) int {\n\treturn a + b\n}\n");
	}
	console.log(`# ${API}\n# workspace ${root}${scratch ? " (scratch module, cleaned up)" : " (read-only unless --apply)"}`);

	const hello = await call("fs.list", { cwd: root, path: "" });
	check("route table reachable over HTTP", hello.ok === true, hello);

	const probePath = scratch ? "main.go" : (readFileSync(file("go.mod"), "utf8").includes("module") ? "main.go" : "");
	await call("lsp.warmup", { cwd: root, path: probePath });
	const status = await waitReady(root, probePath);
	check("a real language server reaches ready", status?.state === "ready", status);
	if (status?.state !== "ready") throw new Error("no language server: nothing else to check");

	const caps = await call("lsp.capabilities", { cwd: root, path: probePath });
	const row = caps.value?.servers?.[0];
	check("lsp.capabilities reports the live server", row?.state === "ready" && row.features.completion === true, caps.value?.servers);
	check("dynamic registration is visible", Array.isArray(row.registrations) && typeof row.calls === "object", row);

	const comp = await call("lsp.completion", { cwd: root, path: "pkg/add.go", line: 6, col: 2 });
	check("lsp.completion answers with items", (comp.value?.items ?? []).length > 0, comp.value?.items?.slice(0, 3));

	// The P0 invariant, over the wire. Positions are derived from the file rather
	// than hardcoded, because off-by-one arithmetic is exactly the class of mistake
	// a smoke script must not contain: it would report a working feature as broken.
	const addSrc = readFileSync(file("pkg/add.go"), "utf8");
	const addLines = addSrc.split("\n");
	const declLine = addLines.findIndex((line) => line.startsWith("func ")) + 1;
	const declCol = (addLines[declLine - 1] ?? "").indexOf("Add") + 1;
	const useLine = addLines.findIndex((line) => line.includes("a + b")) + 1;
	const useCol = (addLines[useLine - 1] ?? "").indexOf("a +") + 1;
	const shiftedAdd = `// one\n// two\n${addSrc}`;
	const mainSrc = readFileSync(file("main.go"), "utf8").split("\n");
	const mainCallLine = mainSrc.findIndex((line) => line.includes("pkg.")) + 1;
	const mainNameCol = (mainSrc[mainCallLine - 1] ?? "").indexOf("pkg.") + 5;
	const inBuffer = await call("lsp.request", { cwd: root, path: "pkg/add.go", kind: "references", line: useLine + 2, col: useCol, draft: shiftedAdd, draftVersion: 1 });
	const bufferHits = inBuffer.value?.targets ?? [];
	check("references resolve inside the unsaved buffer", bufferHits.some((t) => t.path.endsWith("add.go") && t.line === declLine + 2) && bufferHits.some((t) => t.line === useLine + 2), bufferHits);
	const staleCoords = await call("lsp.request", { cwd: root, path: "pkg/add.go", kind: "references", line: useLine + 2, col: useCol });
	check("those same coordinates mean nothing on the saved file", (staleCoords.value?.targets ?? []).length === 0, staleCoords.value?.targets);
	const onDisk = await call("lsp.request", { cwd: root, path: "pkg/add.go", kind: "references", line: useLine, col: useCol });
	check("and disk coordinates work again without a draft", (onDisk.value?.targets ?? []).some((t) => t.line === declLine), onDisk.value?.targets);

	const ren = await call("lsp.edit", { cwd: root, path: "pkg/add.go", kind: "rename", line: declLine, col: declCol, newName: "Sum" });
	check("lsp.edit previews a rename as per-file edits", (ren.value?.files ?? []).length >= 1 && ren.value.files.every((f) => !f.path.startsWith("/")), ren.value);
	check("the preview covers the declaration and its caller", ren.value?.files?.some((f) => f.path === "pkg/add.go") && ren.value?.files?.some((f) => f.path === "main.go"), ren.value?.files);
	check("nothing was written by the preview", readFileSync(file("pkg/add.go"), "utf8").includes("func Add") === true, null);

	if (apply || scratch) {
		const wrote = await call("fs.applyEdits", { cwd: root, files: (ren.value?.files ?? []).map((f) => ({ path: f.path, textEdits: f.textEdits })) });
		check("fs.applyEdits applies the confirmed batch", (wrote.value?.applied ?? []).length === (ren.value?.files ?? []).length && !wrote.value?.conflict, wrote.value);
		check("both files carry the new name", readFileSync(file("pkg/add.go"), "utf8").includes("func Sum") && readFileSync(file("main.go"), "utf8").includes("pkg.Sum("), null);
		const after = await call("lsp.request", { cwd: root, path: "main.go", kind: "definition", line: mainCallLine, col: mainNameCol });
		check("the rename is visible to the next request", (after.value?.targets ?? []).some((t) => t.path.endsWith("add.go")), after.value?.targets);
	} else {
		console.log("  skip  apply steps (pass --apply to write into the target repo)");
	}

	const actions = await call("lsp.codeActions", { cwd: root, path: "pkg/add.go", line: declLine, col: declCol });
	check("lsp.codeActions returns a menu and a token", Array.isArray(actions.value?.actions) && typeof actions.value?.token === "string", actions.value);
	const hints = await call("lsp.inlayHints", { cwd: root, path: "pkg/add.go", startLine: 1, endLine: 8 });
	check("lsp.inlayHints answers an array", Array.isArray(hints.value?.hints), hints.value?.hints);
	const sem = await call("lsp.semanticTokens", { cwd: root, path: "pkg/add.go", startLine: 1, endLine: 8 });
	const semTypes = Object.values(sem.value?.lines ?? {}).flat().map((token) => token.type);
	check("semantic tokens arrive decoded into legend names", semTypes.includes("keyword") && semTypes.includes("function"), { types: semTypes.slice(0, 6), unsupported: sem.value?.unsupported });
	check("a token covers the declaration's own text", Object.values(sem.value?.lines ?? {}).flat().some((token) => token.type === "function" && token.col === declCol && token.len === 3), sem.value?.lines?.[declLine]);
	const semCached = await call("lsp.semanticTokens", { cwd: root, path: "pkg/add.go", startLine: 1, endLine: 8 });
	check("the same buffer version is served from cache", semCached.value?.cached === true, semCached.value?.cached);

	// ---- P2: the run surface over HTTP, with a real toolchain and a real failure ----
	if (scratch) {
		writeFileSync(file("pkg/sum_test.go"), "package pkg\n\nimport \"testing\"\n\nfunc TestOk(t *testing.T) {}\n\nfunc TestBoom(t *testing.T) {\n\tif 1 != 2 {\n\t\tt.Errorf(\"boom at %d\", 1)\n\t}\n}\n");
		const scripts = await call("task.scripts", { cwd: root });
		const ids = (scripts.value?.configs ?? []).map((config) => config.id);
		check("task.scripts derives Go configurations from go.mod", ids.includes("go.test") && ids.includes("go.build") && ids.includes("go.vet"), ids);
		check("the resolved Go toolchain is reported", typeof scripts.value?.tools?.go === "string" && scripts.value.tools.go.length > 0, scripts.value?.tools);

		const job = await call("task.start", { cwd: root, script: "go.test" });
		check("task.start launches a derived configuration by id", job.ok && job.value.id !== undefined && job.value.error === undefined, job.value);
		let last = { value: { done: false, seq: 0 } };
		const chunks = [];
		for (let i = 0; i < 30 && !last.value.done; i++) {
			last = await call("task.poll", { id: job.value.id, since: last.value.seq, waitMs: 20000 });
			chunks.push(...(last.value.chunks ?? []));
		}
		const text = chunks.map((chunk) => chunk.text).join("");
		check("the job ran to completion with a failing exit code", last.value.done === true && last.value.code !== 0, { code: last.value.code, tail: text.slice(-160) });
		check("the output contains the Go failure line", /--- FAIL: TestBoom/.test(text) && /sum_test\.go:\d+/.test(text), text.slice(0, 240));
		check("the snapshot labels the task for the panel", last.value.label === "go test ./...", { label: last.value.label });

		const one = await call("task.start", { cwd: root, script: "go.test.verbose", arg: "TestOk", dir: "pkg" });
		let oneLast = { value: { done: false, seq: 0 } };
		const oneChunks = [];
		for (let i = 0; i < 30 && !oneLast.value.done; i++) {
			oneLast = await call("task.poll", { id: one.value.id, since: oneLast.value.seq, waitMs: 20000 });
			oneChunks.push(...(oneLast.value.chunks ?? []));
		}
		const oneText = oneChunks.map((chunk) => chunk.text).join("");
		check("a single test runs scoped to its package and passes", oneLast.value.code === 0 && /--- PASS: TestOk|PASS/.test(oneText) && !oneText.includes("TestBoom"), { code: oneLast.value.code, out: oneText.slice(0, 200) });
		for (const [name, body] of [["a flag-shaped filter", { cwd: root, script: "go.test.verbose", arg: "-run=Boom", dir: "pkg" }], ["an escaping directory", { cwd: root, script: "go.test.verbose", arg: "TestOk", dir: "../.." }], ["an unknown task id", { cwd: root, script: "sudo rm" }]]) {
			const bad = await call("task.start", body);
			check(`task.start refuses ${name}`, bad.ok && bad.value.error !== undefined && !bad.value.id, bad.value);
		}
	} else {
		console.log("  skip  P2 run checks (scratch module only, to avoid running a foreign repo's tests)");
	}
} catch (error) {
	fail += 1;
	console.log(`FAIL  smoke aborted: ${String(error?.message ?? error)}`);
} finally {
	if (scratch) rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
