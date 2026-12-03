/**
 * Run configurations derived from what the workspace actually is.
 *
 * The panel used to offer only `package.json` scripts, which left Go and Rust
 * projects with an empty task list — the two languages this workspace targets.
 * These configurations are generated from project markers (`go.mod`, `go.work`,
 * `Cargo.toml`) plus the npm scripts, so the palette can stay a whitelist: the
 * client picks an **id**, the Host decides the argv. No request can name a command.
 *
 * Two rules kept deliberately:
 *  - argv is built here and spawned without a shell, so a test-name filter can never
 *    become a flag or a second command;
 *  - nothing that rewrites source (`go mod tidy`, `cargo fmt`) is offered as a silent
 *    task — those carry `writes: true` and the panel says so before running.
 */

import { access } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

/**
 * A test/symbol filter: identifiers, Go subtest paths (`TestA/sub`), Rust module
 * paths (`tests::edge`). A leading `-` is excluded on purpose — that is the one
 * shape that would turn a filter back into a flag.
 */
const ARG_RE = /^(?!-)[A-Za-z0-9_.$[\]/:-]{1,160}$/;
const ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;

const exists = async (path) => {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
};

/**
 * The configurations for one workspace root.
 *
 * @param root - the resolved workspace directory.
 * @returns `{ configs, groups, tools, missing }` — `tools` maps a tool id to the
 *   binary path (or null when absent) and `missing` carries what to tell the user.
 */
async function configsFor(root, findTool) {
	const configs = [];
	const tools = { go: findTool("go") ?? null, cargo: findTool("cargo") ?? null, npm: findTool("npm") ?? null };

	const goMod = await exists(join(root, "go.mod"));
	const goWork = await exists(join(root, "go.work"));
	if (goMod || goWork) {
		const scope = goWork ? "./..." : ".";
		configs.push(
			{ id: "go.build", label: "go build", group: "build", tool: "go", argv: ["go", "build", "./..."], dir: false },
			{ id: "go.vet", label: "go vet", group: "vet", tool: "go", argv: ["go", "vet", "./..."], dir: false },
			{ id: "go.test", label: "go test ./...", group: "test", tool: "go", argv: ["go", "test", "./..."], dir: false },
			{ id: "go.test.verbose", label: "go test -v", group: "test", tool: "go", argv: ["go", "test", "-v"], dir: true, arg: "run" },
			{ id: "go.test.cover", label: "go test -cover", group: "test", tool: "go", argv: ["go", "test", "-cover"], dir: true },
			{ id: "go.run", label: "go run .", group: "run", tool: "go", argv: ["go", "run", "."], dir: true, hidden: !goMod },
		);
	}

	if (await exists(join(root, "Cargo.toml"))) {
		configs.push(
			{ id: "cargo.check", label: "cargo check", group: "build", tool: "cargo", argv: ["cargo", "check"], dir: false },
			{ id: "cargo.build", label: "cargo build", group: "build", tool: "cargo", argv: ["cargo", "build"], dir: false },
			{ id: "cargo.test", label: "cargo test", group: "test", tool: "cargo", argv: ["cargo", "test"], dir: false },
			{ id: "cargo.test.filter", label: "cargo test <name>", group: "test", tool: "cargo", argv: ["cargo", "test"], dir: false, arg: "filter" },
			{ id: "cargo.clippy", label: "cargo clippy", group: "lint", tool: "cargo", argv: ["cargo", "clippy"], dir: false },
			{ id: "cargo.fmt", label: "cargo fmt", group: "format", tool: "cargo", argv: ["cargo", "fmt"], dir: false, writes: true },
		);
	}

	const visible = configs.filter((config) => config.hidden !== true).map(({ hidden, ...rest }) => rest);
	const groups = {};
	for (const config of visible) groups[config.group] = (groups[config.group] ?? 0) + 1;
	const missing = [];
	for (const config of configs) {
		if (tools[config.tool] === null && !missing.some((row) => row.tool === config.tool)) {
			missing.push({ tool: config.tool, hint: config.tool === "go" ? "install Go from https://go.dev/dl/ (or brew install go)" : "install the Rust toolchain: https://rustup.rs" });
		}
	}
	return { configs: visible, groups, tools, missing };
}

/**
 * Resolve a request into an argv plus a working directory.
 *
 * @param config - one entry from {@link configsFor}.
 * @param input - `{ arg, dir, root }`; `dir` is a workspace-relative package folder
 *   (where the file under the caret lives), `arg` a test-name filter.
 * @returns `{ argv, cwd }` or `{ error }`. Nothing here reaches a shell.
 */
function resolveRun(config, input) {
	if (!config) return { error: "unknown task id" };
	if (config.id !== undefined && !ID_RE.test(config.id)) return { error: "invalid task id" };
	const argv = [...config.argv];
	let cwd = input.root;
	if (input.dir !== undefined && input.dir !== "") {
		if (typeof input.dir !== "string" || input.dir.length > 400 || input.dir.startsWith("/")) return { error: "invalid directory" };
		const target = resolve(input.root, input.dir);
		// Containment is re-checked here rather than trusted from the caller: the
		// working directory is as much an attack surface as an argument.
		const rel = relative(input.root, target);
		if (rel === ".." || rel.startsWith("../") || rel.startsWith("/") || rel === "") return { error: "directory is outside the workspace" };
		cwd = target;
	}
	if (input.arg !== undefined && input.arg !== "") {
		if (config.arg === undefined) return { error: `${config.id} takes no filter` };
		const value = String(input.arg);
		if (!ARG_RE.test(value)) return { error: "invalid filter" };
		if (config.arg === "run") {
			// The package scope comes from the working directory (`go test` with no
			// positional argument means the current package). Appending `./dir` as
			// well would resolve it twice — `pkg/pkg`, "directory not found" — which
			// is exactly what an early version of this did.
			argv.push("-run", value);
		} else if (config.arg === "filter") {
			// Cargo takes the filter after `--`, which is also what stops a name
			// beginning with a dash from reaching the parser as an option.
			argv.push("--", value);
		} else {
			argv.push(value);
		}
	}
	if (argv[0] === "go" && input.tools?.go == null) return { error: "Go toolchain not found in PATH or the usual install locations" };
	if (argv[0] === "cargo" && input.tools?.cargo == null) return { error: "Cargo not found — install the Rust toolchain from https://rustup.rs" };
	return { argv, cwd };
}

export { ARG_RE, configsFor, resolveRun };
