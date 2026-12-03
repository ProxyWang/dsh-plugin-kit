/* ---------------- workspace file tree panel ---------------- */

import { Fragment, h, useCallback, useEffect, useRef, useState } from "./react.js";
import { api } from "./api.js";
import { fileDragProps } from "./filedrag.js";
import { useDismissLayer } from "./dismiss.js";
import { HintButton } from "./hint.js";
import { IconFolder } from "./icons.js";
import { FileGlyph, fileTint } from "./changetree.js";
import { ancestorDirs, canDropInto, parentDir, toAbs } from "./pathtools.js";
import { createDirectoryRequests, isMissingWorkspace, uniqueDirectoryEntries } from "./treemodel.js";

export function TreePanel({ cwd, t, onOpenFile, activePath, revealPath, refreshKey, staleTick, staleDirs, onNotify, onDeleted, onSearchDirectory, sessionId }) {
	const [listing, setListing] = useState({});
	const [expanded, setExpanded] = useState([]);
	const [action, setAction] = useState(null);
	const [deleting, setDeleting] = useState(false);
	const [deleteError, setDeleteError] = useState("");
	const deletePending = useRef(false); // {kind: newfile|newdir|rename|delete, path, value}
	const [dragPath, setDragPath] = useState(null); // path being dragged (move source)
	const [dropDir, setDropDir] = useState(null); // dir currently highlighted as drop target
	const [contextMenu, setContextMenu] = useState(null); // {path, isDir, x, y}
	const [copiedPath, setCopiedPath] = useState(null); // row showing the ✓ copy feedback
	const copiedTimer = useRef(null);
	useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);
	const railRef = useRef(null);
	const contextMenuRef = useDismissLayer({ open: Boolean(contextMenu), onDismiss: () => setContextMenu(null) });
	const deleteRef = useDismissLayer({ open: action?.kind === "delete", onDismiss: () => { if (!deletePending.current) { setAction(null); setDeleteError(""); } }, ignoreSelector: '[data-ce-popup-trigger="tree-delete"]' });
	const lastRevealed = useRef(null);
	const revealTick = useRef(null);
	const requestsRef = useRef(null);
	if (requestsRef.current === null) requestsRef.current = createDirectoryRequests();
	const loadDir = useCallback((path) => {
		const isCurrent = requestsRef.current.begin(path);
		// Keep showing the previous listing while refetching — replacing it with
		// a loading state made every reveal/refresh flicker the subtree away.
		setListing((current) => (current[path]?.entries ? current : { ...current, [path]: { loading: true } }));
		api("fs.list", { cwd, path }).then((res) => {
			if (!isCurrent()) return;
			setListing((current) => {
				if (!res.ok) return current[path]?.entries ? current : { ...current, [path]: { error: res.error, code: res.code } };
				return { ...current, [path]: res.value };
			});
		});
	}, [cwd]);

	useEffect(() => {
		requestsRef.current.reset();
		setListing({});
		setExpanded([]);
		setAction(null);
		setContextMenu(null);
		loadDir("");
	}, [cwd, refreshKey, loadDir]);

	// Live refresh: refetch only directories whose listing is actually shown
	// (plus the root), keeping expansion state — a full remount would collapse
	// everything the user opened just because a file changed on disk.
	const listingRef = useRef(listing);
	listingRef.current = listing;
	const lastStaleTick = useRef(0);
	useEffect(() => {
		if (!staleTick || staleTick === lastStaleTick.current) return;
		lastStaleTick.current = staleTick;
		const dirs = new Set(Array.isArray(staleDirs) ? staleDirs : []);
		dirs.add("");
		for (const d of dirs) if (listingRef.current[d]?.entries) loadDir(d);
	}, [staleTick, staleDirs, loadDir]);

	// VSCode-style auto reveal: opening a file (from search, quick-open, an LSP
	// jump…) expands its ancestor chain and scrolls the row into view. Runs
	// once per path/refresh — reloads the chain so it also works right after
	// a tree refresh cleared the listings.
	useEffect(() => {
		const p = typeof revealPath === "string" && revealPath !== "" ? revealPath : null;
		if (!p) return;
		const tick = `${refreshKey}`;
		if (p === lastRevealed.current && tick === revealTick.current) return;
		lastRevealed.current = p;
		revealTick.current = tick;
		const chain = ancestorDirs(p);
		if (chain.length === 0) return;
		setExpanded((prev) => {
			const next = new Set(prev);
			for (const d of chain) next.add(d);
			return [...next];
		});
		for (const d of chain) loadDir(d);
	}, [revealPath, refreshKey, loadDir]);
	// Scroll once the rows exist: retried whenever listings/expansion settle.
	useEffect(() => {
		const p = typeof revealPath === "string" && revealPath !== "" ? revealPath : null;
		if (!p || typeof CSS === "undefined") return undefined;
		const raf = requestAnimationFrame(() => {
			try {
				railRef.current?.querySelector(`[data-tp="${CSS.escape(p)}"]`)?.scrollIntoView({ block: "nearest" });
			} catch { /* escape unsupported */ }
		});
		return () => cancelAnimationFrame(raf);
	}, [revealPath, listing, expanded]);
	const toggle = (path) => {
		if (expanded.includes(path)) {
			setExpanded(expanded.filter((p) => p !== path));
			return;
		}
		setExpanded([...expanded, path]);
		if (listing[path] === undefined) loadDir(path);
	};
	const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
	const finish = (res, okMsg, touchedDir) => {
		if (!res.ok || res.value?.error) {
			onNotify?.(`${t("error")}: ${res.value?.error ?? res.error}`, "error");
			return;
		}
		onNotify?.(okMsg);
		loadDir(touchedDir);
		setAction(null);
	};
	const cleanName = (name) => {
		const clean = String(name ?? "").trim();
		if (clean === "" || clean.includes("/") || clean === "." || clean === "..") {
			onNotify?.(`${t("error")}: ${t("tree.badName")}`, "error");
			return null;
		}
		return clean;
	};
	const runCreate = (dirPath, name, kind) => {
		const clean = cleanName(name);
		if (clean === null) return;
		api("fs.create", { cwd, path: dirPath === "" ? clean : `${dirPath}/${clean}`, kind }).then((res) => finish(res, t("tree.created"), dirPath));
	};
	const runRename = (path, newName) => {
		const clean = cleanName(newName);
		if (clean === null) return;
		const dir = parentOf(path);
		api("fs.rename", { cwd, path, to: dir === "" ? clean : `${dir}/${clean}` }).then((res) => finish(res, t("tree.renamed"), dir));
	};
	const runDelete = async (path) => {
		if (deletePending.current || action?.kind !== "delete" || action.path !== path) return;
		deletePending.current = true; setDeleting(true); setDeleteError("");
		try {
			const res = await api("fs.delete", { cwd, path });
			if (!res.ok || res.value?.error) {
				const text = `${t("error")}: ${res.value?.error ?? res.error}`;
				setDeleteError(text); onNotify?.(text, "error"); return;
			}
			onNotify?.(t("tree.deleted")); onDeleted?.(path);
			loadDir(parentOf(path)); setAction(null);
		} finally { deletePending.current = false; setDeleting(false); }
	};
	const requestDelete = (path, isDir) => {
		if (deletePending.current) return;
		setDeleteError("");
		setAction((current) => current?.kind === "delete" && current.path === path ? null : { kind: "delete", path, isDir });
	};
	const deleteRow = (path) => action?.kind === "delete" && action.path === path ? h("section", {
		key: `delete-confirm:${path}`, ref: deleteRef, className: "ctp-delete-panel", role: "group", "aria-label": t("tree.delete"),
	},
		h("strong", null, t(action.isDir ? "tree.deleteDirQuestion" : "tree.deleteFileQuestion", { name: path.split("/").pop() })),
		h("p", null, t(action.isDir ? "tree.deleteDirHint" : "tree.deleteFileHint")),
		deleteError ? h("p", { className: "ctp-delete-error", role: "alert" }, deleteError) : null,
		h("div", { className: "ctp-delete-buttons" },
			h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-danger", disabled: deleting, onClick: () => void runDelete(path) }, deleting ? t("tree.deleting") : t("tree.confirmDelete")),
			h("button", { type: "button", className: "ce-sk-btn", disabled: deleting, onClick: () => { setAction(null); setDeleteError(""); } }, t("changes.cancel")),
		),
	) : null;

	// Drag-move: drop onto a folder (or the panel background for the root)
	// renames the entry into it; both directories refresh afterwards.
	const runMove = (from, toDir) => {
		const name = from.split("/").pop();
		const to = toDir === "" ? name : `${toDir}/${name}`;
		if (to === from) return;
		const srcDir = parentDir(from);
		api("fs.rename", { cwd, path: from, to }).then((res) => {
			if (!res.ok || res.value?.error) {
				onNotify?.(`${t("error")}: ${res.value?.error ?? res.error}`, "error");
				return;
			}
			onNotify?.(t("tree.moved"));
			loadDir(srcDir);
			loadDir(toDir);
		});
	};
	const dragProps = (path, kind = "file") => {
		const props = fileDragProps({ cwd, path, kind, sessionId });
		return { ...props,
			onDragStart: (event) => { props.onDragStart(event); if (!event.defaultPrevented) setDragPath(path); },
			onDragEnd: () => { setDragPath(null); setDropDir(null); },
		};
	};

	const dropProps = (dirPath) => ({
		onDragOver: (e) => {
			if (!dragPath || !canDropInto(dragPath, dirPath)) return;
			e.preventDefault();
			e.stopPropagation();
			try {
				e.dataTransfer.dropEffect = "move";
			} catch {}
			if (dropDir !== dirPath) setDropDir(dirPath);
		},
		onDragLeave: (e) => {
			e.stopPropagation();
			if (dropDir === dirPath) setDropDir(null);
		},
		onDrop: (e) => {
			e.preventDefault();
			e.stopPropagation();
			const from = dragPath;
			setDragPath(null);
			setDropDir(null);
			if (from && canDropInto(from, dirPath)) runMove(from, dirPath);
		},
	});
	// Dropping onto a file row targets that file's folder (VSCode behavior);
	// the drop event never falls through to the root handler.
	const fileDropProps = (filePath) => {
		const dir = parentDir(filePath);
		return {
			onDragOver: (e) => {
				if (!dragPath || !canDropInto(dragPath, dir)) return;
				e.preventDefault();
				e.stopPropagation();
				try {
					e.dataTransfer.dropEffect = "move";
				} catch {}
			},
			onDrop: (e) => {
				e.stopPropagation();
				if (!dragPath) return;
				e.preventDefault();
				const from = dragPath;
				setDragPath(null);
				setDropDir(null);
				if (canDropInto(from, dir)) runMove(from, dir);
			},
		};
	};
	const depthOf = (path) => (path === "" ? 0 : path.split("/").length);
	// Clipboard copy: plain click → absolute path, ⌥/Alt-click → workspace-relative.
	// Success flips the row's 📋 glyph to ✓ for ~1.4 s: the status-bar notice
	// alone was easy to miss next to the tree rows.
	const copyPath = (path, event) => {
		const text = event?.altKey ? path : toAbs(cwd, path);
		const ok = () => {
			setCopiedPath(path);
			if (copiedTimer.current) clearTimeout(copiedTimer.current);
			copiedTimer.current = setTimeout(() => setCopiedPath(null), 1400);
			onNotify?.(t("tree.copied"));
		};
		const bad = () => onNotify?.(`${t("error")}: clipboard`, "error");
		try {
			const p = navigator.clipboard?.writeText(text);
			if (p && typeof p.then === "function") p.then(ok, bad);
			else ok();
		} catch {
			bad();
		}
	};
	const openContextMenu = (event, path, isDir) => {
		event.preventDefault();
		event.stopPropagation();
		setContextMenu({
			path,
			isDir,
			x: Math.max(8, Math.min(event.clientX, (window.innerWidth || 1000) - 218)),
			y: Math.max(8, Math.min(event.clientY, (window.innerHeight || 800) - 260)),
		});
	};
	const contextCopy = (relative) => {
		if (!contextMenu) return;
		copyPath(contextMenu.path, relative ? { altKey: true } : {});
		setContextMenu(null);
	};
	const contextRename = () => {
		if (!contextMenu) return;
		setAction({ kind: "rename", path: contextMenu.path, value: contextMenu.path.split("/").pop() });
		setContextMenu(null);
	};
	const contextDelete = () => {
		if (!contextMenu) return;
		requestDelete(contextMenu.path, contextMenu.isDir);
		setContextMenu(null);
	};
	const contextCreate = (kind) => {
		if (!contextMenu?.isDir) return;
		if (!expanded.includes(contextMenu.path)) setExpanded([...expanded, contextMenu.path]);
		if (listing[contextMenu.path] === undefined) loadDir(contextMenu.path);
		setAction({ kind, path: contextMenu.path, value: "" });
		setContextMenu(null);
	};
	// An open create/rename row is a transient layer: Escape or a click outside
	// cancels it, so an accidental "+" never leaves an input with no way out.
	const inputRef = useDismissLayer({
		open: action?.kind === "newfile" || action?.kind === "newdir" || action?.kind === "rename",
		onDismiss: () => setAction(null),
	});
	const inputRow = (dirPath, kind, placeholder) => h(TreeInputRow, {
		t,
		nodeRef: inputRef,
		kind,
		placeholder,
		value: action?.value ?? "",
		indent: 6 + depthOf(dirPath) * 14,
		onChange: (value) => setAction({ ...action, value }),
		onConfirm: () => {
			const value = String(action?.value ?? "");
			if (kind === "rename") runRename(action.path, value);
			else runCreate(dirPath, value, kind);
		},
		onCancel: () => setAction(null),
	});
	const acts = (path, isDir) => h("span", { className: "ctp-acts" },
		isDir ? h(HintButton, {
			type: "button",
			className: "cet-act",
			hint: t("tree.newFile"),
			onClick: (e) => {
				e.stopPropagation();
				if (!expanded.includes(path)) setExpanded([...expanded, path]);
				if (listing[path] === undefined) loadDir(path);
				setAction({ kind: "newfile", path, value: "" });
			},
		}, "+") : null,
		h(HintButton, {
			type: "button",
			className: copiedPath === path ? "cet-act cet-act-done" : "cet-act",
			hint: copiedPath === path ? t("tree.copied") : t("tree.copyPath"),
			onClick: (e) => {
				e.stopPropagation();
				copyPath(path, e);
			},
		}, copiedPath === path ? "✓" : "📋"),
		h(HintButton, {
			type: "button",
			className: "cet-act",
			hint: t("tree.rename"),
			onClick: (e) => {
				e.stopPropagation();
				setAction({ kind: "rename", path, value: path.split("/").pop() });
			},
		}, "✎"),
		h(HintButton, {
			type: "button", className: "cet-act", hint: t("tree.delete"),
			"data-ce-popup-trigger": "tree-delete", "aria-expanded": action?.kind === "delete" && action.path === path,
			disabled: deleting,
			onClick: (event) => { event.stopPropagation(); requestDelete(path, isDir); },
		}, "✕"),
	);
	const renderLevel = (path, depth) => {
		const state = listing[path];
		if (!state) return null;
		if (state.loading) return h("div", { key: `${path}-l`, className: "ce-note", style: { paddingLeft: 8 + depth * 14 } }, t("loading"));
		if (state.error && isMissingWorkspace(state.code, path)) {
			// The workspace folder itself is gone (a removed worktree, a cleaned checkout).
			// A raw `ENOENT: realpath ...` line tells the user nothing actionable; say what
			// happened and offer the one useful retry.
			return h(
				"div",
				{ key: `${path}-l`, className: "ce-note ce-wsmissing", style: { paddingLeft: 8 } },
				h("div", null, t("tree.workspaceMissing")),
				h("div", { className: "ce-tiny" }, cwd),
				h(HintButton, { hint: t("tree.workspaceMissingRetry"), title: t("tree.workspaceMissingRetry"), onClick: () => loadDir("") }, "↻"),
			);
		}
		if (state.error) return h("div", { key: `${path}-l`, className: "ce-note", style: { paddingLeft: 8 + depth * 14 } }, `${t("tree.failed")}: ${state.error}`);
		const entries = uniqueDirectoryEntries(state.entries).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
		const rows = [];
		for (const entry of entries) {
			const childPath = path === "" ? entry.name : `${path}/${entry.name}`;
			if (entry.type === "directory") {
				const open = expanded.includes(childPath);
				rows.push(
					h(
						"div",
						{
							key: childPath,
							"data-tp": childPath,
							className: `ce-row${dropDir === childPath ? " ce-row-drop" : ""}`,
							style: { paddingLeft: 6 + depth * 14 },
							onClick: () => toggle(childPath),
							onContextMenu: (e) => openContextMenu(e, childPath, true),
							...dragProps(childPath, "directory"),
							...dropProps(childPath),
						},
						h("button", { type: "button", className: "ctp-entry-open", "aria-expanded": open },
							h("span", { className: "ce-ico ce-ico-dir" }, h(IconFolder, { open })),
							h("span", { className: "ce-name" }, entry.name)),
						acts(childPath, true),
					),
				);
				rows.push(deleteRow(childPath));
				if (action?.kind === "rename" && action.path === childPath) rows.push(inputRow(childPath, "rename", t("tree.renamePlaceholder")));
				if (open && action?.kind === "newfile" && action.path === childPath) rows.push(inputRow(childPath, "file", t("tree.newFilePlaceholder")));
				if (open && action?.kind === "newdir" && action.path === childPath) rows.push(inputRow(childPath, "dir", t("tree.newDirPlaceholder")));
				if (open) rows.push(renderLevel(childPath, depth + 1));
			} else if (entry.type === "file") {
				rows.push(
					h(
						"div",
						{
							key: childPath,
							"data-tp": childPath,
							className: `ce-row${activePath && (activePath === childPath || activePath.endsWith(`/${childPath}`)) ? " ce-active" : ""}`,
							style: { paddingLeft: 6 + depth * 14 },
							onClick: () => onOpenFile(childPath, 1, 1),
							onContextMenu: (e) => openContextMenu(e, childPath, false),
							...dragProps(childPath),
							...fileDropProps(childPath),
						},
						h("button", { type: "button", className: "ctp-entry-open" },
							h("span", { className: `cet-fico ce-tree-ico ${fileTint(childPath)}` }, h(FileGlyph)),
							h("span", { className: "ce-name" }, entry.name)),
						acts(childPath, false),
					),
				);
				rows.push(deleteRow(childPath));
				if (action?.kind === "rename" && action.path === childPath) rows.push(inputRow(path, "rename", t("tree.renamePlaceholder")));
			}
		}
		if (!rows.length) rows.push(h("div", { key: `${path}-e`, className: "ce-note", style: { paddingLeft: 8 + depth * 14 } }, t("tree.empty")));
		return h(Fragment, { key: `tree-level:${path || "root"}` }, rows);
	};
	return h("div", {
		className: "ce-scroll ce-rail",
		ref: railRef,
		// Root drop only when the pointer is over the bare panel background —
		// drops that bubble up from rows must not teleport entries to the root.
		onDragOver: (e) => {
			if (e.target !== railRef.current || !dragPath || !canDropInto(dragPath, "")) return;
			e.preventDefault();
			try {
				e.dataTransfer.dropEffect = "move";
			} catch {}
		},
		onDrop: (e) => {
			if (e.target !== railRef.current || !dragPath) return;
			e.preventDefault();
			const from = dragPath;
			setDragPath(null);
			setDropDir(null);
			if (canDropInto(from, "")) runMove(from, "");
		},
	},
	h("div", { className: "ctp-tools" },
		h(HintButton, { type: "button", className: "cet-act cet-act-show", hint: t("tree.newFileRoot"), onClick: () => setAction({ kind: "newfile", path: "", value: "" }) }, `+ ${t("tree.fileWord")}`),
		h(HintButton, { type: "button", className: "cet-act cet-act-show", hint: t("tree.newDirRoot"), onClick: () => setAction({ kind: "newdir", path: "", value: "" }) }, `+ ${t("tree.dirWord")}`),
	),
	action !== null && (action.kind === "newfile" || action.kind === "newdir") && action.path === ""
		? inputRow("", action.kind === "newdir" ? "dir" : "file", action.kind === "newdir" ? t("tree.newDirPlaceholder") : t("tree.newFilePlaceholder"))
		: null,
	renderLevel("", 0),
		contextMenu
			? h("div", { className: "cet-context", ref: contextMenuRef, style: { left: contextMenu.x, top: contextMenu.y }, role: "menu", onMouseDown: (e) => e.stopPropagation() },
				h("div", { className: "cet-context-path", title: contextMenu.path }, contextMenu.path || t("tree.workspaceRoot")),
				h("div", { className: "cet-context-rule" }),
				h("button", { type: "button", role: "menuitem", onClick: () => contextCopy(false) }, t("tree.copyAbsolute")),
				h("button", { type: "button", role: "menuitem", onClick: () => contextCopy(true) }, t("tree.copyRelative")),
				contextMenu.isDir ? h(Fragment, null,
					onSearchDirectory ? h("button", { type: "button", role: "menuitem", onClick: () => { onSearchDirectory(contextMenu.path); setContextMenu(null); } }, t("search.inDirectory")) : null,
					h("button", { type: "button", role: "menuitem", onClick: () => contextCreate("newfile") }, t("tree.newFile")),
					h("button", { type: "button", role: "menuitem", onClick: () => contextCreate("newdir") }, t("tree.newDir")),
				) : null,
				h("button", { type: "button", role: "menuitem", onClick: contextRename }, t("tree.rename")),
				h("button", { type: "button", role: "menuitem", className: "cet-context-danger", onClick: contextDelete }, t("tree.delete")),
			) : null,
	);
}

/**
 * The inline row used to create a file/folder or rename one.
 *
 * Exported so its contract — Enter confirms, Escape cancels, and both are also
 * visible buttons — can be tested without a rendered tree.
 *
 * @param props - `{t, kind, placeholder, value, indent, onChange, onConfirm, onCancel, nodeRef}`
 */
export function TreeInputRow({ t, kind, placeholder, value, indent, onChange, onConfirm, onCancel, nodeRef }) {
	return h("div", { className: "ce-row ctp-inputrow", ref: nodeRef, style: { paddingLeft: indent } },
		h("input", {
			className: "ce-input",
			placeholder,
			autoFocus: true,
			value,
			onChange: (event) => onChange(event.target.value),
			onKeyDown: (event) => {
				event.stopPropagation();
				if (event.key === "Enter") onConfirm();
				else if (event.key === "Escape") onCancel();
			},
		}),
		h("button", {
			type: "button",
			className: "ce-tool ce-tiny ctp-input-ok",
			title: t("tree.confirmCreate"),
			"aria-label": t("tree.confirmCreate"),
			onMouseDown: (event) => event.preventDefault(),
			onClick: onConfirm,
		}, "✓"),
		h("button", {
			type: "button",
			className: "ce-tool ce-tiny ctp-input-cancel",
			title: `${t("tree.cancelCreate")} (Esc)`,
			"aria-label": t("tree.cancelCreate"),
			onMouseDown: (event) => event.preventDefault(),
			onClick: onCancel,
		}, "×"));
}
