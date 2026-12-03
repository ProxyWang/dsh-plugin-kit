/* ---------------- one matcher for every filter box ---------------- */

/**
 * Case-insensitive subsequence match with word-boundary and run bonuses, so
 * `fads` finds `feat/ads-…`, `rel23` finds `release/2.3`, and an exact prefix
 * always beats a scattered hit. Shorter text wins ties.
 *
 * @param query - what the operator typed; empty matches everything equally.
 * @param text - the label to rank.
 * @returns a score (higher is better), or null when the query is not a subsequence.
 */
export function fuzzyScore(query, text) {
	const needle = String(query ?? "").trim().toLowerCase();
	const haystack = String(text ?? "").toLowerCase();
	if (needle === "") return 0;
	let index = 0;
	let last = -1;
	let score = 0;
	for (let i = 0; i < haystack.length && index < needle.length; i += 1) {
		if (haystack[i] !== needle[index]) continue;
		let bonus = 1;
		if (index === 0) bonus += 3;
		if (i === 0) bonus += 6;
		if (i > 0 && "/-_.".includes(haystack[i - 1])) bonus += 4;
		if (last >= 0 && i === last + 1) bonus += 2;
		score += bonus;
		last = i;
		index += 1;
	}
	if (index !== needle.length) return null;
	// Shorter names break ties: `master` before `master-backup` for query `master`.
	return score - haystack.length * 0.01;
}

/**
 * Rank one row against every word the operator typed, over any number of
 * searchable fields — a label, its aliases, its shortcut. Every word must match
 * somewhere and the scores add up, so `git 提交` puts the commit command above a
 * row that only answers one of them. This is what lets a Chinese UI be searched
 * in English letters without switching the interface language.
 *
 * @param query - the whole input.
 * @param fields - the strings a row can be found by; empty entries are ignored.
 * @returns a score, or null when some word matched nothing.
 */
export function matchScore(query, fields) {
	const words = String(query ?? "").trim().split(/\s+/).filter((word) => word !== "");
	if (words.length === 0) return 0;
	const texts = (fields ?? []).map((value) => String(value ?? "")).filter((value) => value !== "");
	let total = 0;
	for (const word of words) {
		let best = null;
		for (const text of texts) {
			const score = fuzzyScore(word, text);
			if (score !== null && (best === null || score > best)) best = score;
		}
		if (best === null) return null;
		total += best;
	}
	return total;
}
