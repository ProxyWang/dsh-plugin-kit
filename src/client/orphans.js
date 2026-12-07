/* ---------------- localStorage orphan cleanup for per-session keys ----------------
 *
 * The Code panel persists navigation state under `dsh.plugin-kit.v1.<sessionId>`,
 * the browser sub-tabs under `dsh.plugin-kit.browser.tabs.v2.<sessionId>.<tabId>`
 * and the legacy single-page checkpoint under
 * `dsh.plugin-kit.browser.page.v1.<sessionId>.<tabId>`. When a session is deleted
 * its keys become orphans that accumulate toward the ~5 MB localStorage quota, so
 * this module prunes every key in SESSION_KEY_PREFIXES whose session is gone. It
 * never touches keys from other plugins or the host.
 */

import { SESSION_KEY_PREFIXES, keys } from "./storage.js";

const CLEANED_FLAG = keys.orphansCleaned();

// A day, not forever: the session list is empty until the host is ready, key
// families get added by later releases (the legacy page prefix had no entry here),
// and a flag that never expires turns either one into permanent residue. The value
// is the last scan's timestamp, so an old flag format rescans too.
const RESCAN_AFTER = 24 * 60 * 60 * 1000;

/**
 * Remove localStorage keys belonging to sessions that no longer exist.
 *
 * @param liveSessionIds - Set of currently active session ids
 * @param storage - localStorage-compatible object (injectable for tests)
 * @returns number of orphan keys removed
 */
export function pruneOrphanKeys(liveSessionIds, storage = globalThis.localStorage) {
	if (!storage || typeof storage.key !== "function") return 0;
	let lastScan = 0;
	try {
		lastScan = Number(storage.getItem(CLEANED_FLAG)) || 0;
	} catch { return 0; }
	if (lastScan !== 0 && Date.now() - lastScan < RESCAN_AFTER) return 0;
	const live = (Array.isArray(liveSessionIds) ? liveSessionIds : []).map(String).filter((id) => id !== "");
	// An empty list means the host has not answered yet, not that every session is
	// gone; treating it as "nothing is live" would delete every conversation's state.
	if (live.length === 0) return 0;
	// A session key is `<sessionId>` or `<sessionId>.<detail>`, so ownership is a
	// live-id match rather than a slice: session ids may contain dots themselves.
	const owned = (rest) => live.some((id) => rest === id || rest.startsWith(`${id}.`));
	let removed = 0;
	const toRemove = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (!key) continue;
		const prefix = SESSION_KEY_PREFIXES.find((candidate) => key.startsWith(candidate));
		if (prefix && !owned(key.slice(prefix.length))) toRemove.push(key);
	}
	// Retired global preference: the right column is per-session, so the cross-session
	// "which tools were open" memory is gone. Nothing reads this key any more; drop it
	// rather than leave it in every profile forever.
	toRemove.push("dsh-plugin-kit/sidebar-intent.v1");
	for (const key of toRemove) {
		try {
			if (storage.getItem(key) === null) continue;
			storage.removeItem(key);
			removed++;
		} catch { /* quota or permission */ }
	}
	try { storage.setItem(CLEANED_FLAG, String(Date.now())); } catch { /* best effort */ }
	return removed;
}

/** Reset the cleaned flag so the next activation re-scans (for tests). */
export function resetOrphanCleanup(storage = globalThis.localStorage) {
	try { storage.removeItem(CLEANED_FLAG); } catch { /* ignore */ }
}
