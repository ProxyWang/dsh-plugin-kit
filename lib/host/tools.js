/** Agent tools for the toolbox: API request, git review, skills management.
 *
 * Each tool wraps an existing Host route so the UI and the agent share one
 * code path (DSH user-actions pattern). Parameters mirror the UI's inputs;
 * results are JSON-serializable strings the model can reason about.
 */

import { z } from "zod";

import { isReadOnly } from "./db/sql.js";

const sqlSafe = z.string().max(64 * 1024);

export function createToolboxTools({ routes, dbRoutes }) {
	return [
		{
			name: "api_request",
			description: "Send an HTTP request through the toolbox API workbench. Supports GET/POST/PUT/DELETE/PATCH with headers, body, auth and environment variable substitution. Returns status, headers, body (truncated) and timing; a failed exchange returns `error` plus `errorKind` (tls | dns | unreachable | timeout | reset | network) instead of a bare \"fetch failed\", and errorKind \"tls\" can be retried with insecureTls.",
			parameters: {
				method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"], required: true },
				url: { type: "string", description: "Full URL including query string. {{var}} placeholders are resolved from the active environment.", required: true },
				headers: { type: "array", description: "Array of {name, value} header objects.", items: { type: "object" } },
				body: { type: "string", description: "Request body for POST/PUT/PATCH." },
				bodyType: { type: "string", enum: ["none", "raw", "form", "multipart"] },
				auth: { type: "object", description: "{mode:'bearer'|'basic', token?, user?, pass?}" },
				timeoutMs: { type: "number", description: "Timeout in ms (1000–120000). Default 30000." },
				insecureTls: { type: "boolean", description: "Skip TLS certificate verification, for an endpoint served with an internal or self-signed CA (Node does not read the system keychain). Only for a host you trust; retry with this after errorKind \"tls\"." },
				envVars: { type: "array", description: "Environment variables [{name,value}] for {{var}} substitution.", items: { type: "object" } },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				// The panel turns {auth, bodyType} into wire headers/body in
				// reqmodel.resolveRequest(); tools bypass that module, so do the same
				// conversion here or a bearer token is silently never sent.
				const headers = Array.isArray(args.headers)
					? args.headers.filter((hd) => hd && typeof hd.name === "string" && hd.name.trim() !== "").map((hd) => ({ name: hd.name.trim(), value: String(hd.value ?? "") }))
					: [];
				const auth = args.auth ?? {};
				if (auth.mode === "bearer" && String(auth.token ?? "").trim() !== "") {
					const i = headers.findIndex((hd) => hd.name.toLowerCase() === "authorization");
					const row = { name: "Authorization", value: `Bearer ${String(auth.token).trim()}` };
					if (i < 0) headers.push(row); else headers[i] = row;
				} else if (auth.mode === "basic" && (String(auth.user ?? "") !== "" || String(auth.pass ?? "") !== "")) {
					const encoded = Buffer.from(`${auth.user ?? ""}:${auth.pass ?? ""}`, "utf8").toString("base64");
					const i = headers.findIndex((hd) => hd.name.toLowerCase() === "authorization");
					const row = { name: "Authorization", value: `Basic ${encoded}` };
					if (i < 0) headers.push(row); else headers[i] = row;
				}
				const bodyType = args.bodyType ?? "none";
				let body = typeof args.body === "string" ? args.body : "";
				const pairs = String(args.body ?? "").split("&").filter(Boolean).map((pair) => {
					const at = pair.indexOf("=");
					return [at < 0 ? pair : pair.slice(0, at), at < 0 ? "" : pair.slice(at + 1)];
				});
				let multipart = null;
				if (bodyType === "form") {
					body = new URLSearchParams(pairs).toString();
					const i = headers.findIndex((hd) => hd.name.toLowerCase() === "content-type");
					if (i < 0) headers.push({ name: "Content-Type", value: "application/x-www-form-urlencoded" });
				} else if (bodyType === "multipart") {
					multipart = pairs.map(([name, value]) => ({ name, value }));
					body = "";
				}
				const bodyObj = {
					method: args.method,
					url: args.url,
					headers,
					body,
					...(multipart ? { multipart } : {}),
					timeoutMs: Number(args.timeoutMs) || 30000,
					...(args.insecureTls === true ? { insecureTls: true } : {}),
				};
				if (Array.isArray(args.envVars) && args.envVars.length > 0) {
					const map = new Map(args.envVars.filter((v) => v?.name).map((v) => [v.name, String(v.value ?? "")]));
					const fill = (text) => String(text ?? "").replace(/\{\{(\w+)\}\}/g, (_, k) => map.get(k) ?? `{{${k}}}`);
					bodyObj.url = fill(bodyObj.url);
					bodyObj.headers = bodyObj.headers.map((h) => ({ ...h, value: fill(h.value) }));
					bodyObj.body = fill(bodyObj.body);
					if (Array.isArray(bodyObj.multipart)) bodyObj.multipart = bodyObj.multipart.map((f) => ({ ...f, value: fill(f.value) }));
				}
				const res = await routes["api.send"](bodyObj, {});
				if (res.streaming === true) {
					// The event stream is polled through routes that exist only for the
					// panel. This tool has no way to follow it, so it must stop what it
					// started and say so, rather than returning an empty body and leaking
					// an open upstream connection.
					await routes["api.streamStop"]({ id: res.id }).catch(() => null);
					return { data: JSON.stringify({ status: res.status, statusText: res.statusText, headers: res.headers, streaming: true, body: "", note: "the response is an event stream; this tool reads it no further, and the stream was closed" }) };
				}
				const truncated = res.text && res.text.length > 4096 ? res.text.slice(0, 4096) + "\n…[truncated]" : res.text ?? "";
				return { data: JSON.stringify({ status: res.status, statusText: res.statusText, ms: res.ms, size: res.size, headers: res.headers, body: truncated, error: res.error, errorKind: res.errorKind, errorCause: res.errorCause }) };
			},
		},
		{
			name: "db_describe",
			description: "List the database connections the toolbox has open and describe their schema (databases, tables/views, columns, primary keys). Call this before writing SQL so column and table names are real, not guessed.",
			parameters: {
				connection: { type: "string", description: "Connection id to describe. Omit to list every open connection." },
				table: { type: "string", description: "Only describe this table (implies a connection)." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const open = await dbRoutes["db.connections"]();
				if (!open || open.length === 0) {
					return { data: JSON.stringify({ error: "no database connection is open — open one in the toolbox database panel first" }) };
				}
				const id = String(args.connection ?? "") || open[0].id;
				const known = open.find((entry) => entry.id === id);
				if (!known) return { data: JSON.stringify({ error: `unknown connection: ${id}`, connections: open.map((entry) => ({ id: entry.id, driver: entry.driver, label: entry.label })) }) };
				if (typeof args.table === "string" && args.table !== "") {
					const columns = await dbRoutes["db.columns"]({ id, table: args.table });
					return { data: JSON.stringify({ connection: { id, driver: known.driver, label: known.label }, table: args.table, columns }) };
				}
				const schema = await dbRoutes["db.schema"]({ id });
				// Tables and columns are the useful part; indexes would swamp the model.
				const compact = {
					connection: { id, driver: known.driver, label: known.label },
					current: schema?.current ?? "",
					databases: (schema?.databases ?? []).map((database) => ({
						name: database.name,
						tables: (database.tables ?? []).map((table) => ({
							name: table.name,
							kind: table.kind,
							columns: (table.columns ?? []).map((column) => `${column.name} ${column.type}${column.primaryKey ? " PK" : ""}${column.nullable === false ? " NOT NULL" : ""}`),
						})),
					})),
				};
				return { data: JSON.stringify(compact) };
			},
		},
		{
			name: "db_query",
			description: "Run a read-only SQL statement against an open toolbox database connection and return the rows. Use db_describe first to learn the schema. Writes (INSERT/UPDATE/DELETE/DDL) are refused: this tool is for reading.",
			parameters: {
				sql: { type: "string", description: "A single SELECT / WITH / SHOW / DESCRIBE / EXPLAIN / PRAGMA statement.", required: true },
				connection: { type: "string", description: "Connection id from db_describe. Omit to use the first open connection." },
				limit: { type: "number", description: "Maximum rows to return (1–1000, default 200)." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const sql = String(args.sql ?? "").trim();
				if (sql === "") return { data: JSON.stringify({ error: "the statement is empty" }) };
				// Statement-aware, not first-word-aware: a leading SELECT did not stop
				// `; DROP TABLE` from running, and a WITH ... DELETE CTE is a write.
				if (!isReadOnly(sql)) {
					return { data: JSON.stringify({ error: "exactly one read-only statement is allowed here (SELECT / WITH / SHOW / DESCRIBE / EXPLAIN / PRAGMA); no semicolons, no data-changing CTEs" }) };
				}
				const open = await dbRoutes["db.connections"]();
				if (!open || open.length === 0) {
					return { data: JSON.stringify({ error: "no database connection is open — open one in the toolbox database panel first" }) };
				}
				const id = String(args.connection ?? "") || open[0].id;
				const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 1000);
				const res = await dbRoutes["db.query"]({ id, sql, limit });
				// `truncated` and `hasMore` are set by different rungs of the ladder;
				// reading only the first told the model a cut-off table was complete.
				return { data: JSON.stringify({ connection: id, columns: res.columns, rows: res.rows, truncated: res.truncated === true || res.hasMore === true, ms: res.ms, changes: res.changes }) };
			},
		},
		{
			name: "git_review",
			description: "Review git repository state: status (branch, staged/working/untracked files), diff for a file or scope, branch list, commit log, or blame. Read-only — never mutates the repo.",
			parameters: {
				action: { type: "string", enum: ["status", "diff", "branches", "log", "blame"], required: true },
				cwd: { type: "string", description: "Workspace directory.", required: true },
				path: { type: "string", description: "File path for diff/blame." },
				scope: { type: "string", enum: ["working", "staged", "branch", "commit"] },
				repo: { type: "string", description: "Repo root hint for multi-repo workspaces." },
				limit: { type: "number", description: "Max commits for log action. Default 20." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const cwd = String(args.cwd ?? "");
				if (args.action === "status") {
					const res = await routes["git.status"]({ cwd, repo: args.repo });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "diff") {
					const res = await routes["git.diff"]({ cwd, path: args.path ?? "", scope: args.scope ?? "working", repo: args.repo });
					const diff = res.diff ?? "";
					const truncated = diff.length > 8192 ? diff.slice(0, 8192) + "\n…[truncated]" : diff;
					return { data: JSON.stringify({ ...res, diff: truncated }) };
				}
				if (args.action === "branches") {
					const res = await routes["git.branches"]({ cwd, repo: args.repo });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "log") {
					// The declared `limit` has to bound the answer: git.status returns up
					// to GIT_LOG_CAP commits, and an ignored parameter means a model asked
					// for 20 lines and received 200.
					const raw = Number(args.limit);
					const n = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 200) : 20;
					if (args.path) return { data: JSON.stringify(await routes["git.history"]({ cwd, path: String(args.path), limit: n, repo: args.repo })) };
					const status = await routes["git.status"]({ cwd, repo: args.repo });
					const all = status.commits ?? [];
					return { data: JSON.stringify({ commits: all.slice(0, n), total: all.length, truncated: all.length > n, branch: status.branch }) };
				}
				if (args.action === "blame") {
					const res = await routes["git.blame"]({ cwd, path: args.path ?? "", repo: args.repo });
					return { data: JSON.stringify(res) };
				}
				return { data: JSON.stringify({ error: `unknown action: ${args.action}` }) };
			},
		},
		{
			// Deliberately NOT definition/references/hover: DSH ships those as the
			// `lsp` tool (ctx.lsp). These two need the toolbox's own language-server
			// session — an outline and a workspace-wide symbol query are not in it.
			name: "code_symbols",
			description: "Structural code questions the plain text tools cannot answer: list the symbols declared in one file (outline: functions, types, methods with line numbers), or find a symbol across the whole workspace by (fuzzy) name via the language server's workspace index. Languages: Go, Rust, TypeScript/JavaScript, Python, when the matching server is installed.",
			parameters: {
				action: { type: "string", enum: ["outline", "workspace"], required: true },
				cwd: { type: "string", description: "Workspace directory.", required: true },
				path: { type: "string", description: "File for `outline`; also narrows `workspace` to that file's language." },
				query: { type: "string", description: "Symbol name or fuzzy prefix for the `workspace` action." },
				limit: { type: "number", description: "Max results. Default 60." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const cwd = String(args.cwd ?? "");
				const path = String(args.path ?? "");
				const limit = Math.max(1, Math.min(Number(args.limit) || 60, 200));
				if (args.action === "outline") {
					if (path === "") return { data: JSON.stringify({ error: "path is required for the outline action" }) };
					const res = await routes["lsp.request"]({ cwd, path, kind: "symbol", line: 1, col: 1 });
					const symbols = (res.symbols ?? []).slice(0, limit);
					return { data: JSON.stringify({ path, symbols, note: res.note, status: res.status?.state }) };
				}
				if (args.action === "workspace") {
					const query = String(args.query ?? "");
					if (query === "") return { data: JSON.stringify({ error: "query is required for the workspace action" }) };
					const res = await routes["lsp.workspaceSymbol"]({ cwd, query, path: path || undefined });
					return { data: JSON.stringify({ query, symbols: (res.symbols ?? []).slice(0, limit), note: res.note, status: res.status?.state }) };
				}
				return { data: JSON.stringify({ error: `unknown action: ${args.action}` }) };
			},
		},
		{
			name: "code_edit_preview",
			description: "Show what a language-server edit WOULD change, without changing anything: the files and edit counts for renaming a symbol, or the quick-fix / source-action menu (organize imports, add import, generate code) available at a position. Use it before editing a symbol that exists in several files, so the plan is known instead of guessed. Apply the returned `files` with the toolbox route POST fs.applyEdits (it aborts the whole batch if any file moved on disk).",
			parameters: {
				cwd: { type: "string", description: "Workspace directory.", required: true },
				path: { type: "string", description: "File the position is in.", required: true },
				line: { type: "number", description: "1-based line.", required: true },
				col: { type: "number", description: "1-based column (UTF-16 units).", required: true },
				action: { type: "string", enum: ["rename", "actions", "organizeImports"], required: true },
				newName: { type: "string", description: "Required for action=rename." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const cwd = String(args.cwd ?? "");
				const path = String(args.path ?? "");
				const line = Number(args.line) || 1;
				const col = Number(args.col) || 1;
				if (args.action === "actions") {
					const res = await routes["lsp.codeActions"]({ cwd, path, line, col });
					return { data: JSON.stringify({ actions: (res.actions ?? []).map((action) => ({ title: action.title, kind: action.kind, preferred: action.preferred, hasEdit: action.hasEdit })), token: res.token, status: res.status?.state }) };
				}
				if (args.action === "rename") {
					const newName = String(args.newName ?? "").trim();
					if (newName === "") return { data: JSON.stringify({ error: "newName is required for the rename action" }) };
					const res = await routes["lsp.edit"]({ cwd, path, kind: "rename", line, col, newName });
					return { data: JSON.stringify({ files: res.files ?? [], unsupported: res.unsupported ?? [], notRenameable: res.notRenameable === true, note: res.note, status: res.status?.state }) };
				}
				// organize imports is one specific source action, looked up by kind so a
				// caller does not have to know the token/index protocol.
				const menu = await routes["lsp.codeActions"]({ cwd, path, line, col });
				const index = (menu.actions ?? []).findIndex((action) => action.kind.includes("organizeImports") || /import/i.test(action.title));
				if (index < 0) return { data: JSON.stringify({ files: [], unsupported: ["no organize-imports action here"], note: menu.note }) };
				const res = await routes["lsp.edit"]({ cwd, path, kind: "codeAction", token: menu.token, index });
				return { data: JSON.stringify({ files: res.files ?? [], unsupported: res.unsupported ?? [], status: res.status?.state }) };
			},
		},
		{
			name: "doc_save",
			// This description IS the convention: the plugin cannot intercept where a
			// document gets written, so the tool has to say plainly where it belongs.
			description: "Move a finished document artifact OUT of the repository and into this workspace's data space, then report its new path. Use it for every document you produce — .docx/.xlsx/.pptx/.pdf and their .doc/.xls/.ppt/.odt/.ods/.odp variants, plus plain-text deliverables: a report as .md, an export as .csv, notes as .txt. A deliverable is not source code, and left in the workspace it pollutes the repository and shows up in git status. Write the file wherever is convenient, then call this to relocate it — the file is MOVED, not copied. The data space is per-workspace, survives sessions, and never overwrites an existing file. A file git already tracks is refused: that one is repository content (a README, a doc, a fixture) and belongs to the repo.",
			parameters: {
				cwd: { type: "string", description: "Workspace directory.", required: true },
				path: { type: "string", description: "The document to move, relative to the workspace.", required: true },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const cwd = String(args.cwd ?? "");
				const path = String(args.path ?? "");
				try {
					const res = await routes["dataspace.save"]({ cwd, path });
					return { data: JSON.stringify({ moved: true, from: res.from, to: res.to, size: res.size, note: "the file now lives in the data space; quote `to` when referring to it" }) };
				} catch (error) {
					// A refusal must explain itself: a tracked file needs `git rm`, and a
					// non-document was probably not meant for the data space at all.
					return { data: JSON.stringify({ moved: false, error: String(error?.message ?? error), code: error?.code ?? "internal" }) };
				}
			},
		},
		{
			name: "skills_manage",
			description: "List, read, create, write or delete agent skills. Project skills live under .agents/skills or .dsh/skills; user skills under ~/.agents/skills or ~/.dsh/skills. Bundled and registry skills are read-only.",
			parameters: {
				action: { type: "string", enum: ["list", "read", "create", "write", "delete"], required: true },
				cwd: { type: "string", description: "Workspace directory.", required: true },
				name: { type: "string", description: "Skill name for create (kebab-case)." },
				path: { type: "string", description: "Skill file path for read/write/delete." },
				content: { type: "string", description: "SKILL.md content for write/create." },
				scope: { type: "string", enum: ["project", "user"], description: "Where to create: project (.agents/skills) or user (~/.agents/skills)." },
			},
			output: { schema: { type: "object", properties: { data: { type: "string", required: true } }, additionalProperties: false }, render: (_args, value) => [{ type: "text", text: value.data }] },
			async execute(args) {
				const cwd = String(args.cwd ?? "");
				if (args.action === "list") {
					const res = await routes["skills.list"]({ cwd });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "read") {
					const res = await routes["skills.read"]({ cwd, path: args.path ?? "" });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "create") {
					const res = await routes["skills.create"]({ cwd, name: args.name ?? "", scope: args.scope ?? "project" });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "write") {
					const res = await routes["skills.write"]({ cwd, path: args.path ?? "", content: args.content ?? "" });
					return { data: JSON.stringify(res) };
				}
				if (args.action === "delete") {
					const res = await routes["skills.delete"]({ cwd, path: args.path ?? "" });
					return { data: JSON.stringify(res) };
				}
				return { data: JSON.stringify({ error: `unknown action: ${args.action}` }) };
			},
		},
	];
}