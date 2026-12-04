/** Language-server manager: a descriptor table (Go/Rust/TS-JS/Python), one lazily-spawned server per project root per language, JSON-RPC framing over stdio, document sync, diagnostics/progress tracking, and symbol requests. */

import { spawn } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DRAFT_CAP, LSP_FIRST_TIMEOUT_MS, LSP_IDLE_MS, LSP_TIMEOUT_MS } from "./constants.js";
import { binaryCandidates, findBinary } from "./binpath.js";
import { delimiter } from "node:path";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { insideFence, readFencedText, resolveReadTarget } from "./fence.js";
import { goplsProvisionState, provisionGopls, provisionedGopls, rustAnalyzerPaths, rustToolchain } from "./provision.js";
import { decodeTokens, semanticLegend } from "./semtok.js";
import {
	codeActionList,
	completionItems,
	inlayHintList,
	rangeFrom,
	rangeParam,
	signatureList,
	workspaceEditToFiles,
} from "./lspedit.js";

/** Interactive requests (completion, hints, actions): long enough to be useful, short enough to feel instant. */
const LSP_INTERACTIVE_TIMEOUT_MS = 6000;
/** Documents whose semantic tokens are held at once; the oldest entry is evicted. */
const SEMTOK_DOC_LIMIT = 24;

/** Panel position (1-based, UTF-16) → the protocol's 0-based pair. */
function characterPosition(line, col) {
	return { line: Math.max(0, (Number(line) || 1) - 1), character: Math.max(0, (Number(col) || 1) - 1) };
}

/** Request-result cache: identical symbol queries inside this window reuse one answer. */
const SYMBOL_CACHE_TTL_MS = 30_000;
/** Bounded result cache per server (LRU-ish insertion order eviction). */
const SYMBOL_CACHE_LIMIT = 64;
/** How many roots a language keeps resident before the least recently used is stopped. */
const DEFAULT_MAX_SERVERS = 4;

/**
 * Process-wide language-server settings, filled from the Host plugin's config.
 * `goplsCommand` pins (or replaces) the Go server the way editors wire
 * `go.alternateTools.gopls`: a user-installed newer gopls, a vendored build, or
 * a fork. Empty means "whatever is on PATH".
 */
const options = { goplsCommand: "", idleMs: 0, maxServers: DEFAULT_MAX_SERVERS };

/**
 * Apply settings from the Host plugin's config (called once at apply time).
 * @param next - `{goplsCommand, idleMs, maxServers}`; omitted fields keep their value.
 */
export function setLspOptions(next = {}) {
	if (typeof next.goplsCommand === "string") options.goplsCommand = next.goplsCommand.trim();
	if (Number.isFinite(next.idleMs) && next.idleMs > 0) options.idleMs = next.idleMs;
	if (Number.isFinite(next.maxServers) && next.maxServers > 0) options.maxServers = Math.trunc(next.maxServers);
}

/** The idle timeout actually in force (config, else the module default). */
function idleMs() {
	return options.idleMs > 0 ? options.idleMs : LSP_IDLE_MS;
}

/** The `node` the interpreter itself runs on, resolved once. */
let nodeBinary;
function nodeExecutable() {
	if (nodeBinary !== undefined) return nodeBinary;
	nodeBinary = findBinary("node");
	return nodeBinary;
}

/** Whether a file starts with a `#!…node` shebang. */
function nodeShebang(file) {
	try {
		const fd = openSync(file, "r");
		const head = Buffer.alloc(96);
		const read = readSync(fd, head, 0, head.length, 0);
		closeSync(fd);
		const first = head.subarray(0, read).toString("utf8").split("\n")[0];
		return first.startsWith("#!") && /\bnode\b/.test(first);
	} catch {
		return false;
	}
}

/**
 * Turn a launcher into the argv actually spawned.
 *
 * An npm-installed language server is a `.mjs` shebang script. Running it
 * directly needs `env node` on the PATH, which a Desktop Host started from
 * Finder does not have — the spawn then fails with ENOENT on a file that
 * plainly exists. When the target is such a script, it is started with the
 * Node we resolved instead, so the interpreter is a concrete path.
 *
 * @param launcher - `{command, args}`
 * @returns `{command, args}` to hand to `spawn`
 */
function interpretLauncher(launcher) {
	const args = launcher.args ?? [];
	if (!nodeShebang(launcher.command)) return { command: launcher.command, args };
	const node = nodeExecutable();
	if (node === null) return { command: launcher.command, args };
	return { command: node, args: [launcher.command, ...args] };
}

/**
 * The environment a language server is spawned with.
 *
 * Two things matter here. The descriptor may add variables (`GOFLAGS`), and —
 * more subtly — an npm-installed server is a shebang script whose interpreter
 * is `#!/usr/bin/env node`. A Desktop Host started from Finder has a short
 * PATH without node, so the spawn fails with ENOENT even though the file is
 * right there. Putting the running runtime's own directory first makes
 * `env node` resolve to the Node the Host itself runs on.
 */
function spawnEnv(extra = {}) {
	const nodeDir = dirname(process.execPath);
	const path = `${nodeDir}${delimiter}${process.env.PATH ?? ""}`;
	return { ...process.env, PATH: path, ...extra };
}

/** Plugin package root (`lib/host/` → the package). */
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Binaries installed as this plugin's own dependencies (`node_modules/.bin`) or
 * shipped with it. Language servers land here so the plugin is self-contained
 * after one install, without touching the user's global PATH.
 * @param name - executable name.
 * @returns candidate paths for the plugin-local copy.
 */
function pluginBinCandidates(name) {
	const bin = join(PLUGIN_ROOT, "node_modules", ".bin", name);
	const candidates = process.platform === "win32" ? [`${bin}.cmd`, `${bin}.exe`, bin] : [bin];
	// pnpm puts a package's own bins inside its virtual-store directory and the
	// package path is a symlink. A pnpm bin shim resolves its target relative to
	// its own directory, so running it through the symlink path breaks; run the
	// realstore copy instead.
	return candidates.map((candidate) => {
		try {
			return realpathSync(candidate);
		} catch {
			return candidate;
		}
	});
}

/**
 * This package's version, reported to language servers as the client version.
 * Servers log it and use it for compatibility behaviour, so a stale literal
 * here ("1.0.0") is a real debugging hazard, not cosmetics. Read once.
 */
let pluginVersion;
function clientVersion() {
	if (pluginVersion !== undefined) return pluginVersion;
	try {
		pluginVersion = String(JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8")).version ?? "0.0.0");
	} catch {
		pluginVersion = "0.0.0";
	}
	return pluginVersion;
}

/** Go's own install locations, ahead of the generic lookup. */
function goplsExtras() {
	const home = homedir();
	const list = [];
	// The plugin-provisioned server wins: it is the pinned version whose file
	// cache and warm-up behaviour the rest of this module assumes.
	const provisioned = provisionedGopls();
	if (provisioned !== "") list.push(provisioned);
	for (const candidate of pluginBinCandidates("gopls")) list.push(candidate);
	if (process.env.GOBIN) list.push(join(process.env.GOBIN, "gopls"));
	if (process.env.GOPATH) {
		for (const part of String(process.env.GOPATH).split(":")) {
			if (part !== "") list.push(join(part, "bin", "gopls"));
		}
	}
	list.push(join(home, "gopath", "bin", "gopls"));
	list.push(join(home, "go", "bin", "gopls"));
	return list;
}

/**
 * Rust's install locations ahead of the generic lookup: the plugin cache, the
 * rustup shim under `CARGO_HOME/bin`, then each toolchain's own copy. See
 * {@link rustAnalyzerPaths} for the ordering rules and why the plugin never
 * installs one itself.
 */

function rustAnalyzerExtras() {
	return rustAnalyzerPaths();
}

/**
 * Language server table. Launchers are tried in order; the first that spawns
 * and completes `initialize` wins. rootMarkers drive per-project rooting (a
 * server is shared by every file under one project root). exts gate which
 * file paths route to the server. Missing binaries degrade gracefully: the
 * server ends in state "error" and routes surface a note instead of hanging.
 */
/**
 * gopls inlay hints, all off by default. The provider is advertised regardless,
 * so leaving them unset made the panel's ℹ toggle answer an empty list forever.
 */
const GO_HINTS = {
	assignVariableTypes: true,
	compositeLiteralFields: true,
	compositeLiteralTypes: true,
	constantValues: true,
	functionTypeParameters: true,
	parameterNames: true,
	rangeVariableTypes: true,
};

const LANGUAGE_SERVERS = [
	{
		id: "go",
		label: "gopls",
		exts: new Set([".go"]),
		launchers: (root) => options.goplsCommand !== ""
			? [{ command: options.goplsCommand, args: ["serve"] }]
			: binaryCandidates("gopls", { root, extras: goplsExtras() }).map((command) => ({ command, args: ["serve"] })),
		env: () => ({ GOFLAGS: process.env.GOFLAGS ?? "" }),
		// Measured on gopls v0.22: without this it advertises no semanticTokensProvider
		// at all and answers an empty stream, so the panel would silently keep its
		// regex colouring. The doubled key covers the pre/post `ui.`-prefix rename.
		// Every inlay hint is OFF by default too — the provider is advertised, so the
		// panel's ℹ toggle looked supported while every request came back empty.
		initializationOptions: {
			semanticTokens: true,
			hints: GO_HINTS,
			ui: { semanticTokens: true, hints: GO_HINTS },
		},
		rootMarkers: ["go.mod", "go.work"],
		install: "go install golang.org/x/tools/gopls@latest",
	},
	{
		id: "ts",
		label: "typescript-language-server",
		exts: new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]),
		// A project-pinned server wins; the plugin's own dependency is the fallback
		// that makes the "one command install" self-contained.
		launchers: (root) => [
			...binaryCandidates("typescript-language-server", { root }).map((command) => ({ command, args: ["--stdio"] })),
			...pluginBinCandidates("typescript-language-server").map((command) => ({ command, args: ["--stdio"] })),
		],
		env: () => ({}),
		rootMarkers: ["package.json", "tsconfig.json", "jsconfig.json"],
		install: "npm i -g typescript-language-server typescript  (or add it to the project: npx --yes typescript-language-server --stdio)",
	},
	{
		id: "py",
		label: "pyright",
		exts: new Set([".py", ".pyi"]),
		launchers: (root) => [
			...binaryCandidates("pyright-langserver", { root }).map((command) => ({ command, args: ["--stdio"] })),
			...pluginBinCandidates("pyright-langserver").map((command) => ({ command, args: ["--stdio"] })),
			...binaryCandidates("pylsp", { root }).map((command) => ({ command, args: [] })),
			...pluginBinCandidates("pylsp").map((command) => ({ command, args: [] })),
		],
		env: () => ({}),
		rootMarkers: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile"],
		install: "pip install pyright  (or: npm i -g pyright)",
	},
	{
		id: "rust",
		label: "rust-analyzer",
		exts: new Set([".rs"]),
		launchers: (root) => binaryCandidates("rust-analyzer", { root, extras: rustAnalyzerExtras() }).map((command) => ({ command, args: [] })),
		// Nothing to add: `spawnEnv` inherits the process environment, which is how
		// a user's `RUSTUP_TOOLCHAIN` pin reaches rust-analyzer.
		env: () => ({}),
		rootMarkers: ["Cargo.toml", "Cargo.lock"],
		install: "rustup component add rust-analyzer  (rust-analyzer needs a Cargo project: https://rustup.rs)",
		// Keys served back through `workspace/configuration`, under the namespace
		// the server itself asks for. Empty by design at first: rust-analyzer's
		// own defaults are the sane ones, and this is the seam where user-tuned
		// settings land (docs/ide-design.md §G3).
		settings: { "rust-analyzer": {} },
		initializationOptions: {},
	},
];

/** Descriptor for a file path's extension, or null when no server covers it. */
function descriptorForPath(path) {
	const dot = String(path).lastIndexOf(".");
	if (dot < 0) return null;
	const ext = String(path).slice(dot).toLowerCase();
	for (const descriptor of LANGUAGE_SERVERS) {
		if (descriptor.exts.has(ext)) return descriptor;
	}
	return null;
}

/**
 * The client capabilities this panel genuinely honours, so a server offers them
 * — and nothing it would then have to ignore. Two decisions are load-bearing:
 *
 *  - `workspace/applyEdit` is deliberately **not** declared. Without it a server
 *    returns the WorkspaceEdit from its own commands instead of pushing a write
 *    through the back door, which is what keeps "the language server never
 *    edits the disk" true (docs/ide-design.md §G2).
 *  - `configuration: true` is declared because `workspace/configuration` is now
 *    answered from the descriptor's settings rather than stubbed away.
 */
const CLIENT_CAPABILITIES = {
	textDocument: {
		definition: { linkSupport: false },
		typeDefinition: { linkSupport: false },
		implementation: { linkSupport: false },
		references: {},
		formatting: {},
		rangeFormatting: {},
		documentSymbol: { hierarchicalDocumentSymbolSupport: true },
		hover: { contentFormat: ["markdown", "plaintext"] },
		publishDiagnostics: { relatedInformation: true, versionSupport: false },
		synchronization: { dynamicRegistration: false },
		completion: {
			triggerKind: { valueSet: [1, 2] },
			completionItemKind: { valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25] },
			completionItem: {
				snippetSupport: true,
				tagSupport: { valueSet: [1, 2] },
				documentationFormat: ["markdown", "plaintext"],
				resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
			},
		},
		signatureHelp: {
			transactional: false,
			signatureInformation: { documentationFormat: ["markdown", "plaintext"], parameterInformation: { labelSupport: true } },
		},
		rename: { prepareSupport: true },
		codeAction: {
			codeActionLiteralSupport: {
				codeActionKind: { valueSet: ["quickfix", "refactor", "refactor.extract", "refactor.inline", "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"] },
			},
			isPreferredSupport: true,
			disabledSupport: true,
			dataSupport: true,
			resolveSupport: { properties: ["edit", "command"] },
		},
		inlayHint: { dynamicRegistration: false, resolveSupport: { properties: ["textEdits", "tooltip", "label.location"] } },
		// Declared so the server sends the standard legend. The panel maps the names it
		// knows and ignores the rest, rather than trusting a numeric index.
		semanticTokens: {
			// gopls advertises nothing statically and answers an empty stream: it
			// registers this feature dynamically, so the client must say it accepts
			// registration and must read the legend from the registration itself.
			dynamicRegistration: true,
			requests: { range: false, full: true },
			tokenTypes: ["namespace", "type", "class", "enum", "interface", "struct", "typeParameter", "parameter", "variable", "property", "enumMember", "event", "function", "method", "macro", "keyword", "comment", "string", "number", "regexp", "operator", "decorator"],
			tokenModifiers: ["documentation", "declaration", "definition", "static", "deprecated", "abstract", "async", "modification", "readonly"],
			formats: ["relative"],
			overlappingTokenSupport: false,
			multilineTokenSupport: false,
		},
		foldingRange: {},
		codeLens: { dynamicRegistration: false },
	},
	window: { workDoneProgress: true, showMessage: {}, showMessageRequest: {} },
	workspace: {
		didChangeWatchedFiles: { dynamicRegistration: false },
		didChangeConfiguration: { dynamicRegistration: false },
		configuration: true,
		symbol: {
			dynamicRegistration: false,
			symbolKind: { valueSet: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26] },
			resolveSupport: { properties: ["location.range"] },
		},
		executeCommand: {},
	},
};

/**
 * Cheap identity for an unsaved buffer: length plus an FNV-1a hash over the
 * UTF-16 units. `didChange` needs to know whether the server already holds THIS
 * text, and comparing multi-megabyte strings on every hover costs more than the
 * request it guards. Length is folded in so a hash collision cannot also be a
 * same-size document.
 */
function fingerprint(text) {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return `${text.length.toString(36)}-${h.toString(36)}`;
}

class LspServer {
	constructor(descriptor, root) {
		this.descriptor = descriptor;
		this.label = descriptor.label;
		this.root = root;
		this.rootUri = pathToFileURL(root).href;
		this.child = null;
		this.state = "off"; // off | starting | ready | error
		this.message = "";
		this.seq = 0;
		this.pending = new Map();
		/** method+document → in-flight request id, for `$/cancelRequest` superseding. */
		this.groups = new Map();
		this.buffer = Buffer.alloc(0);
		this.docs = new Map(); // uri → {version, mtimeMs, path, draftFp}
		this.diagnostics = new Map(); // uri → items[]
		this.semtok = new Map(); // uri → {version, result}, bounded by SEMTOK_DOC_LIMIT
		this.progress = new Map(); // token → {title, message, percentage}
		/** What the server said it can do (`initialize` result). */
		this.serverCapabilities = null;
		/** Capabilities the server registered on US (`client/registerCapability`). */
		this.registrations = new Map(); // method → registration id
		/** Server→client calls we answered, counted: the way to notice what a new server wants. */
		this.clientCalls = new Map(); // method → count
		this.idleTimer = null;
		this.candidates = descriptor.launchers(root);
		this.candidateIndex = 0;
		this.generation = 0;
		this.command = "";
		this.createdAt = Date.now();
		this.lastUsed = Date.now();
		this.requests = 0;
		this.errors = 0;
		this.cacheHits = 0;
		this.cacheMisses = 0;
		this.cache = new Map(); // query key → {at, value}
		this.inflight = new Map(); // query key → promise
	}

	touchIdle() {
		this.lastUsed = Date.now();
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => this.stop("idle"), idleMs());
		this.idleTimer.unref?.();
	}

	async ensureStarted() {
		if (this.state === "ready") return;
		if (this.state === "starting") {
			await this.startPromise;
			return;
		}
		this.state = "starting";
		const generation = this.generation;
		this.startPromise = this.start();
		try {
			await this.startPromise;
			// Stopped while starting: `stop()` already killed this attempt and wiped
			// the maps, so claiming "ready" here would resurrect an evicted server.
			if (generation !== this.generation) {
				this.stop("superseded");
				throw new Error(`${this.label} was stopped while starting`);
			}
			this.state = "ready";
			this.message = "";
		} catch (error) {
			this.state = "error";
			this.message = String(error?.message ?? error);
			this.startPromise = null;
			throw error;
		}
	}

	async start() {
		// The most useful failure wins: a candidate that failed to spawn is just
		// "not this path", while a server that STARTED and then refused (a
		// missing `typescript`, an unsupported version) is the real answer. That
		// distinction used to be lost because the last error overwrote the first.
		let informative = null;
		let sawCandidate = false;
		// Every candidate is tried on every pass, starting with the one that worked
		// last time: using `candidateIndex` as the LOWER bound meant a server that
		// later stopped existing (uninstalled, cache cleared) never fell back to the
		// PATH copy that was there all along, and the answer was "is not installed".
		const preferred = this.candidateIndex;
		const order = this.candidates.map((launcher, index) => index).sort((a, b) => Number(b === preferred) - Number(a === preferred));
		for (const i of order) {
			const launcher = this.candidates[i];
			sawCandidate = true;
			if (this.child === null && this.state === "off") return; // stopped: abandon
			try {
				await this.spawnAndInitialize(launcher);
				this.candidateIndex = i;
				return;
			} catch (error) {
				if (process.env.DSH_LSP_DEBUG) console.error("[lsp]", i, launcher.command, error?.code, error?.message);
				if (error?.code !== "ENOENT" && informative === null) informative = error;
			}
		}
		if (informative !== null) throw informative;
		const hint = this.descriptor.install ? ` — install it with: ${this.descriptor.install}` : "";
		throw new Error(`${this.label} is not installed (or not on PATH)${hint}${sawCandidate ? "" : " (no candidate path)"}`);
	}

	spawnAndInitialize(launcher) {
		return new Promise((resolvePromise, rejectPromise) => {
			let child;
			try {
				const launch = interpretLauncher(launcher);
				this.command = launch.command;
				child = spawn(launch.command, launch.args, {
					cwd: this.root,
					env: spawnEnv(this.descriptor.env()),
					stdio: ["pipe", "pipe", "pipe"],
				});
			} catch (error) {
				rejectPromise(error);
				return;
			}
			let settled = false;
			const fail = (error) => {
				if (settled) return;
				settled = true;
				try {
					child.kill("SIGKILL");
				} catch {}
				rejectPromise(error);
			};
			child.once("error", fail);
			this.child = child;
			// Writes to a dead child emit EPIPE asynchronously on the stream; nothing
			// else listens, and an unhandled 'error' event is an uncaught exception
			// that would take the whole Host down with it. `exit` below fails the
			// pending requests, so the write's own failure needs no message.
			child.stdin?.on?.("error", () => {});
			child.stdout.on("data", (chunk) => this.onBytes(chunk));
			// Language servers report their failures on stderr. That output must be
			// drained or the child blocks on a full pipe, but with DSH_LSP_DEBUG it is
			// also the only answer to "why did this server do nothing at all".
			if (process.env.DSH_LSP_DEBUG) child.stderr.on("data", (chunk) => process.stderr.write(`[${this.label}] ${chunk}`));
			else child.stderr.resume();
			child.on("exit", () => {
				if (this.child === child) {
					this.state = "off";
					this.child = null;
					for (const entry of this.pending.values()) entry.reject(new Error(`${this.label} exited`));
					// Everything below belongs to the process that just died. `docs`
					// restart their version counters at 1, so a surviving `semtok`/`cache`
					// entry would be matched as "current" and served for different content.
					this.pending.clear();
					this.docs.clear();
					this.semtok.clear();
					this.cache.clear();
					this.diagnostics.clear();
					this.progress.clear();
					this.groups.clear();
					this.registrations.clear();
					this.serverCapabilities = null;
				}
				fail(new Error(`${this.label} exited before ready`));
			});
			const initId = this.nextId();
			this.pending.set(initId, {
				// The initialize RESULT is the server's capability list: it is what
				// `lsp.capabilities` reports and what the UI uses to show or hide a
				// button, so it has to be kept, not dropped on the floor.
				resolve: (result) => {
					this.serverCapabilities = result && typeof result === "object" ? result.capabilities ?? null : null;
					this.notify("initialized", {});
					if (!settled) {
						settled = true;
						resolvePromise();
					}
				},
				reject: fail,
				timer: setTimeout(() => fail(new Error(`${this.label} initialize timeout`)), LSP_FIRST_TIMEOUT_MS),
			});
			this.write({
				jsonrpc: "2.0",
				id: initId,
				method: "initialize",
				params: {
					processId: null,
					clientInfo: { name: "dsh-code-explorer", version: clientVersion() },
					rootUri: this.rootUri,
					capabilities: CLIENT_CAPABILITIES,
					workspaceFolders: [{ uri: this.rootUri, name: basename(this.root) }],
					initializationOptions: this.descriptor.initializationOptions ?? {},
				},
			});
		});
	}

	nextId() {
		return ++this.seq;
	}

	write(message) {
		if (!this.child?.stdin?.writable) throw new Error(`${this.label} is not running`);
		const body = Buffer.from(JSON.stringify(message), "utf8");
		this.child.stdin.write(Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"));
		this.child.stdin.write(body);
	}

	notify(method, params) {
		try {
			this.write({ jsonrpc: "2.0", method, params });
		} catch {}
	}

	/**
	 * Notify the server that workspace files changed on disk (the watch hub's
	 * batch). gopls and typescript-language-server honour this to refresh their
	 * internal file cache so diagnostics/symbols reflect Agent or terminal edits
	 * without waiting for the next manual open.
	 */
	notifyWatchedFiles(changes) {
		if (!Array.isArray(changes) || changes.length === 0) return;
		const lspChanges = changes.map((c) => ({
			uri: pathToFileURL(c.path.startsWith("/") ? c.path : join(this.root, c.path)).href,
			type: c.type ?? 2, // 1=created, 2=changed, 3=deleted
		}));
		this.notify("workspace/didChangeWatchedFiles", { changes: lspChanges });
	}

	/**
	 * One JSON-RPC request.
	 *
	 * `group` is what makes interactive features survivable: two requests in the
	 * same group (same method, same document — typing completion, scrolling
	 * inlay hints) mean the older answer is already worthless, so we send
	 * `$/cancelRequest` for it and settle it locally with `null`. Without that, a
	 * fast typist queues a dozen full completion computations behind each other
	 * and gopls/rust-analyzer keep working on positions nobody is looking at.
	 *
	 * @returns the server's result, or `null` when the caller cancelled it.
	 */
	request(method, params, timeoutMs = LSP_TIMEOUT_MS, options = {}) {
		const group = typeof options.group === "string" ? options.group : "";
		if (group !== "") this.cancelGroup(group);
		return new Promise((resolvePromise, rejectPromise) => {
			let id;
			try {
				id = this.nextId();
				this.write({ jsonrpc: "2.0", id, method, params });
			} catch (error) {
				rejectPromise(error);
				return;
			}
			// One bookkeeping step for every way a request can end, so a cancelled
			// or timed-out id can never be cancelled twice by a late reply.
			const drop = () => {
				this.pending.delete(id);
				if (group !== "" && this.groups.get(group) === id) this.groups.delete(group);
			};
			const entry = {
				resolve: (value) => {
					clearTimeout(entry.timer);
					drop();
					resolvePromise(value);
				},
				reject: (error) => {
					clearTimeout(entry.timer);
					drop();
					rejectPromise(error);
				},
				timer: setTimeout(() => {
					drop();
					this.errors += 1;
					rejectPromise(new Error(`LSP request "${method}" timed out`));
				}, timeoutMs),
				cancel: () => {
					try {
						this.notify("$/cancelRequest", { id });
					} catch { /* the child is gone; the answer never arrives anyway */ }
					drop();
					resolvePromise(null);
				},
			};
			this.pending.set(id, entry);
			if (group !== "") this.groups.set(group, id);
			this.requests += 1;
		});
	}

	/** Cancel the still-pending member of a request group, if any. */
	cancelGroup(group) {
		const id = this.groups.get(group);
		if (id === undefined) return;
		const entry = this.pending.get(id);
		this.groups.delete(group);
		if (entry?.cancel) entry.cancel();
	}

	onBytes(chunk) {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		for (;;) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n", 0, "ascii");
			if (headerEnd < 0) return;
			const header = this.buffer.subarray(0, headerEnd).toString("ascii");
			const match = /content-length:\s*(\d+)/i.exec(header);
			if (!match) {
				this.buffer = this.buffer.subarray(headerEnd + 4);
				continue;
			}
			const length = Number(match[1]);
			const total = headerEnd + 4 + length;
			if (this.buffer.length < total) return;
			const body = this.buffer.subarray(headerEnd + 4, total);
			this.buffer = this.buffer.subarray(total);
			let message;
			try {
				message = JSON.parse(body.toString("utf8"));
			} catch {
				continue;
			}
			this.handleMessage(message);
		}
	}

	handleMessage(message) {
		if (message?.id !== undefined && message.method === undefined) {
			const entry = this.pending.get(message.id);
			if (entry) {
				this.pending.delete(message.id);
				clearTimeout(entry.timer);
				if (message.error) entry.reject(new Error(message.error.message ?? "LSP error"));
				else entry.resolve(message.result);
			}
			return;
		}
		if (message?.id !== undefined && message.method) {
			this.answerClientRequest(message);
			return;
		}
		if (message?.method === "$/progress") {
			const p = message.params ?? {};
			if (typeof p.token === "string" || typeof p.token === "number") {
				const kind = p.value?.kind;
				if (kind === "begin") this.progress.set(String(p.token), { title: String(p.value.title ?? "gopls"), message: p.value.message ? String(p.value.message) : "", percentage: Number.isFinite(p.value.percentage) ? p.value.percentage : undefined });
				else if (kind === "report") this.progress.set(String(p.token), { title: String(p.value.title ?? this.progress.get(String(p.token))?.title ?? "gopls"), message: p.value.message ? String(p.value.message) : "", percentage: Number.isFinite(p.value.percentage) ? p.value.percentage : undefined });
				else if (kind === "end") this.progress.delete(String(p.token));
			}
			return;
		}
		if (message?.method === "textDocument/publishDiagnostics") {
			const uri = message.params?.uri;
			if (typeof uri === "string") {
				this.diagnostics.set(
					uri,
					(message.params.diagnostics ?? []).map((item) => ({
						line: (item.range?.start?.line ?? 0) + 1,
						startCol: (item.range?.start?.character ?? 0) + 1,
						endCol: (item.range?.end?.character ?? item.range?.start?.character ?? 0) + 1,
						endLine: (item.range?.end?.line ?? item.range?.start?.line ?? 0) + 1,
						severity: item.severity ?? 1,
						message: String(item.message ?? "").split("\n")[0],
						source: item.source ?? "",
						code: item.code === undefined ? "" : String(item.code),
					})),
				);
			}
		}
	}

	/**
	 * Answer one server→client request.
	 *
	 * Every call is counted, including the ones this panel does not understand:
	 * a new rust-analyzer release asking for something we never heard of is then
	 * visible through `lsp.stats` instead of showing up as "completion is
	 * mysteriously empty". Unknown methods are answered `null` (a legal void
	 * result) rather than with an error, so a server never aborts over us.
	 */
	answerClientRequest(message) {
		const method = String(message.method);
		this.clientCalls.set(method, (this.clientCalls.get(method) ?? 0) + 1);
		let result = null;
		if (method === "client/registerCapability") {
			// Dynamic registration is how rust-analyzer turns on watched files,
			// semantic tokens and friends. Recording it is what makes
			// `lsp.capabilities` tell the truth about the session.
			for (const registration of message.params?.registrations ?? []) {
				if (typeof registration?.method !== "string") continue;
				// Options are kept, not only the name: a dynamically registered semantic-token
				// legend arrives here, and decoding token indices without that table is a guess.
				this.registrations.set(registration.method, { id: String(registration.id ?? ""), options: registration.registerOptions ?? {} });
			}
			result = {};
		} else if (method === "client/unregisterCapability") {
			for (const unregistration of message.params?.unregistrations ?? []) {
				if (typeof unregistration?.method === "string") this.registrations.delete(unregistration.method);
			}
			result = {};
		} else if (method === "workspace/configuration") {
			result = (message.params?.items ?? []).map((item) => this.settingsFor(item?.section));
		} else if (method === "workspace/workspaceFolders") {
			result = [{ uri: this.rootUri, name: basename(this.root) }];
		} else if (method === "window/workDoneProgress/create") {
			result = {}; // `$/progress` for this token is already collected.
		} else if (method === "workspace/applyEdit") {
			// Refused on purpose: the panel applies edits through its own preview
			// + mtime-guarded writes, never as a side effect of a server call.
			result = { applied: false, failureReason: "the toolbox applies workspace edits through its own preview" };
		}
		try {
			this.write({ jsonrpc: "2.0", id: message.id, result });
		} catch {}
	}

	/**
	 * The settings object one `workspace/configuration` section asks for.
	 * Sections are dotted paths into the descriptor's namespaced table
	 * (`rust-analyzer`, `rust-analyzer.check.command`); an unknown section is
	 * `null`, which the spec defines as "no settings", i.e. server defaults.
	 */
	settingsFor(section) {
		const table = this.descriptor.settings ?? {};
		if (typeof section !== "string" || section === "") return Object.keys(table).length > 0 ? table : null;
		let node = table;
		for (const part of section.split(".")) {
			if (node === null || typeof node !== "object" || !(part in node)) return null;
			node = node[part];
		}
		return node;
	}

	/** One-line summary of active work-progress notifications, for status surfaces. */
	progressLine() {
		const parts = [];
		for (const item of this.progress.values()) {
			const pct = item.percentage === undefined ? "" : ` ${item.percentage}%`;
			parts.push(`${item.title}${item.message ? `: ${item.message}` : ""}${pct}`);
			if (parts.length >= 2) break;
		}
		const line = parts.join(" · ");
		return line.length > 220 ? `${line.slice(0, 220)}…` : line;
	}

	/**
	 * Make the server see this file, at the content the caller is working on.
	 *
	 * Two sources of truth exist: the file on disk and the editor's unsaved
	 * draft. A draft wins — in an editor the buffer *is* the document, and
	 * answering a definition request against a stale disk copy is how an IDE
	 * starts lying about positions. Passing `draft: null` keeps the historic
	 * behaviour (disk content, resync only when mtime moved).
	 *
	 * The draft's content is fingerprinted rather than trusted by version alone:
	 * two sessions can number their buffers the same way, and a wrong "no change"
	 * answer would silently serve positions from an older buffer. `draftVersion`
	 * is carried along for status/debugging only.
	 *
	 * @param path - workspace-relative or absolute file path.
	 * @param draft - optional `{text, version}` unsaved buffer.
	 * @returns `{uri, path, version, draft, note?}`; `note` explains a dropped draft.
	 */
	async ensureDocument(path, draft) {
		const target = await resolveReadTarget(this.root, path);
		if (!target.stat.isFile()) throw new Error("not a regular file");
		const uri = pathToFileURL(target.filename).href;
		const known = this.docs.get(uri);
		let note = "";
		let text = null;
		let fp = "";
		if (draft !== null && draft !== undefined && typeof draft.text === "string") {
			if (draft.text.length > DRAFT_CAP) {
				note = `unsaved draft is ${Math.round(draft.text.length / 1024 / 1024)} MB; results reflect the saved file`;
			} else {
				text = draft.text;
				fp = fingerprint(text);
			}
		}
		if (text === null) {
			// Disk path: unchanged since the last sync means nothing to send.
			// A dropped oversized draft must still be explained, even when there is
			// nothing to send because the saved file is what the server already holds.
			if (known && known.draftFp === "" && known.mtimeMs === target.stat.mtimeMs && !known.stale) {
				return { uri, path: target.filename, version: known.version, draft: false, note: note || undefined };
			}
			const file = await readFencedText(this.root, path);
			if (file.kind !== "text") throw new Error("binary file");
			text = file.content;
		} else if (known && known.draftFp === fp && !known.stale) {
			return { uri, path: target.filename, version: known.version, draft: true, note: note || undefined };
		}
		const version = (known?.version ?? 0) + 1;
		if (known) {
			// A contentChange with no range replaces the whole document, which is
			// legal against an INCREMENTAL server and the honest thing to send here:
			// the panel does not track individual keystrokes, only whole buffers.
			this.notify("textDocument/didChange", {
				textDocument: { uri, version },
				contentChanges: [{ text }],
			});
		} else {
			this.notify("textDocument/didOpen", {
				textDocument: { uri, languageId: languageIdFor(target.filename), version, text },
			});
		}
		this.docs.set(uri, { version, mtimeMs: target.stat.mtimeMs, path: target.filename, stale: false, draftFp: fp, draftVersion: Number.isFinite(draft?.version) ? draft.version : 0 });
		return { uri, path: target.filename, version, draft: fp !== "", note: note || undefined };
	}

	locationToEntry(location) {
		let uri = location.uri ?? location.targetUri;
		const range = location.range ?? location.targetSelectionRange ?? location.targetRange;
		if (typeof uri !== "string" || !range) return null;
		let path;
		try {
			path = fileURLToPath(uri);
		} catch {
			return null;
		}
		return {
			path,
			line: (range.start?.line ?? 0) + 1,
			col: (range.start?.character ?? 0) + 1,
			endLine: (range.end?.line ?? 0) + 1,
			endCol: (range.end?.character ?? 0) + 1,
		};
	}

	/**
	 * Push the file's current disk content into a document the server already has
	 * open. Needed because an open document's content is owned by the client: a
	 * `didChangeWatchedFiles` announcement does not make a server re-read a file it
	 * believes it is holding, so a write through this panel would leave the server
	 * parsing the pre-save text (and a rename would then "break" the very symbol it
	 * just wrote).
	 */
	async syncFromDisk(path) {
		const uri = pathToFileURL(path).href;
		const known = this.docs.get(uri);
		if (!known) return false;
		const file = await readFencedText(this.root, relative(this.root, path));
		if (file.kind !== "text") {
			this.docs.delete(uri);
			return false;
		}
		const version = (known.version ?? 0) + 1;
		this.notify("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text: file.content }] });
		// draftFp resets: whatever buffer the editor had is now on disk, and the next
		// request re-establishes a draft if the user kept typing after the save.
		this.docs.set(uri, { ...known, version, mtimeMs: file.mtimeMs ?? known.mtimeMs, stale: false, draftFp: "" });
		return true;
	}

	/** Format a document through the server's formatter. With a `draft` the edits
	 * are computed against the unsaved buffer, so a format-on-save of an edited
	 * file formats what the user is looking at rather than what was last written.
	 */
	async formatDocument(path, draft) {
		const doc = await this.ensureDocument(path, draft);
		const edits = await this.request("textDocument/formatting", { textDocument: { uri: doc.uri }, options: { tabSize: 4, insertSpaces: false } }, 8000);
		return { edits: Array.isArray(edits) ? edits : [], draft: doc.draft, note: doc.note ?? "" };
	}

	/** Workspace-wide symbol query (VS Code ⌘T): server-side fuzzy list, capped. */
	async workspaceSymbol(query) {
		const result = await this.request("workspace/symbol", { query: String(query ?? "") }, 8000);
		const symbols = [];
		const seen = new Set();
		for (const item of Array.isArray(result) ? result : []) {
			if (!item || typeof item.name !== "string" || item.name === "") continue;
			let path = "";
			let line = 1;
			let col = 1;
			const loc = item.location;
			if (loc && (loc.uri ?? loc.targetUri)) {
				try {
					path = fileURLToPath(loc.uri ?? loc.targetUri);
				} catch {
					path = "";
				}
			}
			if (path === "") continue; // unresolvable WorkspaceSymbol without a location: not navigable
			const range = loc.range ?? loc.targetSelectionRange ?? loc.targetRange;
			if (range) {
				line = (range.start?.line ?? 0) + 1;
				col = (range.start?.character ?? 0) + 1;
			}
			const key = `${item.name}\u0000${path}\u0000${line}`;
			if (seen.has(key)) continue;
			seen.add(key);
			symbols.push({ name: item.name, kind: Number(item.kind ?? 0), container: String(item.containerName ?? ""), path, line, col });
			if (symbols.length >= 200) break;
		}
		return { symbols };
	}

	async symbolRequest(kind, path, line, col, draft) {
		const doc = await this.ensureDocument(path, draft);
		const known = this.docs.get(doc.uri);
		// Cache identity follows what the server was actually shown. An unsaved
		// buffer is a different document from the file on disk; stamping with
		// mtime alone would replay pre-edit positions after a keystroke.
		const stamp = doc.draft ? `d${known?.draftFp ?? ""}` : `m${known?.mtimeMs ?? 0}`;
		const key = `${kind}\u0000${doc.uri}\u0000${line}\u0000${col}\u0000${stamp}`;
		const hit = this.cache.get(key);
		if (hit !== undefined && Date.now() - hit.at < SYMBOL_CACHE_TTL_MS) {
			this.cacheHits += 1;
			return withDraftNote(hit.value, doc);
		}
		const running = this.inflight.get(key);
		if (running !== undefined) return withDraftNote(await running, doc);
		this.cacheMisses += 1;
		const query = this.computeSymbol(kind, doc, line, col).then((value) => {
			this.cache.set(key, { at: Date.now(), value });
			while (this.cache.size > SYMBOL_CACHE_LIMIT) {
				const oldest = this.cache.keys().next().value;
				if (oldest === undefined) break;
				this.cache.delete(oldest);
			}
			return value;
		}).finally(() => {
			this.inflight.delete(key);
		});
		this.inflight.set(key, query);
		return withDraftNote(await query, doc);
	}

	async computeSymbol(kind, doc, line, col) {
		if (kind === "symbol") {
			const result = await this.request("textDocument/documentSymbol", { textDocument: { uri: doc.uri } });
			const symbols = [];
			const walk = (node) => {
				if (!node || typeof node.name !== "string") return;
				const sel = node.selectionRange ?? node.range;
				if (node.location === void 0) {
					symbols.push({ name: node.name, kind: node.kind ?? 0, line: (sel?.start?.line ?? 0) + 1, col: (sel?.start?.character ?? 0) + 1 });
				} else {
					const entry = this.locationToEntry(node.location);
					if (entry) symbols.push({ name: node.name, kind: node.kind ?? 0, line: entry.line, col: entry.col, path: entry.path });
				}
				for (const child of node.children ?? []) walk(child);
			};
			for (const node of Array.isArray(result) ? result : []) walk(node);
			symbols.sort((a, b) => a.line - b.line);
			return { symbols };
		}
		const params = { textDocument: { uri: doc.uri }, position: characterPosition(line, col) };
		let result;
		if (kind === "hover") {
			result = await this.request("textDocument/hover", params);
			return { hover: hoverToText(result) };
		}
		if (kind === "references") {
			params.context = { includeDeclaration: true };
			result = await this.request("textDocument/references", params);
		} else if (kind === "implementation") {
			result = await this.request("textDocument/implementation", params);
		} else if (kind === "typeDefinition") {
			result = await this.request("textDocument/typeDefinition", params);
		} else {
			result = await this.request("textDocument/definition", params);
		}
		const list = Array.isArray(result) ? result : result ? [result] : [];
		const targets = [];
		for (const item of list) {
			const entry = this.locationToEntry(item);
			if (entry && !targets.some((t) => t.path === entry.path && t.line === entry.line && t.col === entry.col)) {
				targets.push(entry);
			}
		}
		await attachSnippets(this.root, targets);
		return { targets };
	}

	/**
	 * Completion at a position, computed against the buffer the user is editing.
	 *
	 * The tight timeout and the request group are the whole experience: while
	 * typing, a newer keystroke supersedes the pending answer instead of queueing
	 * behind it.
	 */
	async completion(path, line, col, draft, triggerKind = 1) {
		const doc = await this.ensureDocument(path, draft);
		const result = await this.request(
			"textDocument/completion",
			{ textDocument: { uri: doc.uri }, position: characterPosition(line, col), context: { triggerKind: Number(triggerKind) === 2 ? 2 : 1 } },
			LSP_INTERACTIVE_TIMEOUT_MS,
			{ group: `completion\u0000${doc.uri}` },
		);
		const list = completionItems(result, doc.uri);
		list.draft = doc.draft;
		if (doc.note) list.note = doc.note;
		return list;
	}

	/**
	 * Quick fixes for a range. The diagnostics inside that range travel with the
	 * request: `source.fixAll` works without them, but a "fix this error" action
	 * only appears when the server is reminded that this panel already knows about
	 * the problem.
	 */
	async codeActions(path, range, draft) {
		const doc = await this.ensureDocument(path, draft);
		const result = await this.request(
			"textDocument/codeAction",
			{ textDocument: { uri: doc.uri }, range: rangeParam(range), context: { diagnostics: this.diagnosticsFor(doc.uri, range) } },
			LSP_INTERACTIVE_TIMEOUT_MS,
			{ group: `codeAction\u0000${doc.uri}` },
		);
		const raw = Array.isArray(result) ? result : [];
		return withDraftNote({ ...codeActionList(raw, { canResolve: this.canResolve("codeActionProvider") }), raw }, doc);
	}

	/** Turn one raw code action into file edits, resolving or executing as needed. */
	async actionEdit(action) {
		if (action?.edit) return workspaceEditToFiles(action.edit);
		const hasCommand = typeof action?.command?.command === "string";
		// Most servers hide the edit, not the command: `data` plus
		// `codeActionProvider.resolveProvider` is the normal way a quick fix
		// arrives, so resolving is tried first and a command is only the fallback.
		if (action?.data !== undefined && this.canResolve("codeActionProvider")) {
			const resolved = await this.request("codeAction/resolve", action, LSP_INTERACTIVE_TIMEOUT_MS);
			if (resolved?.edit) return workspaceEditToFiles(resolved.edit);
			if (resolved && typeof resolved.command?.command === "string") return this.actionEdit({ ...action, ...resolved });
			if (!hasCommand) return { files: [], unsupported: ["resolving this action produced no edit"] };
		}
		if (hasCommand) {
			const executed = await this.request("workspace/executeCommand", {
				command: action.command.command,
				arguments: Array.isArray(action.command.arguments) ? action.command.arguments : [],
			}, LSP_TIMEOUT_MS);
			if (executed?.documentChanges || executed?.changes) return workspaceEditToFiles(executed);
			return { files: [], unsupported: [`command ${action.command.command} returned no edits`] };
		}
		return { files: [], unsupported: ["this action carries no edit"] };
	}

	/**
	 * Rename a symbol. `prepareRename` runs first when the server supports it, so
	 * an illegal spot answers "cannot rename here" instead of rewriting files.
	 * The reply is a normalised per-file edit list — never a write.
	 */
	async renameEdits(path, line, col, newName, draft) {
		const doc = await this.ensureDocument(path, draft);
		const position = characterPosition(line, col);
		const renamer = this.serverCapabilities?.renameProvider;
		if (typeof renamer === "object" && renamer.prepareProvider === true) {
			const prepared = await this.request("textDocument/prepareRename", { textDocument: { uri: doc.uri }, position }, LSP_INTERACTIVE_TIMEOUT_MS);
			if (prepared === null || prepared === undefined) return withDraftNote({ files: [], unsupported: [], notRenameable: true }, doc);
			const edit = await this.request("textDocument/rename", { textDocument: { uri: doc.uri }, position, newName: String(newName) }, LSP_TIMEOUT_MS);
			const result = workspaceEditToFiles(edit ?? {});
			// The prepared range is the span the server treats as the symbol: the
			// preview uses it so a rename never looks like it hit another word.
			if (prepared?.range) result.range = rangeFrom(prepared.range);
			return withDraftNote(result, doc);
		}
		const edit = await this.request("textDocument/rename", { textDocument: { uri: doc.uri }, position, newName: String(newName) }, LSP_TIMEOUT_MS);
		return withDraftNote(workspaceEditToFiles(edit ?? {}), doc);
	}

	/** Inlay hints for a visible range (the ghost type and parameter names). */
	async hints(path, startLine, endLine, draft) {
		const doc = await this.ensureDocument(path, draft);
		const result = await this.request(
			"textDocument/inlayHint",
			{ textDocument: { uri: doc.uri }, range: rangeParam({ line: startLine, col: 1, endLine: endLine + 1, endCol: 1 }) },
			LSP_INTERACTIVE_TIMEOUT_MS,
			{ group: `inlayHint\u0000${doc.uri}` },
		);
		return withDraftNote(inlayHintList(result ?? []), doc);
	}

	/** Signature help at a position. */
	async signatures(path, line, col, draft) {
		const doc = await this.ensureDocument(path, draft);
		const result = await this.request(
			"textDocument/signatureHelp",
			{ textDocument: { uri: doc.uri }, position: characterPosition(line, col), context: { triggerKind: 1, isRetrigger: false } },
			LSP_INTERACTIVE_TIMEOUT_MS,
			{ group: `signatureHelp\u0000${doc.uri}` },
		);
		return withDraftNote(signatureList(result ?? {}), doc);
	}

	/**
	 * The semantic-token legend, from wherever the server chose to publish it.
	 *
	 * Two legal shapes exist: advertised statically in `initialize`, or delivered with
	 * the dynamic registration (gopls only ever does the latter). Neither means the
	 * stream cannot be decoded, so this answers null and the panel keeps its own
	 * colouring instead of mapping indices against a table it does not have.
	 */
	semanticLegendOf() {
		const fromCaps = semanticLegend(this.serverCapabilities);
		if (fromCaps !== null) return fromCaps;
		for (const method of ["textDocument/semanticTokens/full", "textDocument/semanticTokens", "textDocument/semanticTokens/range"]) {
			const registration = this.registrations.get(method);
			const legend = semanticLegend({ semanticTokensProvider: registration?.options });
			if (legend !== null) return legend;
		}
		return null;
	}

	/** Whether the server resolves this feature's payloads on request. */
	canResolve(key) {
		const value = this.serverCapabilities?.[key];
		return value !== null && typeof value === "object" ? value.resolveProvider === true : Boolean(value);
	}

	/** Stored diagnostics intersecting a range, converted back to wire form. */
	diagnosticsFor(uri, range) {
		const items = this.diagnostics.get(uri) ?? [];
		const from = range?.line ?? 1;
		const to = range?.endLine ?? from;
		return items
			.filter((item) => item.line <= to && (item.endLine ?? item.line) >= from)
			.slice(0, 60)
			.map((item) => ({
				range: {
					start: { line: item.line - 1, character: (item.startCol ?? 1) - 1 },
					end: { line: (item.endLine ?? item.line) - 1, character: (item.endCol ?? item.startCol ?? 1) - 1 },
				},
				severity: item.severity ?? 1,
				source: item.source ?? "",
				code: item.code === "" || item.code === undefined ? undefined : item.code,
				message: item.message ?? "",
			}));
	}

	/**
	 * Semantic tokens for a document, cached per synced version.
	 *
	 * `full` is asked for even when the panel only paints twenty lines, because a
	 * range request would be recomputed on every scroll while gopls and
	 * rust-analyzer have to re-derive the same tree anyway; one answer per buffer
	 * version, sliced per request, is both cheaper and steadier. A document that is
	 * edited gets a new version from `ensureDocument`, so a stale stream can never be
	 * served after a keystroke.
	 *
	 * @returns `{ tokens, truncated, dropped, total, unsupported? }`
	 */
	async semanticTokens(path, draft) {
		const doc = await this.ensureDocument(path, draft);
		const legend = this.semanticLegendOf();
		if (legend === null) return { tokens: [], unsupported: true, total: 0, dropped: 0, truncated: false };
		const cached = this.semtok.get(doc.uri);
		if (cached !== undefined && cached.version === (this.docs.get(doc.uri)?.version ?? -1)) {
			return { ...cached.result, cached: true };
		}
		const result = await this.request("textDocument/semanticTokens/full", { textDocument: { uri: doc.uri } }, LSP_INTERACTIVE_TIMEOUT_MS, {
			group: `semanticTokens\u0000${doc.uri}`,
		});
		if (result === null) return { tokens: [], cancelled: true, total: 0, dropped: 0, truncated: false };
		const decoded = decodeTokens(result.data ?? [], legend);
		const payload = { tokens: decoded.tokens, dropped: decoded.dropped, truncated: decoded.truncated, total: decoded.tokens.length };
		// Bound the cache the same way the symbol cache is bounded: a long session in
		// a big repository must not keep every version of every file.
		while (this.semtok.size >= SEMTOK_DOC_LIMIT) {
			const oldest = this.semtok.keys().next().value;
			if (oldest === undefined) break;
			this.semtok.delete(oldest);
		}
		this.semtok.set(doc.uri, { version: this.docs.get(doc.uri)?.version ?? -1, result: payload });
		return payload;
	}

	/**
	 * The tokens covering one window of lines, for the renderer.
	 *
	 * Returned as a `{ line: tokens }` object rather than an array of positions: the
	 * client looks a row up by number while painting, and a line-keyed map survives
	 * JSON without a rebuild pass.
	 */
	async semanticWindow(path, startLine, endLine, draft) {
		const all = await this.semanticTokens(path, draft);
		if (all.unsupported === true || all.cancelled === true) return all;
		const from = Math.max(1, Number(startLine) || 1);
		const to = Math.max(from, Number(endLine) || from + 200);
		const byLine = {};
		for (const token of all.tokens) {
			if (token.line < from || token.line > to) continue;
			if (byLine[token.line] === undefined) byLine[token.line] = [];
			byLine[token.line].push({ col: token.col, len: token.len, type: token.type, mods: token.mods });
		}
		return { lines: byLine, total: all.total, dropped: all.dropped, truncated: all.truncated, cached: all.cached === true };
	}

	stop(reason) {
		// A stop must survive the race with an in-flight start(): the loop below
		// would otherwise spawn another process and `ensureStarted` would then
		// overwrite "off" with "ready", leaving a server no one tracks.
		this.generation += 1;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = null;
		const child = this.child;
		this.child = null;
		this.state = "off";
		this.startPromise = null;
		this.docs.clear();
		this.diagnostics.clear();
		this.progress.clear();
		this.cache.clear();
		this.inflight.clear();
		// Capability state belongs to the process that reported it: a restarted
		// server re-announces `initialize` results and registrations.
		this.serverCapabilities = null;
		this.registrations.clear();
		this.clientCalls.clear();
		this.groups.clear();
		this.semtok.clear();
		// A request whose server is gone must fail, not hang: clearing `pending`
		// alone would leave every awaiting route waiting for a timeout that can no
		// longer fire.
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			try {
				entry.reject(new Error(`${this.label} stopped`));
			} catch { /* a rejected promise needs no handler here */ }
		}
		this.pending.clear();
		if (!child) return;
		try {
			child.stdin.end();
		} catch {}
		setTimeout(() => {
			try {
				child.kill("SIGTERM");
				setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {}
				}, 2000).unref?.();
			} catch {}
		}, 200).unref?.();
		void reason;
	}
}

function languageIdFor(path) {
	const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
	if (ext === ".go") return "go";
	if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "typescript";
	if (ext === ".tsx") return "typescriptreact";
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "javascript";
	if (ext === ".jsx") return "javascriptreact";
	if (ext === ".py" || ext === ".pyi") return "python";
	if (ext === ".rs") return "rust";
	if (ext === ".json") return "json";
	return "plaintext";
}

/** A dropped oversized draft is worth one honest sentence, not a silent wrong answer. */
function withDraftNote(value, doc) {
	if (!doc?.note || value === null || typeof value !== "object") return value;
	return { ...value, note: doc.note };
}

function hoverToText(hover) {
	if (!hover) return "";
	const contents = hover.contents;
	if (typeof contents === "string") return contents;
	if (Array.isArray(contents)) return contents.map((part) => (typeof part === "string" ? part : part?.value ?? "")).join("\n");
	return contents?.value ?? "";
}

async function attachSnippets(root, targets) {
	// One read per file, all files in parallel: references can span dozens of
	// files and reading them serially dominated the tail of a cold request.
	const groups = new Map();
	for (const target of targets.slice(0, 60)) {
		const rel = relative(root, target.path);
		if (rel.startsWith("..")) continue;
		const list = groups.get(rel);
		if (list === undefined) groups.set(rel, [target]);
		else list.push(target);
	}
	await Promise.all([...groups].map(async ([rel, list]) => {
		let file;
		try {
			file = await readFencedText(root, rel);
		} catch {
			return;
		}
		if (file.kind !== "text") return;
		const lines = file.content.split("\n");
		for (const target of list) {
			const line = lines[target.line - 1];
			if (line !== undefined) target.snippet = line.trim().slice(0, 240);
		}
	}));
}

const servers = new Map(); // `${descriptor.id}\u0000${realpath(root)}` → LspServer

/**
 * Stop the least recently used roots of one language when a worktree-heavy
 * workspace would otherwise keep one server per checkout alive forever.
 * @param descriptor - language whose servers are capped.
 */
function enforceServerCap(descriptor) {
	const live = [...servers.values()].filter((server) => server.descriptor.id === descriptor.id && server.state !== "off");
	if (live.length <= options.maxServers) return;
	live.sort((a, b) => a.lastUsed - b.lastUsed);
	for (const victim of live.slice(0, live.length - options.maxServers)) victim.stop("evicted");
}

/** In-flight creations, so two concurrent first requests share one server. */
const creating = new Map();

async function serverFor(descriptor, root) {
	const cached = servers.get(`${descriptor.id}\u0000${await realpath(root)}`);
	if (cached) return cached;
	const realRoot = await realpath(root);
	const key = `${descriptor.id}\u0000${realRoot}`;
	// The await above is why this needs a second map: two callers both saw an
	// empty `servers` and each built a LspServer, spawning two gopls for one root
	// while only the last one stayed reachable for eviction and idle tracking.
	const pending = creating.get(key);
	if (pending) return pending;
	const existing = servers.get(key);
	if (existing) return existing;
	const created = (async () => {
		const server = new LspServer(descriptor, realRoot);
		servers.set(key, server);
		enforceServerCap(descriptor);
		return server;
	})();
	creating.set(key, created);
	try {
		return await created;
	} finally {
		creating.delete(key);
	}
}

/**
 * Map a provisioning state onto the warmup surface. A disabled or failed
 * install is terminal for this session ("missing"): reporting `provisioning`
 * would make the client keep retrying something the user turned off.
 * @param state - provisioning state (`installing` | `ready` | `failed` | `disabled` | `idle`).
 * @returns the state `lsp.warmup` should report.
 */
export function provisionWarmState(state) {
	return state === "failed" || state === "disabled" ? "missing" : "provisioning";
}

/**
 * Warm a workspace the way editors do: start the server, open one file, and
 * fire a cheap request so `gopls` loads its package graph (and populates its
 * persistent file cache) before the operator asks for a definition. Returns
 * immediately — `lsp.status` carries the progress.
 *
 * @param cwd - session workspace.
 * @param filePath - an absolute path or a workspace-relative file.
 * @returns `{state, label, root, progress, message}`.
 */
export async function warmupLsp(cwd, filePath) {
	const sessionRoot = await realpath(cwd);
	const requested = String(filePath ?? "");
	const absolute = requested === "" ? "" : (isAbsolute(requested) ? requested : join(sessionRoot, requested));
	const descriptor = absolute === "" ? null : descriptorForPath(absolute);
	if (descriptor === null) return { state: "unsupported", message: "open a file a language server covers" };
	let file;
	try {
		file = await realpath(absolute);
	} catch {
		return { state: "missing", message: "file not found" };
	}
	if (descriptor.id === "go" && !binaryCandidates("gopls", { extras: goplsExtras() }).some((candidate) => existsSync(candidate))) {
		const provision = provisionGopls();
		return { state: provisionWarmState(provision.state), label: "gopls", root: "", progress: "", message: provision.message };
	}
	if (descriptor.id === "rust") {
		// Nothing is downloaded here: rust-analyzer is only useful next to a Cargo
		// toolchain the user owns, so the honest answer is what to install. The
		// lookup must match the launcher's (project-pinned binary first), or a
		// vendored rust-analyzer would be reported as missing.
		const rustRoot = await findProjectRoot(file, sessionRoot, descriptor.rootMarkers);
		const present = binaryCandidates("rust-analyzer", { root: rustRoot, extras: rustAnalyzerExtras() }).some((candidate) => existsSync(candidate));
		if (!present) {
			const tool = rustToolchain();
			const why = tool.cargo === "" ? "no Cargo toolchain was found" : "rust-analyzer is not installed";
			return { state: "missing", label: "rust-analyzer", root: "", progress: "", message: `${why}: ${tool.install.join("  ·  ") || "install the Rust toolchain from https://rustup.rs"}` };
		}
	}
	const root = await findProjectRoot(file, sessionRoot, descriptor.rootMarkers);
	const server = await serverFor(descriptor, root);
	if (server.state === "ready") {
		server.touchIdle();
		return { state: "ready", label: server.label, root: server.root, progress: server.progressLine(), message: server.message };
	}
	const key = `${descriptor.id}\u0000${server.root}`;
	if (!warming.has(key)) {
		const task = (async () => {
			try {
				await server.ensureStarted();
				const doc = await server.ensureDocument(file);
				await server.request("textDocument/hover", { textDocument: { uri: doc.uri }, position: { line: 0, character: 0 } }, 120_000);
				server.touchIdle();
			} catch {
				// Failures surface through lsp.status; warmup never throws at the caller.
			} finally {
				warming.delete(key);
			}
		})();
		warming.set(key, task);
	}
	return { state: "starting", label: server.label, root: server.root, progress: server.progressLine(), message: server.message };
}

/** Background warmups in flight, keyed by language + root. */
const warming = new Map();

/**
 * Which editing features one server actually offers.
 *
 * `initialize` reports capabilities as either `true` or an options object, and a
 * server may turn more of them on later through `client/registerCapability`.
 * Both are folded in here so the UI can hide a button the server would only
 * answer "unsupported" to, instead of discovering that on click.
 *
 * @param capabilities - the `initialize` result's `capabilities` (or null before handshake).
 * @param registrations - dynamically registered methods (Map or iterable of keys).
 * @returns a flat feature→boolean table.
 */
function featureFlags(capabilities, registrations) {
	const caps = capabilities && typeof capabilities === "object" ? capabilities : {};
	const offered = (key) => caps[key] !== undefined && caps[key] !== null && caps[key] !== false;
	const flags = {
		definition: true, // asked for unconditionally; every server in the table answers
		hover: offered("hoverProvider"),
		completion: offered("completionProvider"),
		signatureHelp: offered("signatureHelpProvider"),
		rename: offered("renameProvider"),
		prepareRename: typeof caps.renameProvider === "object" && caps.renameProvider.prepareProvider === true,
		codeAction: offered("codeActionProvider"),
		inlayHints: offered("inlayHintProvider"),
		foldingRanges: offered("foldingRangeProvider"),
		codeLens: offered("codeLensProvider"),
		formatting: offered("documentFormattingProvider"),
		rangeFormatting: offered("documentRangeFormattingProvider"),
		semanticTokens: offered("semanticTokensProvider"),
		workspaceSymbol: offered("workspaceSymbolProvider") || caps.workspace?.symbolProvider !== undefined,
		executeCommand: caps.executeCommandProvider?.commands?.length > 0,
	};
	// Dynamic registration: the method name is the request the server will honour.
	const registered = registrations instanceof Map ? registrations.keys() : (registrations ?? []);
	const byMethod = {
		"textDocument/completion": "completion",
		"textDocument/inlayHint": "inlayHints",
		"textDocument/codeAction": "codeAction",
		"textDocument/rename": "rename",
		"textDocument/signatureHelp": "signatureHelp",
		"textDocument/foldingRange": "foldingRanges",
		"textDocument/codeLens": "codeLens",
		"textDocument/formatting": "formatting",
		"textDocument/semanticTokens": "semanticTokens",
		"textDocument/semanticTokens/full": "semanticTokens",
		"workspace/symbol": "workspaceSymbol",
	};
	for (const method of registered) {
		const flag = byMethod[String(method)];
		if (flag !== undefined) flags[flag] = true;
	}
	return flags;
}

/**
 * Tell every server that owns these files that they changed on disk.
 *
 * A write made *by this panel* — a save, an Agent edit, a confirmed batch rename —
 * is the one change the file watcher may report late or miss entirely, and a stale
 * package view is exactly how a rename leaves the next definition empty (a real
 * gopls regression, caught by the suite). Fire-and-forget, and the affected
 * documents are marked stale so the following request re-reads even if the mtime
 * happens to collide.
 *
 * @param paths - absolute file paths that were just written.
 * @returns how many files were announced.
 */
async function notifyPathsChanged(cwdRoot, paths, type = 2) {
	if (!Array.isArray(paths) || paths.length === 0) return 0;
	const absolute = paths
		.filter((path) => typeof path === "string" && path !== "")
		.map((path) => (isAbsolute(path) ? path : join(cwdRoot, path)));
	let touched = 0;
	for (const server of servers.values()) {
		if (server.state !== "ready") continue;
		const mine = absolute.filter((path) => insideFence(server.root, path));
		if (mine.length === 0) continue;
		if (type === 3) {
			// Deleted: a document the server still holds must be closed, or its
			// diagnostics keep reporting a file that is gone.
			for (const path of mine) {
				const uri = pathToFileURL(path).href;
				if (server.docs.has(uri)) server.notify("textDocument/didClose", { textDocument: { uri } });
				server.docs.delete(uri);
				server.diagnostics.delete(uri);
				// The cache is keyed by document VERSION, and versions restart at 1
				// when the same path is opened again — so a recreating file must
				// invalidate it or the new file is painted with the old one's tokens.
				server.semtok.delete(uri);
				server.cache.delete(uri);
			}
		} else {
			for (const path of mine) {
				try {
					await server.syncFromDisk(path);
				} catch {
					const known = server.docs.get(pathToFileURL(path).href);
					if (known) known.stale = true;
				}
			}
		}
		server.notifyWatchedFiles(mine.map((path) => ({ path, type })));
		touched += mine.length;
	}
	return touched;
}

/**
 * Snapshot of language-server health for the status bar and the bench script.
 * @returns `{servers, options}`; a server row carries state, progress, counters and cache hits.
 */
export function lspStats() {
	const rows = [];
	for (const server of servers.values()) {
		rows.push({
			root: server.root,
			label: server.label,
			state: server.state,
			message: server.message,
			progress: server.progressLine(),
			command: server.command,
			ageMs: Date.now() - server.createdAt,
			idleMs: Date.now() - server.lastUsed,
			requests: server.requests,
			errors: server.errors,
			cacheHits: server.cacheHits,
			cacheMisses: server.cacheMisses,
			// What the server registered on us, and every server→client call it
			// made — the instrument for noticing a new server's unmet requests.
			// Semantic colouring is invisible when it works; when it does not, the
			// question is always "did we get a legend, and how many tokens".
			semantic: { legend: server.semanticLegendOf() !== null, docs: server.semtok.size },
			registrations: [...server.registrations.keys()],
			calls: Object.fromEntries(server.clientCalls),
			features: featureFlags(server.serverCapabilities, server.registrations),
		});
	}
	return { servers: rows, provision: goplsProvisionState(), options: { goplsCommand: options.goplsCommand, idleMs: idleMs(), maxServers: options.maxServers } };
}

/**
 * Project root for one source file: walk up from its directory to the session
 * cwd looking for the descriptor's markers (go.mod, package.json, pyproject…),
 * so each language server is rooted per real project even when the session
 * opened a parent folder of several repos. Falls back to the cwd.
 */
async function findProjectRoot(filePath, sessionRoot, markers) {
	let dir = dirname(filePath);
	for (;;) {
		for (const marker of markers) {
			try {
				await access(join(dir, marker));
				return dir;
			} catch {}
		}
		if (dir === sessionRoot || dir === "/" || dir === dirname(dir)) return sessionRoot;
		dir = dirname(dir);
	}
}

/**
 * Apply LSP TextEdits to a UTF-16-indexed string. Edits are applied
 * right-to-left so earlier offsets stay valid; an edit that overlaps one
 * already applied is skipped (defensive against non-server-conforming lists).
 */
function applyTextEdits(text, edits) {
	if (!Array.isArray(edits) || edits.length === 0) return text;
	const lines = text.split("\n");
	const starts = [];
	let running = 0;
	for (const ln of lines) {
		starts.push(running);
		running += ln.length + 1;
	}
	const pos = (line, character) => {
		if (line >= lines.length) return text.length;
		return starts[line] + Math.min(Math.max(character, 0), lines[line].length);
	};
	const items = edits
		.map((e) => ({ s: pos(e.range?.start?.line ?? 0, e.range?.start?.character ?? 0), t: pos(e.range?.end?.line ?? 0, e.range?.end?.character ?? 0), n: typeof e.newText === "string" ? e.newText : "" }))
		.filter((it) => it.s <= it.t)
		.sort((a, b) => b.s - a.s || b.t - a.t);
	let out = text;
	let appliedFrom = Infinity;
	for (const it of items) {
		if (it.t > appliedFrom) continue;
		out = out.slice(0, it.s) + it.n + out.slice(it.t);
		appliedFrom = it.s;
	}
	return out;
}

export { servers, serverFor, findProjectRoot, descriptorForPath, LANGUAGE_SERVERS, applyTextEdits, featureFlags, fingerprint, CLIENT_CAPABILITIES, notifyPathsChanged };
