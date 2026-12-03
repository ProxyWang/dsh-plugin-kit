/* ---------------- ctx.pluginKit: let other plugins drive the workspace tab ----------------
 *
 * One small service instead of a second file-viewer pipeline: an integration
 * can open a file, jump to a line, or open one file's diff in the Code tab.
 * Everything else (navigation stack, dirty drafts, LSP) stays owned by the
 * tab, so a caller cannot corrupt the editor state.
 *
 * The service is versioned; adding a method is a minor bump, changing one is
 * a major bump. `registerViewer` is intentionally absent until the panel owns
 * a viewer pipeline (today the tab itself decides image/markdown/text).
 */

import { emitAction } from "./actions.js";

export const PLUGIN_KIT_VERSION = 2;

/** An edit list the panel can apply: workspace-relative paths, 1-based edits. */
function assertFiles(method, files) {
	if (!Array.isArray(files) || files.length === 0) {
		throw new TypeError(`pluginKit.${method}(edit): expected an array of {path, textEdits}`);
	}
	for (const entry of files) {
		if (typeof entry?.path !== "string" || entry.path.trim() === "") throw new TypeError(`pluginKit.${method}(edit): every entry needs a path`);
		if (!Array.isArray(entry.textEdits)) throw new TypeError(`pluginKit.${method}(edit): ${entry.path} needs textEdits`);
	}
}

function assertPath(method, path) {
	if (typeof path !== "string" || path.trim() === "") {
		throw new TypeError(`pluginKit.${method}(path): path must be a non-empty string`);
	}
}

/**
 * Build the service.
 * @param options - `openWorkspace` opens/raises the Code tab; `emit` is the
 *   action sink (injectable for tests); `delayMs` gives the tab time to become
 *   visible before the request lands.
 */
export function createPluginKitService({ openWorkspace, emit = emitAction, delayMs = 120 }) {
	const request = (action) => {
		openWorkspace();
		setTimeout(() => emit(action), delayMs);
		return true;
	};
	return {
		version: PLUGIN_KIT_VERSION,
		/** Open `path` in the Code tab, optionally at a 1-based line/column. */
		openFile(path, options = {}) {
			assertPath("openFile", path);
			return request({ type: "open-file", path, line: options.line, column: options.column });
		},
		/** Alias of openFile for callers that think in "navigate to a location". */
		navigate(target = {}) {
			assertPath("navigate", target.path);
			return request({ type: "open-file", path: target.path, line: target.line, column: target.column });
		},
		/** Open one file's diff (scope: working | staged | branch | commit). */
		openDiff(path, options = {}) {
			assertPath("openDiff", path);
			return request({ type: "open-diff", path, scope: options.scope ?? "working" });
		},
		/**
		 * Open a file in the replaceable preview slot: an integration that walks the
		 * user through locations (search results, a call hierarchy) should not leave a
		 * tab per stop.
		 */
		openPreview(path, options = {}) {
			assertPath("openPreview", path);
			return request({ type: "open-file", path, line: options.line, column: options.column, preview: true });
		},
		/**
		 * Apply a language-server WorkspaceEdit through the panel.
		 *
		 * This is deliberately not `fetch(fs.applyEdits)`: the tab knows which file is
		 * open and unsaved, and that file must be edited in the buffer rather than
		 * written from disk coordinates — otherwise a rename silently discards the
		 * user's work. Callers get the same guard the panel's own F2 uses.
		 *
		 * @param edit - `[{path, textEdits}]`, workspace-relative.
		 * @returns true when the request was queued.
		 */
		applyWorkspaceEdit(edit) {
			const files = Array.isArray(edit) ? edit : edit?.files;
			assertFiles("applyWorkspaceEdit", files);
			return request({ type: "apply-workspace-edit", files });
		},
		/** What this build supports, so a caller can feature-detect instead of try/catch. */
		capabilities() {
			return { version: PLUGIN_KIT_VERSION, methods: ["openFile", "navigate", "openDiff", "openPreview", "applyWorkspaceEdit", "capabilities"] };
		},
	};
}
