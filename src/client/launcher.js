/* ---------------- redesigned right-sidebar guide launcher ----------------
 * Replaces the shipped "Start" card list through the official
 * `sidebar.right.tab.guide` chain slot (contract read from
 * @deepseek-ai/dsh-client-ui-sidebar-right 0.2.2-rc.1 types):
 *   - entries come from ctx.sidebarRightTabs.entries()[].guide[]
 *     ({id, order, title(), description?(), icon?, commandId?}, kind on the definition)
 *   - picking a card is ctx.sidebarRight.openTab(kind) — acts on the on-screen session
 *   - shortcut chips come from the shortcuts catalog when it exposes one
 * Renders grouped compact rows; bails to null (shipped guide stays) when the
 * registry is unreadable or empty.
 */

import { h } from "./react.js";

const GROUPS = [
	{ id: "skills", test: (kind) => /skill/.test(kind) },
	{ id: "run", test: (kind) => /(terminal|shell|browser|web)/.test(kind) },
	{ id: "code", test: (kind) => /^(files|code|document)/.test(kind) },
];
const GROUP_ORDER = ["code", "run", "skills", "more"];

/** The Code IDE owns the primary workspace explorer. Keep the host file tab
 * available to the shell, but do not present a second entry in the Start page. */
export function isRedundantWorkspaceFiles(def) {
	return String(def?.kind ?? "") === "files";
}

export function groupOf(kind) {
	return GROUPS.find((g) => g.test(String(kind)))?.id ?? "more";
}

/** Flatten registry definitions into grouped, ordered guide boxes. */
export function collectBoxes(registry) {
	let defs = [];
	try {
		defs = registry.entries();
	} catch {
		return [];
	}
	const boxes = [];
	for (const def of defs ?? []) {
		if (!def || typeof def !== "object" || isRedundantWorkspaceFiles(def)) continue;
		for (const entry of def.guide ?? []) {
			if (!entry || typeof entry !== "object") continue;
			boxes.push({ kind: def.kind, entry, group: groupOf(def.kind) });
		}
	}
	boxes.sort((a, b) => {
		const ga = GROUP_ORDER.indexOf(a.group);
		const gb = GROUP_ORDER.indexOf(b.group);
		if (ga !== gb) return ga - gb;
		return (a.entry.order ?? 0) - (b.entry.order ?? 0);
	});
	return boxes;
}

function shortcutCatalog(shortcuts) {
	if (!shortcuts || typeof shortcuts !== "object") return new Map();
	for (const name of ["list", "catalog", "entries", "all"]) {
		const fn = shortcuts[name];
		if (typeof fn !== "function") continue;
		try {
			const value = fn.call(shortcuts);
			if (!Array.isArray(value)) continue;
			const map = new Map();
			for (const item of value) {
				if (item && typeof item === "object" && typeof item.id === "string") map.set(item.id, item);
			}
			return map;
		} catch { /* probe the next candidate */ }
	}
	return new Map();
}

function bindingLabel(cat) {
	if (!cat) return "";
	for (const value of [cat.bindingLabel, cat.binding?.label, cat.binding, cat.accelerator, cat.keys, cat.currentLabel]) {
		if (typeof value === "string" && value !== "") return value;
	}
	return "";
}

/**
 * Whether the host no longer holds this tab, even though the listing still shows it.
 *
 * `tabsIn` reads the dock layout; `focus` requires a *committed occurrence* per
 * Session. After a plugin reload (or a kind re-registered late) the layout keeps
 * painting a row the occurrence table dropped, and the host answers
 * `sidebarRight: tab "tab5" has no committed occurrence in session "…"`.
 */
export function isGoneTabRow(error) {
	return /no committed occurrence|unknown tab|no such tab/i.test(String(error?.message ?? error));
}

/**
 * Raise a listed tab, and re-place it by kind when the host cannot raise it.
 *
 * `openTab(kind)` goes through the kind table and never touches the stale tab id,
 * so a row the host refuses is reopened rather than turning the click into an
 * internal lifecycle message.
 */
export function raiseTab(sidebarRight, tabId, kind) {
	try {
		sidebarRight.focus(tabId);
	} catch (error) {
		if (!isGoneTabRow(error)) throw error;
		sidebarRight.openTab(kind);
	}
}

/**
 * Open a tool page in the current session, keeping the host's placement rules.
 *
 * `openTabFromTarget` preserves three things `openTab(kind)` cannot express: raising
 * an already-floated page, targeting a specific dock pane, and replacing a guide tab.
 * But it is guarded by `isTargetCurrent`, which returns FALSE — and then the call
 * silently does NOTHING — once the target's pane, tab, aborted signal or navigation
 * revision no longer match. A rail click hits that after a close/reopen or a plugin
 * reload: no error to catch, no page opened.
 *
 * So the host path is tried first and its effect is OBSERVED (a tab of this kind is
 * present afterwards). When it produced nothing, place by kind — `openTab` resolves
 * the live session itself and has no freshness guard.
 */
export function openToolTab(sidebarRight, kind, target) {
	// Success means the page is now the ACTIVE tab, not merely present: a tab of this
	// kind can already sit in another pane while the guarded call did nothing at all.
	const activeKind = () => {
		const activeId = sidebarRight.active?.()?.id;
		if (activeId === undefined) return "";
		const sessionId = sidebarRight.mounted?.getSnapshot?.();
		const rows = typeof sidebarRight.tabsIn === "function" && typeof sessionId === "string"
			? sidebarRight.tabsIn(sessionId)
			: (sidebarRight.openTabs?.getSnapshot?.() ?? []).filter((tab) => tab.sessionId === sessionId);
		return (rows ?? []).find((tab) => (tab.id ?? tab.tabId) === activeId)?.kind ?? "";
	};
	if (target && target.paneId !== undefined) {
		try {
			sidebarRight.openTabFromTarget(kind, target);
		} catch (error) {
			if (!isGoneTabRow(error)) throw error;
		}
		if (activeKind() === kind) return;
	}
	sidebarRight.openTab(kind);
}

/**
 * The current right-column target, tolerating a ghost active tab.
 *
 * `commandTarget()` resolves the pane's `activeTabId` through the occurrence table
 * and THROWS when that row exists only in the persisted layout — exactly the state
 * a plugin reload leaves behind. It is the FIRST call the rail router makes, so no
 * later fallback can rescue the click. The Session itself is fine: answer with a
 * target that carries no tab id, and the host places a fresh page. Any other
 * failure is rethrown for the caller to report.
 */
export function currentTarget(sidebarRight) {
	try {
		return sidebarRight.commandTarget(null);
	} catch (error) {
		if (!isGoneTabRow(error)) throw error;
		const sessionId = sidebarRight.mounted?.getSnapshot?.();
		return typeof sessionId === "string" && sessionId !== "" ? { sessionId } : undefined;
	}
}

/** Reuse a browser already held by the on-screen session, including floated panes.
 * Keep navigation untouched when focusing an existing page. The short guard
 * covers repeated clicks before the inventory publishes a newly opened tab.
 */
export function makeBrowserOpener(sidebarRight, now = Date.now) {
	let pendingSession;
	let openedAt = -Infinity;
	return () => {
		const sessionId = sidebarRight.mounted?.getSnapshot?.();
		if (sessionId !== undefined && typeof sidebarRight.focus === "function") {
			const tabs = typeof sidebarRight.tabsIn === "function"
				? sidebarRight.tabsIn(sessionId)
				: sidebarRight.openTabs?.getSnapshot?.()?.filter((tab) => tab.sessionId === sessionId) ?? [];
			// Same choice the rail router makes: the ACTIVE instance when it is one of
			// ours, otherwise the most recently opened. `find` took the first tab, so
			// the launcher and the rail could land on different browser pages.
			const browsers = tabs.filter((tab) => tab.kind === "browser");
			const activeId = sidebarRight.active?.()?.id;
			const existing = browsers.find((tab) => (tab.id ?? tab.tabId) === activeId) ?? browsers.at(-1);
			if (existing) {
				if (sidebarRight.isExpanded?.() === false) sidebarRight.toggleExpanded();
				raiseTab(sidebarRight, existing.id ?? existing.tabId, "browser");
				return;
			}
		}
		const time = now();
		if (pendingSession === sessionId && time - openedAt < 500) return;
		pendingSession = sessionId;
		openedAt = time;
		try {
			sidebarRight.openTab("browser");
		} catch (error) {
			openedAt = -Infinity;
			throw error;
		}
	};
}

export function makeLauncher({ registry, sidebarRight, getShortcuts, t }) {
	const openBrowser = makeBrowserOpener(sidebarRight);
	return function Launcher() {
		const boxes = collectBoxes(registry);
		if (boxes.length === 0) return null;
		const catalog = shortcutCatalog(getShortcuts ? getShortcuts() : null);
		const sections = [];
		let currentGroup = null;
		for (const box of boxes) {
			if (box.group !== currentGroup) {
				currentGroup = box.group;
				sections.push(h("div", { key: `s:${currentGroup}`, className: "cel-section" }, t(`launcher.${currentGroup}`)));
			}
			const { entry, kind } = box;
			const icon = typeof entry.icon === "function" ? h(entry.icon, {}) : null;
			const kbd = bindingLabel(catalog.get(entry.commandId));
			sections.push(h("button", {
				key: `${kind}:${entry.id}`,
				type: "button",
				className: "cel-row",
				title: typeof entry.description === "function" ? entry.description() : "",
				onClick: () => {
					try {
						if (kind === "browser") openBrowser();
						else sidebarRight.openTab(kind);
					} catch (error) {
						console.warn("code-explorer: launcher open failed", error);
					}
				},
			},
			h("span", { className: `cel-ico cel-ico-${box.group}` }, icon),
			h("span", { className: "cel-mid" },
				h("span", { className: "cel-title" }, typeof entry.title === "function" ? entry.title() : String(entry.id)),
				typeof entry.description === "function" ? h("span", { className: "cel-desc" }, entry.description()) : null,
			),
			kbd ? h("kbd", { className: "cel-kbd" }, kbd) : null,
			));
		}
		return h("div", { className: "cel-root ce-scroll" }, sections);
	};
}
