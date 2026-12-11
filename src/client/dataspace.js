/* ---------------- data space: document artifacts kept out of the repository ----------------
 *
 * An agent's reports, decks and exports are deliverables, not source. This panel
 * shows what has been collected into this workspace's data space and offers the
 * one action that matters: gathering the artifacts still sitting in the workspace.
 *
 * Collecting MOVES files, so it never happens on a single click: the button runs a
 * dry pass, the panel states what would move and what git protects, and only an
 * explicit confirm performs it.
 */

import { h, useCallback, useEffect, useRef, useState } from "./react.js";
import { api } from "./api.js";
import { IconRefresh } from "./icons.js";

/** Human size for the row label; artifacts are KB-to-MB, never bytes. */
export function formatSize(bytes) {
	const n = Number(bytes);
	if (!Number.isFinite(n) || n < 0) return "";
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Relative time for the row's second line. */
function ago(mtimeMs, now = Date.now()) {
	const s = Math.max(0, Math.round((now - Number(mtimeMs || now)) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.round(s / 60)}m`;
	if (s < 86400) return `${Math.round(s / 3600)}h`;
	return `${Math.round(s / 86400)}d`;
}

/**
 * The data space panel.
 *
 * @param props - `{cwd, t, say}`; `cwd` is the session workspace
 */
export function DataSpaceView({ cwd, t, say }) {
	const [state, setState] = useState(null); // {root, entries, total, truncated}
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [plan, setPlan] = useState(null); // a dry-run result awaiting confirmation
	const [confirmDelete, setConfirmDelete] = useState("");
	const seq = useRef(0);

	const load = useCallback(async () => {
		if (!cwd) return;
		const mine = ++seq.current;
		const res = await api("dataspace.list", { cwd });
		// A workspace switch mid-flight must not paint the old space's listing.
		if (seq.current !== mine) return;
		if (!res.ok) {
			setError(String(res.error ?? ""));
			setState(null);
			return;
		}
		setError("");
		setState(res.value);
	}, [cwd]);

	useEffect(() => {
		setPlan(null);
		setConfirmDelete("");
		void load();
	}, [load]);

	const preview = useCallback(async () => {
		if (!cwd || busy) return;
		setBusy(true);
		const res = await api("dataspace.collect", { cwd, dryRun: true });
		setBusy(false);
		if (!res.ok) {
			say(`${t("error")}: ${res.error}`, "error");
			return;
		}
		if ((res.value.moved ?? []).length === 0 && (res.value.skippedTracked ?? []).length === 0) {
			say(t("space.nothingToCollect"), "info");
			return;
		}
		setPlan(res.value);
	}, [cwd, busy, say, t]);

	const confirm = useCallback(async () => {
		if (!cwd || busy) return;
		setBusy(true);
		const res = await api("dataspace.collect", { cwd });
		setBusy(false);
		setPlan(null);
		if (!res.ok) {
			say(`${t("error")}: ${res.error}`, "error");
			return;
		}
		const n = (res.value.moved ?? []).length;
		const kept = (res.value.skippedTracked ?? []).length;
		say(t("space.collected", { n, kept }), n > 0 ? "info" : "error");
		await load();
	}, [cwd, busy, say, t, load]);

	const remove = useCallback(async (path) => {
		if (!cwd || busy) return;
		setBusy(true);
		const res = await api("dataspace.delete", { cwd, path });
		setBusy(false);
		setConfirmDelete("");
		if (!res.ok) {
			say(`${t("error")}: ${res.error}`, "error");
			return;
		}
		await load();
	}, [cwd, busy, say, load]);

	if (!cwd) return h("div", { className: "ceds-root ce-scroll" }, h("div", { className: "ceds-note" }, t("space.noSession")));

	const entries = state?.entries ?? [];
	return h("div", { className: "ceds-root ce-scroll" },
		h("div", { className: "ceds-head" },
			h("span", { className: "ceds-title" }, t("space.title")),
			h("span", { className: "ceds-count" }, state === null ? "" : t("space.count", { n: state.total })),
			h("button", { type: "button", className: "ce-tool ce-tiny", title: t("space.refresh"), "aria-label": t("space.refresh"), disabled: busy, onClick: () => void load() }, h(IconRefresh, { size: 13 })),
			h("button", { type: "button", className: "ce-sk-btn", disabled: busy, onClick: () => void preview() }, t("space.collect")),
		),
		state?.root ? h("div", { className: "ceds-rootpath", title: state.root }, state.root) : null,
		error !== "" ? h("div", { className: "ceds-error", role: "alert" }, error) : null,
		// A collect moves files out of the workspace: state the consequences first.
		plan
			? h("div", { className: "ceds-plan", role: "alertdialog", "aria-label": t("space.confirmTitle") },
				h("div", { className: "ceds-plan-title" }, t("space.confirmTitle")),
				h("div", { className: "ceds-plan-line" }, t("space.willMove", { n: (plan.moved ?? []).length })),
				(plan.skippedTracked ?? []).length > 0
					? h("div", { className: "ceds-plan-warn" }, t("space.trackedKept", { n: plan.skippedTracked.length }))
					: null,
				(plan.skippedLarge ?? []).length > 0
					? h("div", { className: "ceds-plan-warn" }, t("space.tooLarge", { n: plan.skippedLarge.length }))
					: null,
				h("div", { className: "ceds-plan-files" }, (plan.moved ?? []).slice(0, 12).map((m) => h("div", { key: m.from, className: "ceds-plan-file" }, m.from))),
				(plan.moved ?? []).length > 12 ? h("div", { className: "ceds-plan-more" }, `… +${plan.moved.length - 12}`) : null,
				h("div", { className: "ceds-plan-actions" },
					h("button", { type: "button", className: "ce-sk-btn", disabled: busy, onClick: () => void confirm() }, t("space.confirm")),
					h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", disabled: busy, onClick: () => setPlan(null) }, t("space.cancel")),
				),
			)
			: null,
		state === null
			? h("div", { className: "ceds-note" }, error === "" ? "…" : null)
			: entries.length === 0
				? h("div", { className: "ceds-empty" },
					h("div", { className: "ceds-empty-title" }, t("space.empty")),
					h("div", { className: "ceds-empty-hint" }, t("space.emptyHint")),
				)
				: h("div", { className: "ceds-list" }, entries.map((entry) => h("div", { key: entry.path, className: "ceds-row" },
					h("div", { className: "ceds-row-main" },
						h("span", { className: "ceds-row-name", title: entry.path }, entry.name),
						h("span", { className: "ceds-row-meta" }, `${formatSize(entry.size)} · ${ago(entry.mtimeMs)}`),
					),
					confirmDelete === entry.path
						? h("span", { className: "ceds-row-confirm" },
							h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", disabled: busy, onClick: () => void remove(entry.path) }, t("space.delete")),
							h("button", { type: "button", className: "ce-tool ce-tiny", disabled: busy, onClick: () => setConfirmDelete("") }, "×"),
						)
						: h("button", { type: "button", className: "ce-tool ce-tiny", title: t("space.deleteTitle"), "aria-label": t("space.deleteTitle"), disabled: busy, onClick: () => setConfirmDelete(entry.path) }, "🗑"),
				))),
		state?.truncated ? h("div", { className: "ceds-note" }, t("space.truncated")) : null,
	);
}

/** Body of the top-level "资料空间" sidebar tab: resolves the session cwd itself. */
export function DataSpaceTabBody({ sessionId, useSessions, t }) {
	const cwd = useSessions ? useSessions((sessions) => (sessionId ? sessions.byId[sessionId]?.cwd : void 0)) : void 0;
	const [note, setNote] = useState(null);
	const timer = useRef(null);
	const say = (text, kind = "info") => {
		setNote({ text, kind });
		if (timer.current) clearTimeout(timer.current);
		timer.current = setTimeout(() => setNote(null), 5000);
	};
	useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
	return h("div", { className: "ceds-wrap" },
		note ? h("div", { className: `ceds-toast ceds-toast-${note.kind}`, role: "status" }, note.text) : null,
		h(DataSpaceView, { cwd: cwd ?? "", t, say }),
	);
}

/** Title of the tab: the panel's own name, with the artifact count beside it. */
export function DataSpaceTitle({ useTabInfo, t }) {
	const tab = useTabInfo ? useTabInfo()?.tab : null;
	return h("span", { className: "ceds-tabtitle" }, tab?.title || t("space.title"));
}
