/* ---------------- semantic colouring: the server's words over our tokens ----------------
 *
 * The regex tokenizer is a good approximation and it is instant; a language server
 * knows that `Ident` here is a type alias and there is a local variable. When the
 * server's semantic tokens arrive they win on the spans they cover, and everything
 * they do not cover — punctuation, whitespace, a line the tokens have not reached —
 * keeps the approximation. That progressive behaviour is the reason both exist:
 * colour appears on first paint, precision appears when the server catches up, and a
 * file never goes blank because a request failed.
 *
 * Class choice lives here, not on the Host: the wire speaks `macro` and `deprecated`,
 * the panel decides what those look like.
 */

/** Legend type → the class that expresses it in this palette. */
const SEM_CLASS = {
	namespace: "ce-ns",
	type: "ce-type",
	class: "ce-type",
	enum: "ce-type",
	interface: "ce-type",
	struct: "ce-type",
	typeParameter: "ce-param",
	parameter: "ce-param",
	variable: "ce-id",
	property: "ce-prop",
	enumMember: "ce-prop",
	event: "ce-prop",
	function: "ce-fn",
	method: "ce-fn",
	macro: "ce-macro",
	keyword: "ce-kw",
	modifier: "ce-kw",
	comment: "ce-com",
	string: "ce-str",
	number: "ce-num",
	regexp: "ce-str",
	operator: "ce-id",
	decorator: "ce-deco",
	annotation: "ce-deco",
};

/** Classes a click may act on: the identifier-ish ones the jump handler understands. */
const JUMPABLE_CLASS_RE = /^ce-(id|type|kw|fn|ns|macro|prop|param|deco)$/;

/**
 * The class for one semantic type, honouring the modifiers worth showing.
 * @returns a class string, or "" when the type is unknown (keep the regex colour).
 */
export function semanticClass(type, mods) {
	const base = SEM_CLASS[String(type ?? "")];
	if (base === undefined) return "";
	const list = Array.isArray(mods) ? mods : [];
	// Deprecated and abstract are visible in every editor that matters; the rest of
	// the modifier set changes only italics/weight, which this palette cannot
	// express without new fonts.
	const extra = list.includes("deprecated") ? " ce-deprecated" : list.includes("abstract") ? " ce-abstract" : "";
	return base + extra;
}

/**
 * Overlay semantic spans on the tokenizer's runs.
 *
 * Both sides are absolute character offsets here (the regex tokenizer is a full
 * partition of the line, so flattening it once is exact). The merge walks forward
 * with a single cursor: regex colour up to the next span, the span's own class over
 * its characters, repeat. Output is again a full partition of the line — every
 * character in exactly one run — which is what lets the renderer keep its loop, and
 * it never mutates the arrays it was given.
 *
 * @param text - the line.
 * @param runs - `tokenizeLine` output (`{ cls, s }`).
 * @param spans - `lineSpans` output (`{ start, end, type, mods }`).
 * @returns runs of the same shape, semantic where it applies.
 */
export function applySemantic(text, runs, spans) {
	const line = String(text ?? "");
	const list = Array.isArray(runs) ? runs : [];
	const clean = (Array.isArray(spans) ? spans : [])
		.map((span) => ({
			start: Math.max(0, Math.min(Number(span?.start ?? 0), line.length)),
			end: Math.max(0, Math.min(Number(span?.end ?? span?.start ?? 0), line.length)),
			cls: semanticClass(span?.type, span?.mods),
		}))
		.filter((span) => span.end > span.start && span.cls !== "")
		.sort((a, b) => a.start - b.start);
	if (clean.length === 0) return list;

	const flat = [];
	let at = 0;
	for (const run of list) {
		const s = String(run.s ?? "");
		// startCol and word ride along: the renderer derives the click payload
		// (`data-ce-c`, `data-ce-w`) from them, and dropping them silently turns every
		// semantic line into a jump request against column 1.
		flat.push({ start: at, end: at + s.length, cls: run.cls ?? "", startCol: run.startCol, word: run.word });
		at += s.length;
	}

	const out = [];
	// Pieces are emitted exactly as painted, never merged: merging two adjacent runs
	// of one class would give the result a `startCol`/`word` pair that belongs to only
	// one of them, and the click payload is built from that pair.
	const push = (cls, s, startCol, word) => {
		if (s !== "") out.push({ cls, s, startCol, word });
	};

	/** A jump target is a whole identifier; punctuation and fragments are not. */
	const spanWord = (text) => (/^[A-Za-z_$][\w$]*$/.test(text) ? text : "");

	let cursor = 0;
	let fi = 0;
	/** Paint the regex colours in [from, to), leaving a run that continues past `to` in place. */
	const paint = (from, to) => {
		let pos = from;
		while (pos < to && fi < flat.length) {
			while (fi < flat.length && flat[fi].end <= pos) fi += 1;
			if (fi >= flat.length) break;
			const seg = flat[fi];
			const start = Math.max(pos, seg.start);
			const end = Math.min(to, seg.end);
			if (end > start) {
				const piece = line.slice(start, end);
				// A piece that is the whole run keeps that run's word; a fragment can
				// only claim the text it actually covers.
				const word = start === seg.start && end === seg.end ? seg.word ?? "" : spanWord(piece);
				push(seg.cls, piece, (seg.startCol ?? seg.start + 1) + (start - seg.start), word);
			}
			pos = Math.max(pos, end);
			if (seg.end <= pos) fi += 1;
		}
		if (pos < to) push("", line.slice(pos, to), pos + 1, ""); // regex gaps stay plain text
	};

	for (const span of clean) {
		if (span.end <= cursor) continue; // fully inside an already-painted token
		const start = Math.max(span.start, cursor);
		paint(cursor, start);
		const piece = line.slice(start, span.end);
		push(span.cls, piece, start + 1, spanWord(piece));
		cursor = span.end;
	}
	paint(cursor, line.length);
	return out;
}

/** Whether a rendered class should carry the click-to-jump affordance. */
export function isJumpableClass(cls) {
	return JUMPABLE_CLASS_RE.test(String(cls ?? "").split(" ")[0]);
}

/**
 * The panel's `{ col, len }` tokens (1-based, from `lsp.semanticTokens`) into the
 * absolute offsets this module works with. Kept here so the wire shape is converted in
 * exactly one place.
 */
export function toSpans(tokens) {
	if (!Array.isArray(tokens)) return [];
	return tokens.map((token) => {
		const start = Math.max(0, (Number(token?.col) || 1) - 1);
		return { start, end: start + Math.max(0, Number(token?.len) || 0), type: token?.type, mods: token?.mods };
	});
}
