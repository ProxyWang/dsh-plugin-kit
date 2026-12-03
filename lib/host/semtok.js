/**
 * `textDocument/semanticTokens` decoding.
 *
 * The server sends a flat array of 5-tuples — (deltaLine, deltaStartChar, length,
 * tokenType, tokenModifiers) — where every position is **relative to the previous
 * token**, and the type/modifier numbers are indices into the legend it declared in
 * its `initialize` result. Decoding is pure arithmetic, and it is the kind of
 * arithmetic that silently miscolours a file when off by one, so it lives here on its
 * own with vectors taken from what gopls and rust-analyzer actually emit.
 *
 * Output is in the panel's coordinates (1-based line and column, UTF-16 units) and
 * carries the legend's *names*, not classes: which colour a "macro" or a "deprecated
 * method" gets is the renderer's decision, not the protocol reader's.
 *
 * Malformed input never throws. A truncated 5-tuple, an index outside the legend, a
 * non-finite delta: the affected token is dropped and counted, because losing one
 * token's colour is a cosmetic bug while throwing at this layer would take the whole
 * view down.
 */

/** Hard ceiling on tokens per document; a huge file streams its colour, not its AST. */
const TOKEN_CAP = 40_000;

/** What the server said it can send, normalised once at handshake time. */
function semanticLegend(capabilities) {
	const provider = capabilities?.semanticTokensProvider;
	if (!provider || typeof provider !== "object") return null;
	const legend = provider.legend ?? {};
	const types = Array.isArray(legend.tokenTypes) ? legend.tokenTypes : [];
	const modifiers = Array.isArray(legend.tokenModifiers) ? legend.tokenModifiers : [];
	if (types.length === 0) return null;
	return {
		types,
		modifiers,
		full: provider.full === true || (provider.full && typeof provider.full === "object"),
		delta: typeof provider.full === "object" && provider.full.delta === true,
	};
}

/**
 * Decode a token stream.
 *
 * @param data - the `SemanticTokens.data` array (relative 5-tuples).
 * @param legend - {@link semanticLegend} for that server.
 * @returns `{ tokens, dropped, truncated }` — tokens sorted by document position,
 *   each `{ line, col, len, type, mods }` with 1-based line/col.
 */
function decodeTokens(data, legend) {
	const tokens = [];
	let dropped = 0;
	if (!Array.isArray(data) || !legend || legend.types.length === 0) return { tokens, dropped, truncated: false };
	let line = 0; // 0-based, as the protocol counts
	let char = 0; // 0-based column of the previous token's start on the current line
	for (let i = 0; i + 4 < data.length; i += 5) {
		const dLine = data[i];
		const dChar = data[i + 1];
		const length = data[i + 2];
		const typeIndex = data[i + 3];
		const modifiers = data[i + 4];
		if (!Number.isInteger(dLine) || !Number.isInteger(dChar) || !Number.isInteger(length) || dLine < 0 || dChar < 0 || length <= 0) {
			// The stream is positional: once a delta is unusable everything after it
			// lands somewhere arbitrary, so stop rather than paint noise.
			return { tokens, dropped: dropped + (data.length - i) / 5, truncated: false };
		}
		if (dLine > 0) {
			line += dLine;
			char = dChar;
		} else {
			char += dChar;
		}
		const type = legend.types[typeIndex];
		if (typeof type !== "string") {
			dropped += 1;
			continue; // an index outside the legend is the server's problem, not ours
		}
		const mods = [];
		if (Number.isInteger(modifiers) && modifiers > 0) {
			for (let m = 0; m < legend.modifiers.length && (1 << m) <= modifiers; m++) {
				if ((modifiers & (1 << m)) !== 0) mods.push(legend.modifiers[m]);
			}
		}
		tokens.push({ line: line + 1, col: char + 1, len: length, type, mods });
		if (tokens.length >= TOKEN_CAP) return { tokens, dropped, truncated: true };
	}
	// A trailing partial tuple is dropped, not guessed at.
	if (data.length % 5 !== 0) dropped += 1;
	return { tokens, dropped, truncated: false };
}

/** Group a decoded stream by line, so a renderer can look up one row in O(1). */
function tokensByLine(tokens) {
	const byLine = new Map();
	for (const token of tokens) {
		const list = byLine.get(token.line);
		if (list === undefined) byLine.set(token.line, [token]);
		else list.push(token);
	}
	return byLine;
}

/**
 * Intersect tokens with one row of text.
 *
 * Tokens are trusted for *what* a span is but not for where the line ends: a server
 * answering against a stale buffer version can report a span past the text, which
 * would slice out of range and shift the rest of the line. Anything off is dropped
 * and counted so the fallback colouring stays visible.
 *
 * @returns `{ spans, dropped }` — spans are `{ start, end, type, mods }`, 0-based
 *   character offsets into `text`, ascending and non-overlapping.
 */
function lineSpans(text, tokens) {
	const spans = [];
	let dropped = 0;
	const length = (text ?? "").length;
	for (const token of tokens ?? []) {
		const start = token.col - 1;
		const end = start + token.len;
		if (start < 0 || end > length || end <= start) {
			dropped += 1;
			continue;
		}
		const last = spans[spans.length - 1];
		if (last !== undefined && start < last.end) {
			dropped += 1; // overlapping tokens cannot both win; keep the first
			continue;
		}
		spans.push({ start, end, type: token.type, mods: token.mods });
	}
	return { spans, dropped };
}

export { TOKEN_CAP, decodeTokens, lineSpans, semanticLegend, tokensByLine };
