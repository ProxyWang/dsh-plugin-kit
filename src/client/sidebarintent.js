/* ---------------- global right-sidebar tab intent ----------------
 *
 * The host scopes the sidebar layout per Session (its undo history and resource
 * pins are session-scoped, and we will not fork the harness for a plugin). This
 * module is the plugin-side half of "the sidebar follows you, not the chat": the
 * desired set of tool pages is remembered globally, and re-applied to each
 * session's layout on first sight.
 *
 * Only OUR kinds are mirrored, and the caller passes the authoritative list —
 * this module knows no kind names, so a fifth tool cannot silently drop off the
 * mirror by forgetting to edit a constant here. The user's explicit close of one
 * of our tabs removes it from the intent everywhere, so mirroring never traps an
 * unwanted tab open.
 */

/** Versioned so a future shape change is ignored rather than misread. */
const STORAGE_KEY = "dsh-plugin-kit/sidebar-intent.v1";

/** Intersect arbitrary input with the known kinds, preserving `valid` order. */
function filterKinds(kinds, valid) {
	const set = new Set(Array.isArray(kinds) ? kinds : []);
	return (Array.isArray(valid) ? valid : []).filter((kind) => set.has(kind));
}

/**
 * Read the global intent.
 * @param storage - injectable for tests (defaults to localStorage).
 * @param valid - the plugin's kinds, in launch order.
 * @returns `{ kinds, lastKind }` in `valid` order.
 */
export function readIntent(storage = globalThis.localStorage, valid = []) {
	let blob = null;
	try {
		blob = JSON.parse(storage?.getItem?.(STORAGE_KEY) ?? "null");
	} catch {
		return { kinds: [], lastKind: "" };
	}
	const kinds = filterKinds(blob?.kinds, valid);
	const last = kinds.includes(blob?.lastKind) ? blob.lastKind : "";
	return { kinds, lastKind: last };
}

/**
 * Persist the intent; a storage failure is cosmetic and never breaks a click.
 */
export function writeIntent(kinds, lastKind, storage = globalThis.localStorage, valid = []) {
	try {
		const clean = filterKinds(kinds, valid);
		storage?.setItem?.(STORAGE_KEY, JSON.stringify({ v: 1, kinds: clean, lastKind: clean.includes(lastKind) ? lastKind : "" }));
	} catch { /* private mode / quota: mirroring degrades to per-session */ }
}

/**
 * Plan what a session switch must restore, and what an inventory change means.
 *
 * @param intentKinds - desired kinds.
 * @param tabs - the session's tab records (`tabsIn`).
 * @param valid - the mirrored kinds; tabs of other kinds (host pages, other
 *   plugins) are never opened nor closed by the mirror.
 * @returns `{ present, missing, close }` — kinds the session has (valid order),
 *   ones the intent wants but the session lacks, ones the session carries that
 *   are no longer wanted.
 */
export function planReplay(intentKinds, tabs, valid) {
	const wanted = new Set(Array.isArray(intentKinds) ? intentKinds : []);
	const open = new Set((Array.isArray(tabs) ? tabs : []).map((tab) => tab?.kind));
	return {
		present: filterKinds(valid, valid).filter((kind) => open.has(kind)),
		missing: filterKinds(valid, valid).filter((kind) => wanted.has(kind) && open.has(kind) === false),
		close: filterKinds(valid, valid).filter((kind) => open.has(kind) && wanted.has(kind) === false),
	};
}

/**
 * The close of a mirrored kind is a preference: drop it from the global intent
 * so no later session reopens it.
 */
export function intentAfterClose(kinds, kind) {
	return (Array.isArray(kinds) ? kinds : []).filter((entry) => entry !== kind);
}

/**
 * Decide a toolbar click's action for one kind (the VS Code activity-bar rule).
 *
 * "Collapse the tab, revealing the next; collapse the column when empty" is NOT
 * decided here: closing the sole docked tab already hides the column (the host's
 * own close rule), so when ours is the visible tab the single right action is
 * close — the host then reveals the next tab or empties the column.
 *
 * @param kind - clicked tool kind (accepted for symmetry; the decision is about the tab).
 * @param tab - its record in the current session, if any.
 * @param surface - `{ expanded, activeTabId }` from the host service.
 * @returns `"open" | "focus" | "close"`
 */
export function planToolClick(kind, tab, surface) {
	if (tab === null || tab === undefined) return "open";
	// Without a snapshot we can at least bring the column and tab forward;
	// guessing "close" could hide what the user was looking at.
	if (surface === null || surface === undefined) return "focus";
	if (surface.expanded === false) return "focus"; // hidden column: reveal, never toggle-shut
	if (surface.activeTabId !== (tab.id ?? tab.tabId)) return "focus"; // background tab: raise it
	return "close"; // the visible tab: collapse it (host reveals the next / closes the column)
}
