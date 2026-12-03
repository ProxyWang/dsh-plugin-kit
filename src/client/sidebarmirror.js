/* ---------------- sidebar mirror: the tab strip follows you, not the chat ----------------
 *
 * Session-scoped layout is a host design we chose not to fork (see
 * sidebarintent.js): the harness keeps undo history and resource pins per
 * session, and rewriting that from outside is not worth a plugin's patch. The
 * plugin side can still make the strip FEEL global: remember which of our tool
 * pages are open, and when the user switches session (or project), open the
 * remembered set in the new session before it is even looked at. Content then
 * follows the session naturally — our panels read the current session's cwd —
 * so "Code" means the new project's code with no further plumbing.
 *
 * Three rules keep it honest:
 * - A close is a preference, everywhere. Closing 代码 in any session removes it
 *   from the intent, so the next session does not reopen it.
 * - Only our kinds are touched. Host pages (terminal, guide) and other plugins'
 *   tabs never enter the mirror.
 * - Only the VISIBLE session's changes mean intent. A background session losing
 *   a tab (cleanup, teardown) refreshes its record silently — otherwise an
 *   event the user never performed would erase their preference everywhere.
 */

import { intentAfterClose, planReplay, readIntent, writeIntent } from "./sidebarintent.js";

/** Re-read the layout shortly after a switch: the new seat adopts asynchronously. */
const SETTLE_MS = 250;

/** Keep a kind list in launch order (the caller's `kinds` is that order). */
function inOrder(kinds, wanted) {
	const set = new Set(wanted);
	return kinds.filter((kind) => set.has(kind));
}

/**
 * Wire the mirror onto the host service.
 *
 * @param deps - `sidebarRight` (host service), `kinds` (our tab kinds in launch
 *   order), optional `storage` and scheduler (injectable for tests).
 * @returns a disposer; unloading the plugin stops mirroring entirely.
 */
export function installSidebarMirror({ sidebarRight, kinds, storage, later, sooner }) {
	const schedule = later ?? ((fn, ms) => setTimeout(fn, ms));
	const cancel = sooner ?? ((id) => clearTimeout(id));
	const intent = readIntent(storage, kinds);
	const known = new Map(); // sessionId → Set<kinds on the strip>
	let current = ""; // the session the mirror last reconciled
	let settleTimer = null;
	let stopped = false;

	const persist = (lastKind) => {
		if (lastKind !== undefined && lastKind !== "") intent.lastKind = lastKind;
		writeIntent(intent.kinds, intent.lastKind, storage, kinds);
	};

	const tabsOf = (sessionId) => {
		if (typeof sidebarRight.tabsIn === "function") return sidebarRight.tabsIn(sessionId);
		const rows = sidebarRight.openTabs?.getSnapshot?.() ?? [];
		return rows.filter((row) => row.sessionId === sessionId);
	};

	/**
	 * Sync one session against the intent.
	 * @param sessionId - the session whose strip changed.
	 * @param observed - whether this session's previous membership was recorded
	 *   (only then do diffs carry user meaning).
	 */
	const reconcile = (sessionId, { replay, diff }) => {
		if (stopped || !sessionId) return;
		const plan = planReplay(intent.kinds, tabsOf(sessionId), kinds);
		const present = new Set(plan.present);
		const previous = known.get(sessionId);
		if (diff && previous !== undefined) {
			let changed = false;
			for (const kind of previous) {
				if (present.has(kind) || !intent.kinds.includes(kind)) continue;
				intent.kinds = intentAfterClose(intent.kinds, kind);
				changed = true;
			}
			for (const kind of present) {
				if (previous.has(kind) || intent.kinds.includes(kind)) continue;
				intent.kinds = inOrder(kinds, [...intent.kinds, kind]);
				changed = true;
			}
			if (changed) persist([...present].at(-1));
		} else if (previous === undefined) {
			// First sight of a session: seed its record without treating its tabs
			// as a fresh preference — they are this session's own state.
			for (const kind of present) if (!intent.kinds.includes(kind)) intent.kinds = inOrder(kinds, [...intent.kinds, kind]);
			persist([...present].at(-1) ?? intent.lastKind);
		}
		known.set(sessionId, present);
		if (replay !== false) {
			for (const kind of planReplay(intent.kinds, tabsOf(sessionId), kinds).missing) {
				try {
					sidebarRight.openTab(kind);
				} catch {
					// A kind whose type is not registered yet (startup ordering) is
					// retried on the settle pass, not hammered on every emit.
				}
			}
		}
	};

	const onSwitch = (sessionId) => {
		if (stopped || !sessionId || sessionId === current) return;
		current = sessionId;
		reconcile(sessionId, { replay: true, diff: false });
		// Adoption is asynchronous; one settle pass covers a layout that was not
		// readable yet. openTab is idempotent, so a double pass is harmless.
		if (settleTimer !== null) cancel(settleTimer);
		settleTimer = schedule(() => {
			settleTimer = null;
			reconcile(current, { replay: true, diff: false });
		}, SETTLE_MS);
	};

	const stopMounted = typeof sidebarRight.mounted?.subscribe === "function"
		? sidebarRight.mounted.subscribe((sessionId) => onSwitch(sessionId ?? ""))
		: () => {};
	const stopTabs = typeof sidebarRight.openTabs?.subscribe === "function"
		? sidebarRight.openTabs.subscribe(() => {
			if (stopped) return;
			const screen = sidebarRight.mounted?.getSnapshot?.() ?? "";
			if (screen && screen !== current) onSwitch(screen);
			else reconcile(screen, { replay: true, diff: true });
			// Background sessions: refresh records silently.
			for (const row of sidebarRight.openTabs?.getSnapshot?.() ?? []) {
				if (row.sessionId === screen) continue;
				const set = known.get(row.sessionId);
				if (set !== undefined) set.add(row.kind);
			}
		})
		: () => {};

	onSwitch(sidebarRight.mounted?.getSnapshot?.() ?? "");

	return () => {
		stopped = true;
		if (settleTimer !== null) cancel(settleTimer);
		stopMounted();
		stopTabs();
	};
}
