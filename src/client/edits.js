/* ---------------- applying language-server edits to the editor buffer ----------------
 *
 * A completion or a rename arrives as ranges, not as a string to type: an item may
 * replace the word under the caret, may carry a second edit that adds the import it
 * needs, and may be a snippet with tab stops. Applying those one statement at a
 * time is how an IDE corrupts a file, so everything a single item means becomes one
 * batch, applied right-to-left, with the resulting caret and stops reported back.
 *
 * `applyTextEdits` here must behave exactly like `applyFlatEdits` in
 * `lib/host/lspedit.js`: the preview computes edits against the file on disk, the
 * buffer applies the same ranges to what the user is looking at. The suite asserts
 * that parity on a shared corpus, because two subtly different appliers is the kind
 * of bug that only shows up as a corrupted file.
 */

import { lineStarts, positionToOffset } from "./editmode.js";
import { caretAfterInsertion, expandSnippet } from "./snippet.js";

/** Identifier characters, as far as "the word under the caret" is concerned. */
const WORD_RE = /[\p{L}\p{N}_$]/u;

/**
 * Apply 1-based `{line, col, endLine, endCol, text}` edits to a string.
 *
 * @param text - the buffer.
 * @param edits - ranges in the buffer's coordinates.
 * @returns `{ text, applied, skipped }`; an edit overlapping one already applied is
 *   skipped rather than guessed at (conforming servers never overlap).
 */
export function applyTextEdits(text, edits) {
	if (!Array.isArray(edits) || edits.length === 0) return { text, applied: 0, skipped: 0, done: [] };
	const starts = lineStarts(text);
	const at = (line, col) => positionToOffset(starts, text, line, col);
	const items = edits
		.map((edit) => ({ s: at(edit.line ?? 1, edit.col ?? 1), t: at(edit.endLine ?? edit.line ?? 1, edit.endCol ?? edit.col ?? 1), n: typeof edit.text === "string" ? edit.text : "" }))
		.filter((item) => item.s <= item.t)
		.sort((a, b) => b.s - a.s || b.t - a.t);
	let out = text;
	let floor = Infinity;
	let applied = 0;
	let skipped = 0;
	const done = [];
	for (const item of items) {
		if (item.t > floor) {
			skipped += 1;
			continue;
		}
		out = out.slice(0, item.s) + item.n + out.slice(item.t);
		floor = item.s;
		applied += 1;
		done.push(item);
	}
	// `done` is in buffer order (rightmost first): a caller moving a caret through
	// the edits needs exactly this list to replay the shifts that really landed.
	return { text: out, applied, skipped, done };
}

/**
 * The identifier run around an offset — the range a completion replaces when the
 * server gave none (it happens with `commitCharacters`-only items and after a
 * partial word the user already typed).
 */
export function wordRange(text, offset) {
	const from = Math.max(0, Math.min(offset, text.length));
	let start = from;
	while (start > 0 && WORD_RE.test(text[start - 1] ?? "")) start -= 1;
	let end = from;
	while (end < text.length && WORD_RE.test(text[end] ?? "")) end += 1;
	// Never swallow what is after the caret unless it is part of the same word:
	// replacing forward is the server's job, and only ever with an explicit range.
	return { start, end };
}

/**
 * Insert one completion item into the buffer.
 *
 * @param item - a normalised item from `lsp.completion` (range or insert/replace
 *   pair, text, format, extra edits, snippet or plain).
 * @param text - the buffer.
 * @param offset - the caret offset when the popup was accepted.
 * @param values - snippet variables (`TM_SELECTED_TEXT` and friends).
 * @returns `{ text, caret, stops, snippet }` — the new buffer, where the caret
 *   goes, the tab stops to walk with Tab, and whether a snippet was expanded.
 */
export function applyCompletion(item, text, offset, values = {}, mode = "insert") {
	const starts = lineStarts(text);
	const main = insertionRange(item, text, starts, offset, mode);
	const snippet = Number(item.format) === 2;
	const expanded = snippet ? expandSnippet(item.text ?? "", values) : { text: String(item.text ?? ""), stops: [] };
	const extras = (item.extra ?? []).map((extra) => ({
		s: positionToOffset(starts, text, extra.line ?? 1, extra.col ?? 1),
		t: positionToOffset(starts, text, extra.endLine ?? extra.line ?? 1, extra.endCol ?? extra.col ?? 1),
		n: typeof extra.text === "string" ? extra.text : "",
	}));
	// Two steps rather than one pass, because one pass cannot tell you where the
	// snippet landed: the side edits (an import above the caret) go in first, in the
	// buffer's own coordinates, and the insertion then uses the offset map to find
	// where its range moved. Tab stops are absolute without any guessing.
	const sorted = extras.slice().sort((a, b) => b.s - a.s || b.t - a.t);
	let out = text;
	let floor = Infinity;
	let applied = 0;
	let skipped = 0;
	for (const edit of sorted) {
		// Two ways to be unusable: it overlaps a side edit already applied, or it
		// intersects the insertion range itself — writing there would be undone by
		// the insertion (or would shift the offset map under it).
		if (edit.t > floor || (edit.t > main.start && edit.s < main.end)) {
			skipped += 1;
			continue;
		}
		out = out.slice(0, edit.s) + edit.n + out.slice(edit.t);
		floor = edit.s;
		edit.applied = true;
		applied += 1;
	}
	// Original offset → offset in `out`, counting only the side edits that were
	// actually applied (a skipped edit wrote nothing, so it must not shift the map).
	const appliedEdits = sorted.filter((edit) => edit.applied === true);
	const map = (at) => at + appliedEdits.filter((edit) => edit.t <= at && edit.s < at).reduce((sum, edit) => sum + (edit.n.length - (edit.t - edit.s)), 0);
	const base = map(main.start);
	const until = Math.max(base, map(main.end));
	out = out.slice(0, base) + expanded.text + out.slice(until);
	applied += 1;
	const stops = expanded.stops.map((entry) => ({ index: entry.index, from: base + entry.from, to: base + entry.to, placeholder: entry.placeholder }));
	return { text: out, caret: base + caretAfterInsertion(expanded.stops, expanded.text.length), stops, snippet, applied, skipped };
}

/**
 * Where an item writes. Priority: the server's explicit range, then the
 * insert/replace pair (Enter inserts, Tab replaces the whole word), then the word
 * under the caret.
 */
function insertionRange(item, text, starts, offset, mode) {
	// LSP InsertReplaceEdit: `insert` is for a trigger-character invocation (keep
	// what follows the caret), `replace` for an explicit one (own the whole word).
	const chosen = mode === "replace" ? item.replace ?? item.insert ?? item.range : item.insert ?? item.range;
	if (chosen) {
		return {
			start: positionToOffset(starts, text, chosen.line ?? 1, chosen.col ?? 1),
			end: positionToOffset(starts, text, chosen.endLine ?? chosen.line ?? 1, chosen.endCol ?? chosen.col ?? 1),
		};
	}
	return wordRange(text, offset);
}

/**
 * Order and filter a completion list against what the user has typed since the
 * request.
 *
 * The server's own ranking stays the spine (`sortText`): it knows about scope and
 * types, a client-side fuzzy score does not. The query only prunes, and an exact
 * prefix rises to the top — the behaviour that makes `Ha` find `HashMap` first
 * without hiding `hash_map` that comes later.
 *
 * @param items - normalised items.
 * @param query - text typed between the request and the render (often "").
 * @returns `{ items, hidden }` in display order.
 */
export function rankCompletions(items, query) {
	const list = Array.isArray(items) ? items : [];
	const needle = String(query ?? "");
	if (needle === "") return { items: list, hidden: 0 };
	const lower = needle.toLowerCase();
	const kept = [];
	for (const item of list) {
		const haystack = String(item.filterText ?? item.label ?? "").toLowerCase();
		if (haystack.includes(lower) || subsequence(haystack, lower)) kept.push(item);
	}
	const scored = kept.map((item, index) => {
		const label = String(item.filterText ?? item.label ?? "");
		// Exact, then same-case prefix, then any prefix, then the rest. Below all of
		// those the server's own `sortText` decides, because scope and types beat a
		// client-side guess about letters.
		let quality = 0;
		if (label === needle) quality = 4;
		else if (label.startsWith(needle)) quality = 3;
		else if (label.toLowerCase().startsWith(lower)) quality = 2;
		else if (haystackOf(label).includes(lower)) quality = 1;
		return { item, index, quality, preferred: item.preselect === true ? 1 : 0 };
	});
	scored.sort((a, b) => b.preferred - a.preferred || b.quality - a.quality || String(a.item.sortText ?? "").localeCompare(String(b.item.sortText ?? "")) || a.index - b.index);
	return { items: scored.map((row) => row.item), hidden: list.length - scored.length };
}

/** Lowercase form, guarded so a non-string label cannot throw inside a keystroke. */
function haystackOf(label) {
	return String(label ?? "").toLowerCase();
}

/** Case-folded subsequence test — `hb` should still offer `HashMap`. */
function subsequence(haystack, needle) {
	let at = 0;
	for (const ch of needle) {
		at = haystack.indexOf(ch, at);
		if (at < 0) return false;
		at += 1;
	}
	return needle.length > 0;
}
