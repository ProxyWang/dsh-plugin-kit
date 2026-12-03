#!/usr/bin/env node
// A stand-in rust-analyzer for the host suite: no Rust toolchain is needed to
// prove the language-server plumbing. It records the document text it was last
// given (didOpen / didChange) and reports it back inside every hover answer, so
// a test can see whether an unsaved draft actually reached the server, whether a
// repeated draft was skipped, and whether a changed one was re-synced.
//
// It also plays the server side of the editing protocol — completion (with the
// snippet, auto-import and lazy-resolve shapes), code actions (inline edit,
// resolve-backed, command-backed), prepareRename/rename across several files
// including one outside the workspace, inlay hints and signature help — and the
// two reverse requests (`workspace/configuration`, `client/registerCapability`)
// the panel must answer for real. Hover replies are held until the configuration
// answer arrives, so ordering stays deterministic.
let buf = Buffer.alloc(0);
let doc = "";
let docUri = "";
let changes = 0;
let cancelled = 0;
let cfg = "PENDING";
let queued = [];

function send(message) {
	const body = JSON.stringify(message);
	process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
}

function reply(id, result) {
	send({ jsonrpc: "2.0", id, result });
}

function request(id, method, params) {
	send({ jsonrpc: "2.0", id, method, params });
}

function replyBody(id) {
	return reply(id, { contents: JSON.stringify({ doc, changes, cfg }) });
}

/** A placeholder URI for anything asked before the panel opened a document. */
function uri(name) {
	return "file:///tmp/" + name;
}

/**
 * The document under test, and a sibling the server also touches. Both follow the
 * URI the panel actually opened, so a rename's file list lands inside the real
 * workspace instead of an invented path the fence would (rightly) refuse.
 */
const mainUri = () => docUri || uri("src/main.rs");
const otherUri = () => (docUri ? docUri.replace(/main\.rs$/, "other.rs") : uri("src/other.rs"));

function handle(message) {
	const id = message.id;
	const method = message.method;

	if (method === "initialize") {
		reply(id, {
			capabilities: {
				hoverProvider: true,
				completionProvider: { triggerCharacters: [":"], resolveProvider: true },
				signatureHelpProvider: { triggerCharacters: ["("] },
				renameProvider: { prepareProvider: true },
				codeActionProvider: { resolveProvider: true },
				executeCommandProvider: { commands: ["rust-analyzer.expandMacro"] },
				semanticTokensProvider: {
					legend: {
						tokenTypes: ["namespace", "type", "class", "enum", "interface", "struct", "typeParameter", "parameter", "variable", "property", "enumMember", "event", "function", "method", "macro", "keyword", "comment", "string", "number", "regexp", "operator", "decorator"],
						tokenModifiers: ["documentation", "declaration", "definition", "static", "deprecated", "abstract", "async", "modification", "readonly"],
					},
					full: true,
				},
			},
		});
		request(9001, "workspace/configuration", { items: [{ section: "rust-analyzer" }, { section: "rust-analyzer.check.command" }, { section: "not.a.setting" }] });
		request(9002, "client/registerCapability", { registrations: [{ id: "r1", method: "textDocument/inlayHint", registerOptions: {} }] });
		return;
	}

	if (method === "textDocument/didOpen") {
		doc = message.params.textDocument.text;
		docUri = message.params.textDocument.uri;
		changes += 1;
		return;
	}
	if (method === "textDocument/didChange") {
		doc = message.params.contentChanges[0].text;
		changes += 1;
		return;
	}

	if (message.id === 9001 && message.result !== undefined) {
		// The configuration answer is what unblocks any hover that was held back,
		// so the test observes the handshake in a fixed order.
		cfg = message.result;
		for (const held of queued) replyBody(held);
		queued = [];
		return;
	}

	// Semantic tokens: positions are derived from the document the client last sent,
	// so a draft that introduces a symbol must change the answer — the per-version
	// cache is only provably correct if it does. Includes one deliberately invalid
	// legend index to exercise the drop path.
	if (method === "textDocument/semanticTokens/full") {
		const data = [0, 0, 2, 15, 0]; // keyword `fn` at line 1, column 1
		const at = doc.indexOf("marker");
		if (at >= 0) {
			const before = doc.slice(0, at).split("\n");
			const line = before.length - 1;
			const col = before[before.length - 1].length;
			data.push(line, line === 0 ? col : col, 6, 8, 3); // variable `marker`, declaration|definition
		}
		data.push(0, 1, 3, 99, 0); // an index outside the legend, which must be dropped
		return reply(id, { data });
	}

	if (method === "textDocument/hover") {
		if (cfg === "PENDING") {
			queued.push(id);
			return;
		}
		return replyBody(id);
	}

	if (method === "$/cancelRequest") {
		cancelled += 1;
		return;
	}

	// Completion: every shape the client must survive, plus two sync proofs —
	// `detail` counts the document changes this server has seen and how many of its
	// own answers the client cancelled. The reply is delayed on purpose: that is what
	// makes "a newer keystroke supersedes the older request" observable instead of a
	// race that usually passes by luck.
	if (method === "textDocument/completion") {
		const seen = changes;
		setTimeout(() => reply(id, {
			isIncomplete: false,
			itemDefaults: { editRange: { [mainUri()]: [{ start: { line: 1, character: 16 }, end: { line: 1, character: 23 } }] } },
			items: [
				{ label: "println", insertText: "println!($1)", insertTextFormat: 2, kind: 3, detail: "changes:" + seen + " cancelled:" + cancelled },
				{ label: "HashMap", insertText: "HashMap", kind: 7, detail: "std::collections", additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "use std::collections::HashMap;\\n" }] },
				{ label: "lazy", insertText: "lazy", kind: 2, data: { token: "L" } },
				{ label: "x".repeat(400), kind: 1, detail: "y".repeat(500), documentation: "z".repeat(2000) },
			],
		}), 160);
		return;
	}
	if (method === "completionItem/resolve") {
		return reply(id, {
			label: message.params.label,
			detail: "resolved detail",
			documentation: { kind: "markdown", value: "# resolved docs" },
			additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "use resolved::Thing;\n" }],
		});
	}

	if (method === "textDocument/signatureHelp") {
		return reply(id, {
			activeSignature: 0,
			activeParameter: 1,
			signatures: [{ label: "helper(a: i32, b: &str)", parameters: [{ label: [7, 13] }, { label: [15, 22] }] }],
		});
	}

	if (method === "textDocument/inlayHint") {
		return reply(id, [
			{ position: { line: 1, character: 9 }, label: ": String", kind: 3, paddingRight: true },
			{ position: { line: 1, character: 20 }, label: [{ value: "value: " }, { value: "i32" }], kind: 2 },
			{ position: { line: 2, character: 0 }, label: "" },
		]);
	}

	// Code actions: inline edit, resolve-backed, command-backed, and one disabled.
	if (method === "textDocument/codeAction") {
		return reply(id, [
			{ title: "Inline it", kind: "quickfix", isPreferred: true, edit: { changes: { [mainUri()]: [{ range: { start: { line: 1, character: 8 }, end: { line: 1, character: 23 } }, newText: "let x = 1;" }] } } },
			{ title: "Lazy it", kind: "refactor", data: { fix: "lazy" } },
			{ title: "Run it", kind: "source", command: { title: "expand", command: "rust-analyzer.expandMacro" } },
			{ title: "Nope", disabled: { reason: "not applicable" } },
		]);
	}

	if (method === "codeAction/resolve") {
		return reply(id, {
			title: "Lazy it",
			kind: "refactor",
			edit: { changes: { [otherUri()]: [{ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } }, newText: "LAZY" }] } },
		});
	}

	if (method === "workspace/executeCommand") {
		return reply(id, { documentChanges: [{ textDocument: { uri: otherUri(), version: null }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, newText: "XX" }] }] });
	}

	if (method === "textDocument/prepareRename") {
		// Position 99 is the "cannot rename here" case the panel must report.
		if ((message.params.position.line ?? 0) >= 90) return reply(id, null);
		return reply(id, { range: { start: { line: 1, character: 8 }, end: { line: 1, character: 14 } }, placeholder: "marker" });
	}

	if (method === "textDocument/rename") {
		const name = message.params.newName;
		return reply(id, {
			changes: {
				[mainUri()]: [{ range: { start: { line: 1, character: 8 }, end: { line: 1, character: 14 } }, newText: name }],
				[otherUri()]: [
					{ range: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } }, newText: name },
					{ range: { start: { line: 0, character: 10 }, end: { line: 0, character: 12 } }, newText: "()" },
				],
				// Deliberately outside the workspace: the panel must refuse, not write.
				"file:///elsewhere/outside.rs": [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: name }],
			},
		});
	}

	if (id !== undefined) return reply(id, null);
}

process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		const sep = buf.indexOf("\r\n\r\n");
		if (sep < 0) return;
		const match = /Content-Length: (\d+)/i.exec(buf.subarray(0, sep).toString());
		const length = Number(match && match[1]);
		if (buf.length < sep + 4 + length) return;
		const message = JSON.parse(buf.subarray(sep + 4, sep + 4 + length).toString());
		buf = buf.subarray(sep + 4 + length);
		try {
			handle(message);
		} catch (error) {
			process.stderr.write("fake-rust-analyzer: " + String(error && error.stack) + "\n");
		}
	}
});
