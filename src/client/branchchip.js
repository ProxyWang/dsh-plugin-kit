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

import { h, useEffect, useLayoutEffect, useRef, useState } from "./react.js";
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

/**
 * How far the composer card's left edge sits to the right of this row, or null when
 * the card cannot be located.
 *
 * A width formula copied from the card does NOT line up: the host renders this row
 * inside a different container in the two composer states (the hero stack is
 * narrowed and centred, the active one is full width), so the same percentages
 * resolve to different insets — measured as ~30px in a new conversation and ~40px
 * in a continued one. Reading the card's real geometry is the only thing that
 * cannot be wrong about the host's current layout.
 *
 * @param row - this row's element
 * @returns the pixel offset to apply as left padding, or null
 */
export function cardInset(row) {
	if (!row || typeof row.getBoundingClientRect !== "function") return null;
	let scope = row.parentElement;
	while (scope && !scope.querySelector?.("[data-composer-dock]")) scope = scope.parentElement;
	if (!scope) return null;
	// The host's own pill row INSIDE the card is the anchor — measure it directly.
	// Walking up from it to "the common scope's direct child" picked the wrapper
	// AROUND the card (x 62) instead of the card (x 137), which under-padded by 75px.
	// The dock's left edge is the card's content edge, so it is both stable and the
	// same line the placeholder text starts on.
	const dock = scope.querySelector("[data-composer-dock]");
	if (!dock || typeof dock.getBoundingClientRect !== "function") return null;
	return Math.round(dock.getBoundingClientRect().left - row.getBoundingClientRect().left);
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
	const [error, setError] = useState("");

	useEffect(() => {
		if (!cwd) return undefined;
		return watchBranch(cwd, setState);
	}, [cwd]);
	// A refused checkout stays visible until the next poll proves the branch
	// moved anyway; the composer row has no toast channel of its own.
	useEffect(() => {
		if (error !== "" && state.branch !== "" && state.branch !== errorBranch) setError("");
	}, [state.branch]);

	// Align with the composer card's real left edge.
	//
	// A width formula copied from the card does NOT line up: the host renders this
	// row inside a different container in the two composer states (the hero stack is
	// narrowed and centred, the active one is full width), so the same percentages
	// resolve to different insets — measured as ~30px in a new conversation and
	// ~40px in a continued one. Measuring the card once per layout is the only thing
	// that cannot be wrong about the host's current geometry.
	const rowRef = useRef(null);
	useLayoutEffect(() => {
		const row = rowRef.current;
		if (!row) return undefined;
		const measure = () => {
			const delta = cardInset(row);
			// A negative delta would push the chip off the left edge; the card is never
			// left of this row, so clamp rather than render outside the frame.
			if (delta !== null) row.style.paddingLeft = `${Math.max(0, delta)}px`;
		};
		measure();
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
		if (observer && row.parentElement) observer.observe(row.parentElement);
		if (typeof window !== "undefined") window.addEventListener("resize", measure);
		return () => {
			observer?.disconnect();
			if (typeof window !== "undefined") window.removeEventListener("resize", measure);
		};
		// The row does not exist on mount: until git.branch answers, `repo` is false and
		// the component renders null, so the ref is not attached yet. With an empty dep
		// list the effect ran once against a null ref and never again, leaving the chip
		// unpadded and sitting left of the card. Re-run whenever the row's own content
		// changes — that is exactly when it may have just appeared.
	}, [state.repo, state.branch]);

	// The workspace NAME is deliberately absent: the host already shows it — in the
	// hero's workspace picker directly above this row, and in the left rail's
	// workspace list. Repeating it here made the row read as a duplicate of the
	// control above it. What the host never shows is the BRANCH, so that is all
	// this row carries; the full path stays in the title for the hover.
	if (cwd === "" || cwd === undefined || !state.repo) return null;
	const label = state.branch === "HEAD" ? t("branch.detached") : state.branch;
	if (label === "") return null;
	return h("span", { ref: rowRef, className: "ce-composer-workspace", title: `${cwd} · ${t("branch.current")} ${label}` },
		h("button", {
			type: "button",
			className: `ce-composer-workspace-branch${error !== "" ? " ce-ab-behind" : ""}`,
			title: error !== "" ? error : t("branch.title"),
			"aria-label": t("branch.title"),
			onClick: () => {
				setError("");
				errorBranch = state.branch;
				setPicking((v) => !v);
			},
		},
		h("span", { className: "ce-branch-glyph", "aria-hidden": "true" }, "⎇"),
		// Full width above the composer: the whole branch reads here, unlike
		// the 19-char budget of the narrow sidebar row chip.
		h("span", { className: "ce-composer-branch-name" }, label)),
		picking
			? h(BranchPalette, {
				cwd,
				current: state.branch,
				t,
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
			})
			: null);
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
