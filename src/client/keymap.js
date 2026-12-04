/* ---------------- one table for commands, keys and palette hints ----------------
 *
 * The command palette showed `⇧⌘M` as a string typed by hand next to a handler
 * written elsewhere. Those two drift silently: a binding moves, a hint goes stale,
 * and nothing fails — the user just presses the advertised keys and gets nothing.
 * This module makes the chord the single source: parse it once, and derive both the
 * matcher (who handles the keydown) and the label (what the palette prints).
 *
 * Platform handling stays deliberate. `mod` means ⌘ on Apple and Ctrl elsewhere, so a
 * binding is authored once and displayed once with the right glyph; the raw event is
 * matched with either key so a Windows keyboard under a Mac-hosted session still works
 * the way the label claims on the machine it is read on.
 */

/** Human glyphs per chord part, in the order every editor prints them. */
const PART_GLYPH = { mod: "⌘", alt: "⌥", shift: "⇧", ctrl: "⌃" };
/**
 * Order the parts must appear in. Apple's convention is ⌃⌥⇧⌘ (command last), which is
 * also what the existing hints mostly use — a couple wrote `⌘⇧T`, and the point of
 * deriving labels from one function is that those stop being possible.
 */
const PART_ORDER = ["ctrl", "alt", "shift", "mod"];

/**
 * Split a chord into tokens.
 *
 * The display form has no separator (`⌘⇧P`, `⌥⌘O`), so single-character modifiers are
 * read one at a time and anything else accumulates into a key token — splitting
 * character by character turned `F12` into the key `2`.
 */
function tokenize(raw) {
	if (raw.includes("+")) return raw.toLowerCase().split("+").filter((token) => token.trim() !== "");
	const out = [];
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		if (ch === " " || ch === "-") {
			i += 1;
			continue;
		}
		if ("⌘⌥⇧⌃".includes(ch)) {
			out.push(ch);
			i += 1;
			continue;
		}
		let j = i;
		while (j < raw.length && !"⌘⌥⇧⌃ ".includes(raw[j])) j += 1;
		out.push(raw.slice(i, j));
		i = j;
	}
	return out;
}

/**
 * Parse a chord string into a matchable descriptor.
 *
 * Accepts the display form (`"⌘⇧P"`, `"⌥⌘O"`), the authoring form (`"mod+shift+p"`),
 * and function keys (`"F12"`), plus the two Enter variants used by the refactor UI.
 *
 * @param combo - the chord.
 * @returns `{ key, mod, alt, shift, ctrl }` or null when unparseable.
 */
export function parseCombo(combo) {
	const raw = String(combo ?? "").trim();
	if (raw === "") return null;
	const out = { key: "", mod: false, alt: false, shift: false, ctrl: false };
	for (const token of tokenize(raw)) {
		const part = token.trim().toLowerCase();
		if (part === "⌘" || part === "cmd" || part === "command" || part === "mod") out.mod = true;
		else if (part === "⌃" || part === "ctrl" || part === "control") out.ctrl = true;
		else if (part === "⌥" || part === "alt" || part === "option") out.alt = true;
		else if (part === "⇧" || part === "shift") out.shift = true;
		else if (part !== "") out.key = part.toUpperCase();
	}
	if (out.key === "") return null;
	return out;
}

/** Named keys → the glyph a menu prints for them. */
const KEY_GLYPH = { LEFT: "←", RIGHT: "→", UP: "↑", DOWN: "↓", ENTER: "⏎", SPACE: "Space", TAB: "⇥", ESCAPE: "Esc", BACKSPACE: "⌫" };

/** Render a chord for display, always in the same part order. */
export function formatCombo(combo) {
	const parsed = typeof combo === "string" ? parseCombo(combo) : combo;
	if (parsed === null || parsed === undefined || parsed.key === "") return "";
	const prefix = PART_ORDER.filter((part) => parsed[part]).map((part) => PART_GLYPH[part]).join("");
	return prefix + (KEY_GLYPH[parsed.key] ?? parsed.key);
}

/**
 * Printable characters → the `event.code` a keyboard reports for that physical key.
 * Matching falls back to this because a shifted or non-US layout changes `event.key`
 * while `code` stays the key the user physically presses — which is the key the
 * advertised chord names.
 */
const CODE_FOR_KEY = {
	"[": "BracketLeft",
	"]": "BracketRight",
	"\\": "Backslash",
	"`": "Backquote",
	";": "Semicolon",
	"'": "Quote",
	",": "Comma",
	".": "Period",
	"/": "Slash",
	"=": "Equal",
	"-": "Minus",
	"1": "Digit1", "2": "Digit2", "3": "Digit3", "4": "Digit4", "5": "Digit5",
	"6": "Digit6", "7": "Digit7", "8": "Digit8", "9": "Digit9", "0": "Digit0",
};

/**
 * Whether a keyboard event satisfies a chord.
 *
 * `⌃Space` is the one deliberate exception: it is authored with `ctrl` and must not be
 * swallowed by a Mac's `mod` equivalence, so `ctrl` is matched literally there.
 */
export function matchesCombo(combo, event) {
	const parsed = typeof combo === "string" ? parseCombo(combo) : combo;
	if (parsed === null || parsed === undefined || event === undefined || event === null) return false;
	const key = event.key !== undefined ? String(event.key).toUpperCase() : "";
	const code = event.code !== undefined ? String(event.code) : "";
	const wanted = parsed.key;
	const isEnter = wanted === "ENTER" && (key === "ENTER" || code === "Enter");
	const isSpace = wanted === "SPACE" && (key === " " || code === "Space");
	const isLetter = /^[A-Z]$/.test(wanted) && (key === wanted || code === `Key${wanted}`);
	const isFkey = /^F\d{1,2}$/.test(wanted) && (key === wanted || code === wanted);
	const isTab = wanted === "TAB" && (key === "TAB" || code === "Tab");
	// Chords are authored `⌥Left`; the event says `ArrowLeft` (upper-cased above, so
	// the comparison has to be against the capitalised form).
	const arrowName = /^(LEFT|RIGHT|UP|DOWN)$/.test(wanted) ? `ARROW${wanted}` : "";
	const isArrow = arrowName !== "" && (key === arrowName || code === `Arrow${wanted[0]}${wanted.slice(1).toLowerCase()}`);
	// Anything else printable: the character, or the physical key carrying it (a
	// shifted or non-US layout changes `event.key` but not `event.code`).
	const wantedCode = CODE_FOR_KEY[wanted.toLowerCase()];
	const isOther = !isEnter && !isSpace && !isLetter && !isFkey && !isTab && !isArrow && (key === wanted || (wantedCode !== undefined && code === wantedCode));
	const hit = isEnter || isSpace || isLetter || isFkey || isTab || isArrow || isOther;
	if (!hit) return false;
	const mod = event.metaKey === true || event.ctrlKey === true;
	if (parsed.mod && !mod) return false;
	if (parsed.ctrl && event.ctrlKey !== true && !(parsed.mod && event.metaKey === true)) return false;
	if (parsed.alt && event.altKey !== true) return false;
	if (parsed.shift && event.shiftKey !== true) return false;
	// A chord authored without a modifier must not fire on a modified keystroke:
	// bare `F12` and `⇧F12` are different commands, and matching the loose one first
	// would eat the specific one.
	const bareModPressed = (event.metaKey === true || event.ctrlKey === true) && !parsed.mod && !parsed.ctrl;
	const bareShiftPressed = event.shiftKey === true && !parsed.shift;
	const bareAltPressed = event.altKey === true && !parsed.alt;
	if (bareModPressed || bareShiftPressed || bareAltPressed) return false;
	return true;
}

/**
 * Resolve a keydown to the first matching action id.
 *
 * Order matters exactly the way a menu does: the most specific binding (most
 * modifiers) wins, so one pass over an unordered table cannot let `F12` steal
 * `⇧F12` on a machine where the events arrive in the other order.
 *
 * @param bindings - `[{id, chord, when?}]` (`combo` is accepted as a synonym)
 * @param event - the keyboard event.
 * @param states - which `when` tokens hold right now, `{doc, edit}`.
 * @returns the action id, or null.
 */
export function resolveKey(bindings, event, states = {}) {
	const list = Array.isArray(bindings) ? bindings : [];
	let best = null;
	let bestWeight = -1;
	for (const binding of list) {
		const when = binding?.when;
		if (typeof when === "function" ? when(event) !== true : !whenAllows(when, states)) continue;
		const parsed = parseCombo(binding?.combo ?? binding?.chord);
		if (!matchesCombo(parsed, event)) continue;
		const weight = (parsed.mod ? 1 : 0) + (parsed.ctrl ? 1 : 0) + (parsed.alt ? 1 : 0) + (parsed.shift ? 1 : 0);
		if (weight > bestWeight) {
			best = binding.id;
			bestWeight = weight;
		}
	}
	return best;
}

/** Whether a data-table `when` token is satisfied by the caller's current state. */
function whenAllows(token, states) {
	if (token === "doc") return states.doc === true;
	if (token === "edit") return states.edit === true;
	return true; // "none", absent, or an unknown token: nothing to gate
}

/**
 * The editor surface's chords, as data.
 *
 * Separate from the handlers on purpose: the palette label, the keydown matcher and
 * the docs all read this table, so a hint can no longer advertise a key that nothing
 * handles. `when` names the state a binding needs (an open document, edit mode) and
 * `label` is the locale key of the command title.
 */
export const EDITOR_CHORDS = [
	// jump / refactor surface: resolved by the read-only view's keydown
	{ id: "go-definition", chord: "F12", label: "jump.definition", surface: "view", when: "doc" },
	{ id: "peek-references", chord: "⇧F12", label: "jump.references", surface: "view", when: "doc" },
	{ id: "go-implementation", chord: "⌥⌘I", label: "jump.implementation", surface: "view", when: "doc" },
	{ id: "rename-symbol", chord: "F2", label: "rename.command", surface: "view", when: "doc" },
	{ id: "quick-fix", chord: "⌥Enter", label: "fix.command", surface: "view", when: "doc" },
	{ id: "nav-back", chord: "⌥Left", label: "nav.back", surface: "view", when: "none" },
	{ id: "nav-forward", chord: "⌥Right", label: "nav.forward", surface: "view", when: "none" },
	// panel surface: resolved by the root keydown, which also keeps focus rules
	{ id: "quick-open", chord: "⌘P", label: "command.quickOpen", surface: "root", when: "none" },
	{ id: "command-palette", chord: "⌘⇧P", label: "command.center", surface: "root", when: "none" },
	{ id: "find-in-file", chord: "⌘F", label: "command.find", surface: "root", when: "doc" },
	{ id: "replace-in-file", chord: "⌘⌥F", label: "command.replace", surface: "root", when: "doc" },
	{ id: "workspace-search", chord: "⇧⌘F", label: "command.search", surface: "root", when: "none" },
	{ id: "goto-line", chord: "⌘G", label: "command.gotoLine", surface: "root", when: "doc" },
	{ id: "outline", chord: "⌘⇧O", label: "command.outline", surface: "root", when: "doc" },
	{ id: "workspace-symbol", chord: "⌥⌘O", label: "command.wsym", surface: "root", when: "none" },
	{ id: "problems", chord: "⌘⇧M", label: "command.problems", surface: "root", when: "none" },
	{ id: "reopen-tab", chord: "⌘⇧T", label: "command.reopenTab", surface: "root", when: "none" },
	{ id: "toggle-rail", chord: "⌘B", label: "command.toggleRail", surface: "root", when: "none" },
	{ id: "toggle-wrap", chord: "⌥Z", label: "command.wrap", surface: "root", when: "doc" },
	{ id: "toggle-hints", chord: "⌥⌘H", label: "hints.title", surface: "root", when: "doc" },
	{ id: "toggle-format-on-save", chord: "⌥⇧F", label: "command.formatOnSave", surface: "root", when: "doc" },
	{ id: "save", chord: "⌘S", label: "editor.save", surface: "root", when: "edit" },
	// edit surface: the textarea owns these while a draft is open
	{ id: "trigger-completion", chord: "⌃Space", label: "comp.command", surface: "edit", when: "edit" },
];

/**
 * The chords one handler surface owns.
 *
 * The editor has three keydown entry points (the read-only view, the root panel and
 * the edit textarea), and a chord claimed by two of them fires twice. `surface` is
 * therefore part of the data, not a comment: each site resolves only its own rows.
 */
export function chordsFor(surface) {
	return EDITOR_CHORDS.filter((entry) => entry.surface === surface);
}

/** The label a palette row prints for one command id, or "" when it has no chord. */
export function chordLabel(id) {
	const entry = EDITOR_CHORDS.find((chord) => chord.id === id);
	return entry === undefined ? "" : formatCombo(entry.chord);
}
