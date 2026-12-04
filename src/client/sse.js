/* ---------------- server-sent events view model (pure) ---------------- */

const FRAME_SEP = /\r\r|\r?\n\r?\n/;
const LINE_SEP = /\r\n|\r|\n/;

/**
 * Incremental SSE frame parser per the WHATWG event-stream rules, minus the
 * reconnection machinery (the panel only displays). Feed raw text deltas;
 * get back decoded events plus the retained tail for the next call.
 *
 * Frames are separated by a blank line; `data:` lines join with \n; a line
 * `data:` with empty value still counts; other fields: event / id / retry.
 * Comment lines (":...") are ignored, and \r ends a line (\r\r a frame) just
 * like \n does.
 */
export function parseSse(state, text) {
	const buf = state.buf + text;
	const events = [];
	let rest = buf;
	for (;;) {
		const idx = rest.search(FRAME_SEP);
		if (idx === -1) break;
		const frame = rest.slice(0, idx);
		rest = rest.slice(idx + (FRAME_SEP.exec(rest.slice(idx))?.[0].length ?? 2));
		let event = "message";
		let id = state.lastId;
		let retry;
		const dataLines = [];
		for (const line of frame.split(LINE_SEP)) {
			if (line === "" || line.startsWith(":")) continue;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			let value = colon === -1 ? "" : line.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "data") dataLines.push(value);
			else if (field === "event") event = value;
			// The id survives even a frame that dispatches nothing, so a heartbeat
			// after `id: 7` must not drop it from the next event.
			else if (field === "id") id = state.lastId = value;
			else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
		}
		if (dataLines.length === 0 && event === "message" && retry === void 0) continue; // comment-only frame
		events.push({ event, data: dataLines.join("\n"), id, retry });
	}
	return { events, state: { buf: rest, lastId: state.lastId } };
}

export function emptySseState() {
	return { buf: "", lastId: "" };
}

/**
 * Fold one stream-poll snapshot into the panel state: byte cursor over
 * retained chunks, then the incremental SSE parse. `reset` (head evicted)
 * restarts the parse buffer from the retained tail.
 */
export function foldStream(state, snap) {
	const raw = snap.reset ? "" : state.raw;
	const texts = (snap.chunks ?? []).map((c) => c.text ?? "");
	const nextRaw = (snap.reset ? "" : raw) + texts.join("");
	let parsed = parseSse(snap.reset ? emptySseState() : state.sse ?? emptySseState(), texts.join(""));
	// Gateways commonly close after a final line instead of a blank one, so the
	// retained tail is one frame that would otherwise never reach the panel.
	if (snap.done === true && parsed.state.buf !== "") parsed = parseSse(parsed.state, "\n\n");
	const events = snap.reset ? parsed.events : [...state.events, ...parsed.events];
	return {
		raw: nextRaw,
		sse: parsed.state,
		events: events.slice(-2000),
		seq: snap.seq,
		baseSeq: snap.baseSeq ?? 0,
		done: snap.done === true,
		error: snap.error ?? "",
		dropped: snap.dropped === true,
	};
}

/** Pretty one event for the list: try JSON once for json-ish payloads. */
export function sseEventLabel(ev) {
	const first = String(ev.data ?? "").split("\n")[0];
	return first.length > 120 ? `${first.slice(0, 119)}…` : first;
}
