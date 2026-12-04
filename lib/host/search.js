/** File traversal and search: workspace walk, git-aware candidate lists for Quick Open, fuzzy scoring, and the ripgrep/grep text engine. */

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

import { WALK_SKIP } from "./constants.js";
import { runGit } from "./git.js";

const WALK_FILE_CAP = 60000;
const WALK_DEPTH_CAP = 14;

async function walkFiles(root) {
	const out = [];
	const stack = [[root, 0]];
	while (stack.length && out.length < WALK_FILE_CAP) {
		const [dir, depth] = stack.pop();
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (out.length >= WALK_FILE_CAP) break;
			if (entry.name.startsWith(".") && entry.isDirectory()) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (WALK_SKIP.has(entry.name) || depth >= WALK_DEPTH_CAP) continue;
				stack.push([full, depth + 1]);
			} else if (entry.isFile()) {
				out.push(relative(root, full).split(/[\\/]/).join("/"));
			}
		}
	}
	return out;
}

async function gitTrackedFiles(root) {
	// -z: without NUL separation git octal-quotes every non-ASCII path
	// (`"\303\274n.cc"`), and the picker then opens a file that does not exist.
	const res = await runGit(root, ["ls-files", "-z", "-co", "--exclude-standard"]);
	if (!res.ok) return null;
	return res.stdout.split("\0").filter(Boolean);
}

/** Drop vendored/noise paths from candidate lists (Quick Open, both sources). */
function isSearchNoise(path) {
	for (const segment of path.split("/")) {
		if (WALK_SKIP.has(segment)) return true;
	}
	return false;
}

function searchCandidates(root) {
	return gitTrackedFiles(root)
		.then((tracked) => (tracked ?? walkFiles(root)))
		.then((list) => list.filter((path) => !isSearchNoise(path)));
}

/** Subsequence fuzzy score; higher is better, -1 for no match. */
function fuzzyScore(query, path) {
	const q = query.toLowerCase();
	const p = path.toLowerCase();
	let qi = 0;
	let score = 0;
	let streak = 0;
	for (let i = 0; i < p.length && qi < q.length; i++) {
		if (p[i] === q[qi]) {
			qi++;
			streak++;
			score += 1 + streak * 2;
		} else {
			streak = 0;
		}
	}
	if (qi < q.length) return -1;
	const base = p.slice(p.lastIndexOf("/") + 1);
	if (base.startsWith(q)) score += 200;
	if (p.includes(q)) score += 80;
	if (base.includes(q)) score += 120;
	return score - p.length / 50;
}

/** rg's `--null` record is `path\0line:text` — the only unambiguous split. */
function splitNulMatch(record, root) {
	const at = record.indexOf("\0");
	if (at < 0) return splitMatchLine(record, root);
	const rest = record.slice(at + 1);
	const colon = rest.indexOf(":");
	if (colon < 0) return null;
	const num = Number(rest.slice(0, colon));
	if (!Number.isInteger(num)) return null;
	return { path: workspacePath(record.slice(0, at), root), line: num, text: rest.slice(colon + 1).trim().slice(0, 300) };
}

/** Strip the search root and normalise separators to what the editor opens. */
function workspacePath(path, root) {
	const cut = root && path.startsWith(root) ? path.slice(root.length + 1) : path;
	return cut.split(/[\\/]/).join("/");
}

function splitMatchLine(line, root) {
	// Colon fallback (grep has no --null): the separator is the first `:digits:`,
	// not the first colon. Splitting on the first colon turned every Windows hit
	// (`C:\…\a.ts:12:foo`) into null — search returned nothing, no error — and a
	// POSIX path containing a colon likewise.
	const at = /:(\d+):/.exec(line);
	if (at === null || at.index === 0) return null;
	const num = Number(at[1]);
	if (!Number.isInteger(num) || num < 1) return null;
	return { path: workspacePath(line.slice(0, at.index), root), line: num, text: line.slice(at.index + at[0].length).trim().slice(0, 300) };
}

/**
 * Parse engine output into hits, honouring both limits honestly.
 *
 * `--max-count 41` asks for one line more than a file may contribute: seeing 41
 * proves that file was cut, which is what `truncated` has to mean. Otherwise a
 * 4000-line file reported "all results" while showing 40.
 */
function collectHits(lines, cap, root, killed, engine) {
	const results = [];
	const perFile = new Map();
	let over = 0;
	for (const record of lines) {
		const hit = engine === "ripgrep" ? splitNulMatch(record, root) : splitMatchLine(record, root);
		if (hit === null) continue;
		const seen = (perFile.get(hit.path) ?? 0) + 1;
		perFile.set(hit.path, seen);
		if (seen > 40) {
			over += 1;
			continue;
		}
		results.push(hit);
		if (results.length > cap) break;
	}
	return { results: results.slice(0, cap), truncated: results.length > cap || killed || over > 0, timedOut: killed };
}

/** Comma/semicolon-separated glob list; "!"-prefixed tokens are exclusions. */
function includeTokens(include) {
	return String(include ?? "").split(/[,;]/).map((tok) => tok.trim()).filter(Boolean);
}

/** Last non-empty stderr line — engine errors (e.g. bad regex) are multi-line. */
function engineError(stderr, fallback) {
	const lines = String(stderr ?? "").trim().split("\n").filter(Boolean);
	return lines.length ? lines[lines.length - 1] : fallback;
}

/**
 * Workspace text search. opts: {regex, words} — regex switches the engines
 * from fixed-string to pattern mode (rg default / grep -E), words adds
 * whole-word matching. Engine-level failures (invalid regex, exit 2) come
 * back as {results: [], error} instead of throwing, so the UI can show them.
 */
async function textSearch(root, query, include, limit, opts = {}) {
	const regex = opts.regex === true;
	const words = opts.words === true;
	const caseFlag = query === query.toLowerCase() ? ["-i"] : [];
	const cap = limit ?? 200;
	const globs = includeTokens(include);
	const runTool = (command, args) => new Promise((resolvePromise) => {
		execFile(command, args, { maxBuffer: 16 * 1024 * 1024, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
			// grep/rg exit 1 simply means "no matches"; a missing binary reports ENOENT (-1).
			resolvePromise({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, killed: error?.killed === true, stdout: stdout ?? "", stderr: stderr ?? "" });
		});
	});
	// Search an exact file set using literal argv paths, not comma-joined
	// globs: commas, brackets and spaces in Git filenames retain their meaning.
	if (Array.isArray(opts.paths)) {
		let paths = opts.paths;
		if (paths.length === 0) return { engine: "", results: [], truncated: false, timedOut: false };
		if (globs.length) {
			// rg ignores -g for explicit file argv. Enumerate the user's include
			// filter first, then intersect it with the mandatory changed-file set.
			const args = ["--files", "--hidden", "--no-ignore", "-g", "!.git", "-g", "!node_modules", "-g", "!vendor", "-g", "!dist", "-g", "!build", ...globs.flatMap((glob) => ["-g", glob]), "--", root];
			const listed = await runTool("rg", args);
			if (listed.code >= 2 || listed.killed) return { engine: "ripgrep", results: [], error: engineError(listed.stderr, "file filter failed"), truncated: false, timedOut: listed.killed };
			if (listed.code === -1) return { engine: "", results: [], error: "ripgrep is required to combine changed-file scope with include filters", truncated: false, timedOut: false };
			const allowed = new Set(listed.stdout.split("\n").filter(Boolean));
			paths = paths.filter((path) => allowed.has(path));
		}
		const results = [];
		let engine = "";
		let timedOut = false;
		for (let start = 0; start < paths.length; start += 128) {
			const part = await textSearch(root, query, include, cap + 1 - results.length, { ...opts, paths: undefined, targets: paths.slice(start, start + 128) });
			if (part.error) return part;
			engine = part.engine || engine;
			timedOut ||= part.timedOut;
			results.push(...part.results);
			if (results.length > cap || part.truncated || timedOut) return { engine, results: results.slice(0, cap), truncated: true, timedOut };
		}
		return { engine, results, truncated: false, timedOut };
	}
	const targets = opts.targets ?? [opts.directory ?? root];
	// Prefer ripgrep when present: respects .gitignore, skips binaries, fast.
	// --null separates the path from the record, so a Windows drive letter (or a
	// directory containing a colon) cannot be mistaken for the line separator.
	const rgArgs = ["--with-filename", "--no-heading", "--null", "--color", "never", regex ? "-n" : "-Fn", "--max-count", "41", "-g", "!.git", "-g", "!node_modules", "-g", "!dist", "-g", "!build", "-g", "!vendor", ...caseFlag];
	if (words) rgArgs.push("-w");
	for (const tok of globs) rgArgs.push("-g", tok);
	rgArgs.push("--", query, ...targets);
	const rg = await runTool("rg", rgArgs);
	if (rg.code === 0 || rg.code === 1) {
		const all = rg.stdout.split("\n").filter(Boolean);
		return { engine: "ripgrep", ...collectHits(all, cap, root, rg.killed, "ripgrep") };
	}
	if (rg.code >= 2) {
		// rg ran but failed (usually an invalid pattern): surface it instead of
		// silently retrying with grep's different dialect.
		return { engine: "ripgrep", results: [], error: engineError(rg.stderr, `search failed (rg exit ${rg.code})`), truncated: false, timedOut: rg.killed };
	}
	if (rg.killed) {
		// Timed out (code -1 via SIGKILL): report partial results instead of
		// burning another 15s on grep — and never claim "grep could not run".
		const partial = rg.stdout.split("\n").filter(Boolean);
		return { engine: "ripgrep", ...collectHits(partial, cap, root, true, "ripgrep") };
	}
	const grepArgs = ["-rInH", regex ? "-E" : "-F", ...caseFlag, "--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=dist", "--exclude-dir=build", "--exclude-dir=vendor", "--exclude-dir=target", "-m", "40"];
	if (words) grepArgs.push("-w");
	for (const tok of globs) {
		if (tok.startsWith("!")) grepArgs.push("--exclude", tok.slice(1));
		else grepArgs.push("--include", tok);
	}
	grepArgs.push("--", query, ...targets);
	const grep = await runTool("grep", grepArgs);
	// A killed child also reports code -1: without this branch a slow grep was
	// announced as "neither ripgrep nor grep could run" and threw, instead of
	// returning the partial result the rg branch already does.
	if (grep.killed) {
		return { engine: "grep", ...collectHits(grep.stdout.split("\n").filter(Boolean), cap, root, true, "grep") };
	}
	if (grep.code === -1) {
		throw new Error("search failed: neither ripgrep nor grep could run");
	}
	if (grep.code !== 0 && grep.code !== 1) {
		return { engine: "grep", results: [], error: engineError(grep.stderr, `search failed (grep exit ${grep.code})`), truncated: false, timedOut: grep.killed };
	}
	const all = grep.stdout.split("\n").filter(Boolean);
	return { engine: "grep", ...collectHits(all, cap, root, grep.killed, "grep") };
}

export { searchCandidates, fuzzyScore, textSearch };
