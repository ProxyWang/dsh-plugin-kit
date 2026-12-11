/**
 * Data space: document artifacts kept OUT of the repository.
 *
 * An agent's documents (reports, decks, sheets, PDFs) are deliverables, not source.
 * Written into the session workspace they pollute the tree, show up in `git status`
 * and get committed by accident. The data space is a per-workspace directory under
 * `$DSH_HOME/data-space/<slug>/` that holds them instead, so the repository only
 * ever contains code.
 *
 * Three rules keep this safe, because moving files out of a workspace is destructive:
 *
 *  1. **A git-tracked file is never moved.** Moving one would show up as a deletion
 *     and break the repository; it is reported instead, for the user to `git rm`.
 *  2. **Nothing is overwritten.** A name that already exists in the space gets a
 *     counter suffix, so collecting twice never loses the earlier artifact.
 *  3. **The space has its own fence.** A path is resolved and re-checked against the
 *     space root, symlinks are refused, and nothing escapes through `..`.
 *
 * The plugin cannot intercept where an agent writes, so this module is what the
 * agent is pointed at (`doc_save` tool) and what cleans up after it (`collect`).
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, lstat, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ApiError } from "./errors.js";
import { insideFence } from "./fence.js";
import { WALK_SKIP } from "./constants.js";
import { runGit } from "./git.js";

/**
 * What counts as a document artifact: office formats, PDF, and the plain-text
 * deliverables an agent writes alongside them (a report as Markdown, an export as
 * CSV, notes as TXT).
 *
 * Text formats are riskier than office ones — a README or a fixture is repository
 * content. What keeps that safe is the tracked-file rule in `collectArtifacts`:
 * anything git already tracks is never moved, so the repository's own README, docs
 * and fixtures stay exactly where they are. Only UNTRACKED text files are
 * collected, which is the scratch output this space exists for.
 *
 * Still out: source and config (`.go`, `.js`, `.json`, `.yaml`, …). Moving those
 * would break the workspace, and no agent writes a deliverable as source.
 */
export const ARTIFACT_EXT = new Set([
	".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt",
	".odt", ".ods", ".odp", ".pdf",
	".md", ".txt", ".csv",
]);

/** Most files one collect pass may move, and the per-file size ceiling. */
const COLLECT_CAP = 500;
const FILE_CAP = 200 * 1024 * 1024;
/** How deep a collect walks; artifacts live near the root, not in deep trees. */
const WALK_DEPTH = 4;
/** Entries one listing returns. */
const LIST_CAP = 2000;

/** DSH home (`$DSH_HOME`, else `~/.dsh`) — same rule as provision.js. */
function dshHome() {
	const configured = process.env.DSH_HOME;
	return typeof configured === "string" && configured !== "" ? configured : join(homedir(), ".dsh");
}

/**
 * The data space directory for one workspace.
 *
 * The slug carries a hash of the real path: two workspaces called `app` in
 * different trees must not share a space, and a renamed folder must not silently
 * inherit the old one's documents.
 *
 * @param cwd - the session workspace
 * @returns the absolute space root (not created yet)
 */
export async function spaceRoot(cwd) {
	if (typeof cwd !== "string" || cwd === "") throw new ApiError("bad-request", "cwd is required");
	const real = await realpath(cwd);
	const hash = createHash("sha256").update(real).digest("hex").slice(0, 8);
	const name = basename(real).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "workspace";
	return join(dshHome(), "data-space", `${name}-${hash}`);
}

/**
 * Resolve a space-relative path, refusing anything that leaves the space.
 *
 * @param root - the space root
 * @param rel - a path relative to the space root
 * @returns the absolute path inside the space
 */
function resolveInSpace(root, rel) {
	if (typeof rel !== "string" || rel === "") throw new ApiError("bad-request", "path is required");
	if (isAbsolute(rel)) throw new ApiError("forbidden", "path must be relative to the data space");
	const target = resolve(root, rel);
	if (!insideFence(root, target) || target === root) throw new ApiError("forbidden", "path is outside the data space");
	return target;
}

/** A name that does not exist yet under `dir`, suffixing a counter when needed. */
async function freeName(dir, name) {
	let candidate = name;
	for (let n = 2; n <= 500; n++) {
		const exists = await lstat(join(dir, candidate)).then(() => true, () => false);
		if (!exists) return candidate;
		const dot = name.lastIndexOf(".");
		candidate = dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
	}
	throw new ApiError("conflict", `too many files named ${name} in the data space`);
}

/** Relative paths git tracks, or null when the workspace is not a repository. */
async function trackedPaths(cwd) {
	const root = await runGit(cwd, ["rev-parse", "--show-toplevel"]).then((r) => (r.ok ? r.stdout.trim() : ""), () => "");
	if (root === "") return null;
	// -z: a non-ASCII path is octal-quoted otherwise and would not match.
	const res = await runGit(root, ["ls-files", "-z"]);
	if (!res.ok) return null;
	return new Set(res.stdout.split("\0").filter(Boolean));
}

/**
 * Every artifact under a workspace, with its path relative to the workspace.
 *
 * @param cwd - the session workspace
 * @returns `{files, truncated}`; `files` are `{rel, size}`
 */
async function findArtifacts(cwd) {
	const root = await realpath(cwd);
	const files = [];
	let truncated = false;
	const walk = async (dir, depth) => {
		if (truncated) return;
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return; // unreadable directory: skip it rather than fail the pass
		}
		for (const entry of entries) {
			if (files.length >= COLLECT_CAP) {
				truncated = true;
				return;
			}
			if (entry.name.startsWith(".") || WALK_SKIP.has(entry.name)) continue;
			const full = join(dir, entry.name);
			// lstat, never stat: a symlink must not be followed out of the workspace.
			let st;
			try {
				st = await lstat(full);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				if (depth > 0) await walk(full, depth - 1);
				continue;
			}
			if (!st.isFile() || !ARTIFACT_EXT.has(extname(entry.name).toLowerCase())) continue;
			files.push({ rel: relative(root, full).split(sep).join("/"), size: st.size });
		}
	};
	await walk(root, WALK_DEPTH);
	return { files, truncated };
}

/**
 * Move the workspace's document artifacts into its data space.
 *
 * @param cwd - the session workspace
 * @param options - `{dryRun}`; a dry run reports what would move and touches nothing
 * @returns `{root, moved, skippedTracked, skippedLarge, failed, truncated, dryRun}`
 */
export async function collectArtifacts(cwd, options = {}) {
	const dryRun = options.dryRun === true;
	const root = await spaceRoot(cwd);
	const { files, truncated } = await findArtifacts(cwd);
	const tracked = await trackedPaths(cwd);
	const moved = [];
	const skippedTracked = [];
	const skippedLarge = [];
	const failed = [];
	for (const file of files) {
		// A tracked file is repository content: moving it would read as a deletion.
		if (tracked?.has(file.rel)) {
			skippedTracked.push(file.rel);
			continue;
		}
		if (file.size > FILE_CAP) {
			skippedLarge.push(file.rel);
			continue;
		}
		if (dryRun) {
			moved.push({ from: file.rel, to: file.rel, size: file.size });
			continue;
		}
		try {
			// The space mirrors the workspace's relative path, so two `report.docx`
			// files in different folders stay distinct.
			const dir = join(root, dirname(file.rel));
			await mkdir(dir, { recursive: true });
			const name = await freeName(dir, basename(file.rel));
			const to = relative(root, join(dir, name)).split(sep).join("/");
			await rename(join(await realpath(cwd), file.rel), join(dir, name));
			moved.push({ from: file.rel, to, size: file.size });
		} catch (error) {
			failed.push({ path: file.rel, error: String(error?.message ?? error) });
		}
	}
	return { root, moved, skippedTracked, skippedLarge, failed, truncated, dryRun };
}

/**
 * Move one workspace file into the data space (the `doc_save` tool's effect).
 *
 * @param cwd - the session workspace
 * @param path - the file to move, relative to the workspace
 * @returns `{from, to, size}` where `to` is relative to the space root
 */
export async function saveArtifact(cwd, path) {
	if (typeof path !== "string" || path === "") throw new ApiError("bad-request", "path is required");
	const wsRoot = await realpath(cwd);
	const source = resolve(wsRoot, path);
	if (!insideFence(wsRoot, source)) throw new ApiError("forbidden", "path is outside the session workspace");
	const st = await lstat(source).catch(() => null);
	if (st === null) throw new ApiError("not-found", `no such file: ${path}`);
	if (st.isSymbolicLink()) throw new ApiError("forbidden", "symbolic links are not moved");
	if (!st.isFile()) throw new ApiError("bad-request", "path is not a regular file");
	const ext = extname(source).toLowerCase();
	if (!ARTIFACT_EXT.has(ext)) {
		throw new ApiError("bad-request", `not a document artifact (${ext || "no extension"}); the data space holds ${[...ARTIFACT_EXT].join(", ")}`);
	}
	if (st.size > FILE_CAP) throw new ApiError("too-large", `file is larger than ${FILE_CAP} bytes`);
	const root = await spaceRoot(cwd);
	const rel = relative(wsRoot, source).split(sep).join("/");
	const dir = join(root, dirname(rel));
	await mkdir(dir, { recursive: true });
	const name = await freeName(dir, basename(rel));
	const to = relative(root, join(dir, name)).split(sep).join("/");
	await rename(source, join(dir, name));
	return { from: rel, to, size: st.size };
}

/**
 * List the data space's contents, newest first.
 *
 * @param cwd - the session workspace
 * @returns `{root, entries, total, truncated}`; entries are `{path, name, size, mtimeMs}`
 */
export async function listSpace(cwd) {
	const root = await spaceRoot(cwd);
	const entries = [];
	let total = 0;
	let truncated = false;
	const walk = async (dir) => {
		let names;
		try {
			names = await readdir(dir, { withFileTypes: true });
		} catch {
			return; // the space does not exist yet
		}
		for (const entry of names) {
			if (entries.length >= LIST_CAP) {
				truncated = true;
				return;
			}
			const full = join(dir, entry.name);
			let st;
			try {
				st = await lstat(full);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				await walk(full);
				continue;
			}
			if (!st.isFile()) continue;
			total += 1;
			entries.push({ path: relative(root, full).split(sep).join("/"), name: entry.name, size: st.size, mtimeMs: st.mtimeMs });
		}
	};
	await walk(root);
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { root, entries, total, truncated };
}

/**
 * Delete one file from the data space.
 *
 * @param cwd - the session workspace
 * @param path - a path relative to the space root
 * @returns `{path, deleted}`
 */
export async function deleteEntry(cwd, path) {
	const root = await spaceRoot(cwd);
	const target = resolveInSpace(root, path);
	const st = await lstat(target).catch(() => null);
	if (st === null) throw new ApiError("not-found", `no such file in the data space: ${path}`);
	if (st.isSymbolicLink()) throw new ApiError("forbidden", "symbolic links are not deleted");
	if (!st.isFile()) throw new ApiError("bad-request", "path is not a regular file");
	await unlink(target);
	return { path, deleted: true };
}
