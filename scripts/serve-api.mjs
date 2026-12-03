#!/usr/bin/env node
/**
 * Serve this plugin's Host API on a real HTTP server, out of process.
 *
 * Why: the plugin is installed as a link to this directory, so `lib/host/**`
 * changes only take effect after the Host restarts that plugin row. The live
 * surface therefore lags the working tree by exactly one restart — the wrong thing
 * to be debugging at. This mounts the same route table the plugin registers,
 * through the same `index.js` entry, the same body parser and the same error
 * envelope and status mapping, so `scripts/smoke-editing.mjs` (or hand-run `curl`)
 * can verify wire behaviour for code that is not live yet.
 *
 * It is a development tool: loopback only, no authentication beyond the Host's own
 * admission check, and it exits with the caller.
 *
 *   node scripts/serve-api.mjs --port 49999
 *   node scripts/smoke-editing.mjs --base http://127.0.0.1:49999
 */

import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const portIndex = process.argv.indexOf("--port");
const port = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 49999;
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
	console.error("usage: node scripts/serve-api.mjs [--port N]");
	process.exit(2);
}

let handler = null;
const cleanups = [];
const ctx = {
	inject(names, cb) {
		cb(ctx);
	},
	effect(fn) {
		try {
			const dispose = fn();
			// Keep the disposer: without it this dev server would leave every
			// language server and task child process it started running after exit.
			if (typeof dispose === "function") cleanups.push(dispose);
		} catch (error) {
			console.error("effect failed:", String(error?.message ?? error));
		}
		return () => {};
	},
	tools: { register: () => () => {} },
	skills: null,
	storageDomain: null,
	connection: null,
	webServer: {
		register(route) {
			const found = route?.handler ?? route?.default ?? route?.all ?? null;
			if (typeof found !== "function") throw new Error(`registered route carries no handler: ${Object.keys(route ?? {}).join(",")}`);
			handler = found;
			return () => {};
		},
	},
};

const entry = await import(pathToFileURL(resolve(here, "..", "index.js")).href);
const apply = entry.default?.apply ?? entry.apply;
if (typeof apply !== "function") {
	console.error("index.js exports no apply(ctx)");
	process.exit(2);
}
apply(ctx);
if (handler === null) {
	console.error("the plugin registered no route — check the webServer.register shape");
	process.exit(2);
}

const server = createServer((req, res) => {
	void Promise.resolve(handler(req, res)).catch((error) => {
		if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
	});
});
server.listen(port, "127.0.0.1", () => {
	console.log(`toolbox API on http://127.0.0.1:${port}/code-explorer/api`);
});
const stop = () => {
	for (const dispose of cleanups.reverse()) {
		try {
			dispose();
		} catch { /* a half-closed dev server is still a closed one */ }
	}
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
