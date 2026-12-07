/* Sidebar-page close guards share the host's synchronous cleanup contract. */
import { useEffect, useRef } from "./react.js";
export const BEFORE_TOOL_CLOSE = "dsh-plugin-kit/before-tool-close";

export function useToolCloseGuard({ sessionId, kind, dirty, onBlocked }) {
	const blocked = useRef(onBlocked);
	blocked.current = onBlocked;
	useEffect(() => {
		if (!sessionId || !dirty || typeof document === "undefined") return undefined;
		const beforeClose = (event) => {
			if (event.detail?.sessionId !== sessionId || event.detail?.kind !== kind) return;
			event.preventDefault();
			blocked.current?.();
		};
		document.addEventListener(BEFORE_TOOL_CLOSE, beforeClose);
		return () => document.removeEventListener(BEFORE_TOOL_CLOSE, beforeClose);
	}, [sessionId, kind, dirty]);
}

/**
 * Whether this cleanup is the user closing the page, rather than the host making
 * room for a new one.
 *
 * The host runs ONE close handler for both intents and passes no flag:
 *   closeIn(...)  -> removeAfterCleanup(tab, () => actions.closeTab(...))   user closes
 *   place(...)    -> removeAfterCleanup(tab, () => actions.openContent(...)) host replaces
 * and `removeAfterCleanup` calls the handler BEFORE commit(), with no try/catch —
 * so a throw meant to protect a draft also cancels the host's placement. That is
 * why clicking a delivered document did nothing while an editor draft was open.
 *
 * The call stack is the only signal available to a plugin. It is read defensively:
 * if the frames cannot be recognised (a renamed or minified host build), the answer
 * is "not a user close" and the guard stands down. Losing one draft prompt is
 * recoverable; silently breaking every preview is not.
 */
function isUserClose(stack) {
	const text = String(stack ?? "");
	if (text === "") return false;
	// Only the user-initiated path goes through closeIn / closeTarget / close.
	return /\b(closeIn|closeTarget)\b/.test(text);
}

export function registerToolCloseGuard(sidebarRight, kind, message, doc = document) {
	return sidebarRight.registerCloseHandler(kind, (sessionId) => {
		const stack = new Error().stack;
		const userClose = isUserClose(stack);
		// Opt-in trace for diagnosing a blocked placement: set
		// localStorage["dsh.plugin-kit.debug.close"] = "1" and click the page that
		// fails to open. Off by default, so normal use logs nothing.
		try {
			if (globalThis.localStorage?.getItem("dsh.plugin-kit.debug.close") === "1") {
				console.warn(`[close-guard] kind=${kind} session=${sessionId} userClose=${userClose}\n${stack}`);
			}
		} catch { /* storage may be denied */ }
		if (!userClose) return;
		const event = new CustomEvent(BEFORE_TOOL_CLOSE, { cancelable: true, detail: { sessionId, kind } });
		if (!doc.dispatchEvent(event)) throw new Error(message());
	});
}
