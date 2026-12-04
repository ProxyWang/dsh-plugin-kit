/* ---------------- code snippet generators (Bruno-style "Generate Code") ----------------
 *
 * Pure serializers from a *resolved* request — resolveRequest()'s output with
 * environment variables substituted, params already in the URL and the auth
 * section folded into headers — to runnable client snippets. Because the input
 * is the same record the Timeline shows and the host puts on the wire, the
 * generated code can never disagree with what was actually sent.
 */

import { toCurl } from "./curl.js";
import { requestToBru } from "./brucol.js";

/** Adapt a resolved request back to toCurl's editor-state input (headers are final). */
export function resolvedToCurlRequest(resolved) {
	const req = {
		method: resolved?.method ?? "GET",
		url: resolved?.url ?? "",
		headers: resolved?.headers ?? [],
		bodyType: "none",
	};
	if (resolved?.insecureTls === true) req.insecureTls = true;
	if (Array.isArray(resolved?.multipart)) {
		req.bodyType = "multipart";
		req.formPairs = resolved.multipart.map((f) => ({ name: f.name, value: f.value, enabled: true }));
	} else if (typeof resolved?.body === "string") {
		req.bodyType = "raw";
		req.body = resolved.body;
	}
	return req;
}

/** curl snippet for a resolved request (auth already lives in the headers). */
export function toCurlSnippet(resolved) {
	return toCurl(resolvedToCurlRequest(resolved));
}

/**
 * fetch's `headers` init as a single opts element (one entry per line would
 * break the `",\n"` join). A repeated name takes the pair-list form, because an
 * object literal silently keeps only the last value.
 */
function headersInit(headers) {
	if (headers.length === 0) return "";
	const rows = headers.map((hd) => [String(hd?.name ?? ""), String(hd?.value ?? "")]);
	if (new Set(rows.map(([name]) => name.toLowerCase())).size !== rows.length) return `  headers: ${JSON.stringify(rows)}`;
	return `  headers: {\n${rows.map(([name, value]) => `    ${JSON.stringify(name)}: ${JSON.stringify(value)},`).join("\n")}\n  }`;
}

/** JavaScript (fetch) snippet; mirrors the host's wire request including the timeout signal. */
export function toFetchSnippet(resolved) {
	const req = resolved ?? {};
	const method = String(req.method ?? "GET");
	// fetch rejects a GET/HEAD body with a TypeError and api.send discards the
	// payload before it reaches the wire, so the snippet must not show one.
	const sendsBody = method !== "GET" && method !== "HEAD";
	const hasMultipart = Array.isArray(req.multipart);
	const hasBody = hasMultipart || (typeof req.body === "string" && req.body !== "");
	const multipart = sendsBody && hasMultipart ? req.multipart : null;
	const lines = [];
	if (!sendsBody && hasBody) {
		lines.push(`// ${method} sends no body: the host drops it and fetch would reject it.`, "");
	}
	if (multipart) {
		lines.push("const form = new FormData();");
		for (const f of multipart) lines.push(`form.append(${JSON.stringify(String(f?.name ?? ""))}, ${JSON.stringify(String(f?.value ?? ""))});`);
		lines.push("");
	}
	const opts = [`  method: ${JSON.stringify(method)}`];
	// api.send drops a hand-written Content-Type whenever multipart fields are
	// there: fetch has to generate the boundary that matches the body.
	const headers = (req.headers ?? []).filter((hd) => !hasMultipart || String(hd?.name ?? "").trim().toLowerCase() !== "content-type");
	const headerInit = headersInit(headers);
	if (headerInit !== "") opts.push(headerInit);
	if (multipart) opts.push("  body: form");
	else if (sendsBody && typeof req.body === "string") opts.push(`  body: ${JSON.stringify(req.body)}`);
	if (Number.isFinite(req.timeoutMs) && req.timeoutMs > 0) opts.push(`  signal: AbortSignal.timeout(${req.timeoutMs})`);
	lines.push(`const response = await fetch(${JSON.stringify(String(req.url ?? ""))}, {`);
	lines.push(opts.join(",\n"));
	lines.push("});");
	lines.push("");
	lines.push("console.log(response.status);");
	lines.push("console.log(await response.text());");
	return lines.join("\n");
}

function pyLiteral(value) {
	// JSON string literals are valid Python str literals for our character set
	// (double quotes, \" \\ \n \t \uXXXX escapes all carry over).
	return JSON.stringify(String(value ?? ""));
}

/** Python (requests) snippet; multipart text fields go through `files=` like Bruno's codegen. */
export function toPythonSnippet(resolved) {
	const req = resolved ?? {};
	const lines = ["import requests", ""];
	lines.push(`url = ${pyLiteral(req.url)}`);
	const headers = req.headers ?? [];
	if (headers.length > 0) {
		lines.push("headers = {");
		for (const hd of headers) lines.push(`    ${pyLiteral(hd?.name)}: ${pyLiteral(hd?.value)},`);
		lines.push("}");
	}
	const args = [pyLiteral(req.method ?? "GET"), "url"];
	if (headers.length > 0) args.push("headers=headers");
	if (Array.isArray(req.multipart)) {
		lines.push("files = [");
		for (const f of req.multipart) lines.push(`    (${pyLiteral(f?.name)}, (None, ${pyLiteral(f?.value)})),`);
		lines.push("]");
		args.push("files=files");
	} else if (typeof req.body === "string") {
		lines.push(`data = ${pyLiteral(req.body)}`);
		args.push("data=data");
	}
	if (Number.isFinite(req.timeoutMs) && req.timeoutMs > 0) args.push(`timeout=${Math.max(1, Math.round(req.timeoutMs / 1000))}`);
	// requests' verify=False is the same posture as the panel's TLS override.
	if (req.insecureTls === true) args.push("verify=False");
	lines.push("");
	lines.push(`resp = requests.request(${args.join(", ")})`);
	lines.push("");
	lines.push("print(resp.status_code)");
	lines.push("print(resp.text)");
	return lines.join("\n");
}

/** Menu metadata for the API toolbar's Code popup: id → label + builder. */
export const SNIPPET_KINDS = [
	{ id: "curl", label: "curl", build: toCurlSnippet },
	{ id: "fetch", label: "JavaScript · fetch", build: toFetchSnippet },
	{ id: "python", label: "Python · requests", build: toPythonSnippet },
	// Bruno collection file: keeps {{var}} templates verbatim (the second
	// argument is the raw editor state), so the file stays environment-agnostic.
	{ id: "bru", label: "Bruno · .bru", build: (_resolved, state) => requestToBru(state) },
];
