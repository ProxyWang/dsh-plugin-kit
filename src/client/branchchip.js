/** The current git branch, shown next to sessions in the sidebar.
 *
 * The workspace list belongs to the Host, which exposes session rows but no
 * project-header slot — so the branch rides on the session row, where the props
 * carry the session id and we can resolve its workspace.
 *
 * One probe serves every row of the same workspace: the store below keeps a
 * single timer per `cwd`, so ten rows of one project cost one `rev-parse` every
 * few seconds instead of ten. A checkout shows up without a reload.
 */

import { createPortal, Fragment, h, useEffect, useRef, useState } from "./react.js";
import { api } from "./api.js";
import { BranchPalette } from "./branchpick.js";


/** How often each workspace re-reads its branch while a row is visible. */
const POLL_MS = 4000;

/** The branch value when a checkout was refused; cleared once the branch moves. */
let errorBranch = "";

/** cwd → `{branch, repo, listeners, timer}`; one entry per mounted workspace. */
const branches = new Map();

/** Read one workspace's branch and push it to its listeners. */
async function readBranch(cwd, entry) {
	const res = await api("git.branch", { cwd });
	const value = res.ok ? res.value : null;
	entry.repo = value?.repo === true;
	entry.branch = entry.repo ? String(value.branch ?? "") : "";
	for (const listener of entry.listeners) listener({ repo: entry.repo, branch: entry.branch });
}

/**
 * Watch one workspace's branch.
 *
 * @param cwd - the workspace to probe
 * @param listener - called with `{repo, branch}` on every refresh
 * @returns an unsubscribe function; the timer stops with the last listener
 */
export function watchBranch(cwd, listener) {
	let entry = branches.get(cwd);
	if (!entry) {
		entry = { repo: false, branch: "", listeners: new Set(), timer: null };
		branches.set(cwd, entry);
		// The callback returns the read promise so a test can await one tick.
		entry.timer = setInterval(() => readBranch(cwd, entry), POLL_MS);
		void readBranch(cwd, entry);
	}
	entry.listeners.add(listener);
	listener({ repo: entry.repo, branch: entry.branch });
	return () => {
		entry.listeners.delete(listener);
		if (entry.listeners.size > 0) return;
		clearInterval(entry.timer);
		branches.delete(cwd);
	};
}

/** Re-read one workspace now, bypassing the poll interval (a checkout just landed). */
function refreshNow(cwd) {
	const entry = branches.get(cwd);
	if (entry) void readBranch(cwd, entry);
}

/** Character budget for the always-visible row chip (the cell is ~16px tall). */
export const BRANCH_CHIP_MAX = 19;

/**
 * Shorten a branch name so its **ending stays complete**.
 *
 * The row cell is narrow, and end-truncation (`feat/profile-match…`) hid exactly
 * the part that tells branches apart. Two rules keep the tail intact:
 *
 * 1. when the part after the last `/` fits, show it alone (`feat/checkout-panel`
 *    → `checkout-panel`) — no ellipsis, nothing lost at the end;
 * 2. otherwise keep the last characters, cutting at a `/`, `-` or `_` boundary so
 *    the label does not start mid-word (`…match-api`).
 *
 * The complete name (prefix included) is in the session hover card.
 *
 * @param name - the branch name
 * @param max - the character budget
 * @returns the label for the narrow row cell
 */
export function shortBranch(name, max = BRANCH_CHIP_MAX) {
	const text = String(name ?? "");
	if (text.length <= max) return text;
	const slash = text.lastIndexOf("/");
	if (slash !== -1) {
		const leaf = text.slice(slash + 1);
		if (leaf.length <= max) return leaf;
	}
	let tail = text.slice(text.length - (max - 1));
	const boundary = tail.search(/[/_-]/);
	if (boundary > 0 && boundary < 6) tail = tail.slice(boundary + 1);
	return `…${tail}`;
}

/**
 * Resolve a session's workspace from the slot's own `useSessions` prop.
 *
 * The slot contract hands every occupant `useSessions` (and says occupants must
 * address their data by Session id, not bind the Session), so the row itself
 * tells us which workspace to probe — no separate service injection needed.
 *
 * @param useSessions - the selector hook supplied by the host slot
 * @param sessionId - the row's session id
 * @returns the workspace path, or "" when it cannot be resolved
 */
export function sessionCwd(useSessions, sessionId) {
	const id = String(sessionId ?? "");
	if (id === "" || typeof useSessions !== "function") return "";
	const cwd = useSessions((select) => select?.byId?.[id]?.cwd);
	return String(cwd ?? "");
}

/**
 * @param props - `{t, cwd}`; `cwd` is the session workspace, empty when unknown
 * @returns the branch chip, or null when the workspace is not a repository
 */
export function SessionBranch({ t, cwd }) {
	const [state, setState] = useState({ repo: false, branch: "" });

	useEffect(() => {
		if (!cwd) return undefined;
		const stop = watchBranch(cwd, setState);
		const onFocus = () => {
			const entry = branches.get(cwd);
			if (entry) void readBranch(cwd, entry);
		};
		if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("focus", onFocus);
		return () => {
			stop();
			if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("focus", onFocus);
		};
	}, [cwd]);

	if (!state.repo || state.branch === "") return null;
	const label = state.branch === "HEAD" ? t("branch.detached") : state.branch;
	return h("span", { className: "ce-branch-chip", title: `${t("branch.current")}: ${label}` },
		h("span", { className: "ce-branch-glyph", "aria-hidden": "true" }, "⎇"),
		h("span", { className: "ce-branch-name" }, shortBranch(label)));
}

/**
 * The dock row below the composer: which workspace this session is in, and on
 * what branch.
 *
 * The sidebar shows the same facts per session row, but while typing the user's
 * eyes are on the composer — repeating the pair just above it answers "am I in
 * the right checkout?" without a glance to the sidebar. The full-width dock was
 * chosen over the pill row below: the branch name reads whole there. The branch rides the shared per-cwd
 * poll (one probe serves sidebar and dock alike); a non-repository workspace
 * still shows its name, and without a cwd there is nothing to say.
 *
 * @param props - `{t, cwd}`; same contract as the chip
 */
export function ComposerWorkspace({ t, cwd }) {
	const [state, setState] = useState({ repo: false, branch: "" });
	const [picking, setPicking] = useState(false);
	const [anchor, setAnchor] = useState(null); // the trigger's rect, for the portalled palette
	const [error, setError] = useState("");
	const trigger = useRef(null);

	useEffect(() => {
		if (!cwd) return undefined;
		return watchBranch(cwd, setState);
	}, [cwd]);
	// A refused checkout stays visible until the next poll proves the branch
	// moved anyway; this row has no toast channel of its own.
	useEffect(() => {
		if (error !== "" && state.branch !== "" && state.branch !== errorBranch) setError("");
	}, [state.branch]);

	// Nothing to add without a repository, and the workspace name is the host's to
	// show (its picker and the left rail both carry it) — so this control is the
	// branch alone, in the composer's own tool row where the host positions it.
	if (cwd === "" || cwd === undefined || !state.repo) return null;
	const label = state.branch === "HEAD" ? t("branch.detached") : state.branch;
	if (label === "") return null;
	const open = () => {
		const rect = trigger.current?.getBoundingClientRect?.();
		setError("");
		errorBranch = state.branch;
		setAnchor(rect ? { left: rect.left, bottom: rect.bottom } : { left: 0, bottom: 0 });
		setPicking(true);
	};
	return h(Fragment, null,
		h("button", {
			ref: trigger,
			type: "button",
			className: `ce-composer-branch${error !== "" ? " ce-ab-behind" : ""}`,
			title: error !== "" ? error : `${cwd} · ${t("branch.current")} ${label}`,
			"aria-label": t("branch.title"),
			onClick: () => (picking ? setPicking(false) : open()),
		},
		h("span", { className: "ce-branch-glyph", "aria-hidden": "true" }, "⎇"),
		h("span", { className: "ce-composer-branch-name" }, label)),
		// The card clips its own overflow, so the palette is portalled to the body and
		// placed from the trigger's rect — upward, so it never covers the input.
		picking
			? createPortal(
				h("div", { className: "ce-composer-palette", style: { left: `${Math.round(anchor.left)}px`, bottom: `${Math.round((typeof window !== "undefined" ? window.innerHeight : 0) - anchor.bottom + 8)}px` } },
					h(BranchPalette, {
						cwd,
						current: state.branch,
						t,
						ignoreSelector: ".ce-composer-branch",
						// fetch is safe (no worktree change) and is what makes remote
						// branches pickable; pull/push live in the Changes page, where the
						// status context they need exists.
						onFetch: () => void api("git.fetch", { cwd }),
						onClose: () => setPicking(false),
						onDone: (ok, err) => {
							setPicking(false);
							if (!ok) {
								setError(String(err ?? t("error")));
								return;
							}
							refreshNow(cwd);
						},
					})),
				typeof document !== "undefined" ? document.body : null,
			)
			: null,
	);
}

/**
 * The full branch, shown in the session's hover card.
 *
 * The row cell is icon-sized (16px tall, narrow), so the always-visible chip has
 * to shorten; the hover card has room for words and is where the complete name
 * belongs.
 *
 * @param props - `{t, cwd}`; same contract as the chip
 */
export function SessionBranchCard({ t, cwd }) {
	const [state, setState] = useState({ repo: false, branch: "" });

	useEffect(() => {
		if (!cwd) return undefined;
		return watchBranch(cwd, setState);
	}, [cwd]);

	if (!state.repo || state.branch === "") return null;
	const label = state.branch === "HEAD" ? t("branch.detached") : state.branch;
	return h("div", { className: "ce-branch-card", title: label },
		h("span", { className: "ce-branch-glyph", "aria-hidden": "true" }, "⎇"),
		h("span", { className: "ce-branch-card-label" }, `${t("branch.current")} · `),
		h("span", { className: "ce-branch-card-name" }, label));
}
