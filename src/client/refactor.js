/* ---------------- rename and quick-fix: preview, then write ----------------
 *
 * Both operations arrive from the language server as a WorkspaceEdit: a list of
 * ranges across several files. The rule this module exists to enforce is that the
 * user sees that list BEFORE anything is written, and that the file they are
 * editing is not clobbered by it:
 *
 *   - the active buffer is edited locally (it stays dirty, so ⌘S and the mtime
 *     guard still own the write), and
 *   - every other file goes to `fs.applyEdits`, which re-checks the disk under
 *     each edit and aborts the whole batch on a conflict.
 *
 * Splitting it that way is what keeps a rename from silently overwriting unsaved
 * work in the very file the user is looking at.
 */

import { h } from "./react.js";
import { lineStarts, positionToOffset } from "./editmode.js";
import { applyTextEdits } from "./edits.js";

/** An identifier the server will accept, and that cannot smuggle a path or flag. */
export function renameValid(name) {
	const value = String(name ?? "").trim();
	return value !== "" && !/\s/.test(value) && !value.includes("/") && !value.includes("\\");
}

/** Totals for the confirmation line: files touched and edits applied. */
export function previewTotals(files) {
	const list = Array.isArray(files) ? files : [];
	return { files: list.length, edits: list.reduce((sum, file) => sum + (file.textEdits?.length ?? 0), 0) };
}

/**
 * Which half of a preview goes where.
 *
 * @param files - `lsp.edit` output (workspace-relative paths).
 * @param activePath - the path open in the editor.
 * @param dirty - whether that buffer has unsaved changes.
 * @returns `{ local, remote }`; `local` is null unless the open dirty file is part
 *   of the edit.
 */
export function splitTargets(files, activePath, dirty) {
	const list = Array.isArray(files) ? files : [];
	const target = list.find((file) => file.path === activePath) ?? null;
	if (!target || !dirty) return { local: null, remote: list };
	return { local: target, remote: list.filter((file) => file.path !== activePath) };
}

/**
 * Apply the active file's part of a preview to the buffer.
 *
 * The caret must not teleport: an edit entirely before it shifts it by what that
 * edit changed, and an edit the caret sits inside leaves it at the end of the new
 * text — which is where a rename puts you, ready to keep typing.
 *
 * @returns `{ text, caret, applied, skipped }`
 */
export function applyToLocal(text, textEdits, caret) {
	const source = text ?? "";
	const edits = textEdits ?? [];
	const done = applyTextEdits(source, edits);
	const at = Math.max(0, Math.min(caret ?? 0, source.length));
	// `done.done` is rightmost-first, so walking it backwards visits the applied
	// edits in buffer order and their deltas accumulate. Counting only the applied
	// ones matters: a skipped edit wrote nothing and must not shift the caret.
	let next = at;
	for (const item of done.done.slice().reverse()) {
		if (item.t <= at) { next += item.n.length - (item.t - item.s); continue; }
		if (item.s <= at && at < item.t) {
			// The caret was inside the renamed span: land after the new text, and
			// nothing further left of it can add to the shift (edits are sorted).
			next = item.s + (next - at) + item.n.length;
			break;
		}
	}
	return { text: done.text, caret: Math.max(0, Math.min(next, done.text.length)), applied: done.applied, skipped: done.skipped };
}

/**
 * One selectable row: a quick-fix entry or a file the edit touches. Both lists were
 * the same anatomy (title, trailing badge, click and Enter/Space), and the keyboard
 * path is the part a hand-rolled list gets wrong.
 */
function BarRow({ title, badge, selected, onSelect }) {
	return h(
		"div",
		{
			className: `ce-rf-file${selected ? " ce-comp-on" : ""}`,
			role: "button",
			tabIndex: 0,
			title,
			onClick: onSelect,
			onKeyDown: (event) => {
				if (event.key === "Enter" || event.key === " ") onSelect();
			},
		},
		h("span", { className: "ce-rf-path" }, title),
		badge ? h("span", { className: "ce-rf-hits" }, badge) : null,
	);
}

/**
 * The bar under the editor: one input (rename) or one action row (a chosen fix),
 * plus the file list it would touch. Keyboard: Enter applies, Escape cancels.
 */
export function RefactorBar({ mode = "rename", value, onChange, step, files, unsupported, actions, actionIndex, onPickAction, onApply, onCancel, busy, error, t, onOpen }) {
	const totals = previewTotals(files);
	const title = mode === "fix" ? t("fix.title") : t("rename.title");
	return h(
		"div",
		{ className: "ce-rf", role: "dialog", "aria-label": title },
		h(
			"div",
			{ className: "ce-rf-head" },
			h("span", { className: "ce-rf-title" }, title),
			mode === "rename"
				? h("input", {
					className: "ce-input ce-rf-input",
					value: value ?? "",
				 autoFocus: true,
					spellcheck: false,
					disabled: step === "preview",
					onChange: (event) => onChange?.(event.target.value),
					onKeyDown: (event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							onApply?.();
						} else if (event.key === "Escape") {
							event.preventDefault();
							onCancel?.();
						}
					},
				})
				: null,
			step === "preview" ? h("span", { className: "ce-rf-hits" }, t("rename.preview", { n: totals.files, m: totals.edits })) : null,
		),
		mode === "fix" && step === "menu"
			? h(
				"div",
				{ className: "ce-rf-list" },
				(actions ?? []).length === 0 ? h("div", { className: "ce-rf-warn" }, t("fix.none")) : null,
				(actions ?? []).map((action, index) => h(BarRow, {
					key: `${action.title}-${index}`,
					title: action.title,
					badge: action.preferred ? "★" : action.disabled || "",
					selected: index === actionIndex,
					onSelect: () => onPickAction?.(index),
				})),
			)
			: null,
		step === "preview"
			? h(
				"div",
				{ className: "ce-rf-list" },
				(files ?? []).map((file) => h(BarRow, {
					key: file.path,
					title: file.path,
					badge: `×${file.textEdits?.length ?? 0}`,
					onSelect: () => onOpen?.(file.path),
				})),
			)
			: null,
		unsupported?.length ? h("div", { className: "ce-rf-warn" }, t("rename.unsupported", { n: unsupported.length })) : null,
		error ? h("div", { className: "ce-rf-warn" }, error) : null,
		h(
			"div",
			{ className: "ce-rf-actions" },
			h("button", { type: "button", className: "ce-tool ce-tiny", onClick: onCancel }, t("rename.cancel")),
			step === "preview"
				? h("button", { type: "button", className: "ce-tool ce-tiny ce-tool-on", disabled: busy || totals.files === 0, onClick: onApply }, t("fix.apply", { n: totals.files }))
				: h("button", { type: "button", className: "ce-tool ce-tiny", disabled: busy, onClick: onApply }, t("rename.apply")),
		),
	);
}
