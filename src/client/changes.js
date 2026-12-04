/* ---------------- git changes panel (commit box + staged/unstaged + branch + commits + stash) ---------------- */

import { Fragment, h, useCallback, useEffect, useRef, useState } from "./react.js";
import { api } from "./api.js";
import { fileDragProps } from "./filedrag.js";
import { copyChangePath, CopyChangePathButton } from "./copypath.js";
import { IconRefresh } from "./icons.js";
import { ChangeTree } from "./changetree.js";
import { useDismissLayer } from "./dismiss.js";
import { createDirectoryRequests } from "./treemodel.js";

/** Porcelain xy: the index (first) column decides whether the entry is staged. */
export function isStagedXy(xy) {
	return typeof xy === "string" && xy.length > 0 && xy[0] !== " " && xy[0] !== "?";
}

export function ChangesPanel({ cwd, t, git, repos, repoSel, onSelectRepo, commitsOpen, setCommitsOpen, onOpenCommit, onOpenDiff, onDiscard, onDiscardDir, onDelete, onDeleteDir, onStage, onStageDir, onUnstage, onUnstageDir, onCommit, committing, onNotify, refresh, sessionId, onCherryPick, onResolve, onSequencer, compare, setCompare, seqDisabled, onAiMessage }) {
	const [treeView, setTreeView] = useState(true);
	const [message, setMessage] = useState("");
	const [aiBusy, setAiBusy] = useState(false);
	const [amend, setAmend] = useState(false);
	const [filterQuery, setFilterQuery] = useState("");
	// Stash section state — all hooks must run before the early returns below.
	const [stashes, setStashes] = useState([]);
	const [stashOpen, setStashOpen] = useState(false);
	const [stashSaving, setStashSaving] = useState(false);
	const [stashMsg, setStashMsg] = useState("");
	const [stashUntracked, setStashUntracked] = useState(false);
	const [stashBusy, setStashBusy] = useState(false);
	const [stashConfirm, setStashConfirm] = useState(null);
	// Two-step commit for cherry-pick: first click arms, second picks.
	const [pickConfirm, setPickConfirm] = useState(null);
	// Flat view renders rows in a plain map, so its delete confirmation lives here.
	const [flatDelete, setFlatDelete] = useState(null);
	const stashSaveRef = useDismissLayer({ open: stashSaving, onDismiss: () => setStashSaving(false), ignoreSelector: '[data-ce-popup-trigger="stash-save"]' });
	const stashConfirmRef = useDismissLayer({ open: stashConfirm !== null, onDismiss: () => setStashConfirm(null) });
	const repoArgs = repoSel ? { cwd, repo: repoSel } : { cwd };
	const isRepo = Boolean(git && git.repo);
	// tree.js's guard, for the same reason: a listing belongs to one workspace
	// generation. Stash refs are positional, so an answer from the previous
	// workspace landing last would both show the wrong list and make Apply/Drop
	// act on another repository's stash.
	const stashRequestsRef = useRef(null);
	if (stashRequestsRef.current === null) stashRequestsRef.current = createDirectoryRequests();
	const refreshStashes = useCallback(() => {
		stashRequestsRef.current.reset();
		setStashes([]);
		if (!cwd || !isRepo) return;
		const isCurrent = stashRequestsRef.current.begin(repoSel ?? "");
		api("git.stash.list", repoSel ? { cwd, repo: repoSel } : { cwd })
			.then((res) => {
				if (!isCurrent()) return;
				if (res.ok && Array.isArray(res.value?.stashes)) setStashes(res.value.stashes);
			})
			.catch(() => {});
	}, [cwd, repoSel, isRepo]);
	useEffect(refreshStashes, [refreshStashes]);
	const stashSave = () => {
		if (stashBusy) return;
		setStashBusy(true);
		api("git.stash.save", { ...repoArgs, message: stashMsg.trim(), includeUntracked: stashUntracked })
			.then((res) => {
				setStashBusy(false);
				const value = res.ok ? res.value ?? {} : { error: res.error };
				if (Array.isArray(value.stashes)) setStashes(value.stashes);
				setStashSaving(false);
				setStashMsg("");
				refresh?.();
				if (value.error) onNotify?.(`${t("error")}: ${value.error}`, "error");
				else onNotify?.(t("stash.saved"));
			})
			.catch(() => setStashBusy(false));
	};
	const stashApply = (ref, pop) => {
		if (stashBusy) return;
		setStashBusy(true);
		api(pop ? "git.stash.pop" : "git.stash.apply", { ...repoArgs, ref })
			.then((res) => {
				setStashBusy(false);
				const value = res.ok ? res.value ?? {} : { error: res.error };
				if (Array.isArray(value.stashes)) setStashes(value.stashes);
				refresh?.();
				if (value.error) onNotify?.(`${t("error")}: ${value.error}`, "error");
				else onNotify?.(pop ? t("stash.popped") : t("stash.applied"));
			})
			.catch(() => setStashBusy(false));
	};
	const stashDrop = (ref) => {
		if (stashBusy) return;
		setStashBusy(true);
		api("git.stash.drop", { ...repoArgs, ref })
			.then((res) => {
				setStashBusy(false);
				setStashConfirm(null);
				const value = res.ok ? res.value ?? {} : { error: res.error };
				if (Array.isArray(value.stashes)) setStashes(value.stashes);
				if (value.error) onNotify?.(`${t("error")}: ${value.error}`, "error");
				else onNotify?.(t("stash.dropped"));
			})
			.catch(() => setStashBusy(false));
	};
	const selector = repos && repos.length > 0
		? h(
			"select",
			{ className: "ce-input ce-repo", value: repoSel ?? "", onChange: (event) => onSelectRepo(event.target.value || null) },
			h("option", { value: "" }, t("changes.pickRepo")),
			repos.map((r) => h("option", { key: r.root, value: r.root }, `${r.root.split("/").pop()} · ${r.branch}${r.dirtyCount ? ` · ~${r.dirtyCount}` : ""}`)),
		)
		: null;
	if (!git) return h("div", { className: "ce-rail ce-scroll" }, selector, h("div", { className: "ce-note" }, t("loading")));
	if (git.error) return h("div", { className: "ce-rail ce-scroll" }, selector, h("div", { className: "ce-note" }, git.error));
	if (!git.repo) return h("div", { className: "ce-rail ce-scroll" }, selector, repos && repos.length === 0 ? h("div", { className: "ce-note" }, t("changes.notRepo")) : null);
	const onCopyPath = (path, relative) => copyChangePath({ cwd, repo: git.root || repoSel, path, relative, onNotify, t });
	const badge = (xy) => (xy === "??" ? "U" : xy.trim()[0] === "A" || xy.trim()[0] === "?" ? "A" : xy.trim()[0] || "M");
	const staged = git.working.filter((f) => isStagedXy(f.xy));
	const unstaged = git.working.filter((f) => !isStagedXy(f.xy));
	const q = filterQuery.trim().toLowerCase();
	const matchesPath = (value) => !q || String(value?.path ?? value ?? "").toLowerCase().includes(q);
	const visibleStaged = staged.filter(matchesPath);
	const visibleUnstaged = unstaged.filter(matchesPath);
	const visibleBranchFiles = (git.branchFiles ?? []).filter(matchesPath);
	const flatRows = (files, prefix, scope) => files.map((file) =>
		h("div", { ...fileDragProps({ cwd, repo: git.root, path: file.path, scope, source: "changes", sessionId }), key: `${prefix}:${file.path}`, className: "ce-row cet-row", title: file.path },
			h("button", { type: "button", className: "ctp-entry-open", onClick: () => onOpenDiff(file.path, scope) },
				h("span", { className: `ce-badge ce-badge-${badge(file.xy).toLowerCase()}` }, badge(file.xy)),
				h("span", { className: "ce-name" }, file.path)),
			h("span", { className: "cet-right" },
				onDelete && badge(file.xy) === "U"
					? (flatDelete === file.path
						? h(Fragment, null,
							h("button", { type: "button", className: "cet-act cet-act-show cet-act-danger", title: t("changes.confirmDelete"), onClick: () => { setFlatDelete(null); onDelete({ path: file.path, ch: "U" }); } }, t("changes.confirm")),
							h("button", { type: "button", className: "cet-act cet-act-show", onClick: () => setFlatDelete(null) }, t("changes.cancel")))
						: h("button", { type: "button", className: "cet-act cet-act-delete", title: t("changes.deleteUntracked"), onClick: () => setFlatDelete(file.path) }, "🗑"))
					: null,
				h(CopyChangePathButton, { path: file.path, onCopyPath, t })),
		),
	);

	// Enter (or the button) commits; with an empty index the button stages
	// everything first, labelled explicitly so the behavior is no surprise.
	// Amend mode rewrites the previous commit instead (never stage-all then).
	const submit = () => {
		const m = message.trim();
		if (!m || committing) return;
		if (!amend && git.working.length === 0) return;
		Promise.resolve(onCommit(m, !amend && staged.length === 0, amend)).then((ok) => {
			if (ok) setMessage("");
		});
	};
	const commitDisabled = message.trim() === "" || committing || (!amend && git.working.length === 0);
	const commitLabel = amend ? t("changes.amendCommit") : staged.length > 0 ? t("changes.commit") : t("changes.commitAll");
	return h(
		"div",
		{ className: "ce-rail ce-scroll ce-changes" },
		selector,
		// Sequencer banner: cherry-pick / merge / revert conflicts get their
		// own list — per-file ours/theirs plus Continue/Abort. Working rows
		// stay untouched so a conflicted file keeps its usual affordances.
		git.inProgress
			? h(
				"section",
				{ className: "ce-change-group ce-conflict" },
				h("div", { className: "ce-section" },
					h("span", null, `${t("changes.conflictTitle")} · ${git.inProgress}`),
					h("button", { className: "ce-link", type: "button", disabled: seqDisabled, title: t("changes.continueTitle"), onClick: () => onSequencer("continue") }, t("changes.continue")),
					h("button", { className: "ce-link", type: "button", disabled: seqDisabled, title: t("changes.abortTitle"), onClick: () => onSequencer("abort") }, t("changes.abort")),
				),
				(git.working ?? []).filter((f) => f.xy.includes("U")).map((f) =>
					h(
						"div",
						{ key: `u:${f.path}`, className: "ce-row ce-conflict-row", title: f.path },
						h("span", { className: "ce-badge ce-badge-u" }, "U"),
						h("span", { className: "ce-name" }, f.path),
						h("button", { type: "button", className: "ce-tool ce-tiny", disabled: seqDisabled, title: t("changes.oursTitle"), onClick: () => onResolve(f.path, "ours") }, t("changes.ours")),
						h("button", { type: "button", className: "ce-tool ce-tiny", disabled: seqDisabled, title: t("changes.theirsTitle"), onClick: () => onResolve(f.path, "theirs") }, t("changes.theirs")),
					),
				),
			)
			: null,
		compare && compare !== null
			? h(
				"section",
				{ className: "ce-change-group ce-compare" },
				h("div", { className: "ce-section" },
					h("span", { title: `${compare.baseName ?? compare.base} → ${compare.headName ?? compare.head}` }, `${compare.baseName} → ${compare.headName} · ${compare.files?.length ?? 0}${compare.truncated ? `/${compare.total}` : ""}`),
					compare.shortstat ? h("span", { className: "ce-disclosure-meta" }, compare.shortstat) : null,
					h("button", { type: "button", className: "ce-tool ce-tiny", title: t("close"), onClick: () => setCompare(null) }, "✕"),
				),
				compare.error ? h("div", { className: "ce-note" }, compare.error) : null,
				!compare.error && (compare.files ?? []).length === 0 ? h("div", { className: "ce-note" }, t("compare.none")) : null,
				(compare.files ?? []).slice(0, 500).map((f) =>
					h(
						"div",
						{
							key: `cp:${f.path}`,
							className: "ce-row cet-row",
							title: f.from ? `${f.from} → ${f.path}` : f.path,
						},
						h(
							"button",
							{ className: "ctp-entry-open", type: "button", onClick: () => onOpenDiff(f.path, "compare", null, { base: compare.baseName, head: compare.headName }) },
							h("span", { className: `ce-badge ce-badge-${f.status.toLowerCase()}` }, f.status),
							h("span", { className: "ce-name" }, f.from ? `${f.from} → ${f.path}` : f.path),
						),
					),
				),
			)
			: null,
		h("div", { className: "ce-note" }, git.upstream
			? `${t("changes.vs")} ${git.upstream} · ↑${git.ahead ?? 0} ↓${git.behind ?? 0}${git.upstreamInferred ? " · auto" : ""}`
			: t("sync.noUpstream")),
		h("div", { className: "ce-changes-search" },
			h("input", { className: "ce-input", type: "search", value: filterQuery, placeholder: t("changes.filterPlaceholder"), "aria-label": t("changes.filterPlaceholder"), onChange: (e) => setFilterQuery(e.target.value) }),
		),
		h("section", { className: "ce-change-group" },
		staged.length > 0
			? h(
				Fragment,
				null,
				h(
					"div",
					{ className: "ce-section" },
					h("span", null, `${t("changes.staged")} · ${visibleStaged.length}${visibleStaged.length !== staged.length ? `/${staged.length}` : ""}`),
					h("button", { className: "ce-link", type: "button", title: t("changes.unstageAll"), onClick: () => onUnstageDir && onUnstageDir("") }, t("changes.unstageAll")),
				),
				treeView
					? h(ChangeTree, {
						items: visibleStaged.map((f) => ({ path: f.path, ch: badge(f.xy), from: f.from ?? void 0 })),
						onOpen: (item) => onOpenDiff(item.path, "staged"),
						onUnstage: (item) => onUnstage && onUnstage(item),
						onUnstageDir: (dirPath) => onUnstageDir && onUnstageDir(dirPath),
						keyPrefix: "s",
					cwd, repo: git.root, scope: "staged", sessionId, onCopyPath,
						t,
					})
					: flatRows(visibleStaged, "s", "staged"),
			)
			: null,
		h(
			"div",
			{ className: "ce-section" },
			h("span", null, `${t("changes.working")} · ${visibleUnstaged.length}${visibleUnstaged.length !== unstaged.length ? `/${unstaged.length}` : ""}`),
			unstaged.length > 0
				? h("button", { className: "ce-link", type: "button", title: t("changes.stageAll"), onClick: () => onStageDir && onStageDir("") }, t("changes.stageAll"))
				: null,
			h("button", { className: "ce-link", type: "button", title: treeView ? t("changes.toList") : t("changes.toTree"), onClick: () => setTreeView((v) => !v) }, treeView ? t("changes.toList") : t("changes.toTree")),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: t("refresh"), onClick: refresh }, h(IconRefresh)),
		),
		visibleUnstaged.length === 0 && h("div", { className: "ce-note" }, t(q ? "changes.noFilterMatches" : unstaged.length === 0 && staged.length > 0 ? "changes.allStaged" : "changes.none")),
		treeView
			? h(ChangeTree, {
				items: visibleUnstaged.map((f) => ({ path: f.path, ch: badge(f.xy), from: f.from ?? void 0 })),
				onOpen: (item) => onOpenDiff(item.path, "working"),
				onDiscard: (item) => onDiscard && onDiscard(item),
				onDiscardDir: (dirItems) => onDiscardDir && onDiscardDir(dirItems),
				onDelete: onDelete ? (item) => onDelete(item) : null,
				onDeleteDir: onDeleteDir ? (dirPath, dirItems) => onDeleteDir(dirPath, dirItems) : null,
				onStage: (item) => onStage && onStage(item),
				onStageDir: (dirPath) => onStageDir && onStageDir(dirPath),
				keyPrefix: "w",
					cwd, repo: git.root, scope: "working", sessionId, onCopyPath,
				t,
			})
			: flatRows(visibleUnstaged, "w", "working"),
		),
		h("details", { className: "ce-commit-disclosure" },
			h("summary", { className: "ce-disclosure-summary" },
				h("span", null, t("changes.compose")),
				h("span", { className: "ce-disclosure-meta" }, staged.length ? t("changes.readyCount", { n: staged.length }) : t("changes.stageBeforeCommit")),
			),
		h("div", { className: "ce-commitbox" },
			h("input", {
				className: "ce-input ce-commitbox-msg",
				"aria-label": t("changes.commitPlaceholder"),
				type: "text",
				placeholder: staged.length > 0 || amend ? t("changes.commitPlaceholder") : t("changes.commitAllPlaceholder"),
				value: message,
				disabled: committing,
				spellcheck: false,
				autoComplete: "off",
				onChange: (event) => setMessage(event.target.value),
				onKeyDown: (event) => {
					event.stopPropagation();
					if (event.key === "Enter") {
						event.preventDefault();
						submit();
					}
				},
			}),
			h("div", { className: "ce-commitbox-actions" },
			onAiMessage ? h("button", {
				type: "button",
				className: "ce-commitbox-ai",
				title: t("changes.aiMessage"),
				disabled: committing || aiBusy || (staged.length === 0 && !amend),
				onClick: () => {
					setAiBusy(true);
					Promise.resolve(onAiMessage()).then((msg) => {
						if (typeof msg === "string" && msg.trim()) setMessage(msg.trim());
					}).catch(() => {}).finally(() => setAiBusy(false));
				},
			}, aiBusy ? t("loading") : "✦ AI") : null,
			h("button", {
				type: "button",
				className: `ce-commitbox-amend${amend ? " ce-tool-on" : ""}`,
				"aria-pressed": amend,
				title: t("changes.amendTitle"),
				disabled: committing,
				onClick: () => setAmend((v) => !v),
			}, t("changes.amend")),
			h("button", {
				type: "button",
				className: "ce-commitbox-btn",
				disabled: commitDisabled,
				title: amend ? t("changes.amendTitle") : staged.length > 0 ? t("changes.commit") : t("changes.commitAll"),
				onClick: submit,
			}, committing ? t("changes.commitBusy") : `✓ ${commitLabel}`),
			),
		),
		),
		h("details", { className: "ce-change-group ce-branch-history", ...(q ? { open: true } : {}) },
		h("summary", { className: "ce-disclosure-summary" }, h("span", null, t("changes.branch")), h("span", { className: "ce-disclosure-meta" }, String(visibleBranchFiles.length))),
		git.base
			? h(
				Fragment,
				null,
				h(
					"div",
					{ className: "ce-note ce-note-line" },
					h("span", null, `${git.branch} ${t("changes.vs")} ${git.base.name} · ${visibleBranchFiles.length}${visibleBranchFiles.length !== git.branchFiles.length ? `/${git.branchFiles.length}` : ""} files`),
					h(
						"button",
						{ type: "button", className: "ce-link", title: t("changes.commitsToggle"), "aria-expanded": commitsOpen ? "true" : "false", onClick: () => setCommitsOpen((v) => !v) },
						`${git.commits.length} ${t("changes.commits")} ${commitsOpen ? "▾" : "▸"}`,
					),
				),
				commitsOpen
					? git.commits.slice(0, 80).map((commit) =>
						h(
							"div",
							{ key: `c:${commit.hash}`, className: "ce-commit-row" },
							h(
								"button",
								{ className: "ce-commit", type: "button", onClick: () => onOpenCommit(commit) },
								h("span", { className: "ce-chash" }, commit.hash),
								h("span", { className: "ce-csubject" }, commit.subject),
							),
							onCherryPick
								? h(
									"button",
									{
										type: "button",
										className: `ce-tool ce-tiny${pickConfirm === commit.hash ? " ce-danger" : ""}`,
										disabled: seqDisabled,
										title: pickConfirm === commit.hash ? t("changes.pickConfirm") : t("changes.pickTitle"),
										onClick: () => {
											if (pickConfirm === commit.hash) {
												setPickConfirm(null);
												void onCherryPick(commit);
											} else {
												setPickConfirm(commit.hash);
											}
										},
									},
									pickConfirm === commit.hash ? "✓" : "⤵",
								)
								: null,
						))
					: null,
				treeView
					? h(ChangeTree, {
						items: visibleBranchFiles.map((p) => ({ path: p, ch: "C" })),
						onOpen: (item) => onOpenDiff(item.path, "branch"),
						keyPrefix: "b",
					cwd, repo: git.root, scope: "branch", sessionId, onCopyPath,
						t,
					})
					: flatRows(visibleBranchFiles.map((path) => ({ path, xy: "C" })), "b", "branch"),
			)
			: h("div", { className: "ce-note" }, t("changes.baseNone")),
		),
		h("section", { className: "ce-change-group" },
		h(
			"div",
			{ className: "ce-section" },
			h("span", null, `${t("stash.title")}${stashes.length ? ` · ${stashes.length}` : ""}`),
			h("button", { className: "ce-link", type: "button", title: t("stash.saveTitle"), "data-ce-popup-trigger": "stash-save", disabled: stashBusy, onClick: () => { setStashConfirm(null); setStashSaving((v) => !v); setStashOpen(true); } }, `+ ${t("stash.save")}`),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: t("stash.toggle"), "aria-expanded": stashOpen ? "true" : "false", onClick: () => { setStashConfirm(null); setStashSaving(false); setStashOpen((v) => !v); } }, stashOpen ? "▾" : "▸"),
		),
		stashSaving
			? h("div", { className: "ce-stash-save", ref: stashSaveRef },
				h("input", {
					className: "ce-input",
					placeholder: t("stash.msgPlaceholder"),
					value: stashMsg,
					autoFocus: true,
					onChange: (e) => setStashMsg(e.target.value),
					onKeyDown: (e) => {
						e.stopPropagation();
						if (e.key === "Enter") stashSave();
						else if (e.key === "Escape") setStashSaving(false);
					},
				}),
				h("label", { className: "ce-stash-u", title: t("stash.untrackedTitle") },
					h("input", { type: "checkbox", checked: stashUntracked, onChange: (e) => setStashUntracked(e.target.checked) }),
					t("stash.untracked"),
				),
				h("button", { className: "ce-sk-btn", type: "button", disabled: stashBusy, onClick: stashSave }, stashBusy ? "…" : t("stash.save")),
			)
			: null,
		stashOpen
			? (stashes.length === 0
				? h("div", { className: "ce-note" }, t("stash.none"))
				: stashes.map((s) => h("div", { key: s.ref, className: "ce-stashrow" },
					h("span", { className: "ce-stashref" }, s.ref.replace(/^stash@\{(\d+)\}$/, "#$1")),
					h("span", { className: "ce-stashmsg", title: s.message }, s.message || "—"),
					h("span", { className: "ce-stashacts" },
						stashConfirm === s.ref
							? h("span", { ref: stashConfirmRef },
								h("button", { type: "button", className: "cet-act cet-act-show cet-act-danger", disabled: stashBusy, onClick: () => stashDrop(s.ref) }, t("stash.confirm")),
								h("button", { type: "button", className: "cet-act cet-act-show", onClick: () => setStashConfirm(null) }, t("stash.cancel")),
							)
							: h(Fragment, null,
								h("button", { type: "button", className: "ce-link", disabled: stashBusy, title: t("stash.applyTitle"), onClick: () => stashApply(s.ref, false) }, t("stash.apply")),
								h("button", { type: "button", className: "ce-link", disabled: stashBusy, title: t("stash.popTitle"), onClick: () => stashApply(s.ref, true) }, t("stash.pop")),
								h("button", { type: "button", className: "ce-tool ce-tiny", title: t("stash.drop"), disabled: stashBusy, onClick: () => { setStashSaving(false); setStashConfirm(s.ref); } }, "✕"),
							),
					),
				)))
			: null,
		),
	);
}
