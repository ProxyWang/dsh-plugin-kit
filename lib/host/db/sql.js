/** Pure SQL helpers: quoting, parsing CLI output, building clauses.
 *
 * Nothing here opens a connection or spawns a process, so a new engine can reuse
 * them without importing the workbench — which is what keeps engines small.
 */

/** The marker `psql -P null=` prints for SQL NULL (an empty string is data). */
export const PSQL_NULL = "\\N";

/** Quote an identifier for the active driver (doubling embedded quotes). */
export function quoteIdent(driver, name) {
	const clean = String(name ?? "");
	if (driver === "mysql") return `\`${clean.replace(/`/g, "``")}\``;
	return `"${clean.replace(/"/g, '""')}"`;
}

/** `Query OK, 2 rows affected` / `Rows matched: 2` from mysql's verbose output. */
export function parseMysqlTag(output) {
	const text = String(output ?? "");
	const affected = /Query OK,\s+(\d+)\s+rows? affected/i.exec(text);
	if (affected) return Number(affected[1]);
	const matched = /Rows matched:\s*(\d+)/i.exec(text);
	if (matched) return Number(matched[1]);
	return null;
}

/** mysql's batch mode escapes these; `--raw` would break rows on a newline cell. */
export function unescapeMysql(cell) {
	if (cell === "NULL") return null;
	if (!cell.includes("\\")) return cell;
	return cell.replace(/\\(.)/g, (_all, ch) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "0" ? "\0" : ch));
}

/** Parse CSV the way psql emits it: quotes, doubled quotes, embedded newlines. */
export function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = "";
	let quoted = false;
	// An empty quoted cell is data (`""` means '', as opposed to a bare newline,
	// which ends the row). `field !== ""` alone cannot see the difference.
	let hadField = false;
	const source = String(text ?? "");
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		if (quoted) {
			if (ch === '"') {
				if (source[i + 1] === '"') { field += '"'; i++; }
				else quoted = false;
			} else field += ch;
			continue;
		}
		if (ch === '"') { quoted = true; hadField = true; continue; }
		if (ch === ",") { row.push(field); field = ""; hadField = false; continue; }
		if (ch === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
			hadField = false;
			continue;
		}
		if (ch === "\r") continue;
		field += ch;
	}
	if (field !== "" || row.length > 0 || hadField) { row.push(field); rows.push(row); }
	// No trailing-newline special case: the loop only opens a row on a real `\n`,
	// so a final newline leaves nothing to drop. Popping an empty last row here
	// destroyed genuine data — `SELECT '' AS c` came back with zero rows.
	return rows.map((cells) => cells.map((cell) => (cell === PSQL_NULL ? null : cell)));
}

/** WHERE clause the grid may add: only a literal substring filter, never raw SQL. */
/** A LIKE pattern that matches `needle` literally, as SQL text.
 *
 * `%` and `_` are wildcards and `_` appears in most table names, so an unescaped
 * filter silently matches more than the user asked for. The pattern is escaped
 * (`ESCAPE` says which byte does it), quotes are doubled, and MySQL additionally
 * gets its literal backslashes doubled because it treats a backslash as an escape.
 *
 * @param driver - mysql | postgres | sqlite
 * @param needle - what the user typed
 * @returns the text to put between the quotes of the LIKE pattern
 */
export function likePattern(driver, needle) {
	const escaped = String(needle).replace(/[\\%_]/g, (ch) => `\\${ch}`);
	const literal = driver === "mysql" ? escaped.replace(/\\/g, "\\\\") : escaped;
	return literal.replace(/'/g, "''");
}

/** The `ESCAPE` clause that pairs with `likePattern`. */
export function likeEscape(driver) {
	return driver === "mysql" ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
}

export function filterClause(driver, columns, filter) {
	const needle = String(filter ?? "").trim();
	if (needle === "" || columns.length === 0) return null;
	// MySQL has no TEXT cast target (CHAR, SIGNED, DECIMAL, …), so the filter would
	// be a syntax error on the one driver that needs it most.
	const castType = driver === "mysql" ? "CHAR" : "TEXT";
	const parts = columns.map((column) => `CAST(${quoteIdent(driver, column.name)} AS ${castType}) LIKE '%${likePattern(driver, needle)}%' ${likeEscape(driver)}`);
	return `(${parts.join(" OR ")})`;
}

/**
 * Whether a statement is ONE read-only query that may be wrapped in a page.
 *
 * The caller must refuse what this returns false for: "not pageable" once meant
 * "run the raw text anyway", so `SELECT 1; DROP TABLE t` reached the server as a
 * two-statement script and `WITH d AS (DELETE … RETURNING *) SELECT * FROM d`
 * was pageable AND destructive.
 */
export function isReadOnly(text) {
	const trimmed = String(text ?? "").trim().replace(/;\s*$/, "");
	const statements = splitStatements(trimmed);
	if (statements.length !== 1) return false;
	// Judged on the code, not the comments: a file that starts with `-- audit` is
	// still one SELECT, and a write keyword inside a comment is not a write.
	const code = stripComments(statements[0]).trim();
	if (!/^(select|with|show|describe|desc|explain|pragma)\b/i.test(code)) return false;
	// A data-changing CTE is a write wearing a read's first word.
	if (/^\s*with\b/i.test(code) && /\b(insert|update|delete|merge|create|drop|alter|truncate|grant|revoke)\b/i.test(code)) return false;
	// PostgreSQL's EXPLAIN ANALYZE actually runs its statement. `EXPLAIN DELETE`
	// only plans, but with ANALYZE a DELETE/UPDATE/INSERT mutates the database.
	if (/^explain\b/i.test(code)) {
		const bare = stripLiterals(code);
		if (/\banalyze\b/i.test(bare) && /\b(insert|update|delete|merge|create|drop|alter|truncate|grant|revoke|call|do|copy|vacuum|reindex|cluster|refresh)\b/i.test(bare)) return false;
	}
	return true;
}

/** Replace quoted strings/identifiers with spaces so keyword scans ignore data. */
function stripLiterals(text) {
	const source = String(text ?? "");
	let out = "";
	let quote = null;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		if (quote !== null) {
			if (ch === quote) {
				if (source[i + 1] === quote) { i++; continue; }
				quote = null;
			}
			out += " ";
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") { quote = ch; out += " "; continue; }
		out += ch;
	}
	return out;
}

/** Remove `--`/`#` line and `/* *\/` block comments, leaving literals intact. */
export function stripComments(text) {
	const source = String(text ?? "");
	let out = "";
	let quote = null;
	let line = false;
	let block = false;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		const next = source[i + 1];
		if (line) {
			if (ch === "\n") { line = false; out += ch; }
			continue;
		}
		if (block) {
			if (ch === "*" && next === "/") { block = false; i++; }
			continue;
		}
		if (quote !== null) {
			out += ch;
			if (ch === quote) {
				if (next === quote) { out += next; i++; continue; }
				quote = null;
			}
			continue;
		}
		if (ch === "-" && next === "-") { line = true; i++; continue; }
		if (ch === "#") { line = true; continue; }
		if (ch === "/" && next === "*") { block = true; i++; continue; }
		if (ch === "'" || ch === "\"" || ch === "`") { quote = ch; out += ch; continue; }
		out += ch;
	}
	return out;
}

/**
 * Split SQL at statement boundaries, ignoring separators inside string literals,
 * quoted identifiers and comments. A naive `includes(";")` test is both too
 * strict (a `;` inside a literal) and too loose (nothing stops `'; DROP …`).
 */
export function splitStatements(text) {
	const source = String(text ?? "");
	const out = [];
	let current = "";
	let quote = null; // ' " or ` — the delimiter that must close before a `;` counts
	let line = false;
	let block = false;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		const next = source[i + 1];
		if (line) {
			current += ch;
			if (ch === "\n") line = false;
			continue;
		}
		if (block) {
			current += ch;
			if (ch === "*" && next === "/") { current += next; i++; block = false; }
			continue;
		}
		if (quote !== null) {
			current += ch;
			// Doubled delimiter is an escaped delimiter, not a close.
			if (ch === quote) {
				if (next === quote) { current += next; i++; continue; }
				quote = null;
			}
			continue;
		}
		if (ch === "-" && next === "-") { line = true; current += ch; continue; }
		if (ch === "#") { line = true; current += ch; continue; }
		if (ch === "/" && next === "*") { block = true; current += ch; continue; }
		if (ch === "'" || ch === "\"" || ch === "`") { quote = ch; current += ch; continue; }
		if (ch === ";") {
			if (current.trim() !== "") out.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote !== null || block) return []; // unterminated literal/comment: not parseable
	if (current.trim() !== "") out.push(current.trim());
	return out;
}

/**
 * Literal text for the `'…'` around a value, escaped for the driver.
 *
 * MySQL treats a backslash as an escape inside a string literal even when
 * `NO_BACKSLASH_ESCAPES` is set, so `'a\'` swallows the closing quote and every
 * character after it becomes SQL. Doubling quotes alone does not prevent that —
 * the backslash has to be doubled first.
 */
export function literal(driver, value) {
	const text = String(value ?? "");
	const escaped = driver === "mysql" ? text.replace(/\\/g, "\\\\").replace(/'/g, "''") : text.replace(/'/g, "''");
	return `'${escaped}'`;
}

/** Whether a statement can be wrapped in a paging subquery. */
export function pageable(text) {
	const trimmed = String(text ?? "").replace(/;\s*$/, "").trim();
	if (!/^(select|with)\b/i.test(stripComments(trimmed).trim())) return false;
	// A second statement is a script, not one result set — judged on the code, so
	// a `;` inside a string literal no longer disqualifies the whole query.
	if (splitStatements(trimmed).length !== 1) return false;
	// `WITH … SELECT` is pageable, `WITH … DELETE|UPDATE|INSERT` is not: wrapping a
	// data-changing CTE in `SELECT * FROM (…)` is a syntax error. The main verb is
	// the first word after the last closing parenthesis of the CTE list.
	if (/^with\b/i.test(trimmed)) {
		const lastClose = trimmed.lastIndexOf(")");
		const rest = lastClose === -1 ? "" : trimmed.slice(lastClose + 1).trim();
		return /^select\b/i.test(rest);
	}
	return true;
}
