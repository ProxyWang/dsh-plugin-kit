/**
 * Provisioning for the one external binary the Go language features need.
 *
 * Editors ship their own language server (Trae wires a pinned `trae-gopls`
 * through `go.alternateTools`); a plugin cannot rely on the user's PATH, and
 * Desktop hosts start with the short GUI environment. Installing `gopls` into
 * the plugin's own cache from the user's Go toolchain is the no-download,
 * license-clean equivalent: one command installs the plugin, and the first Go
 * file opened builds the server once (~30–60 s) into
 * `$DSH_HOME/cache/dsh-plugin-kit/gopls/<version>/`.
 *
 * The state machine is deliberately observable: `lsp.warmup` returns
 * `provisioning`, the status bar explains what is happening, and a failed
 * install records the last Git/Go output instead of silently dropping Go
 * support.
 */

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { findBinary } from "./binpath.js";

/** gopls release this plugin provisions; bump together with the plugin. */
export const GOPLS_VERSION = "v0.22.0";

const state = { state: "idle", message: "", error: "", version: GOPLS_VERSION, startedAt: 0, finishedAt: 0 };
let running = null;
let auto = true;

/**
 * Apply provisioning settings from the Host plugin's config.
 * @param next - `{auto}`; false disables the automatic install.
 */
export function setProvisionOptions(next = {}) {
	if (typeof next.auto === "boolean") auto = next.auto;
}

/** DSH home (`$DSH_HOME`, else `~/.dsh`). */
function dshHome() {
	const configured = process.env.DSH_HOME;
	return typeof configured === "string" && configured !== "" ? configured : join(homedir(), ".dsh");
}

/** Directory the provisioned gopls lives in. */
export function goplsCacheDir() {
	return join(dshHome(), "cache", "dsh-plugin-kit", "gopls", GOPLS_VERSION);
}

/** Absolute path of a provisioned gopls, or "" when it is not installed yet. */
export function provisionedGopls() {
	const file = join(goplsCacheDir(), process.platform === "win32" ? "gopls.exe" : "gopls");
	try {
		accessSync(file, constants.X_OK);
		return file;
	} catch {
		return process.platform === "win32" && existsSync(file) ? file : "";
	}
}

/** Current provisioning state (for `lsp.stats` and the status surface). */
export function goplsProvisionState() {
	// A ready binary on disk is the truth, even if this process never installed
	// it (a previous session, or the user dropped it into the cache).
	if (state.state !== "ready" && provisionedGopls() !== "") {
		state.state = "ready";
		state.message = provisionedGopls();
	}
	return { ...state, auto };
}

/**
 * Ensure gopls is installed in the plugin cache. Idempotent and single-flight:
 * concurrent callers share one `go install`. Returns immediately with the
 * current state; completion is observed through {@link goplsProvisionState}.
 */
export function provisionGopls() {
	if (!auto) {
		state.state = "disabled";
		state.message = "automatic gopls install is disabled (config: provisionLanguageServers)";
		return goplsProvisionState();
	}
	if (provisionedGopls() !== "") {
		if (state.state !== "ready") {
			state.state = "ready";
			state.message = provisionedGopls();
		}
		return goplsProvisionState();
	}
	if (running !== null) return goplsProvisionState();
	const go = findBinary("go", {});
	if (go === null) {
		state.state = "failed";
		state.error = "Go toolchain not found on PATH; install Go, restart Desktop, and Go language features will install gopls themselves";
		state.message = state.error;
		return goplsProvisionState();
	}
	state.state = "installing";
	state.message = `installing gopls ${GOPLS_VERSION} (one-time, 30–60 s)…`;
	state.startedAt = Date.now();
	state.finishedAt = 0;
	state.error = "";
	const cacheDir = goplsCacheDir();
	running = new Promise((resolve) => {
		try {
			mkdirSync(cacheDir, { recursive: true });
		} catch { /* the install reports the real failure */ }
		execFile(go, ["install", `golang.org/x/tools/gopls@${GOPLS_VERSION}`], {
			env: { ...process.env, GOBIN: cacheDir },
			timeout: 300_000,
			maxBuffer: 8 * 1024 * 1024,
		}, (error, stdout, stderr) => {
			running = null;
			state.finishedAt = Date.now();
			const installed = provisionedGopls();
			if (error !== null || installed === "") {
				const raw = String(stderr || stdout || error?.message || "").trim();
				// gopls releases pin a minimum Go version (v0.22 needs Go 1.26);
				// say so instead of surfacing a raw toolchain complaint.
				const needs = /requires go[^\n]*?(\d+\.\d+)/i.exec(raw);
				state.state = "failed";
				state.error = needs !== null
					? `gopls ${GOPLS_VERSION} needs Go >= ${needs[1]} (this machine has an older toolchain); upgrade Go, or point goplsCommand at an existing gopls`
					: raw.split("\n").slice(-3).join(" ");
				state.message = state.error === "" ? "gopls install failed" : state.error;
			} else {
				state.state = "ready";
				state.message = installed;
			}
			resolve(goplsProvisionState());
		});
	});
	return goplsProvisionState();
}

/* ------------------------------------------------------------------ Rust ---
 *
 * rust-analyzer is NOT provisioned the way gopls is. gopls can be built from
 * the user's existing Go toolchain (`go install`), which is why the plugin can
 * self-heal Go. A Rust server is the opposite case: the binary is a prebuilt
 * download, and even a perfect binary is useless without `cargo` (RA runs
 * `cargo metadata` for the project model and `cargo check`/clippy for
 * diagnostics) plus the `rust-src` component for standard-library sources.
 *
 * So this half is detection and guidance only: find what is already installed,
 * and when Rust support cannot work, name the command that fixes it. Nothing
 * here downloads or installs (docs/ide-design.md §G3).
 */

/** `RUSTUP_HOME`, else `~/.rustup`. */
function rustupHome(env, home) {
	return typeof env.RUSTUP_HOME === "string" && env.RUSTUP_HOME !== "" ? env.RUSTUP_HOME : join(home, ".rustup");
}

/** `CARGO_HOME`, else `~/.cargo`. */
function cargoHome(env, home) {
	return typeof env.CARGO_HOME === "string" && env.CARGO_HOME !== "" ? env.CARGO_HOME : join(home, ".cargo");
}

/** Whether a path is a readable regular file (never throws). */
function isFileHere(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Where a plugin-provided rust-analyzer would live, should one ever ship. */
export function rustAnalyzerCacheDir() {
	return join(dshHome(), "cache", "dsh-plugin-kit", "rust-analyzer");
}

/**
 * The default toolchain name from `<rustup>/settings.toml` (`default =
 * "stable-aarch64-apple-darwin"`), or "" when rustup is absent or unreadable.
 * Read instead of shelling out to `rustup show`: a GUI Host may not have
 * rustup on PATH, and this runs on status polls, so it must stay cheap.
 */
export function rustDefaultToolchain(env = process.env, home = homedir()) {
	let raw;
	try {
		raw = readFileSync(join(rustupHome(env, home), "settings.toml"), "utf8");
	} catch {
		return "";
	}
	const line = /^\s*default\s*=\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(raw);
	return line === null ? "" : line[1].trim();
}

/**
 * Installed toolchain directories: the default first, then the rest
 * newest-mtime first, so a fresh `rustup update` copy wins over a stale one.
 */
export function rustToolchainDirs(env = process.env, home = homedir()) {
	const base = join(rustupHome(env, home), "toolchains");
	let entries;
	try {
		entries = readdirSync(base);
	} catch {
		return [];
	}
	const mtime = (name) => {
		try {
			return statSync(join(base, name)).mtimeMs;
		} catch {
			return 0;
		}
	};
	const sorted = [...entries].sort((a, b) => mtime(b) - mtime(a));
	const preferred = rustDefaultToolchain(env, home);
	const order = preferred !== "" && sorted.includes(preferred)
		? [preferred, ...sorted.filter((name) => name !== preferred)]
		: sorted;
	return order.map((name) => join(base, name));
}

/**
 * Every place a `rust-analyzer` binary may already be, in launcher order.
 * Absolute paths only — PATH scanning and the generic per-user directories are
 * `binpath.js`'s job; this covers the installs a GUI Host cannot see in PATH.
 */
export function rustAnalyzerPaths(env = process.env, home = homedir()) {
	const name = process.platform === "win32" ? "rust-analyzer.exe" : "rust-analyzer";
	const out = [join(rustAnalyzerCacheDir(), name), join(cargoHome(env, home), "bin", name)];
	for (const dir of rustToolchainDirs(env, home)) out.push(join(dir, "bin", name));
	return out;
}

/**
 * The Rust development environment, as the panel has to talk about it.
 *
 * `server` is a usable rust-analyzer; `cargo` is what makes a project model
 * exist at all. The two failures are kept apart because the fixes differ: a
 * missing server is one `rustup component add`, a missing cargo means there is
 * no Rust toolchain here to develop with.
 *
 * @param env - environment to honour (`RUSTUP_HOME`, `CARGO_HOME`, `PATH`).
 * @param home - home directory.
 * @returns `{server, cargo, rustc, toolchain, rustup, install}`; `install` is
 *   the ordered list of commands that would make Rust support work.
 */
export function rustToolchain(env = process.env, home = homedir()) {
	const server = rustAnalyzerPaths(env, home).find(isFileHere) ?? "";
	const cargoShim = join(cargoHome(env, home), "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
	const cargo = isFileHere(cargoShim) ? cargoShim : (findBinary("cargo", { env, home }) ?? "");
	const rustc = findBinary("rustc", { env, home }) ?? "";
	const rustup = isFileHere(join(rustupHome(env, home), "bin", "rustup")) || findBinary("rustup", { env, home }) !== null;
	const install = [];
	if (cargo === "" && rustc === "") {
		// No toolchain at all: rust-analyzer alone would buy nothing.
		install.push(rustup
			? "rustup toolchain install stable"
			: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y");
	}
	if (server === "") install.push("rustup component add rust-analyzer");
	if (server !== "" && cargo === "") install.push("rustup toolchain install stable");
	if (server !== "" && cargo !== "" && rustc === "") install.push("rustup component add rust-src rustfmt");
	return { server, cargo, rustc, toolchain: rustDefaultToolchain(env, home), rustup, install };
}
