/* ---------------- tab navigation parameters ----------------
 *
 * The right sidebar is a docking kit: one workspace can appear in several panes,
 * and each pane is a separate component instance with its own tabs, drafts and LSP
 * state. "Open this file next to that one" therefore cannot be an action-bus
 * message — the bus reaches whichever instance subscribed first, which is not the
 * pane the user clicked in. It has to travel *with the tab*, the way the host's own
 * pages do (the terminal page names its target the same way): `openTab(kind, {paneId,
 * params})`, read back from `tab.navigation.params`, with `navigation.revision`
 * marking "navigated again", so re-opening the same path is not mistaken for nothing.
 *
 * The host validates these at run time by nobody: the type map is documentation. So
 * this module is where the shape is checked, and an unusable parameter set degrades
 * to "no target" rather than opening a random path.
 */

/** The kinds of location a navigation parameter may carry. */
const MIN_LINE = 1;
const MAX_LINE = 10_000_000;

/**
 * Narrow an arbitrary `navigation.params` value to a usable target.
 *
 * @param params - whatever the opener passed (untrusted: any plugin can call).
 * @returns `{ path, line, col }`, or null when there is nothing safe to open.
 */
export function readNavTarget(params) {
	if (params === null || typeof params !== "object" || Array.isArray(params)) return null;
	const path = typeof params.path === "string" ? params.path.trim() : "";
	// Absolute paths and parent escapes are the Host's fence business, but a target
	// that starts with "/" or "../" is almost certainly a caller mistake, and the
	// fence would (correctly) reject it after a tab was opened for it.
	if (path === "" || path.startsWith("/") || path.startsWith("../") || path.includes("\0")) return null;
	const line = Number.isFinite(params.line) ? Math.min(Math.max(Math.trunc(params.line), MIN_LINE), MAX_LINE) : null;
	const col = Number.isFinite(params.col) ? Math.max(Math.trunc(params.col), MIN_LINE) : null;
	return { path, line, col };
}

/**
 * Whether two navigation objects mean the same request.
 *
 * Equal targets with a *different* revision still mean "do it again" — the user
 * clicked a reference to a line they were already looking at and expects the
 * cursor and highlight to move.
 */
export function sameNavTarget(a, b) {
	const x = readNavTarget(a);
	const y = readNavTarget(b);
	if (x === null || y === null) return x === y;
	return x.path === y.path && x.line === y.line && x.col === y.col;
}

/**
 * Build the placement options for "open this file in a new pane", given what the
 * host returned from `split()`.
 *
 * @param paneId - the new pane's id, or undefined when no split happened.
 * @param target - `{path, line, col}`.
 * @returns the options object for `openTab`, or null when a split was impossible
 *   (the caller then falls back to opening in the current pane).
 */
export function paneOpenOptions(paneId, target) {
	if (paneId === undefined || paneId === null || paneId === "") return null;
	const safe = readNavTarget(target);
	if (safe === null) return null;
	return { paneId, params: safe };
}
