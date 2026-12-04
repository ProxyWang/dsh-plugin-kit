/* ---------------- LSP snippet syntax, expanded for the panel's textarea ----------------
 *
 * A completion that arrives as `if ${1:cond} {\n\t${2}\n}` is not literal text: the
 * protocol says `insertTextFormat: 2` means snippet, and inserting the raw source
 * is the classic symptom of a half-implemented client (VS Code, gopls and
 * rust-analyzer all send snippets for the useful items — Go's `ff`/`if` style and
 * Rust's derive/impl templates).
 *
 * Expansion rules honoured here, from the snippet grammar the servers actually
 * emit:
 *   $1 / ${1}          tab stop
 *   ${1:text}          tab stop with a placeholder (may nest another stop)
 *   ${1|a,b,c|}        choice — the first option is taken, like every editor does
 *   $NAME / ${NAME}    variable (TM_SELECTED_TEXT, LINE_INDEX…): substituted from
 *                      `values`, unknown names become empty rather than literal
 *   \\$ \\\$ \{ \} \\   escapes
 *
 * The result carries the caret position and the ordered stop ranges, so Tab after
 * an insertion walks the stops instead of dumping the user at the end of a block.
 * Pure and DOM-free: it runs under the Node test suite exactly as in the browser.
 */

/**
 * The snippet variables this panel can fill in. Servers emit few of them; the list
 * is the VS Code set, because gopls and rust-analyzer target that behaviour. An
 * unknown name stays literal rather than being eaten as a variable.
 */
const KNOWN_VARS = new Set([
	"TM_SELECTED_TEXT", "TM_CURRENT_LINE", "TM_LINE_INDEX", "TM_LINE_NUMBER", "TM_CURSOR_INDEX",
	"TM_FILENAME", "TM_FILENAME_BASE", "TM_DIRECTORY", "TM_FILEPATH",
	"CLIPBOARD", "RANDOM", "UUID", "SELECTION", "LINE_CONTENT",
	"CURRENT_SECOND", "CURRENT_MINUTE", "CURRENT_HOUR", "CURRENT_DAY", "CURRENT_MONTH", "CURRENT_YEAR",
]);

/** The longest prefix of an identifier run that is a variable we know. */
function longestVarName(run, values) {
	for (let end = run.length; end > 0; end -= 1) {
		const candidate = run.slice(0, end);
		if (KNOWN_VARS.has(candidate) || Object.prototype.hasOwnProperty.call(values, candidate)) return candidate;
	}
	return "";
}

/**
 * Parse snippet source into flat text plus tab stops.
 *
 * @param source - the snippet string.
 * @param values - known `$VARIABLE` values.
 * @returns `{ text, stops }` — stops are `{index, from, to, placeholder}` in
 *   document order of the expanded text, non-overlapping by construction.
 */
function expandSnippet(source, values = {}) {
	const text = [];
	const stops = [];
	let offset = 0;
	let i = 0;
	const src = String(source ?? "");
	// A stop may be written twice (`${1}` then `${1:x}`); first definition wins,
	// which matches what every editor does with an already-filled placeholder.
	const seen = new Set();

	const push = (chunk) => {
		if (chunk === "") return;
		text.push(chunk);
		offset += chunk.length;
	};

	/** Read a balanced `${…}` body starting at `from` (after the opening brace). */
	const readBraced = (from) => {
		let depth = 1;
		let j = from;
		while (j < src.length) {
			const ch = src[j];
			if (ch === "\\") {
				j += 2;
				continue;
			}
			// Every branch advances: a nested `${` used to raise the depth and stay
			// put, which hangs the panel on any recursive placeholder.
			if (ch === "{") depth += 1;
			else if (ch === "}") {
				depth -= 1;
				if (depth === 0) break;
			}
			j += 1;
		}
		return { body: src.slice(from, j), end: j + 1 };
	};

	// A parser that can hang can hang the panel, so the scan is bounded: one step
	// per character plus slack for nested expansions is far above any real snippet.
	let steps = 0;
	while (i < src.length) {
		if (++steps > src.length * 4 + 64) break;
		const ch = src[i];
		if (ch === "\\") {
			const next = src[i + 1];
			if (next === "$" || next === "}" || next === "{" || next === "\\") {
				push(next);
				i += 2;
				continue;
			}
			push(ch);
			i += 1;
			continue;
		}
		if (ch !== "$") {
			push(ch);
			i += 1;
			continue;
		}
		const after = src[i + 1];
		if (after === undefined) {
			i += 1;
			continue; // a trailing `$` is dropped, not shown as a literal dollar
		}
		if (after === "(") {
			// Command substitution (`${1:$(foo)}` internals): consume to `)`; the
			// panel cannot evaluate it, so the placeholder text is what stays.
			const close = src.indexOf(")", i + 2);
			i = close < 0 ? src.length : close + 1;
			continue;
		}
		if (after === "{") {
			const { body, end } = readBraced(i + 2);
			i = end;
			emitBraced(body);
			continue;
		}
		if (after === "$") {
			push("$");
			i += 2;
			continue;
		}
		const match = /^\$\d+/.exec(src.slice(i));
		if (match !== null) {
			place(match[0].slice(1), undefined, "");
			i += match[0].length;
			continue;
		}
		const run = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i + 1));
		if (run !== null) {
			// Only a known variable (or one the caller supplied) is consumed, and then
			// the longest known prefix: matching the whole identifier run ate the `y`
			// of `$TM_SELECTED_TEXTy` and silently deleted buffer text.
			const name = longestVarName(run[0], values);
			if (name !== "") {
				push(valueOf(name, values, ""));
				i += 1 + name.length;
				continue;
			}
		}
		// Not a variable this panel can fill: keep the `$` rather than invent a value.
		push("$");
		i += 1;
	}

	/**
	 * One `${…}` body: `${1|a,b|}` choice, `${1:text}` placeholder (possibly nested),
	 * or a namespaced variable with an optional default.
	 */
	function emitBraced(body) {
		const pipe = body.indexOf("|");
		if (pipe > 0 && body.endsWith("|")) {
			// A choice inserts its first option, like every editor does.
			const head = body.slice(0, pipe);
			const choice = body.slice(pipe + 1, -1).split(",")[0] ?? "";
			// `${name|a,b|}` is a variable with alternatives, not a tab stop: routing
			// it through place() dropped the option text entirely, because place()
			// bails out when its index is not a number — before writing anything.
			if (!/^\d+$/.test(head)) { push(valueOf(head, values, choice) || choice); return; }
			place(head, choice, choice);
			return;
		}
		const colon = findFirstColon(body);
		const head = colon < 0 ? body : body.slice(0, colon);
		const tail = colon < 0 ? "" : body.slice(colon + 1);
		if (!/^\d+$/.test(head)) {
			push(valueOf(head, values, tail));
			return;
		}
		const inner = tail === "" ? null : expandSnippet(tail, values);
		place(head, inner === null ? undefined : inner.text, tail, inner === null ? [] : inner.stops);
	}

	/** Record (or reuse) a tab stop at the current offset, plus any nested ones. */
	function place(indexRaw, inner, fallback, nested = []) {
		const index = Number(indexRaw);
		if (!Number.isFinite(index)) return;
		const from = offset;
		if (inner !== undefined && inner !== "") push(inner);
		else if (fallback !== undefined && fallback !== "" && index > 0) push(fallback);
		if (!seen.has(index)) {
			seen.add(index);
			stops.push({ index, from, to: offset, placeholder: inner ?? "" });
		}
		// A placeholder can contain more stops (`${1:${2:x}}`): they exist in the
		// expanded text too, so they are re-anchored here instead of vanishing —
		// losing them leaves Tab stranded at the end of the snippet.
		for (const stop of nested) {
			if (seen.has(stop.index)) continue;
			seen.add(stop.index);
			stops.push({ index: stop.index, from: from + stop.from, to: from + stop.to, placeholder: stop.placeholder });
		}
	}
	function valueOf(name, bag, fallback) {
		if (Object.prototype.hasOwnProperty.call(bag, name)) return String(bag[name]);
		if (name === "TM_SELECTED_TEXT" || name === "CLIPBOARD") return "";
		return fallback ?? "";
	}
	return { text: text.join(""), stops: stops.sort((a, b) => a.index - b.index) };
}

/** First `:` that is not inside a nested `${…}`. */
function findFirstColon(body) {
	let depth = 0;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "\\") i += 1;
		else if (ch === "$" && body[i + 1] === "{") depth += 1;
		else if (ch === "}" && depth > 0) depth -= 1;
		else if (ch === ":" && depth === 0) return i;
	}
	return -1;
}

/**
 * Where the caret lands after an insertion: the first stop with a non-empty range,
 * otherwise the end of what was written. `$0` is the "final tab stop" the snippet
 * spec reserves for exactly that, so it wins when present and empty.
 */
function caretAfterInsertion(stops, textLength) {
	const zero = stops.find((stop) => stop.index === 0);
	if (zero !== undefined) return zero.to;
	const first = stops.find((stop) => stop.index > 0);
	return first === undefined ? textLength : first.to;
}

/**
 * The stop Tab should move to: the first one at or after the caret, by position
 * (not by index — a server may write `${2}` before `${1}`). With nothing left, `$0`
 * is the answer, which is where the snippet wanted the caret to end up.
 */
function nextStop(stops, caret) {
	const byPosition = (stops ?? []).slice().sort((a, b) => a.from - b.from || a.index - b.index);
	// Strictly ahead, or AT the caret with placeholder text still to replace. An
	// empty stop at the caret is one the caret already reached: matching it again
	// made Tab select 0..0, preventDefault, and never leave — the key stayed dead
	// until the user typed something.
	const ahead = byPosition.find((stop) => stop.index > 0 && (stop.from > caret || (stop.from === caret && stop.to > stop.from)));
	if (ahead !== undefined) return ahead;
	return byPosition.find((stop) => stop.index === 0) ?? null;
}

export { KNOWN_VARS, caretAfterInsertion, expandSnippet, findFirstColon, longestVarName, nextStop };
