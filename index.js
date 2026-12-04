/**
 * Host half of dsh-plugin-kit.
 *
 * Serves one JSON API prefix `/code-explorer/api` for this package's Client
 * half (private-route pattern: one prefix handler dispatching a route table):
 *
 *   POST fs.list        {cwd, path}   → directory entries (workspace-fenced)
 *   POST fs.read        {cwd, path}   → bounded text (workspace-fenced)
 *   POST git.status     {cwd}         → repo/branch/base/working/branch files/commits
 *   POST git.diff       {cwd, path, scope} → unified diff text for one file
 *   POST lsp.request    {cwd, path, kind, line, col} → definition / implementation /
 *                                       typeDefinition / references / hover results,
 *                                       positions converted to 1-based
 *   POST lsp.diagnostics {cwd, path}  → latest gopls diagnostics for an open doc
 *   POST lsp.status     {cwd}         → {state:'off'|'starting'|'ready'|'error', message}
 *
 * LSP: one lazily-spawned `gopls` process per resolved workspace root, speaking
 * JSON-RPC over stdio. Documents are opened from disk on demand and re-synced
 * when their mtime changes. Servers idle for LSP_IDLE_MS are shut down; all
 * servers die with this plugin's effect.
 */

import { z } from "zod";

import { API_PREFIX } from "./lib/host/constants.js";
import { readJsonBody, sendOk, sendError } from "./lib/host/http.js";
import { ApiError } from "./lib/host/errors.js";
import { textCache } from "./lib/host/fence.js";
import { servers, setLspOptions } from "./lib/host/lsp.js";
import { setProvisionOptions } from "./lib/host/provision.js";
import { routes } from "./lib/host/routes.js";
import { setSkillsRegistry } from "./lib/host/skills.js";
import { stopAllTasks } from "./lib/host/tasks.js";
import { stopAllWatchers } from "./lib/host/watch.js";
import { stopAllStreams } from "./lib/host/streams.js";
import { createBrowserService, browserTool } from "./lib/host/browser.js";
import { createVaultService } from "./lib/host/vault.js";
import { dbRoutes, closeAll as closeAllDb, setDbProfileService } from "./lib/host/db.js";
import { createDbProfileService } from "./lib/host/dbprofiles.js";
import { createToolboxTools } from "./lib/host/tools.js";
import { gitWorktreeRemove, poolPathForLegacy, reclaimArchivedCheckout, reclaimRemovedCheckout } from "./lib/host/worktrees.js";
import { insideFence } from "./lib/host/fence.js";

/** Plugin configuration schema. Fields are read at apply time; changes require
 *  a plugin restart (non-volatile). Users override via cordis.patch.yml.
 *
 *  The Loader validates the entry's `config` through the Standard Schema
 *  protocol (`Config["~standard"].validate`), so this must be a real schema —
 *  a plain descriptor object is not one, and the Host rejects the plugin with
 *  "Cannot read properties of undefined (reading 'validate')". `prefault({})`
 *  keeps an entry that omits `config` valid; the field defaults then fill in. */
export const Config = z.object({
	formatOnSave: z.boolean().default(true).describe("Format Go/TS/JS/Python files on save via the language server."),
	liveRefresh: z.boolean().default(true).describe("Watch the workspace and live-refresh editor, tree and git status."),
	lspIdleMs: z.number().default(1_800_000).describe("Shut down idle LSP servers after this many milliseconds (default 30 minutes; the server is warmed when a file opens)."),
	lspMaxServers: z.number().default(4).describe("Most language-server roots kept resident per language; the least recently used is stopped first (worktrees multiply roots)."),
	goplsCommand: z.string().default("").describe("Go language server to run instead of the provisioned/PATH one: an absolute path to a newer gopls, a vendored build, or a fork. Empty means the plugin's own provisioned gopls."),
	provisionLanguageServers: z.boolean().default(true).describe("Install the Go language server (gopls) into the plugin's cache on first use. Requires the Go toolchain; TypeScript/Python servers ship as package dependencies."),
	apiTimeoutMs: z.number().default(30_000).describe("Default timeout for API workbench requests (1000–120000 ms)."),
	collectionDir: z.string().default("").describe("Workspace-relative .bru collection directory for the API workbench."),
	dbDefaultDriver: z.string().default("sqlite").describe("Default database driver for new connections (sqlite, mysql, postgres)."),
}).prefault({});

/** `http://127.0.0.1:49156` → `127.0.0.1:49156`; an unparsable Origin has no host. */
function originHost(origin) {
	try {
		return new URL(origin).host.toLowerCase();
	} catch {
		return "";
	}
}

/**
 * Whether two `host:port` strings name this same server.
 *
 * `localhost` and `127.0.0.1` are the same listener and the page may be opened by
 * either, so a plain string compare would reject the GUI's own requests whenever
 * the Origin and Host headers spell the loopback address differently.
 */
function sameHost(a, b) {
	const norm = (value) => {
		const text = String(value ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
		if (text === "") return "";
		const at = text.lastIndexOf(":");
		const host = at > 0 && /^\d+$/.test(text.slice(at + 1)) ? text.slice(0, at) : text;
		const port = at > 0 && /^\d+$/.test(text.slice(at + 1)) ? text.slice(at + 1) : "";
		const loop = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
		return `${loop ? "loopback" : host}:${port}`;
	};
	return norm(a) !== "" && norm(a) === norm(b);
}

function apply(ctx, config = {}) {
	// Language-server tuning lives in the LSP module; this is where the plugin's
	// config reaches it (see Config above).
	setLspOptions({ goplsCommand: config.goplsCommand ?? "", idleMs: config.lspIdleMs, maxServers: config.lspMaxServers });
	setProvisionOptions({ auto: config.provisionLanguageServers !== false });
	let browser;
	let vault;
	ctx.inject(["storageDomain"], (storageCtx) => {
		if (!storageCtx.storageDomain) return;
		const instance = createBrowserService(storageCtx.storageDomain);
		browser = instance;
		ctx.effect(() => () => { if (browser === instance) browser = undefined; return instance.close(); }, "toolbox: browser data lifetime");
		const vaultInstance = createVaultService(storageCtx.storageDomain);
		vault = vaultInstance;
		ctx.effect(() => () => { if (vault === vaultInstance) vault = undefined; return vaultInstance.close(); }, "toolbox: api secret vault lifetime");
		// Saved connections: the profile list is storage-backed, its passwords
		// live in the vault created just above.
		const profileInstance = createDbProfileService(storageCtx.storageDomain, vaultInstance);
		ctx.effect(() => () => { setDbProfileService(null); return profileInstance.close(); }, "toolbox: db profiles lifetime");
		setDbProfileService(profileInstance);
		ctx.inject(["tools"], (toolCtx) => {
			if (toolCtx.tools) {
				ctx.effect(() => toolCtx.tools.register(browserTool(instance)), "toolbox: browser bookmarks tool");
				for (const tool of createToolboxTools({ routes, dbRoutes })) {
					ctx.effect(() => toolCtx.tools.register(tool), `toolbox: ${tool.name} tool`);
				}
			}
		});
	});
	ctx.inject(["skills"], (skillsCtx) => {
		setSkillsRegistry(skillsCtx.skills);
	});
	/**
	 * Whether this request may use the private API.
	 *
	 * The Host's `connection` service owns deployment trust and authentication;
	 * ask it first and never infer the policy from flags. Hosts (and tests)
	 * without the service fall back to a loopback Host-header check, so the API
	 * is not open to a non-loopback Host just because the service is missing.
	 * A request with no Host header is not a browser request and is allowed.
	 */
	function callerAllowed(req) {
		const headers = req.headers ?? {};
		const host = headers.host;
		const loopbackHost = typeof host !== "string" || host === ""
			? true
			: ["127.0.0.1", "localhost", "[::1]", "::1"].includes(host.replace(/:\d+$/, "").toLowerCase());
		const connection = typeof ctx.get === "function" ? ctx.get("connection") : undefined;
		if (typeof connection?.requestRejection === "function") {
			let rejection;
			try {
				rejection = connection.requestRejection(req);
			} catch {
				return false;
			}
			if (rejection === undefined) return true;
			// The Host policy authenticates browser sessions. A local CLI caller
			// (curl, an agent shell) carries none of the browser markers: no
			// Origin, no Sec-Fetch-Site, no cookie. Let those through on a loopback
			// Host — this is the documented curl workflow, and a local process can
			// already read the workspace as the user. Browser-shaped requests
			// (any of those headers present) stay under the Host policy, which is
			// what defeats DNS rebinding and cross-site confused deputies.
			const browserShaped = headers.origin !== undefined || headers["sec-fetch-site"] !== undefined || headers.cookie !== undefined;
			return !browserShaped && loopbackHost;
		}
		// No Host policy to ask, so the boundary is ours to draw — and it cannot be
		// "has browser markers": the GUI **is** a browser caller and sends Origin,
		// Sec-Fetch-Site and its session cookie on every single request, so refusing
		// those switched the whole panel surface off. What gets refused is a marker
		// that disagrees with the address being called — a foreign Origin, or a
		// cross-site Sec-Fetch-Site — which is the DNS-rebinding and cross-site-POST
		// shape. Same-origin page traffic and the documented local curl workflow (no
		// browser markers at all) keep working.
		if (!loopbackHost) return false;
		const origin = typeof headers.origin === "string" ? headers.origin : "";
		if (origin !== "" && !sameHost(originHost(origin), String(headers.host ?? ""))) return false;
		const fetchSite = typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"].trim().toLowerCase() : "";
		if (fetchSite !== "" && fetchSite !== "same-origin" && fetchSite !== "none") return false;
		return true;
	}

	ctx.inject(["webServer"], (webCtx) => {
		const webServer = webCtx.webServer;
		ctx.effect(() => {
			const localServers = servers;
			return webServer.register({
				kind: "prefix",
				path: API_PREFIX,
				handler: async (req, res) => {
					if (!callerAllowed(req)) {
						sendError(res, new ApiError("forbidden", "forbidden"));
						return;
					}
					const route = (req.url ?? "/").split("?")[0].slice(API_PREFIX.length + 1);
					// Three owners of the prefix: this package's route table, the two
					// storage-backed endpoints, and the database driver table.
					const known = Object.hasOwn(routes, route) || Object.hasOwn(dbRoutes, route) || route === "browser.data" || route === "vault";
					if (!known) {
						sendError(res, new ApiError("not-found", `unknown route: ${route}`));
						return;
					}
					if (req.method !== "POST") {
						sendError(res, new ApiError("method-error", "POST required"));
						return;
					}
					try {
						const body = await readJsonBody(req);
						if (route === "browser.data" && !browser) throw new ApiError("unavailable", "Browser storage is unavailable in this profile");
						if (route === "vault" && !vault) throw new ApiError("unavailable", "Secret vault is unavailable in this profile");
						let value;
						if (route === "browser.data") value = await browser.execute(body);
						else if (route === "vault") value = await vault.execute(body);
						else if (Object.hasOwn(dbRoutes, route)) value = await dbRoutes[route](body);
						else value = await routes[route](body, { req, res });
						sendOk(res, value);
					} catch (error) {
						sendError(res, error);
					}
				},
			});
		}, "code-explorer: api route");
	});

	// Worktree cleanup. A branch conversation lives in a generated `.worktrees`
	// checkout, and two events end its life: the Session is archived, or the
	// Workspace record that pointed at it is deleted. Both paths take the
	// checkout back and never the branch — see lib/host/worktrees.js.
	ctx.inject(["workspaceRegistry", "sessionQuery", "sessions"], (archiveCtx) => {
		// Compositions without the Workspace/Session providers have nothing to
		// clean up after.
		if (typeof archiveCtx.on !== "function" || typeof archiveCtx.sessions?.get !== "function" || typeof archiveCtx.sessionQuery?.listSessions !== "function" || typeof archiveCtx.workspaceRegistry?.list !== "function") return;
		const registry = archiveCtx.workspaceRegistry;
		/**
		 * Live Workspace records, refreshed from the registry's authoritative
		 * in-memory list on every `workspace` change: a delete frame carries no
		 * value, so the directory a record pointed at only exists here.
		 */
		const snapshot = () => {
			const seen = new Map();
			for (const workspace of registry.list() ?? []) {
				if (typeof workspace?.path !== "string" || workspace.path === "") continue;
				seen.set(String(workspace.id), { id: String(workspace.id), path: workspace.path, sessionIds: (workspace.sessionIds ?? []).map(String) });
			}
			return seen;
		};
		let trackedWorkspaces = snapshot();
		/** Whether a still-registered project owns `path` (not the one being cleaned up). */
		const ownedByOther = (path) => {
			for (const record of trackedWorkspaces.values()) {
				if (record.path === path) return true;
			}
			return false;
		};
		/** Sessions still standing in `checkout`, beyond the ones `released` disowns. */
		const liveElsewhere = async (checkout, released) => {
			const records = await archiveCtx.sessionQuery.listSessions();
			const archived = new Set(registry.archivedSessionIds ?? []);
			return records.some((record) => {
				const other = record.header?.cwd;
				const id = record.header?.id;
				return id !== undefined && !released.has(String(id)) && !archived.has(String(id)) && typeof other === "string" && insideFence(checkout, other);
			});
		};
		const removeCheckout = async (root, checkout) => { await gitWorktreeRemove(root, "", { path: checkout, force: false }); };
		const reclaim = (sessionId) => reclaimArchivedCheckout(sessionId, {
			cwdOf: async (id) => {
				const live = archiveCtx.sessions.get(id);
				if (typeof live?.header?.cwd === "string") return live.header.cwd;
				const records = await archiveCtx.sessionQuery.listSessions();
				return records.find((record) => record.header.id === id)?.header?.cwd;
			},
			referencedByOther: (path) => liveElsewhere(path, new Set([String(sessionId)])),
			ownedByOther,
			remove: removeCheckout,
			// The record a reclaimed checkout belonged to: the one registered on
			// that directory, or the one still naming the legacy path it moved from.
			workspaceAt: async (path) =>
				registry.resolveByPath?.(path) ?? [...trackedWorkspaces.values()].find((record) => poolPathForLegacy(record.path) === path),
			deleteWorkspace: async (workspaceId) => { await registry.delete(workspaceId); },
			archivedIds: new Set(registry.archivedSessionIds ?? []),
		}).catch((error) => {
			archiveCtx.logger?.warn?.("code-explorer: worktree reclaim skipped for %s: %s", sessionId, String(error?.message ?? error));
			return { removed: false, reason: "failed" };
		});
		archiveCtx.effect(() => {
			const off = archiveCtx.on("workspace/session-archived", ({ sessionId }) => { void reclaim(sessionId); });
			return () => { off?.(); };
		}, "code-explorer: worktree archive cleanup");

		// Deleting a project removes only its registration: DSH leaves the folder,
		// the files, and the session histories in place, and there is no
		// workspace-deleted event. The registry's durable writes are visible as
		// `domain/changed`, so the deleted record is picked out of the snapshot.
		const reclaimRemoved = (record) => reclaimRemovedCheckout(record.path, {
			referencedByOther: (path) => liveElsewhere(path, new Set(record.sessionIds)),
			ownedByOther,
			remove: removeCheckout,
		}).catch((error) => {
			archiveCtx.logger?.warn?.("code-explorer: checkout reclaim skipped for %s: %s", record.path, String(error?.message ?? error));
			return { removed: false, reason: "failed" };
		});
		archiveCtx.effect(() => {
			const off = archiveCtx.on("domain/changed", (change) => {
				if (change?.domain !== "workspace" || change?.table !== "workspaces") return;
				const id = String(change.key ?? "");
				const gone = trackedWorkspaces.get(id);
				trackedWorkspaces = snapshot();
				// A record that never appeared here keeps its folder: guessing which
				// directory a removed row stood on is not cleanup. The archive path
				// above lands here too, after it has already removed the checkout.
				if (change.operation !== "deleted" || gone === undefined || trackedWorkspaces.has(id)) return;
				void reclaimRemoved(gone);
			});
			return () => { off?.(); };
		}, "code-explorer: worktree removal cleanup");
	});

	ctx.effect(() => () => {
		for (const server of servers.values()) server.stop("unload");
		servers.clear();
		stopAllWatchers();
		stopAllTasks();
		stopAllStreams();
		textCache.clear();
		closeAllDb();
	}, "code-explorer: servers lifetime");
}

export { apply };
