/* ---------------- edit-mode textarea helpers: gutter, Tab indent, find/replace ----------------
 *
 * The editor's read-only view has a full virtual-scroll code surface with
 * gutter, syntax highlighting and find/replace. Edit mode was a bare textarea
 * with none of that. This module adds the three P0 pieces:
 *
 * 1. A line-number gutter that scrolls in sync with the textarea.
 * 2. Tab / Shift-Tab indentation (insert/remove leading tabs on selected lines).
 * 3. Find & replace inside the textarea (reusing the pure applyReplace from
 *    codeview.js so behaviour matches the read-only view).
 *
 * All functions are pure or DOM-light so they stay testable without a browser.
 */

import { ROW } from "./constants.js";

/**
 * Build gutter rows for the edit textarea. One row per line, right-aligned,
 * same ROW height as the code view so numbers line up with text.
 *
 * @param lineCount - number of lines in the draft
 * @returns array of {line, top} objects for rendering
 */
export function buildEditGutter(lineCount) {
	const rows = [];
	for (let i = 1; i <= lineCount; i++) {
		rows.push({ line: i, top: (i - 1) * ROW });
	}
	return rows;
}

/**
 * Handle Tab / Shift-Tab in the edit textarea. Inserts or removes a leading
 * tab character on every line touched by the selection. Returns the new text
 * and the new selection range so the caller can update state and reposition
 * the caret.
 *
 * @param text - current textarea value
 * @param start - selectionStart
 * @param end - selectionEnd
 * @param shift - true for Shift-Tab (outdent)
 * @returns {{text: string, start: number, end: number}}
 */
export function handleTabIndent(text, start, end, shift) {
	const before = text.slice(0, start);
	const selected = text.slice(start, end);
	const after = text.slice(end);
	// Find the line boundaries that the selection touches.
	const lineStart = before.lastIndexOf("\n") + 1;
	const lineEnd = after.indexOf("\n");
	const blockEnd = lineEnd < 0 ? text.length : start + selected.length + lineEnd;
	const block = text.slice(lineStart, blockEnd);
	const lines = block.split("\n");
	let delta = 0;
	const newLines = lines.map((line) => {
		if (shift) {
			if (line.startsWith("\t")) { delta--; return line.slice(1); }
			// Remove up to 4 leading spaces (soft-tab fallback).
			const m = /^( {1,4})/.exec(line);
			if (m) { delta -= m[1].length; return line.slice(m[1].length); }
			return line;
		}
		delta++;
		return `\t${line}`;
	});
	const newBlock = newLines.join("\n");
	const newText = text.slice(0, lineStart) + newBlock + text.slice(blockEnd);
	// Adjust selection: if it was a single cursor, move it by the delta on its
	// own line; if it spanned lines, extend/shrink by the total delta.
	const newStart = start === end ? Math.max(lineStart, start + (newLines[0].length - lines[0].length)) : Math.max(lineStart, start + (newLines[0].length - lines[0].length));
	const newEnd = start === end ? newStart : Math.max(lineStart, end + delta);
	return { text: newText, start: newStart, end: newEnd };
}

/**
 * The find pattern, built one way for both finding and replacing.
 *
 * `words` wraps in `(?:…)`: `\ba|b\b` anchors only the outer alternatives, so an
 * alternation under a word boundary silently matched substrings (the read-only
 * view already wrapped this way — the edit path must agree with it or the two
 * find widgets report different match lists for the same query).
 */
function findPattern(query, opts = {}) {
	const escaped = opts.regex ? String(query) : String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const wrapped = opts.words ? `\\b(?:${escaped})\\b` : escaped;
	return { source: wrapped, flags: opts.caseSensitive ? "" : "i" };
}

/**
 * Find all occurrences of a query in text, returning [{start, end}] ranges.
 * Supports regex, case-sensitive and whole-word modes (same flags as the
 * read-only find widget).
 *
 * @param text - haystack
 * @param query - needle
 * @param opts - {regex, caseSensitive, words}
 * @returns array of {start, end} match ranges
 */
export function findInText(text, query, opts = {}) {
	if (!query) return [];
	const { source, flags } = findPattern(query, opts);
	let pattern;
	try {
		pattern = new RegExp(source, flags + "g");
	} catch { return []; }
	const ranges = [];
	let m;
	while ((m = pattern.exec(text)) !== null) {
		ranges.push({ start: m.index, end: m.index + m[0].length });
		if (m[0].length === 0) pattern.lastIndex++; // avoid zero-length infinite loop
	}
	return ranges;
}

/**
 * Replace occurrences in text. When `all` is false, replaces only the match
 * at `idx`. Supports regex group references ($1, $&, etc.) in the replacement.
 *
 * @param text - haystack
 * @param query - needle
 * @param replacement - replacement string
 * @param opts - {regex, caseSensitive, words}
 * @param idx - which match to replace (0-based) when all=false
 * @param all - replace every match
 * @returns {{text: string, count: number}}
 */
export function replaceInText(text, query, replacement, opts = {}, idx = 0, all = false) {
	const ranges = findInText(text, query, opts);
	if (ranges.length === 0) return { text, count: 0 };
	const targets = all ? ranges : idx >= 0 && idx < ranges.length ? [ranges[idx]] : [];
	if (targets.length === 0) return { text, count: 0 };
	// The engine runs per MATCHED RANGE, so $1/$& resolve against the occurrence
	// the user is looking at. A whole-string replace without `g` would hit the
	// first match regardless of `idx`, and with `g` it would replace every match.
	const { source, flags } = findPattern(query, opts);
	let pattern = null;
	try { pattern = new RegExp(source, flags); } catch { pattern = null; }
	let result = "";
	let pos = 0;
	let count = 0;
	for (const r of targets) {
		result += text.slice(pos, r.start);
		const matched = text.slice(r.start, r.end);
		result += opts.regex && pattern !== null ? matched.replace(pattern, replacement) : expandReplacement(replacement, matched, opts.regex);
		pos = r.end;
		count++;
	}
	result += text.slice(pos);
	return { text: result, count };
}

/** Expand $1/$& group references in a replacement string. */
function expandReplacement(replacement, matched, isRegex) {
	if (!isRegex || !replacement.includes("$")) return replacement;
	// For regex replacements, re-run the pattern to capture groups.
	// This is a simplified expansion: $& → matched, $1..$9 → literal (groups
	// are not captured in this pure helper; the caller should use a real regex
	// engine for full group support). For the common case of simple swaps,
	// we fall back to returning the replacement as-is when groups are needed.
	return replacement.replace(/\$&/g, matched);
}
/* ---------------- caret ↔ LSP position ----------------
 *
 * The language server speaks (line, character) with both counted in UTF-16 code
 * units, 1-based; a textarea caret is a single flat offset. Translating between
 * them is the step every semantic feature needs, and getting it wrong is the
 * quiet kind of wrong: jumps land one glyph off, and only on lines that happen
 * to contain a CJK character or an emoji.
 *
 * `lineStarts` is built once per buffer and passed in, so a hover lookup costs a
 * binary search instead of a re-scan of the whole file.
 */

/**
 * Offset of every line start in a buffer (index 0 is always 0).
 * @param text - the whole buffer.
 * @returns ascending offsets, one per line.
 */
export function lineStarts(text) {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return starts;
}

/**
 * Caret offset → 1-based line/column, the way the panel addresses documents.
 * @param starts - {@link lineStarts} for the same buffer.
 * @param offset - `selectionStart`, a UTF-16 unit index.
 * @returns `{ line, col }`, both 1-based; clamped into the buffer.
 */
export function offsetToPosition(starts, offset) {
	if (starts.length === 0) return { line: 1, col: 1 };
	const at = Math.max(0, Math.min(offset, Number.isFinite(offset) ? offset : 0));
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= at) lo = mid;
		else hi = mid - 1;
	}
	return { line: lo + 1, col: at - starts[lo] + 1 };
}

/**
 * 1-based line/column → caret offset, clamped to the end of that line (a server
 * may name a column past the text after an external edit).
 * @param starts - {@link lineStarts} for the same buffer.
 * @param text - the buffer, needed to find its end.
 * @param line - 1-based line.
 * @param col - 1-based UTF-16 column.
 * @returns an offset usable as `selectionStart`.
 */
export function positionToOffset(starts, text, line, col) {
	if (starts.length === 0) return 0;
	const index = Math.max(0, Math.min(Math.trunc(line) - 1, starts.length - 1));
	const from = starts[index];
	const to = index + 1 < starts.length ? starts[index + 1] - 1 : text.length;
	const shift = Math.max(0, Math.trunc(col) - 1);
	return Math.min(from + shift, to);
}
