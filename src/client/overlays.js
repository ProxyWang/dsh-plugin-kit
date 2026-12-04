/* ---------------- floating overlays: location list, quick open, search, refs peek, symbol palette ---------------- */

import { Fragment, h, useCallback, useEffect, useMemo, useRef, useState } from "./react.js";
import { ROW } from "./constants.js";
import { RelPath } from "./pathtools.js";
import { allText, failureAt, summarize, taskGroups } from "./tasks.js";
import { fuzzyScore, matchScore } from "./fuzzy.js";
import { useDismissLayer } from "./dismiss.js";

export function LocationList({ t, overlay, cwd, onPick, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	return h(
		"div",
		{ className: "ce-overlay", ref: panelRef, role: "dialog", "aria-label": overlay.title },
		h(
			"div",
			{ className: "ce-overlay-head" },
			h("span", null, `${overlay.title} · ${overlay.items.length}`),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: t("close"), onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-overlay-list ce-scroll" },
			overlay.items.map((item, i) =>
				h(
					"button",
					{ key: i, className: "ce-loc", type: "button", onClick: () => onPick(item) },
					h("span", { className: "ce-loc-path" }, `${RelPath(cwd, item.path)}:${item.line}:${item.col}`),
					item.snippet ? h("span", { className: "ce-loc-snippet" }, item.snippet) : null,
				),
			),
		),
	);
}

/**
 * The unified box's mode, decided by the leading sigil — the same grammar the
 * editor's shortcuts already mean, so one input reaches files, commands,
 * symbols, workspace symbols and a line number.
 *
 * @param query - the whole input.
 * @returns `"files" | "commands" | "symbols" | "wsymbols" | "line"`.
 */
export function paletteMode(query) {
	const head = String(query ?? "").trimStart().charAt(0);
	if (head === ">") return "commands";
	if (head === "@") return "symbols";
	if (head === "#") return "wsymbols";
	if (head === ":") return "line";
	return "files";
}

/** The input with its sigil and surrounding spaces removed. */
export function paletteTail(query) {
	return String(query ?? "").replace(/^\s*[>@#:]/, "").trimStart();
}

/** Quick Open row: file name, then its directory dimmed. Shared by the ⌘P box
 *  and the unified box, so the two can never drift apart. */
export function FileRow({ item, index, selected, onSelect, onPickAt }) {
	const slash = item.path.lastIndexOf("/");
	return h(
		"button",
		{
			key: item.path,
			type: "button",
			"data-qi": index,
			className: `ce-qitem${selected ? " ce-qitem-sel" : ""}`,
			onMouseEnter: () => onSelect(index),
			onClick: () => onPickAt(index),
		},
		h("span", { className: "ce-qbase" }, slash >= 0 ? item.path.slice(slash + 1) : item.path),
		slash >= 0 ? h("span", { className: "ce-qdir" }, item.path.slice(0, slash)) : null,
	);
}

/** Current-file symbol row: kind glyph, name, `:line:col`. */
export function SymbolRow({ symbol, index, selected, onSelect, onPickAt }) {
	return h(
		"button",
		{
			key: `${symbol.name}-${symbol.line}-${index}`,
			type: "button",
			"data-si": index,
			className: `ce-qitem${selected ? " ce-qitem-sel" : ""}`,
			onMouseEnter: () => onSelect(index),
			onClick: () => onPickAt(index),
		},
		h("span", { className: "ce-symglyph" }, SYMBOL_GLYPHS[symbol.kind] ?? "•"),
		h("span", { className: "ce-qbase" }, symbol.name),
		h("span", { className: "ce-qdir" }, `:${symbol.line}:${symbol.col}`),
	);
}

/** Workspace symbol row: kind glyph, name · container, relative file, line. */
export function WorkspaceSymbolRow({ symbol, index, cwd, selected, onSelect, onPickAt }) {
	return h(
		"button",
		{
			key: `${symbol.name}-${symbol.path}-${symbol.line}-${index}`,
			type: "button",
			"data-wi": index,
			className: `ce-qitem${selected ? " ce-qitem-sel" : ""}`,
			onMouseEnter: () => onSelect(index),
			onClick: () => onPickAt(index),
		},
		h("span", { className: "ce-symglyph" }, SYMBOL_GLYPHS[symbol.kind] ?? "•"),
		h("span", { className: "ce-qbase" }, symbol.container ? `${symbol.name} · ${symbol.container}` : symbol.name),
		h("span", { className: "ce-qdir" }, RelPath(cwd, symbol.path)),
		h("span", { className: "ce-qdir" }, `:${symbol.line}`),
	);
}

/** Recents break a score tie; an id never used sorts last (indexOf -1 would sort it first). */
function recentRank(recents, id) {
	const i = (recents ?? []).indexOf(id);
	return i < 0 ? Number.POSITIVE_INFINITY : i;
}

/**
 * The command center: one filter box over everything the workspace can jump to.
 *
 * `>` lists commands, ranked by the shared fuzzy matcher over the label, the
 * command's aliases and its shortcut — a Chinese interface must still answer to
 * `git`, `diff` or `term`. With no text typed the recently used commands come
 * first, because the authored order put the two commands nobody types above the
 * ones that have no other entry point. Dropping the `>` turns the same box into
 * Quick Open, and `@` / `#` / `:` into the symbol, workspace-symbol and
 * go-to-line boxes: the dedicated ones stay bound to their shortcuts as the
 * fast path, and render the same rows.
 *
 * @param t - translator.
 * @param commands - rows of `{id, label, hint?, keywords?, run}`.
 * @param recents - command ids most-recently-used first.
 * @param onUse - records the id of the command that was chosen.
 * @param onClose - dismiss.
 * @param files - `{state, onQuery, onPick}` host quick-open feed.
 * @param symbols - `{items, onPick}` document symbols, filtered here.
 * @param wsymbols - `{cwd, state, onQuery, onPick}` workspace symbol feed.
 * @param gotoLine - `{totalLines, onGo}` line jump.
 * @param initial - what the box opens with: `>` from ⌘⇧P, empty from a bare call.
 */
export function CommandPalette({ t, commands, recents = [], onUse, onClose, files, symbols, wsymbols, gotoLine, initial = "" }) {
	const [query, setQuery] = useState(initial);
	const [sel, setSel] = useState(0);
	const inputRef = useRef(null);
	const listRef = useRef(null);
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const mode = paletteMode(query);
	const tail = paletteTail(query);
	const rows = useMemo(() => {
		if (mode === "commands") {
			const list = commands ?? [];
			const q = tail.trim();
			if (q === "") {
				const order = new Map((recents ?? []).map((id, index) => [id, index]));
				const rank = (item) => (order.has(item.id) ? order.get(item.id) : order.size + 1);
				return [...list].sort((a, b) => rank(a) - rank(b));
			}
			return list
				.map((item) => ({ item, score: matchScore(q, [item.label, item.keywords, item.hint]) }))
				.filter((row) => row.score !== null)
				.sort((a, b) => b.score - a.score || recentRank(recents, a.item.id) - recentRank(recents, b.item.id))
				.map((row) => row.item);
		}
		if (mode === "symbols") {
			const list = symbols?.items ?? [];
			const q = tail.trim().toLowerCase();
			return (q === "" ? list : list.filter((symbol) => fuzzyScore(q, symbol.name) !== null)).slice(0, 120);
		}
		if (mode === "wsymbols") return (wsymbols?.state?.results ?? []).slice(0, 120);
		if (mode === "files") return (files?.state?.results ?? []).slice(0, 120);
		return [];
	}, [mode, tail, commands, recents, symbols, wsymbols, files]);
	const lineTarget = mode === "line" ? Number.parseInt(tail, 10) : NaN;
	const items = mode === "line" ? (Number.isFinite(lineTarget) ? [lineTarget] : []) : rows;
	const placeholderKey = mode === "commands" ? "command.placeholder" : mode === "symbols" ? "symbols.placeholder" : mode === "wsymbols" ? "wsym.placeholder" : mode === "line" ? "goto.to" : "quickopen.placeholder";
	useEffect(() => { setSel(0); }, [query]);
	// The host-fed modes keep their debounce and state in the workspace: the box
	// only ever hands them the text after the sigil.
	useEffect(() => {
		if (mode === "files") files?.onQuery?.(tail);
		else if (mode === "wsymbols") wsymbols?.onQuery?.(tail);
	}, [mode, tail]);
	useEffect(() => { inputRef.current?.focus(); }, []);

	const marker = mode === "commands" ? "data-command" : mode === "symbols" ? "data-si" : mode === "wsymbols" ? "data-wi" : "data-qi";
	useEffect(() => { listRef.current?.querySelector(`[${marker}="${sel}"]`)?.scrollIntoView({ block: "nearest" }); }, [sel, marker]);
	const choose = (index) => {
		const item = items[index];
		if (item === undefined) return;
		onClose();
		if (mode === "commands") {
			onUse?.(item.id);
			item.run();
		} else if (mode === "line") gotoLine?.onGo?.(item);
		else if (mode === "files") files?.onPick?.(item.path);
		else if (mode === "symbols") symbols?.onPick?.(item);
		else wsymbols?.onPick?.(item);
	};
	const onKeyDown = (event) => {
		if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
		else if (event.key === "ArrowDown") { event.preventDefault(); setSel((value) => Math.min(Math.max(0, items.length - 1), value + 1)); }
		else if (event.key === "ArrowUp") { event.preventDefault(); setSel((value) => Math.max(0, value - 1)); }
		else if (event.key === "Enter") { event.preventDefault(); choose(sel); }
	};
	const emptyNote = mode === "commands"
		? t("command.empty")
		: mode === "line"
			? t("goto.number")
			: mode === "files"
				? (files?.state?.busy ? t("quickopen.loading") : tail.trim() === "" ? t("loading") : t("quickopen.empty"))
				: mode === "wsymbols"
					? (wsymbols?.state?.busy ? t("loading") : wsymbols?.state?.error || (tail.trim() === "" ? t("wsym.needQuery") : t("wsym.none")))
					: t("symbols.none");
	return h("div", { className: "ce-palette ce-command-palette", ref: panelRef, role: "dialog", "aria-label": t("command.title"), onKeyDown },
		h("div", { className: "ce-palette-head" },
			h("span", { className: "ce-command-mark", "aria-hidden": true }, ">_"),
			h("input", { ref: inputRef, className: "ce-input", type: "search", placeholder: t(placeholderKey), "aria-label": t(placeholderKey), value: query, onChange: (event) => setQuery(event.target.value), onKeyDown: (event) => { event.stopPropagation(); onKeyDown(event); }, autoComplete: "off", spellcheck: false }),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h("div", { className: "ce-palette-list ce-scroll", ref: listRef },
			items.length === 0 ? h("div", { className: "ce-note" }, emptyNote) : null,
			mode === "commands"
				? items.map((item, index) => h("button", { key: item.id, type: "button", "data-command": index, className: `ce-command-item${index === sel ? " ce-qitem-sel" : ""}`, onMouseEnter: () => setSel(index), onClick: () => choose(index) },
					h("span", { className: "ce-command-icon", "aria-hidden": true }, item.icon ?? "·"),
					h("span", { className: "ce-command-label" }, item.label),
					item.hint ? h("kbd", { className: "ce-command-hint" }, item.hint) : null))
				: mode === "line"
					? h("button", { key: "line", type: "button", "data-qi": 0, className: `ce-qitem${sel === 0 ? " ce-qitem-sel" : ""}`, onMouseEnter: () => setSel(0), onClick: () => choose(0) },
						h("span", { className: "ce-qbase" }, `${t("goto.to")} ${items[0]}`),
						gotoLine?.totalLines ? h("span", { className: "ce-qdir" }, `/${gotoLine.totalLines}`) : null)
					: mode === "files"
						? items.map((item, index) => h(FileRow, { key: item.path, item, index, selected: index === sel, onSelect: setSel, onPickAt: choose }))
						: mode === "wsymbols"
							? items.map((item, index) => h(WorkspaceSymbolRow, { key: `${item.name}-${item.line}-${index}`, symbol: item, index, cwd: wsymbols?.cwd ?? "", selected: index === sel, onSelect: setSel, onPickAt: choose }))
							: items.map((item, index) => h(SymbolRow, { key: `${item.name}-${item.line}-${index}`, symbol: item, index, selected: index === sel, onSelect: setSel, onPickAt: choose })),
		),
	);
}

export function QuickOpen({ t, state, onQuery, onPick, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose, ignoreSelector: ".ce-rail-quickopen" });
	const [sel, setSel] = useState(0);
	const inputRef = useRef(null);
	const listRef = useRef(null);
	useEffect(() => {
		setSel(0);
	}, [state.query]);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	const items = state.results ?? [];
	useEffect(() => {
		const node = listRef.current?.querySelector(`[data-qi="${sel}"]`);
		node?.scrollIntoView({ block: "nearest" });
	}, [sel]);
	const choose = useCallback((i) => {
		const item = items[i];
		if (item) onPick(item.path);
	}, [items, onPick]);
	const onKeyDown = (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			onClose();
		} else if (event.key === "ArrowDown") {
			event.preventDefault();
			setSel((s) => Math.min(items.length - 1, s + 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setSel((s) => Math.max(0, s - 1));
		} else if (event.key === "Enter") {
			event.preventDefault();
			choose(sel);
		}
	};
	return h(
		"div",
		{ className: "ce-palette", ref: panelRef, role: "dialog", "aria-label": t("quickopen.placeholder"), onKeyDown },
		h(
			"div",
			{ className: "ce-palette-head" },
			h("input", {
				ref: inputRef,
				className: "ce-input",
				type: "text",
				placeholder: t("quickopen.placeholder"),
				value: state.query,
				onChange: (event) => onQuery(event.target.value),
				onKeyDown: (event) => { event.stopPropagation(); onKeyDown(event); },
				spellcheck: false,
				autoCapitalize: "off",
				autoComplete: "off",
			}),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-palette-list ce-scroll", ref: listRef },
			state.busy && items.length === 0 ? h("div", { className: "ce-note" }, t("quickopen.loading")) : null,
			!state.busy && items.length === 0 ? h("div", { className: "ce-note" }, state.query ? t("quickopen.empty") : t("loading")) : null,
			items.map((item, i) => h(FileRow, { key: item.path, item, index: i, selected: i === sel, onSelect: setSel, onPickAt: choose })), 
		),
	);
}

/** Height the peek may occupy (mirrors `.ce-peek`'s max-height). */
const PEEK_MAX_HEIGHT = 390;

export function RefsPeek({ t, cwd, peek, scroll, totalLines, viewport = 600, onPick, onClose }) {
	const defs = peek.def ?? [];
	const refs = (peek.refs ?? []).filter((r) => !defs.some((d) => d.path === r.path && d.line === r.line && d.col === r.col));
	const groups = [];
	const pushRow = (loc, isDef) => {
		let g = groups.find((x) => x.path === loc.path);
		if (!g) {
			g = { path: loc.path, rows: [] };
			groups.push(g);
		}
		g.rows.push({ ...loc, isDef });
	};
	defs.slice(0, 30).forEach((d) => pushRow(d, true));
	refs.slice(0, 60).forEach((r) => pushRow(r, false));
	const flat = [];
	for (const g of groups) flat.push(...g.rows);
	const [sel, setSel] = useState(0);
	const bodyRef = useRef(null);
	const panelRef = useDismissLayer({ onDismiss: onClose });
	// The peek is a keyboard surface, but it is opened from the editor, so focus
	// has to move here explicitly — otherwise ArrowUp/Down and Enter go nowhere.
	useEffect(() => {
		// A list opened by a click must not take the caret away from the editor.
		if (peek.focus === false) return;
		panelRef.current?.focus?.({ preventScroll: true });
	}, []);
	useEffect(() => {
		setSel(0);
	}, [peek.symbol, peek.busy]);
	useEffect(() => {
		bodyRef.current?.querySelector(`[data-ri="${sel}"]`)?.scrollIntoView({ block: "nearest" });
	}, [sel]);
	const onKeyDown = (event) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			event.stopPropagation();
			setSel((s) => Math.min(flat.length - 1, s + 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			event.stopPropagation();
			setSel((s) => Math.max(0, s - 1));
		} else if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
			if (flat[sel]) onPick(flat[sel]);
		}
	};
	// Keep the panel inside the visible code area: clamping to the document
	// height alone let a peek opened near the bottom hang below the viewport,
	// where its rows could not be clicked.
	const anchored = peek.anchorLine * ROW + 6 - scroll;
	const ceiling = Math.max(6, viewport - PEEK_MAX_HEIGHT - 8);
	const top = Math.max(6, Math.min(anchored, ceiling, totalLines * ROW));
	let ri = 0;
	return h(
		"div",
		{ className: "ce-peek", ref: panelRef, tabIndex: -1, style: { top }, onKeyDown, onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-peek-head" },
			h("span", { className: "ce-peek-sym" }, peek.symbol),
			peek.busy
				? h("span", { className: "ce-peek-meta" }, t("loading"))
				: h("span", { className: "ce-peek-meta" }, `${t("peek.defs")} ${defs.length} · ${t("peek.refs")} ${refs.length}`),
			h("span", { className: "ce-spacer" }),
			h("span", { className: "ce-peek-hint" }, t("peek.hint")),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		peek.error ? h("div", { className: "ce-note" }, peek.error) : null,
		!peek.busy && flat.length === 0 && !peek.error ? h("div", { className: "ce-note" }, t("peek.empty")) : null,
		h(
			"div",
			{ className: "ce-peek-body ce-scroll", ref: bodyRef },
			groups.map((g, gi) => {
				const fileRows = g.rows.map((r) => {
					const i = ri++;
					return h(
						"button",
						{
							key: i,
							type: "button",
							"data-ri": i,
							className: `ce-peek-row${i === sel ? " ce-peek-row-sel" : ""}${r.isDef ? " ce-peek-def" : ""}`,
							onMouseEnter: () => setSel(i),
							onClick: () => onPick(r),
						},
						h("span", { className: "ce-peek-kind" }, r.isDef ? "◆" : "·"),
						h("span", { className: "ce-peek-lno" }, `${r.line}:${r.col}`),
						h("span", { className: "ce-peek-snippet" }, r.snippet ?? ""),
					);
				});
				return h(
					Fragment,
					{ key: `${g.path}-${gi}` },
					h("div", { className: "ce-peek-file" },
						h("span", { className: "ce-peek-file-icon", "aria-hidden": "true" }, "▤"),
						h("span", { className: "ce-peek-fpath", title: g.path }, RelPath(cwd, g.path) || g.path),
						h("span", { className: "ce-peek-file-count" }, String(g.rows.length)),
					),
					fileRows,
				);
			}),
		),
	);
}

const SYMBOL_GLYPHS = { 2: "▣", 3: "ƒ", 4: "Ω", 5: "◆", 6: "ƒ", 7: "◆", 8: "◈", 9: "#", 10: "◈", 11: "▣", 12: "✓", 13: "▣", 14: "🛡", 15: "ω", 16: "◆", 17: "◆", 18: "≡", 19: "◦", 20: "◦", 21: "≡", 22: "◆", 23: "◆", 24: "▣", 25: "•", 26: "•" };

export function SymbolPalette({ t, symbols, onPick, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const [query, setQuery] = useState("");
	const [sel, setSel] = useState(0);
	const inputRef = useRef(null);
	const listRef = useRef(null);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	const q = query.trim().toLowerCase();
	const items = useMemo(() => {
		const filtered = !q ? symbols : symbols.filter((s) => (s.name ?? "").toLowerCase().includes(q) || (s.name ?? "").toLowerCase().startsWith(q));
		return filtered.slice(0, 120);
	}, [symbols, q]);
	useEffect(() => {
		setSel(0);
	}, [query]);
	useEffect(() => {
		listRef.current?.querySelector(`[data-si="${sel}"]`)?.scrollIntoView({ block: "nearest" });
	}, [sel]);
	const onKeyDown = (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			onClose();
		} else if (event.key === "ArrowDown") {
			event.preventDefault();
			setSel((s) => Math.min(items.length - 1, s + 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setSel((s) => Math.max(0, s - 1));
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (items[sel]) onPick(items[sel]);
		}
	};
	return h(
		"div",
		{ className: "ce-palette", ref: panelRef, role: "dialog", "aria-label": t("symbols.placeholder"), onKeyDown, onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-palette-head" },
			h("input", {
				ref: inputRef,
				className: "ce-input",
				type: "text",
				placeholder: t("symbols.placeholder"),
				value: query,
				onChange: (event) => setQuery(event.target.value),
				onKeyDown: (event) => { event.stopPropagation(); onKeyDown(event); },
				spellcheck: false,
			}),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-palette-list ce-scroll", ref: listRef },
			items.length === 0 ? h("div", { className: "ce-note" }, t("symbols.none")) : null,
			items.map((s, i) => h(SymbolRow, { key: `${s.name}-${s.line}-${i}`, symbol: s, index: i, selected: i === sel, onSelect: setSel, onPickAt: (index) => onPick(items[index]) } )),
		),
	);
}

/**
 * Workspace symbol search (VS Code ⌘T shape): the query lives in the parent
 * because results come from the host's workspace/symbol with debounced
 * fetching; rows show kind glyph, name, container and the file:line.
 */
export function WorkspaceSymbolPalette({ t, cwd, state, onQuery, onPick, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const [sel, setSel] = useState(0);
	const inputRef = useRef(null);
	const listRef = useRef(null);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	const items = useMemo(() => (state.results ?? []).slice(0, 120), [state.results]);
	useEffect(() => {
		setSel(0);
	}, [state.query, state.results]);
	useEffect(() => {
		listRef.current?.querySelector(`[data-wi="${sel}"]`)?.scrollIntoView({ block: "nearest" });
	}, [sel]);
	const onKeyDown = (event) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			setSel((s) => Math.min(items.length - 1, s + 1));
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setSel((s) => Math.max(0, s - 1));
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (items[sel]) onPick(items[sel]);
		}
	};
	return h(
		"div",
		{ className: "ce-palette", ref: panelRef, role: "dialog", "aria-label": t("wsym.placeholder"), onKeyDown, onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-palette-head" },
			h("input", {
				ref: inputRef,
				className: "ce-input",
				type: "text",
				placeholder: t("wsym.placeholder"),
				value: state.query,
				onChange: (event) => onQuery(event.target.value),
				onKeyDown: (event) => { event.stopPropagation(); onKeyDown(event); },
				spellcheck: false,
			}),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-palette-list ce-scroll", ref: listRef },
			state.busy && items.length === 0 ? h("div", { className: "ce-note" }, t("loading")) : null,
			!state.busy && state.error ? h("div", { className: "ce-note" }, state.error) : null,
			!state.busy && !state.error && items.length === 0 ? h("div", { className: "ce-note" }, state.query.trim() === "" ? t("wsym.needQuery") : t("wsym.none")) : null,
			items.map((s, i) => h(WorkspaceSymbolRow, { key: `${s.name}-${s.path}-${s.line}-${i}`, symbol: s, index: i, cwd, selected: i === sel, onSelect: setSel, onPickAt: (index) => onPick(items[index]) })),
		),
	);
}

/**
 * Compare-refs dialog: two ref fields plus the branch list (local then
 * remote). Clicking a ref fills the base first, then the head — the cheap
 * autocomplete VS Code's palette gets from its pickers.
 */
export function CompareRefsPalette({ t, busy, branches, onRun, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const [base, setBase] = useState("");
	const [head, setHead] = useState("HEAD");
	const inputRef = useRef(null);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	const fill = (name) => {
		if (base === "") setBase(name);
		else setHead(name);
	};
	return h(
		"div",
		{ className: "ce-palette ce-compare-box", ref: panelRef, role: "dialog", "aria-label": t("compare.title"), onKeyDown: (e) => { if (e.key === "Escape") onClose(); } },
		h("div", { className: "ce-palette-head" },
			h("span", { className: "ce-disclosure-summary" }, t("compare.title")),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h("div", { className: "ce-compare-fields" },
			h("input", { ref: inputRef, className: "ce-input", type: "text", placeholder: t("compare.base"), value: base, onChange: (e) => setBase(e.target.value), spellcheck: false, autoComplete: "off" }),
			h("input", { className: "ce-input", type: "text", placeholder: t("compare.head"), value: head, onChange: (e) => setHead(e.target.value), spellcheck: false, autoComplete: "off" }),
			h("button", {
				type: "button",
				className: "ce-commitbox-btn",
				disabled: busy || base.trim() === "",
				onClick: () => onRun(base.trim(), head.trim() || "HEAD"),
			}, busy ? t("compare.busy") : t("compare.run")),
		),
		h("div", { className: "ce-palette-list ce-scroll" },
			branches.length === 0 ? h("div", { className: "ce-note" }, t("compare.noRefs")) : null,
			branches.map((b) =>
				h(
					"button",
					{ key: b.name, type: "button", className: "ce-qitem", title: b.remote ? "remote" : "local", onClick: () => fill(b.name) },
					h("span", { className: "ce-symglyph" }, b.remote ? "☁" : "⌂"),
					h("span", { className: "ce-qbase" }, b.name),
					b.current ? h("span", { className: "ce-qdir" }, "•") : null,
				),
			),
		),
	);
}

/**
 * Task list: package.json scripts with their commands; rows run on click and
 * mark in-flight jobs. Runs are the workspace's own npm scripts — no shell
 * field is ever editable here.
 */
export function TaskPalette({ t, state, onRun, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	// Derived here rather than trusted from the caller: the shape of a "what can run"
	// list is this component's business, and a caller that forgets to group should
	// still render the tasks it fetched.
	const groups = state.groups ?? taskGroups(state.configs ?? [], state.scripts ?? {});
	const busy = state.busy === true;
	return h(
		"div",
		{ className: "ce-palette", ref: panelRef, role: "dialog", "aria-label": t("task.title"), onKeyDown: (e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } } },
		h("div", { className: "ce-palette-head" },
			h("span", { className: "ce-disclosure-summary" }, t("task.title")),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h("div", { className: "ce-palette-list ce-scroll" },
			busy ? h("div", { className: "ce-note" }, t("loading")) : null,
			state.error ? h("div", { className: "ce-note" }, state.error) : null,
			!busy && !state.error && groups.length === 0 ? h("div", { className: "ce-note" }, state.note || t("task.noScripts")) : null,
			// A toolchain the tasks need but this machine lacks is said once, up
			// front: clicking a task that cannot run is a worse teacher.
			(state.missing ?? []).map((row) => h("div", { key: `miss-${row.tool}`, className: "ce-note" }, `${row.tool}: ${row.hint}`)),
			groups.map((group) => h(Fragment, { key: group.name },
				h("div", { className: "ce-tgroup" }, t(`task.group.${group.name}`) !== `task.group.${group.name}` ? t(`task.group.${group.name}`) : group.name),
				group.items.map((item) => h(
					"button",
					{
						key: item.id,
						type: "button",
						className: "ce-qitem",
						onClick: () => onRun(item.id, { label: item.label, dir: item.dir, writes: item.writes }),
					},
					h("span", { className: "ce-symglyph" }, (state.running ?? {})[item.id] ? "●" : "‣"),
					h("span", { className: "ce-qbase" }, item.label ?? item.id),
					h("span", { className: "ce-qdir" }, item.command ?? (item.writes ? t("task.writes") : item.dir ? t("task.atPackage") : "")),
				)),
			)),
		),
	);
}

/**
 * Task output: retained-tail log with per-line failure locators turned into
 * clickable jumps. The panel keeps polling while the job runs; Stop sends
 * SIGTERM (then SIGKILL after a grace) through the host.
 */
export function TaskOutputPanel({ t, state, onStop, onClose, onOpenFile, tail = 2000 }) {
	const panelRef = useDismissLayer({ onDismiss: onClose, ignoreSelector: '[data-ce-popup-trigger="task-stop"]' });
	const bodyRef = useRef(null);
	const lines = useMemo(() => {
		const text = allText(state.chunks);
		const rows = text.split("\n");
		if (rows.length > tail) return rows.slice(-tail).map((line, i) => ({ line, n: rows.length - tail + i + 1 }));
		return rows.map((line, i) => ({ line, n: i + 1 }));
	}, [state.chunks, tail]);
	const scrolledTo = useRef(0);
	useEffect(() => {
		const el = bodyRef.current;
		if (el && state.seq !== scrolledTo.current) {
			scrolledTo.current = state.seq;
			el.scrollTop = el.scrollHeight;
		}
	}, [state.seq]);
	const tally = state.done ? summarize(allText(state.chunks)) : null;
	const status = state.done
		? (tally !== null && tally.counted
			? t("task.tally", { passed: String(tally.passed), failed: String(tally.failed), code: String(state.code ?? "?") })
			: state.code === 0 ? t("task.exited", { code: String(state.code) }) : t("task.failed", { code: String(state.code ?? "?") }))
		: t("task.running");
	return h(
		"div",
		{ className: "ce-palette ce-task-panel", ref: panelRef, role: "dialog", "aria-label": `${t("task.output")}: ${state.label ?? state.script}`, onKeyDown: (e) => { if (e.key === "Escape") onClose(); } },
		h("div", { className: "ce-palette-head" },
			h("span", { className: "ce-symglyph" }, "‣"),
			h("span", { className: "ce-disclosure-summary" }, state.script),
			h("span", { className: `ce-peek-meta${state.done && state.code !== 0 ? " ce-danger" : ""}` }, status),
			state.dropped ? h("span", { className: "ce-peek-meta", title: t("task.droppedHint") }, t("task.dropped")) : null,
			h("span", { className: "ce-spacer" }),
			!state.done ? h("button", { type: "button", className: "ce-tool ce-tiny", title: t("task.stop"), "data-ce-popup-trigger": "task-stop", onClick: onStop }, `■ ${t("task.stop")}`) : null,
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h("div", { className: "ce-task-body ce-scroll", ref: bodyRef },
			lines.map((r) => {
				const loc = failureAt(r.line);
				return h(
					"div",
					{ key: `${r.n}`, className: "ce-task-line" },
					loc
						? h("button", { type: "button", className: "ce-task-jump", title: t("task.jumpHint"), onClick: () => onOpenFile(loc.path, loc.line, loc.col) }, r.line)
						: r.line,
				);
			}),
		),
	);
}

/** Minimal "go to line" palette (⌘G / Ctrl+G): one numeric input, Enter jumps. */export function GotoLinePalette({ t, totalLines, initial, onGo, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const [value, setValue] = useState(String(initial ?? ""));
	const inputRef = useRef(null);
	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, []);
	const submit = () => {
		const n = Number.parseInt(value, 10);
		if (Number.isFinite(n) && n >= 1) onGo(Math.min(n, totalLines));
		onClose();
	};
	const onKeyDown = (event) => {
		event.stopPropagation();
		if (event.key === "Enter") {
			event.preventDefault();
			submit();
		} else if (event.key === "Escape") {
			event.preventDefault();
			onClose();
		}
	};
	return h(
		"div",
		{ className: "ce-palette ce-goto", ref: panelRef, role: "dialog", "aria-label": t("goto.title"), onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-palette-head" },
			h("input", {
				ref: inputRef,
				className: "ce-input",
				type: "text",
				inputMode: "numeric",
				placeholder: t("goto.placeholder", { n: totalLines }),
				value,
				onChange: (event) => setValue(event.target.value),
				onKeyDown: (event) => { event.stopPropagation(); onKeyDown(event); },
				spellcheck: false,
				autoComplete: "off",
			}),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
	);
}

/** File history overlay (🕘): commits that touched one file, newest first; clicking opens that commit's diff for the file. */
export function FileHistoryOverlay({ t, hist, onPick, onClose }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	return h(
		"div",
		{ className: "ce-overlay", ref: panelRef, role: "dialog", "aria-label": t("history.title"), onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-overlay-head" },
			h("span", null, `${t("history.title")}${hist.commits ? ` · ${hist.commits.length}` : ""}`),
			h("span", { className: "ce-histpath" }, hist.path),
			h("span", { className: "ce-spacer" }),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-overlay-list ce-scroll" },
			hist.busy ? h("div", { className: "ce-note" }, t("loading")) : null,
			hist.error ? h("div", { className: "ce-note" }, `${t("error")}: ${hist.error}`) : null,
			!hist.busy && !hist.error && (hist.commits ?? []).length === 0
				? h("div", { className: "ce-note" }, t("history.none"))
				: null,
			(hist.commits ?? []).map((c) =>
				h(
					"button",
					{ key: c.hash, type: "button", className: "ce-histrow", title: `${c.hash} · ${c.author} · ${c.when}`, onClick: () => onPick(c) },
					h("span", { className: "ce-chash" }, c.hash),
					h("span", { className: "ce-csubject" }, c.subject),
					h("span", { className: "ce-histmeta" }, `${c.author} · ${c.when}`),
				),
			),
		),
	);
}

/** LSP severity → Problems-row glyph and class (1 error, 2 warning, 3 info, 4 hint). */
export function problemSeverity(severity) {
	if (severity === 1) return { glyph: "✕", cls: " ce-problem-err" };
	if (severity === 2) return { glyph: "⚠", cls: " ce-problem-warn" };
	if (severity === 3) return { glyph: "ℹ", cls: "" };
	return { glyph: "·", cls: "" };
}

/**
 * Problems panel (VS Code ⇧⌘M): the open file's LSP diagnostics sorted by
 * position; clicking a row closes the panel and reveals the line. The header
 * carries VS Code's severity filters (errors / warnings / infos) with counts.
 */
export function ProblemsPanel({ t, diagnostics, onPick, onClose, workspaceFiles }) {
	const panelRef = useDismissLayer({ onDismiss: onClose });
	const [filters, setFilters] = useState({ err: true, warn: true, info: true });
	// Flatten workspace-wide diagnostics (from lsp.workspaceDiagnostics) into the
	// same shape as the per-file list so the panel shows every open file's issues.
	const all = useMemo(() => {
		const items = [];
		if (Array.isArray(workspaceFiles)) {
			for (const file of workspaceFiles) {
				const rel = file.path?.split("/").slice(-2).join("/") ?? file.path ?? "";
				// `_path` is what a click opens; `_file` is only what the row prints.
				// Deriving one from the other broke any file below two directory levels.
				for (const item of file.items ?? []) items.push({ ...item, _file: rel, _path: file.path ?? rel });
			}
		} else {
			for (const item of diagnostics ?? []) items.push({ ...item, _file: "" });
		}
		return items.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.col ?? 0) - (b.col ?? 0));
	}, [diagnostics, workspaceFiles]);
	const bucketOf = (item) => (item?.severity === 1 ? "err" : item?.severity === 2 ? "warn" : "info");
	const counts = useMemo(() => {
		const c = { err: 0, warn: 0, info: 0 };
		for (const item of all) c[bucketOf(item)]++;
		return c;
	}, [all]);
	const items = all.filter((item) => filters[bucketOf(item)]);
	return h(
		"div",
		{ className: "ce-overlay ce-problems", ref: panelRef, role: "dialog", "aria-label": t("problems.title"), onMouseDown: (event) => event.stopPropagation() },
		h(
			"div",
			{ className: "ce-overlay-head" },
			h("span", null, `${t("problems.title")} · ${items.length}${items.length !== all.length ? `/${all.length}` : ""}`),
			h("span", { className: "ce-spacer" }),
			[["err", "✕", "problems.showErr"], ["warn", "⚠", "problems.showWarn"], ["info", "ℹ", "problems.showInfo"]].map(([key, glyph, label]) =>
				h("button", {
					type: "button",
					key,
					className: `ce-tool ce-tiny ce-problem-filter${filters[key] ? "" : " ce-problem-off"}`,
					"aria-pressed": filters[key],
					title: t(label),
					onClick: () => setFilters((f) => ({ ...f, [key]: !f[key] })),
				}, `${glyph} ${counts[key]}`)),
			h("button", { className: "ce-tool ce-tiny", type: "button", title: `${t("close")} (Esc)`, onClick: onClose }, "✕"),
		),
		h(
			"div",
			{ className: "ce-overlay-list ce-scroll" },
			items.length === 0 ? h("div", { className: "ce-note" }, all.length === 0 ? t("problems.empty") : t("problems.filtered")) : null,
			items.map((item, i) => {
				const sev = problemSeverity(item.severity);
				return h(
					"button",
					{ key: i, type: "button", className: "ce-loc", title: `${item._file ? `${item._file}:` : ""}${item.line}:${item.col}`, onClick: () => onPick(item) },
					h("span", { className: `ce-problem-sev${sev.cls}` }, sev.glyph),
					item._file ? h("span", { className: "ce-loc-path ce-loc-file" }, item._file) : null,
					h("span", { className: "ce-loc-path" }, `${item.line}:${item.col}`),
					h("span", { className: "ce-loc-snippet" }, `${item.source ? `${item.source}: ` : ""}${item.message ?? ""}`),
				);
			}),
		),
	);
}
