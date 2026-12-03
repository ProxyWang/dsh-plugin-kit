/* ---------------- task runner helpers (pure) ---------------- */

/**
 * Failure locators for the output panel: test runners print positions in a
 * handful of well-known shapes, and turning them into clickable jumps is the
 * difference between "an output pane" and a workflow. Deliberately
 * conservative: only real file extensions, only line numbers.
 */
const FAILURE_PATTERNS = [
	// go test: "\tmain_test.go:42:7: message" / "\t./x_test.go:3:"
	/^\t(?:\.\/)?([\w./@+\-[\]]+\.go):(\d+)(?::(\d+))?:/,
	// tsc: "src/x.ts(12,5): error TS2304: ..."
	/^(?:[\s>*-]*)([\w./@+\-[\]]+\.(?:ts|tsx|js|jsx|mjs|cjs))\((\d+),(\d+)\):/,
	// jest/eslint-ish: "  3:7  error  ...  src/x.js" — too loose; skip.
	// plain "file.ts:12:5: message" (eslint, some scripts)
	/^(?:[\s>*-]*)([\w./@+\-[\]]+\.(?:ts|tsx|js|jsx|mjs|cjs)):(\d+):(\d+)?[:-]/,
	// python: 'File "tests/x.py", line 12, in test_y'
	/^\s*File "([\w./@+\-[\]\s]+\.py)", line (\d+),/,
	// rustc: " --> src/x.rs:12:5"
	/^\s*--> ([\w./@+\-[\]]+\.rs):(\d+)(?::(\d+))?/,
];

export function failureAt(text) {
	for (const re of FAILURE_PATTERNS) {
		const m = re.exec(text);
		if (m) return { path: m[1].trim().replace(/^\.\//, ""), line: Number(m[2]) || 1, col: Number(m[3]) || 1 };
	}
	return null;
}

/**
 * Fold poll snapshots into the view model: `reset` replaces the retained
 * window (the runner dropped the head), otherwise chunks append. Returns the
 * next state plus nothing else — component code owns rendering.
 */
export function foldTaskOutput(state, snap) {
	const chunks = snap.reset ? snap.chunks : [...state.chunks, ...snap.chunks];
	return { chunks, lineCount: countLines(chunks), seq: snap.seq, done: snap.done === true, code: snap.code, dropped: snap.dropped === true, reset: snap.reset === true };
}

export function countLines(chunks) {
	let n = 0;
	for (const c of chunks) for (let i = 0; i < c.text.length; i++) if (c.text.charCodeAt(i) === 10) n++;
	return n + 1;
}

/* ---------------- run configurations: what to offer, what ran ---------------- */

/**
 * The test enclosing a line, so "run this test" can be issued from the editor.
 *
 * Go is unambiguous (`func TestX(t *testing.T)`). Rust marks tests with an
 * attribute, so the attribute is looked for a few lines above the `fn`, which is
 * also how `#[tokio::test]` and `#[bench]` are written. Returns null when the caret
 * is not inside a test — the command then says so instead of running the suite.
 */
export function enclosingTest(lines, lineNo) {
	const list = Array.isArray(lines) ? lines : [];
	const from = Math.max(0, Math.min(list.length, lineNo ?? 1) - 1);
	for (let i = from; i >= 0 && from - i <= 80; i--) {
		const line = list[i] ?? "";
		const go = /^\s*func\s+(Test[A-Za-z0-9_]*|Benchmark[A-Za-z0-9_]+|Example[A-Za-z0-9_]+)\s*\(/.exec(line);
		if (go !== null) return { name: go[1], kind: "go", line: i + 1 };
		const rust = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\(/.exec(line);
		if (rust !== null) {
			for (let j = i - 1; j >= 0 && i - j <= 4; j--) {
				if (/^\s*#\[tokio::?test\]|^\s*#\[(test|bench)\b/.test(list[j] ?? "")) return { name: rust[1], kind: "rust", line: i + 1 };
			}
		}
	}
	return null;
}

/**
 * Summarise a finished run.
 *
 * `go test` and `cargo test` both print a machine-readable tally; showing it in the
 * panel header is what makes a scrollback of output answer "did it pass, how many".
 * Only the last tally wins, because a long run prints one per package or target.
 */
export function summarize(text) {
	const src = String(text ?? "");
	let cargo = null;
	for (const match of src.matchAll(/test result:\s*\w+\.\s*(\d+) passed;\s*(\d+) failed(?:;\s*(\d+) ignored)?/g)) {
		cargo = { passed: Number(match[1]), failed: Number(match[2]), skipped: Number(match[3] ?? 0), kind: "cargo", ok: Number(match[2]) === 0, counted: true };
	}
	if (cargo !== null) return cargo;
	const failed = [...src.matchAll(/^--- FAIL:\s+(\S+)/gm)].map((match) => match[1]);
	const passed = [...src.matchAll(/^--- PASS:\s+(\S+)/gm)].map((match) => match[1]);
	if (failed.length + passed.length > 0) {
		return { passed: new Set(passed).size, failed: new Set(failed).size, skipped: 0, kind: "go", ok: failed.length === 0 && !/^FAIL\b/m.test(src), counted: true };
	}
	const pkgFail = [...src.matchAll(/^FAIL\s+\S+/gm)].length;
	const pkgOk = [...src.matchAll(/^ok\s+\S+/gm)].length;
	if (pkgOk + pkgFail > 0) return { passed: pkgOk, failed: pkgFail, skipped: 0, kind: "go", ok: pkgFail === 0, counted: true };
	return { passed: 0, failed: 0, skipped: 0, kind: "other", ok: /^exit status|error|Error/.test(src) === false, counted: false };
}

/**
 * The palette model: derived tasks grouped by purpose, then the workspace's own
 * npm scripts. Group order is fixed (test first) so the list does not reorder as
 * the workspace changes.
 */
export function taskGroups(configs, scripts) {
	const order = ["test", "build", "vet", "lint", "run", "format"];
	const byName = new Map();
	for (const config of Array.isArray(configs) ? configs : []) {
		if (!byName.has(config.group)) byName.set(config.group, []);
		byName.get(config.group).push({ id: config.id, label: config.label, arg: config.arg, dir: config.dir === true, writes: config.writes === true, group: config.group });
	}
	const groups = [];
	for (const name of order) if (byName.has(name)) groups.push({ name, items: byName.get(name) });
	for (const [name, items] of byName) if (!order.includes(name)) groups.push({ name, items });
	const npm = Object.entries(scripts ?? {}).map(([name, command]) => ({ id: name, label: name, command, group: "npm" }));
	if (npm.length > 0) groups.push({ name: "npm", items: npm });
	return groups;
}

/** The workspace directory a package-scoped task should run in, from a file path. */
export function packageDirOf(path) {
	const clean = String(path ?? "").replace(/\\/g, "/");
	const slash = clean.lastIndexOf("/");
	return slash < 0 ? "" : clean.slice(0, slash);
}

/** Join polled chunks back into text (the panel renders lines, the tally reads text). */
export function allText(chunks) {
	let out = "";
	for (const chunk of chunks ?? []) out += chunk.text ?? "";
	return out;
}
