/* ---------------- completion popup: layout and rows, no guessing ---------
 *
 * The editor is a textarea, and a textarea will not tell you where its caret is.
 * Everything here is the part that CAN be computed without one: where the box
 * goes relative to a measured caret point, how the rows are built, and which item
 * is selected while the user arrows through them. The only DOM touch is the mirror
 * measurement in `code.js`, which hands these functions a plain point.
 *
 * Two rules kept from VS Code, because they are what make a popup usable:
 *  - the popup never covers the line being completed (it flips above when there is
 *    no room below), and
 *  - keyboard focus stays in the textarea: the list is not an input, so typing
 *    keeps filtering and Escape keeps meaning "cancel", not "leave the field".
 */

import { h } from "./react.js";

/** Row height of the list, matching the editor's own line pitch so it reads as one surface. */
export const POPUP_ROW = 22;
/** Rows visible before the list scrolls. */
export const POPUP_MAX_ROWS = 9;
/** Kind icons, by LSP CompletionItemKind. */
const KIND_GLYPH = {
	1: "◇", 2: "▸", 3: "f", 4: "◇", 5: "≡", 6: "◆", 7: "C", 8: "↘", 9: "#", 10: "?",
	11: "☰", 12: "↪", 13: "▤", 14: "·", 15: "▫", 16: "⚙", 17: "ℯ", 18: "⊙", 19: "⧉", 20: "⬦",
	21: "⚠", 22: "✧", 23: "🏷", 24: "◇", 25: "⊕",
};

/** The icon for a completion kind, falling back to a neutral marker. */
export function kindGlyph(kind) {
	return KIND_GLYPH[Number(kind)] ?? "·";
}

/**
 * Caret offset split, for the mirror element that measures where the caret is:
 * the mirror renders `before` plus a marker, then the rest, so its styles (and
 * therefore its wrapping) match the textarea exactly.
 */
export function mirrorParts(text, offset) {
	const at = Math.max(0, Math.min(Number.isFinite(offset) ? offset : 0, (text ?? "").length));
	return { before: (text ?? "").slice(0, at), after: (text ?? "").slice(at) };
}

/**
 * Where to put the popup.
 *
 * @param point - the caret's coordinates inside the scroller.
 * @param rows - how many items are shown.
 * @param viewport - the visible editor box ({top,left,width,height}).
 * @param space - extra room under the caret before the popup would cover its line.
 * @returns `{ left, top, height, flipped }` in the same coordinate space.
 */
export function popupPlacement(point, rows, viewport, space = 0) {
	const count = Math.max(1, Math.min(rows, POPUP_MAX_ROWS));
	const height = count * POPUP_ROW;
	const below = (point?.y ?? 0) + (space || POPUP_ROW);
	const fitsBelow = below + height <= (viewport?.height ?? 0);
	const flip = !fitsBelow && (point?.y ?? 0) - height >= 0;
	return {
		left: Math.max(0, Math.min(point?.x ?? 0, Math.max(0, (viewport?.width ?? 0) - 1))),
		top: flip ? (point?.y ?? 0) - height : below,
		height,
		flipped: flip,
	};
}

/**
 * Move the highlight through the list: clamped at both ends (a wrapped highlight
 * makes Enter insert something the user never aimed at) and starting at the top
 * when nothing is selected yet.
 */
export function moveSelection(index, delta, count) {
	const total = Math.max(0, Number(count) ?? 0);
	if (total === 0) return -1;
	const at = index < 0 ? (delta > 0 ? 0 : total - 1) : Math.max(0, Math.min(total - 1, index + delta));
	return at;
}

/**
 * Whether a keystroke should re-query the server.
 *
 * Only the characters that start a request matter: `⌃Space` always asks, and after
 * that a word character or a trigger (`.` `:` `(` `->`) keeps the list live, while
 * arrows, Escape, Backspace-to-empty and anything else do not spend a round trip.
 */
export function shouldQuery(key, hadQuery) {
	if (key === " " || key.length !== 1) return false;
	if (/[\w$.[\]<>()]/.test(key)) return true;
	if (key === ":" || key === "-" || key === ">" || key === "*" || key === "&" || key === "@") return true;
	return !hadQuery;
}

/**
 * The popup itself. Rows are painted from the outside in: glyph, label, detail,
 * and a one-line doc under the selected row — enough to tell `HashMap` from
 * `hash_map` without a second panel.
 */
export function CompletionPopup({ items = [], index = 0, onPick, onHover, placement, t }) {
	const active = Math.max(0, Math.min(index, items.length - 1));
	const box = placement ?? { left: 0, top: 0, height: Math.min(items.length, POPUP_MAX_ROWS) * POPUP_ROW };
	return h(
		"div",
		{ className: "ce-comp", role: "listbox", "aria-label": (t && t("comp.title")) || "completions", style: { left: `${box.left}px`, top: `${box.top}px` } },
		items.map((item, at) => {
			const selected = at === active;
			return h(
				"div",
				{
					key: `${item.label}-${at}`,
					className: `ce-comp-row${selected ? " ce-comp-on" : ""}${item.preselect ? " ce-comp-pref" : ""}`,
					role: "option",
					"aria-selected": selected,
					onMouseDown: (event) => {
						// Prevent the textarea losing the selection the popup is about
						// to use, and do not let a click double as a caret move.
						event.preventDefault();
						if (typeof onHover === "function") onHover(at);
					},
					onClick: (event) => {
						event.preventDefault();
						if (typeof onPick === "function") onPick(at);
					},
				},
				h("span", { className: `ce-comp-kind k${item.kind ?? 1}` }, kindGlyph(item.kind)),
				h("span", { className: "ce-comp-label" }, item.label ?? ""),
				item.detail ? h("span", { className: "ce-comp-detail" }, item.detail) : null,
			);
		}),
		selected(items[active]) ? h("div", { className: "ce-comp-doc" }, String(items[active].doc).split("\n").slice(0, 4).join(" ")) : null,
	);
}

/** Only rows with something to say get the doc line — an empty tooltip is noise. */
function selected(item) {
	return Boolean(item && item.doc);
}
