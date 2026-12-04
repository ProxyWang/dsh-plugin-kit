/**
 * The editing half of the language-server protocol: the payloads a completion
 * list, a code action, a rename or a set of inlay hints turn into, normalised
 * once here instead of at every call site.
 *
 * Everything in this file is pure, and that is the point: these translations are
 * where an IDE silently goes wrong (an off-by-one against the 0-based protocol,
 * an insertion that lands on the wrong side of a CJK character, a WorkspaceEdit
 * whose file order changes between preview and apply). Being pure makes them
 * testable against the spec's shapes without spawning a server.
 *
 * Positions leave here in the panel's own convention — 1-based line and column,
 * column counted in UTF-16 code units, the same one a textarea caret uses — and
 * no file is ever touched: `fs.applyEdits` is the only writer, and it checks the
 * disk under each edit.
 */

import { fileURLToPath } from "node:url";

/** Largest completion list carried to the client; the server says whether more exist. */
const COMPLETION_LIMIT = 300;
/** Doc/detail text is a tooltip, not a document. */
const DOC_CAP = 600;
const DETAIL_CAP = 240;

/** LSP position → `{ line, col }`, 1-based. */
function positionFrom(position) {
	return { line: (position?.line ?? 0) + 1, col: (position?.character ?? 0) + 1 };
}

/** LSP range → the flat form the panel passes around (a missing end means a point). */
function rangeFrom(range) {
	const start = positionFrom(range?.start);
	const end = positionFrom(range?.end ?? range?.start);
	return { line: start.line, col: start.col, endLine: end.line, endCol: end.col };
}

/** The panel's flat range back to an LSP range (requests going out). */
function rangeParam(range) {
	return {
		start: { line: Math.max(0, (range?.line ?? 1) - 1), character: Math.max(0, (range?.col ?? 1) - 1) },
		end: { line: Math.max(0, (range?.endLine ?? range?.line ?? 1) - 1), character: Math.max(0, (range?.endCol ?? range?.col ?? 1) - 1) },
	};
}

/** Filesystem path from a document URI, or "" when it is not a file URI. */
function pathFromUri(uri) {
	try {
		return fileURLToPath(String(uri));
	} catch {
		return "";
	}
}

/** MarkupContent / MarkedString / string → plain tooltip text. */
function textOf(value) {
	if (typeof value === "string") return value.slice(0, DOC_CAP);
	if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n").slice(0, DOC_CAP);
	if (value && typeof value === "object") return String(value.value ?? "").slice(0, DOC_CAP);
	return "";
}

/**
 * One item's insertion, resolved against `itemDefaults` (the newer wire shape,
 * where the range and the format live on the list instead of the item) and the
 * `InsertReplaceEdit` pair that lets Tab and Enter behave differently.
 *
 * `format` is 1 for plain text and 2 for a snippet; a snippet is inserted by the
 * client's own expander, so nothing here may treat `${1:x}` as literal text.
 */
function insertionOf(item, defaults, docUri) {
	const format = item.textEdit?.insertTextFormat ?? item.insertTextFormat ?? defaults.insertTextFormat ?? 1;
	const edit = item.textEdit ?? defaultTextEdit(item, defaults, docUri);
	if (edit?.insert && edit?.replace) {
		return { insert: rangeFrom(edit.insert), replace: rangeFrom(edit.replace), text: edit.newText ?? item.label ?? "", format };
	}
	if (edit?.range) return { range: rangeFrom(edit.range), text: edit.newText ?? item.label ?? "", format };
	return { range: null, text: typeof item.insertText === "string" ? item.insertText : String(item.label ?? ""), format };
}

/** `itemDefaults.editRange` is either one range or a per-document map of them. */
function defaultTextEdit(item, defaults, docUri) {
	if (!defaults.editRange || item.insertText === undefined) return null;
	let range = null;
	if (defaults.editRange.start) range = defaults.editRange;
	else if (docUri && defaults.editRange[docUri]) {
		const found = defaults.editRange[docUri];
		range = Array.isArray(found) ? found[0] : found;
	}
	return range ? { range, newText: item.insertText } : null;
}

/**
 * `textDocument/completion` → the list the popup renders.
 *
 * A null answer means the request was cancelled by a newer keystroke (see
 * `LspServer.request`), which is reported as an empty, complete list rather than
 * an error: the client has already moved on.
 */
function completionItems(result, docUri) {
	if (result === null) return { items: [], isIncomplete: false, cancelled: true };
	const list = Array.isArray(result) ? { items: result } : (result ?? {});
	const defaults = list.itemDefaults ?? {};
	const items = [];
	const LABEL_CAP = 200;
	for (const item of list.items ?? []) {
		if (!item || (typeof item.label !== "string" && typeof item.insertText !== "string")) continue;
		const insert = insertionOf(item, defaults, docUri);
		const entry = {
			label: String(item.label ?? insert.text).slice(0, LABEL_CAP),
			kind: Number(item.kind ?? 1),
			detail: String(item.detail ?? "").slice(0, DETAIL_CAP),
			doc: textOf(item.documentation),
			sortText: String(item.sortText ?? String(item.label ?? "")),
			filterText: String(item.filterText ?? String(item.label ?? "")),
			preselect: item.preselect === true,
			deprecated: item.tags?.includes(1) === true || item.deprecated === true,
			...insert,
		};
		// `additionalTextEdits` is how auto-import arrives: Go adds the import
		// block, Rust adds a `use`. It must ride with the insertion, never after
		// it, or the two writes race.
		if (Array.isArray(item.additionalTextEdits) && item.additionalTextEdits.length > 0) {
			entry.extra = item.additionalTextEdits.map((edit) => ({ ...rangeFrom(edit.range), text: edit.newText ?? "" }));
		}
		if (item.command?.command) entry.command = String(item.command.command);
		if (item.data !== undefined) entry.data = item.data;
		items.push(entry);
		if (items.length >= COMPLETION_LIMIT) break;
	}
	return { items, isIncomplete: list.isIncomplete === true };
}

/** A resolved completion item: same shape, plus whatever the server filled in. */
function resolvedItem(item, result) {
	if (!result || typeof result !== "object") return item;
	return {
		...item,
		detail: typeof result.detail === "string" ? result.detail.slice(0, DETAIL_CAP) : item.detail,
		doc: result.documentation !== undefined ? textOf(result.documentation) : item.doc,
		extra: Array.isArray(result.additionalTextEdits)
			? result.additionalTextEdits.map((edit) => ({ ...rangeFrom(edit.range), text: edit.newText ?? "" }))
			: item.extra,
	};
}

/**
 * `textDocument/codeAction` → the quick-fix menu.
 *
 * The edit may already be inline (`action.edit`) or hidden behind
 * `codeAction/resolve`, which only works when the server declared
 * `codeActionProvider.resolveProvider` — that is what `canResolve` carries. So
 * the row states exactly what applying it will take, and a command with no edit
 * is reported as unsupported rather than executed blind.
 */
function codeActionList(result, options = {}) {
	const canResolve = options.canResolve === true;
	const actions = [];
	for (const action of Array.isArray(result) ? result : []) {
		if (!action || typeof action.title !== "string") continue;
		const entry = {
			title: action.title,
			kind: String(action.kind ?? ""),
			preferred: action.isPreferred === true,
			disabled: typeof action.disabled?.reason === "string" ? action.disabled.reason : "",
			hasEdit: Boolean(action.edit),
			needsResolve: !action.edit && canResolve && action.data !== undefined,
			command: typeof action.command?.command === "string" ? action.command.command : "",
		};
		if (action.edit) {
			const { files, unsupported } = workspaceEditToFiles(action.edit);
			entry.files = files;
			entry.unsupported = unsupported;
		}
		if (action.data !== undefined) entry.data = action.data;
		actions.push(entry);
	}
	// Preferred first (VS Code's own ordering), then the authored order.
	return { actions: actions.sort((a, b) => Number(b.preferred) - Number(a.preferred)) };
}

/**
 * A `WorkspaceEdit` → per-file edit lists.
 *
 * Both wire shapes exist in the wild (`changes` keyed by URI, and the newer
 * `documentChanges` that can also carry file create/rename/delete operations),
 * and a rename in the wild touches a dozen files, so the order must be stable
 * between the preview and the apply: sorted by path.
 */
function workspaceEditToFiles(edit) {
	const byPath = new Map();
	const unsupported = [];
	const add = (uri, textEdits) => {
		const path = pathFromUri(uri);
		if (path === "") {
			// A URI we cannot read is NOT silently dropped: an edit that vanishes
			// here is a rename that looks applied while a file still names the old
			// symbol. Say which, and let the caller decide.
			unsupported.push(`unreadable uri: ${String(uri).slice(0, 120)}`);
			return;
		}
		const list = (textEdits ?? []).map((item) => ({ ...rangeFrom(item.range), text: item.newText ?? "" }));
		const known = byPath.get(path);
		if (known) known.push(...list);
		else byPath.set(path, list);
	};
	for (const change of Array.isArray(edit?.documentChanges) ? edit.documentChanges : []) {
		if (change?.textDocument && Array.isArray(change.edits)) {
			add(change.textDocument.uri, change.edits);
			continue;
		}
		else if (change?.kind === "rename") unsupported.push(`rename ${pathFromUri(change.oldUri) || String(change.oldUri ?? "")} → ${pathFromUri(change.newUri) || String(change.newUri ?? "")}`);
		else if (change?.kind === "create") unsupported.push(`create ${pathFromUri(change.uri) || String(change.uri ?? "")}`);
		else if (change?.kind === "delete") unsupported.push(`delete ${pathFromUri(change.uri) || String(change.uri ?? "")}`);
		// A TextDocumentEdit missing its `textDocument` (or its edits) used to fall
		// through silently, so the preview said "N edits in M files" while one file's
		// edits had evaporated. The rule this module states for unreadable URIs
		// applies here too: never drop a change without saying so.
		else unsupported.push(`unsupported change${change?.kind ? ` (${change.kind})` : ""} in ${pathFromUri(change?.textDocument?.uri ?? change?.uri) || "an unnamed file"}`);
	}
	for (const [uri, textEdits] of Object.entries(edit?.changes ?? {})) add(uri, textEdits);
	const files = [...byPath.entries()]
		.sort((a, b) => (a[0] < b[0] ? -1 : 1))
		.map(([path, textEdits]) => ({ path, textEdits, hits: textEdits.length }));
	return { files, unsupported };
}

/**
 * `textDocument/inlayHint` → ghost text anchored to positions.
 *
 * Labels are either a string or a span list (a type hint that mixes text and a
 * link); they are joined here because the renderer paints one run.
 */
function inlayHintList(result) {
	const hints = [];
	for (const hint of Array.isArray(result) ? result : []) {
		if (!hint?.position) continue;
		const at = positionFrom(hint.position);
		const label = Array.isArray(hint.label)
			? hint.label.map((part) => String(part?.value ?? "")).join("")
			: String(hint.label ?? "");
		if (label === "") continue;
		hints.push({
			line: at.line,
			col: at.col,
			label: label.slice(0, 80),
			kind: hint.kind === 2 ? "parameter" : hint.kind === 3 ? "type" : "other",
			padLeft: hint.paddingLeft === true,
			padRight: hint.paddingRight === true,
			tooltip: textOf(hint.tooltip),
		});
	}
	return { hints };
}

/**
 * Signature help, flattened for one floating line.
 *
 * Parameter labels are either a `[start, end]` pair of character offsets into the
 * signature string or a plain string; both arrive here as the active parameter's
 * text, which is all the panel highlights.
 */
function signatureList(result) {
	const signatures = (result?.signatures ?? []).map((sig) => {
		const label = String(sig?.label ?? "");
		const parameters = (sig?.parameters ?? []).map((param) => {
			if (Array.isArray(param?.label) && param.label.length === 2) {
				const [from, to] = param.label.map((n) => Number(n) || 0);
				return { text: label.slice(from, to), start: from, end: to };
			}
			return { text: String(param?.label ?? ""), start: -1, end: -1 };
		});
		return { label, documentation: textOf(sig?.documentation), parameters };
	});
	return {
		signatures,
		active: Number(result?.activeSignature ?? 0),
		parameter: Number(result?.activeParameter ?? 0),
	};
}

/**
 * Apply a file's normalised edits to its text, right-to-left.
 *
 * The rule that keeps multi-edit applications (rename + auto-import) from
 * corrupting each other: sort by descending start, and skip any edit whose range
 * overlaps one already applied. Same algorithm as `applyTextEdits`, on the flat
 * edit shape, so both halves of the panel agree.
 */
function applyFlatEdits(text, edits) {
	if (!Array.isArray(edits) || edits.length === 0) return { text, applied: 0 };
	const lines = text.split("\n");
	const starts = [];
	let running = 0;
	for (const line of lines) {
		starts.push(running);
		running += line.length + 1;
	}
	const at = (line, col) => (line > lines.length ? text.length : starts[line - 1] + Math.min(Math.max(col - 1, 0), (lines[line - 1] ?? "").length));
	const items = edits
		.map((edit) => ({ s: at(edit.line ?? 1, edit.col ?? 1), t: at(edit.endLine ?? edit.line ?? 1, edit.endCol ?? edit.col ?? 1), n: typeof edit.text === "string" ? edit.text : "" }))
		.filter((item) => item.s <= item.t)
		.sort((a, b) => b.s - a.s || b.t - a.t);
	let out = text;
	let floor = Infinity;
	let applied = 0;
	for (const item of items) {
		if (item.t > floor) continue;
		out = out.slice(0, item.s) + item.n + out.slice(item.t);
		floor = item.s;
		applied += 1;
	}
	return { text: out, applied };
}

export {
	COMPLETION_LIMIT,
	applyFlatEdits,
	codeActionList,
	completionItems,
	inlayHintList,
	pathFromUri,
	positionFrom,
	rangeFrom,
	rangeParam,
	resolvedItem,
	signatureList,
	workspaceEditToFiles,
};
