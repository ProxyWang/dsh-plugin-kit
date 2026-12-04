/**
 * Outbound HTTP for api.send.
 *
 * Node's fetch is the transport: it follows redirects, decodes content
 * encodings and hands out a streamable body. What it cannot do is be told to
 * trust one more CA or to skip verification — undici is not exposed to plugins,
 * and `NODE_EXTRA_CA_CERTS` / `--use-system-ca` are read once at process
 * bootstrap — so a request to an endpoint served with an internal (corporate)
 * certificate dies as `TypeError: fetch failed` with the real reason buried in
 * `error.cause`.
 *
 * Two things follow:
 *  - classifySendError() lifts the buried reason into an actionable message
 *    plus a machine-readable kind, so the panel never shows a bare
 *    "fetch failed" again;
 *  - when the caller asks for a TLS posture fetch cannot express (skip
 *    verification, or trust an extra CA), the request runs through a
 *    node:http(s) client instead and is normalized to the same Response shape
 *    the fetch path returns, so the stream capture and the body cap in
 *    routes.js do not care which transport produced them.
 */

import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** Redirects one request may follow; fetch's own default is 20. */
const MAX_REDIRECTS = 20;

/** Statuses that turn a POST into a read on redirect. */
const REDIRECT_CODES = [301, 302, 303, 307, 308];

/** TLS failures: the certificate chain, or its name, did not validate. */
const TLS_CODES = new Set([
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"SELF_SIGNED_CERT",
	"CERT_UNAUTHENTICATED",
	"CERT_HAS_EXPIRED",
	"CERT_REJECTED",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"UNSUPPORTED_CERTIFICATE",
	"WRONG_VERSION_NUMBER",
]);

/** DNS failures: the host name never became an address. */
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENOTNAME"]);

/** Unreachable failures: the address resolved, nothing answered. */
const REACH_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/** Reset failures: the peer dropped an established connection. */
const RESET_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET"]);

/** Keep-alive agents, one per TLS posture; a CA text is its own posture. */
let insecureAgent = null;
let secureAgent = null;
let plainAgent = null;
const caAgents = new Map();

/** Walk the `cause` chain Node's fetch hides the real reason behind. */
function causeChain(error) {
	const chain = [];
	let node = error;
	for (let depth = 0; node && depth < 6; depth++) {
		chain.push(node);
		node = node.cause;
	}
	return chain;
}

function codeOf(error) {
	return typeof error?.code === "string" ? error.code : "";
}

/** The most specific message in the chain: fetch's own is always "fetch failed". */
function innerMessage(chain) {
	for (const node of chain) {
		const message = String(node?.message ?? "").trim();
		if (message !== "" && message.toLowerCase() !== "fetch failed") return message;
	}
	return "";
}

/**
 * Turn a thrown transport error into `{ kind, message, cause }`.
 *
 * `kind` is a closed set the client branches on: `tls`, `dns`, `unreachable`,
 * `timeout`, `reset`, `network`. The message always names the host and carries
 * the buried reason; a TLS failure also carries the way out, because that is
 * the one failure a caller cannot infer a fix for.
 *
 * @param error - value thrown by fetch or by nodeRequest
 * @param host - host the request was addressed to
 * @param timedOut - whether api.send's own deadline already fired
 */
function classifySendError(error, host, timedOut) {
	const chain = causeChain(error);
	const codes = chain.map(codeOf).filter(Boolean);
	const cause = codes[0] ?? "";
	const detail = innerMessage(chain) || String(error?.name ?? "Error");
	if (timedOut || String(error?.name) === "TimeoutError") {
		return { kind: "timeout", cause, message: `request to ${host} timed out: ${detail}` };
	}
	if (codes.some((code) => TLS_CODES.has(code)) || /certificate|altname|self.signed|ssl routines|expired/i.test(detail)) {
		return {
			kind: "tls",
			cause,
			message: `TLS verification failed for ${host}: ${detail}${cause ? ` [${cause}]` : ""}. `
				+ "Node trusts only its bundled CA store, not the system keychain. "
				+ "Turn on \u201cSkip certificate check\u201d, or start DSH with NODE_EXTRA_CA_CERTS=<internal root CA .pem>.",
		};
	}
	if (codes.some((code) => DNS_CODES.has(code)) || /getaddrinfo|name or service not known/i.test(detail)) {
		return { kind: "dns", cause, message: `could not resolve ${host}: ${detail}${cause ? ` [${cause}]` : ""}` };
	}
	if (codes.some((code) => REACH_CODES.has(code)) || /connection refused|connect timeout|bad port/i.test(detail)) {
		return { kind: "unreachable", cause, message: `could not connect to ${host}: ${detail}${cause ? ` [${cause}]` : ""}` };
	}
	if (codes.some((code) => RESET_CODES.has(code)) || /socket hang up|premature close|reset/i.test(detail)) {
		return { kind: "reset", cause, message: `connection to ${host} dropped mid-request: ${detail}${cause ? ` [${cause}]` : ""}` };
	}
	return { kind: "network", cause, message: `request to ${host} failed: ${detail}${cause ? ` [${cause}]` : ""}` };
}

/** Whether the caller asked for a TLS posture fetch cannot express. */
function needsTlsOverride(body) {
	return body?.insecureTls === true || (typeof body?.caPem === "string" && body.caPem.trim() !== "");
}

function agentFor(secure, insecureTls, caPem) {
	if (!secure) {
		if (!plainAgent) plainAgent = new HttpAgent({ keepAlive: true });
		return plainAgent;
	}
	if (insecureTls) {
		if (!insecureAgent) insecureAgent = new HttpsAgent({ keepAlive: true, rejectUnauthorized: false });
		return insecureAgent;
	}
	if (caPem === "") {
		if (!secureAgent) secureAgent = new HttpsAgent({ keepAlive: true });
		return secureAgent;
	}
	// `ca` replaces the bundled store, so the extra root is merged with it:
	// public sites keep validating while the internal CA becomes trusted.
	let agent = caAgents.get(caPem);
	if (!agent) {
		agent = new HttpsAgent({ keepAlive: true, ca: [...rootCertificates, caPem] });
		if (caAgents.size > 8) caAgents.delete(caAgents.keys().next().value);
		caAgents.set(caPem, agent);
	}
	return agent;
}

/**
 * Encode text fields as a multipart body the way fetch's FormData does, so the
 * override transport does not quietly change what lands on the wire.
 */
function multipartForm(fields) {
	const boundary = `----DSHKit${randomUUID().replace(/-/g, "")}`;
	const parts = (fields ?? []).map(([name, value]) => Buffer.from(
		`--${boundary}\r\nContent-Disposition: form-data; name="${String(name).replace(/"/g, "%22")}"\r\n\r\n${value}\r\n`,
		"utf8",
	));
	parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
	return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Node's `IncomingMessage.headers` → a fetch `Headers` (repeated values kept). */
function toHeaders(raw) {
	const list = new Headers();
	for (const [name, value] of Object.entries(raw ?? {})) {
		if (Array.isArray(value)) for (const one of value) list.append(name, String(one));
		else if (value !== undefined) list.set(name, String(value));
	}
	return list;
}

/** Wrap a response stream in the decoder its Content-Encoding names, if any. */
function decodedStream(res, stream) {
	switch (String(res.headers["content-encoding"] ?? "").toLowerCase().trim()) {
		case "gzip":
		case "x-gzip":
			return stream.pipe(createGunzip());
		case "deflate":
			return stream.pipe(createInflate());
		case "br":
			return stream.pipe(createBrotliDecompress());
		default:
			return stream;
	}
}

/**
 * Perform one request through node:http(s), following redirects, and resolve
 * with a fetch-shaped response (`status`, `statusText`, `headers`, `body`).
 *
 * Aborts and transport failures reject with the original error, `cause` chain
 * intact, so api.send classifies both transports the same way.
 *
 * @param request - `{ method, url, headers, body?, multipart?, insecureTls?, caPem?, signal }`
 */
function nodeRequest(request) {
	const insecureTls = request.insecureTls === true;
	const caPem = typeof request.caPem === "string" ? request.caPem.trim() : "";
	const startUrl = request.url;
	let method = String(request.method ?? "GET").toUpperCase();
	let url = startUrl;
	let body = request.body;
	let multipart = request.multipart;
	let redirects = 0;

	return new Promise((resolvePromise, rejectPromise) => {
		let settled = false;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			rejectPromise(error);
		};
		const succeed = (value) => {
			if (settled) return;
			settled = true;
			resolvePromise(value);
		};

		const step = () => {
			let target;
			try {
				target = new URL(url);
			} catch {
				fail(new Error(`invalid url: ${url}`));
				return;
			}
			const secure = target.protocol === "https:";
			if (!secure && target.protocol !== "http:") {
				fail(new Error("only http(s) URLs are supported"));
				return;
			}
			const headers = {};
			let hasLength = false;
			const crossesOrigin = (() => {
				try {
					return new URL(url).origin !== new URL(startUrl).origin;
				} catch {
					return true; // an unparsable URL never gets credentials
				}
			})();
			// Repeated names must survive: a plain assignment keeps only the last,
			// so two `Cookie` or two `X-Tag` rows were silently merged here while
			// fetch sent both. Node joins an array value with ", " — fetch's form.
			for (const [name, value] of request.headers ?? []) {
				const key = String(name);
				if (key.toLowerCase() === "content-length") hasLength = true;
				// Fetch drops these on a cross-origin redirect. This transport
				// rebuilds headers on every hop, so it must do the same or a 302
				// from an internal endpoint hands the bearer token to another host.
				if (crossesOrigin && /^(authorization|cookie|proxy-authorization)$/i.test(key)) continue;
				const next = String(value);
				headers[key] = key in headers ? (Array.isArray(headers[key]) ? [...headers[key], next] : [headers[key], next]) : next;
			}
			let payload = body;
			if (multipart) {
				const form = multipartForm(multipart);
				payload = form.body;
				// api.send drops any user Content-Type for multipart, so the
				// boundary written here is the one that lands on the wire.
				headers["content-type"] = form.contentType;
			}
			// fetch sends a known-length body with Content-Length; chunked
			// transfer is not equally accepted everywhere, so match it.
			if (payload !== undefined && payload !== null && !hasLength) headers["content-length"] = String(Buffer.byteLength(payload));
			const req = (secure ? httpsRequest : httpRequest)({
				agent: agentFor(secure, insecureTls, caPem),
				method,
				hostname: target.hostname,
				port: target.port || (secure ? 443 : 80),
				path: `${target.pathname}${target.search}`,
				headers,
				signal: request.signal,
				...(secure && insecureTls ? { rejectUnauthorized: false } : {}),
			}, (res) => {
				const location = res.headers.location;
				if (!REDIRECT_CODES.includes(res.statusCode ?? 0) || typeof location !== "string" || location === "") {
					succeed({
						status: res.statusCode ?? 0,
						statusText: res.statusMessage ?? "",
						headers: toHeaders(res.headers),
						body: Readable.toWeb(decodedStream(res, res)),
					});
					return;
				}
				res.resume();
				req.destroy();
				if (redirects >= MAX_REDIRECTS) {
					fail(new Error(`too many redirects (>${MAX_REDIRECTS}) while requesting ${startUrl}`));
					return;
				}
				redirects++;
				try {
					url = new URL(location, url).toString();
				} catch {
					fail(new Error(`invalid redirect target: ${location}`));
					return;
				}
				// 301/302/303 are followed as GET without the body, 307/308 repeat it.
				// Leaving the method as POST here made the same request behave
				// differently depending on whether a TLS override switched the
				// transport: fetch sent GET, this sent a body-less POST.
				if (res.statusCode === 303 || (res.statusCode !== 307 && res.statusCode !== 308)) {
					body = undefined;
					multipart = undefined;
					if (res.statusCode !== 307 && res.statusCode !== 308) method = "GET";
				}
				step();
			});
			req.on("error", fail);
			if (payload !== undefined && payload !== null) req.write(payload);
			req.end();
		};
		step();
	});
}

export { classifySendError, needsTlsOverride, nodeRequest };
