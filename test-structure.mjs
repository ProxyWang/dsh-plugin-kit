/** Module-boundary probes: keep the database panel's layering honest.
 *
 * Refactors rot silently: a view starts importing the Host API "just this once",
 * or the state owner grows a second home. These checks are cheap enough to run on
 * every test pass and fail with the exact file and rule, so the layout described
 * in docs/database-panel.md stays true.
 *
 * Run with: node test-structure.mjs
 */

import { readFileSync } from "node:fs";

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
	if (cond) { pass++; console.log(`  ok  ${name}`); }
	else { fail++; console.log(`FAIL  ${name}${extra !== undefined ? ` → ${JSON.stringify(extra).slice(0, 160)}` : ""}`); }
};

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const importsOf = (source) => [...source.matchAll(/^import\s+(?:[^"']*?)\s+from\s+"([^"]+)";/gm)].map((match) => match[1]);

// 1. Views never call the Host directly: only the state owner may import api.js.
const viewFiles = ["src/client/db/view.js", "src/client/db/rail.js", "src/client/db/grid.js", "src/client/db/dialogs.js", "src/client/db/format.js", "src/client/db/meta.js"];
for (const file of viewFiles) {
	const imports = importsOf(read(file));
	check(`${file} does not import the Host API`, !imports.some((path) => path.endsWith("api.js")), imports);
}

// 2. One state owner: only db/state.js may use the React state/effect hooks.
const stateOwner = read("src/client/db/state.js");
check("db/state.js owns useState", stateOwner.includes("useState"));
check("db/state.js owns useEffect", stateOwner.includes("useEffect"));
// Components may keep local UI state (an open cell editor, a half-filled form);
// the layout modules may not, because that state belongs to the workbench.
for (const file of ["src/client/db/view.js", "src/client/db/rail.js"]) {
	const source = read(file);
	check(`${file} holds no hook state`, !/\buse(State|Effect|Reducer)\(/.test(source), null);
}

// 3. The Host package imports downwards only: no module may import the facade.
for (const file of ["lib/host/db/sql.js", "lib/host/db/cli.js", "lib/host/db/registry.js", "lib/host/db/operations.js", "lib/host/db/migrate.js", "lib/host/db/install.js", "lib/host/db/profile-source.js", "src/client/branchchip.js"]) {
	const imports = importsOf(read(file));
	check(`${file} does not import the facade`, !imports.some((path) => path === "../db.js" || path === "./db.js"), imports);
}

// 4. Every split module explains itself on line one.
const documented = ["src/client/db/state.js", "src/client/db/view.js", "src/client/db/rail.js", "src/client/db/grid.js", "src/client/db/dialogs.js", "src/client/db/format.js", "src/client/db/meta.js", "lib/host/db/sql.js", "lib/host/db/cli.js", "lib/host/db/registry.js", "lib/host/db/operations.js", "lib/host/db/migrate.js", "lib/host/db/install.js", "lib/host/db/profile-source.js", "src/client/branchchip.js"];
for (const file of documented) {
	check(`${file} starts with a doc comment`, read(file).startsWith("/**"), read(file).slice(0, 40));
}

// 5. The sidebar chip registers into a slot the workspace panel declares, so that
//    package has to be loaded before this plugin's client module runs.
{
	const manifest = JSON.parse(read("package.json"));
	const inject = manifest?.dsh?.client?.inject ?? [];
	check("the manifest loads the workspace panel before registering into its slot", inject.includes("@deepseek-ai/dsh-client-ui-workspace"), inject);
	const chip = read("src/client/branchchip.js");
	check("the chip resolves its workspace from the slot's useSessions prop", chip.includes("useSessions"), null);
}

// 6. The public surface stays on the facade, so callers never chase files.
const facade = read("src/client/db.js");
for (const name of ["DbView", "DbTitle", "dbDefinition", "ResultGrid", "AddRowDialog", "toCsv", "tableSql", "CATEGORIES"]) {
	check(`db.js still exports ${name}`, new RegExp(`\\b${name}\\b`).test(facade), null);
}

// 7. The editor's unsaved buffer is the document the language server sees.
//    This is the one invariant every semantic feature stands on, and it is
//    exactly the kind of thing a later refactor drops silently: a jump call
//    site that stops sending its draft starts answering from the disk file.
{
	const code = read("src/client/code.js");
	// Argument objects are located by brace matching, not a [^}]* regex: these
	// bodies contain `?? {}` spreads, which a naive pattern truncates at — and a
	// check that matched nothing looks exactly like a check that passed.
	const callsOf = (source, name) => {
		const needle = `api("${name}",`;
		const found = [];
		let at = source.indexOf(needle);
		while (at !== -1) {
			const open = source.indexOf("{", at + needle.length);
			if (open < 0) break;
			let depth = 0;
			let i = open;
			for (; i < source.length; i++) {
				if (source[i] === "{") depth += 1;
				else if (source[i] === "}") {
					depth -= 1;
					if (depth === 0) break;
				}
			}
			found.push(source.slice(open, i + 1).replace(/\s+/g, " "));
			at = source.indexOf(needle, i);
		}
		return found;
	};
	const jumpCalls = callsOf(code, "lsp.request").filter((call) => /\bline\b/.test(call));
	check("the panel makes position-bearing lsp requests", jumpCalls.length >= 4, jumpCalls.length);
	const kindOf = (call) => /kind: "([a-zA-Z]+)"/.exec(call)?.[1] ?? "";
	// `kind,` (a variable) is a jump too: that is the doJump path the toolbar,
	// palette and F12 all funnel through.
	const isJump = (call) => ["definition", "references", "implementation", "typeDefinition"].includes(kindOf(call)) || /\bkind,/.test(call);
	const jumps = jumpCalls.filter(isJump);
	const missing = jumps.filter((call) => !call.includes("draft"));
	check("every jump request carries the unsaved draft", jumps.length >= 3 && missing.length === 0, { jumps: jumps.length, missing });
	// Hover is the deliberate exception: the two hover calls are the open-time
	// server probe and the read-only view's hover card, neither of which exists
	// with an unsaved buffer (the textarea replaces the view while editing).
	check("hover calls stay disk-only and say why", jumpCalls.filter((call) => kindOf(call) === "hover").length === 2, jumpCalls.filter((call) => kindOf(call) === "hover"));
	check("diagnostics are pulled against the buffer too", /api\("lsp\.diagnostics",\s*\{[^}]*draftParamsRef/.test(code), null);
	// The textarea's own handler must keep the editor keys. A character-distance
	// regex broke the moment the popup keys were added in front of them, so the
	// region is taken by anchor instead: from the ref to the end of that element.
	const taRegion = (() => {
		const at = code.indexOf("ref: editTaRef,");
		return at < 0 ? "" : code.slice(at, at + 4000);
	})();
	check("the edit textarea is wired up at all", taRegion.length > 0, null);
	check("the edit textarea keeps semantic jumps working", taRegion.includes('e.key === "F12"'), null);
	check("the edit textarea owns rename and quick fixes", taRegion.includes('e.key === "F2"') && taRegion.includes("startRename()") && taRegion.includes("openQuickFixes()"), null);
	check("the edit textarea drives the completion popup", taRegion.includes("acceptCompletion()") && taRegion.includes("closeCompletions()") && taRegion.includes("openCompletions(2)"), null);
	check("typing re-filters without a round trip", taRegion.includes("refreshCompletion(next"), null);
	check("the popup and the caret mirror are rendered", code.includes("h(CompletionPopup,") && code.includes('className: "ce-mirror"'), null);
	check("a refactor previews before writing", /applyRefactor[\s\S]{0,900}fs\.applyEdits/.test(code) && code.includes("splitTargets("), null);
	check("caret positions come from the shared UTF-16 helpers", code.includes("offsetToPosition") && code.includes("lineStarts"), null);
	// The Host half: a request without a draft must keep the old behaviour, so
	// the parsing helper has to be the single place that reads it.
	const routes = read("lib/host/routes.js");
	check("routes read the draft through one helper", (routes.match(/draftOf\(body\)/g) ?? []).length >= 2, (routes.match(/draftOf\(body\)/g) ?? []).length);
	check("no route re-implements draft parsing inline", !/body\.draft\b/.test(routes.replace(/if \(typeof body\.draft !== "string"\) return null;[\s\S]*?\n\}/, "")), null);
	const editmode = read("src/client/editmode.js");
	for (const name of ["lineStarts", "offsetToPosition", "positionToOffset"]) {
		check(`editmode.js exports ${name}`, new RegExp(`export function ${name}\\(`).test(editmode), null);
	}
}

// 8. Command hints come from the chord table, never from a typed string.
//    The failure this prevents is silent: a label says ⇧⌘M while the handler
//    moved, and the user presses the advertised keys and gets nothing.
{
	const code = read("src/client/code.js");
	const paletteRows = [...code.matchAll(/\{\s*id: "([a-z-]+)",[^\n]*?\bhint: "([^"]*)"/g)];
	const hardcoded = paletteRows.filter(([, , hint]) => hint !== "");
	check("no palette row carries a hand-written hint", hardcoded.length === 0, hardcoded.map(([id, , hint]) => `${id}=${hint}`));
	const declared = [...code.matchAll(/\bchord: "([a-z-]+)"/g)].map((match) => match[1]).filter((id) => id !== "");
	const keymap = await import("./src/client/keymap.js");
	const known = new Set(keymap.EDITOR_CHORDS.map((entry) => entry.id));
	check("every chord a row claims exists in the table", declared.every((id) => known.has(id)), declared.filter((id) => !known.has(id)));
	check("every table chord renders a hint the palette can print", keymap.EDITOR_CHORDS.every((entry) => keymap.chordLabel(entry.id) !== ""), keymap.EDITOR_CHORDS.filter((entry) => keymap.chordLabel(entry.id) === ""));
	// The view surface must be backed by handlers, or pressing the key does nothing.
	const viewIds = keymap.chordsFor("view").map((entry) => entry.id);
	check("every view-surface chord has a handler in the panel", viewIds.every((id) => code.includes(`"${id}":`)), viewIds.filter((id) => !code.includes(`"${id}":`)));
	// 9. The sidebar mirror is a three-point chain; any single missing link makes
	//    the feature silently dead (storage exists, toggles just never fire).
	{
		const index = read("src/client/index.js");
		const left = read("src/client/lefttools.js");
		const mirror = read("src/client/sidebarmirror.js");
		check("the mirror is installed once at start", index.includes("installSidebarMirror({") && (index.match(/installSidebarMirror/g) || []).length === 2, null);
		check("the mirror covers exactly the four tool kinds", /kinds: \[TAB_KIND, API_TAB_KIND, SKILLS_TAB_KIND, DB_TAB_KIND\]/.test(index), null);
		check("the rail router receives the kinds list", left.includes("kinds: OWN_TOOLS.map"), null);
		check("the router gates toggles on mirrored kinds", left.includes("mirroredKinds.has(tool.kind)"), null);
		check("the mirror listens to both session and layout", mirror.includes("mounted?.subscribe") && mirror.includes("openTabs?.subscribe"), null);
	}
	// Root chords are still hand-written branches; each must leave its key/code trace
	// in the handler, or the palette advertises a shortcut that does nothing.
	const keyFor = (entry) => {
		const parsed = keymap.parseCombo(entry.chord);
		return parsed.key.length === 1 ? `Key${parsed.key}` : parsed.key;
	};
	const rootMissing = keymap.chordsFor("root").filter((entry) => {
		const needle = keyFor(entry);
		return !code.includes(`"${needle}"`) && !code.includes(`"${entry.chord}"`);
	});
	check("every root-surface chord has a matching handler branch", rootMissing.length === 0, rootMissing.map((entry) => `${entry.chord} → ${keyFor(entry)}`));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
