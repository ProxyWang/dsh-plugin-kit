/* ---------------- one rail click, decided against THIS session ----------------
 *
 * The right column is per-session, and that is the harness's design: each session
 * keeps its own tabs, undo history and resource pins. This plugin does not carry a
 * cross-session "which tools were open" preference any more — switching session
 * restores whatever that session had, and nothing is opened on the user's behalf.
 *
 * What remains here is the one decision a rail click needs, made purely from the
 * current session's own surface.
 */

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
