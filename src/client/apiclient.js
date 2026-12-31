/* ---------------- API tester: request editor, environments, auth, response view ----------------
 *
 * UI wiring only: every request-data transformation (URL ↔ params sync,
 * environments, auth folding, send resolution) lives in reqmodel.js, the curl
 * wire format in curl.js and the snippet generators in codegen.js, so each
 * half stays testable on its own. Interaction model references:
 * - Bruno: named environments with an active selector and "No Environment",
 *   a dedicated Auth section, URL/Params two-way sync, response Timeline and
 *   "Generate Code" snippets.
 * - Postman: params merged into the URL, {{var}} placeholders resolved at
 *   send time while editors and history keep the template.
 */

import { Fragment, h, useCallback, useEffect, useMemo, useRef, useState } from "./react.js";
import { api } from "./api.js";
import { parseCurl, toCurl } from "./curl.js";
import { looksLikeBru, parseBru, requestToBru } from "./brucol.js";
import { detectCollectionImport } from "./openimp.js";
import { foldStream, parseSse, emptySseState, sseEventLabel } from "./sse.js";
import { SNIPPET_KINDS } from "./codegen.js";
import {
	activeEnvOf, addEnv, applyExtracts, applyParamsToUrl, envMapOf, guessRawSubType, normalizeAuth, normalizeEnvStore,
	normalizeUrlParams, pushEntry, relTimeAgo, removeEnv, renameEnv, resolveRequest, selectEnv,
	setEnvVars, syncParamsFromUrl,
} from "./reqmodel.js";
import { RequestFields } from "./requestfields.js";
import { useDismissLayer } from "./dismiss.js";
import { apiKey, clearScopedRows, collectSecretRefs, HISTORY_CAP, isSecretRef, migrateLegacyApiStores, readScopedRows, resolveSecrets, SAVED_CAP, secretKeysOf, secretRef, writeScopedRows } from "./apistore.js";

/** Snapshot format: 2 = URL and params are synced; absent = legacy (merge at load). */
const SNAPSHOT_V = 2;

function statusClass(status) {
	if (status < 300) return "cea-ok";
	if (status < 400) return "cea-info";
	if (status < 500) return "cea-warn";
	return "cea-err";
}

function prettySize(n) {
	if (n < 1024) return `${n}B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
	return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function loadJson(key) {
	try {
		return JSON.parse(localStorage.getItem(key) ?? "null");
	} catch {
		return null;
	}
}

function storeJson(key, value) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch { /* storage unavailable */ }
}

/** Editor state → the snapshot stored in drafts, history rows and favorites. */
function requestSnapshot(state) {
	return { v: SNAPSHOT_V, ...state };
}

/**
 * The plaintext secret fields of an auth object, keyed by their stable vault key.
 * Keyed by field, not by mode: switching auth mode leaves the other field in the
 * editor state, and a leftover token must not become the one thing that leaks.
 */
function authSecrets(auth) {
	const entries = [];
	if (!auth || typeof auth !== "object") return entries;
	for (const field of ["token", "pass"]) {
		const value = String(auth[field] ?? "");
		if (value !== "" && !isSecretRef(value)) entries.push({ stableKey: `auth.${field}`, value });
	}
	return entries;
}

/**
 * Short label for a failed exchange. The Host classifies every transport
 * failure into `errorKind`; an older Host (or an unexpected throw) leaves only
 * the sentence, which is then shown as-is.
 */
function errorHeadline(response, t) {
	const kind = String(response?.errorKind ?? "");
	if (kind !== "") return t(`api.kind.${kind}`);
	return String(response?.error ?? "").slice(0, 160);
}

/**
 * Apply a persisted snapshot to the editor. v2 snapshots keep URL and params
 * as saved (the sync invariant already holds); legacy snapshots get the old
 * send-time merge and the table is re-projected from the result.
 */
function restoredUrlParams(req) {
	if (req?.v === SNAPSHOT_V) {
		return { url: typeof req.url === "string" ? req.url : "", pairs: Array.isArray(req.paramPairs) ? req.paramPairs : [] };
	}
	return normalizeUrlParams(req?.url ?? "", req?.paramPairs);
}

export function ApiView({ t, useTabInfo, sessionId, useSessions, incoming }) {
	const cwd = useSessions ? useSessions((sessions) => (sessionId ? sessions.byId[sessionId]?.cwd : void 0)) : void 0;
	const hostTab = useTabInfo ? useTabInfo()?.tab : null;
	// Per-workspace storage keys: project A's drafts/history/favorites/envs never
	// leak into project B. The legacy global stores migrate once into the first
	// workspace that opens (apistore.js).
	const scopeCwd = cwd ?? "";
	const keys = useMemo(() => ({
		draft: apiKey("draft", scopeCwd),
		history: apiKey("history", scopeCwd),
		saved: apiKey("saved", scopeCwd),
		env: apiKey("env", scopeCwd),
		colldir: apiKey("colldir", scopeCwd),
	}), [scopeCwd]);
	const migratedRef = useRef(false);
	if (!migratedRef.current && scopeCwd) { migratedRef.current = true; migrateLegacyApiStores(scopeCwd); }
	// Secret vault: plaintext lives Host-side; snapshots keep secret:<id> markers.
	// vaultReady=false means the vault is unavailable; secret-bearing stores stay
	// in memory and nothing is written until a later probe succeeds.
	const [vaultReady, setVaultReady] = useState(null);
	const secretCacheRef = useRef({}); // id → plaintext (resolved for display/send)
	const secretIdByKeyRef = useRef({}); // stable key (auth.token / env:<id>:<name>) → vault id
	const persistSeqRef = useRef({}); // storage key → newest persist run, so an older answer cannot rewrite it
	const pendingDraftRef = useRef(Promise.resolve()); // in-flight draft persist; a send waits for it before storing its row
	const vaultProbeRef = useRef(false);
	const vaultAliveRef = useRef(true);
	const probeVault = useCallback(() => {
		if (vaultProbeRef.current) return;
		vaultProbeRef.current = true;
		api("vault", { action: "get", ids: [] })
			.then((res) => { if (vaultAliveRef.current) setVaultReady(res.ok === true); })
			.catch(() => { if (vaultAliveRef.current) setVaultReady(false); })
			.finally(() => { vaultProbeRef.current = false; });
	}, []);
	useEffect(() => {
		vaultAliveRef.current = true;
		probeVault();
		return () => { vaultAliveRef.current = false; };
	}, [probeVault]);
	useEffect(() => {
		if (vaultReady === true) return undefined;
		const retry = () => probeVault();
		const win = typeof window !== "undefined" ? window : null;
		const doc = typeof document !== "undefined" ? document : null;
		win?.addEventListener?.("focus", retry);
		doc?.addEventListener?.("visibilitychange", retry);
		return () => {
			win?.removeEventListener?.("focus", retry);
			doc?.removeEventListener?.("visibilitychange", retry);
		};
	}, [vaultReady, probeVault]);
	const [method, setMethod] = useState("GET");
	const [url, setUrl] = useState("");
	const [headers, setHeaders] = useState([]);
	const [bodyType, setBodyType] = useState("none");
	const [rawSub, setRawSub] = useState("json");
	const [formPairs, setFormPairs] = useState([]);
	const [beautifyErr, setBeautifyErr] = useState("");
	const [body, setBody] = useState("");
	const [auth, setAuth] = useState(() => normalizeAuth(null));
	const [showAuth, setShowAuth] = useState(false);
	const [sending, setSending] = useState(false);
	const [response, setResponse] = useState(null);
	const [respTab, setRespTab] = useState("body"); // body | headers | timeline
	const [importOpen, setImportOpen] = useState(false);
	const [importText, setImportText] = useState("");
	const [importError, setImportError] = useState("");
	const [importNote, setImportNote] = useState("");
	const [histOpen, setHistOpen] = useState(false);
	const [histTab, setHistTab] = useState("history"); // history | saved
	const [history, setHistory] = useState([]);
	const [saved, setSaved] = useState([]);
	const [saveOpen, setSaveOpen] = useState(false);
	const [saveName, setSaveName] = useState("");
	const [collectionDir, setCollectionDir] = useState(() => {
		try { return localStorage.getItem(apiKey("colldir", scopeCwd)) ?? ""; } catch { return ""; }
	});
	const [saveToCollection, setSaveToCollection] = useState(true);
	const [codeMenuOpen, setCodeMenuOpen] = useState(false);
	const [copiedCode, setCopiedCode] = useState("");
	const [envStore, setEnvStore] = useState(() => normalizeEnvStore(loadJson(apiKey("env", scopeCwd))));
	const [envNameDraft, setEnvNameDraft] = useState(null); // {id, name} while renaming
	const [envDeleteArmed, setEnvDeleteArmed] = useState(false);
	const importRef = useDismissLayer({ open: importOpen, onDismiss: () => setImportOpen(false), ignoreSelector: '[data-ce-popup-trigger="api-import"]' });
	const saveRef = useDismissLayer({ open: saveOpen, onDismiss: () => setSaveOpen(false), ignoreSelector: '[data-ce-popup-trigger="api-save"]' });
	const historyRef = useDismissLayer({ open: histOpen, onDismiss: () => setHistOpen(false), ignoreSelector: '[data-ce-popup-trigger="api-history"]' });
	const codeMenuRef = useDismissLayer({ open: codeMenuOpen, onDismiss: () => setCodeMenuOpen(false), ignoreSelector: '[data-ce-popup-trigger="api-code"]' });
	useEffect(() => {
		if (hostTab?.visible === false) { setImportOpen(false); setSaveOpen(false); setHistOpen(false); setCodeMenuOpen(false); }
	}, [hostTab?.visible]);
	const [copied, setCopied] = useState(false);
	const [paramPairs, setParamPairs] = useState([]);
	const [requestTab, setRequestTab] = useState("params");
	const [responseCopied, setResponseCopied] = useState(false);
	const [timeoutMs, setTimeoutMs] = useState(30000);
	// TLS override for endpoints served with a certificate Node does not trust
	// (internal/corporate CA). Mirrors the RPC panel's skip-certificate check.
	const [insecureTls, setInsecureTls] = useState(false);
	const [extracts, setExtracts] = useState([]); // [{name, source, expr, enabled}]
	const [extractNote, setExtractNote] = useState("");
	const [stream, setStream] = useState(null); // {id,status,headers,state:{raw,sse,events,seq,...}}
	const streamRef = useRef(null);
	streamRef.current = stream;
	const [requestShare, setRequestShare] = useState(42);
	const workspaceRef = useRef(null);
	const splitDrag = useRef(null);
	const copiedTimer = useRef(null);
	const setSplit = (value) => setRequestShare(Math.max(24, Math.min(72, value)));
	const splitPointer = (event) => {
		const rect = workspaceRef.current?.getBoundingClientRect();
		if (!rect || rect.height <= 0) return;
		setSplit((event.clientY - rect.top) / rect.height * 100);
	};

	// Reload the per-workspace stores whenever the session workspace changes.
	// Secret markers reach the editor as plaintext through the Host vault, while
	// every store — rows included — keeps only refs. Resolving a row into state
	// would write the plaintext straight back on the next send or delete.
	const loadScopeRef = useRef(null);
	useEffect(() => {
		if (loadScopeRef.current === scopeCwd) return;
		let cancelled = false;
		const draftRaw = loadJson(keys.draft);
		const envRaw = normalizeEnvStore(loadJson(keys.env));
		const histRaw = readScopedRows(keys.history, "http");
		const savedRaw = readScopedRows(keys.saved, "http");
		const applyStores = (lookup) => {
			if (cancelled) return;
			for (const [id, value] of Object.entries(lookup ?? {})) secretCacheRef.current[id] = value;
			for (const shape of [draftRaw, envRaw, ...histRaw.map((r) => r?.request), ...savedRaw.map((r) => r?.request)]) {
				for (const [stableKey, id] of secretKeysOf(shape)) secretIdByKeyRef.current[stableKey] = id;
			}
			setHistory(histRaw);
			setSaved(savedRaw);
			setEnvStore(resolveSecrets(envRaw, lookup));
			try { setCollectionDir(localStorage.getItem(keys.colldir) ?? ""); } catch { setCollectionDir(""); }
			if (draftRaw && typeof draftRaw === "object") {
				const d = resolveSecrets(draftRaw, lookup);
				if (typeof d.method === "string") setMethod(d.method);
				const restored = restoredUrlParams(d);
				setUrl(restored.url);
				setParamPairs(restored.pairs);
				if (Array.isArray(d.headers)) setHeaders(d.headers);
				if (typeof d.bodyType === "string") { setBodyType(d.bodyType); if (d.bodyType !== "none") setRequestTab("body"); }
				if (typeof d.rawSub === "string") setRawSub(d.rawSub);
				if (Array.isArray(d.formPairs)) setFormPairs(d.formPairs);
				if (typeof d.body === "string") setBody(d.body);
				if (d.auth) setAuth(normalizeAuth(d.auth));
				if (Number.isFinite(d.timeoutMs) && d.timeoutMs >= 1000) setTimeoutMs(Math.min(120000, d.timeoutMs));
				if (Array.isArray(d.extracts)) setExtracts(d.extracts);
				setInsecureTls(d.insecureTls === true);
			} else {
				setMethod("GET"); setUrl(""); setParamPairs([]); setHeaders([]); setBodyType("none"); setRawSub("json"); setFormPairs([]); setBody(""); setAuth(normalizeAuth(null)); setTimeoutMs(30000); setExtracts([]); setInsecureTls(false);
			}
		};
		const ids = [...collectSecretRefs(draftRaw), ...collectSecretRefs(envRaw), ...histRaw.flatMap((r) => collectSecretRefs(r?.request)), ...savedRaw.flatMap((r) => collectSecretRefs(r?.request))];
		const finish = (lookup) => {
			if (cancelled) return;
			loadScopeRef.current = scopeCwd;
			applyStores(lookup);
		};
		if (ids.length === 0) { finish({}); return () => { cancelled = true; }; }
		// Resolving refs with an empty lookup would display empty secrets and,
		// worse, persist those empties back. Wait for the vault instead, and let
		// this effect run again when a retry succeeds.
		if (vaultReady !== true) return () => { cancelled = true; };
		api("vault", { action: "get", ids: [...new Set(ids)] }).then((res) => {
			if (cancelled) return;
			if (res.ok) finish(res.value.values ?? {});
			else setVaultReady(false);
		}).catch(() => { if (!cancelled) setVaultReady(false); });
		return () => { cancelled = true; };
	}, [scopeCwd, keys, vaultReady]);

	/**
	 * The one path a secret-bearing snapshot takes to storage: the vault gets the
	 * plaintext, localStorage only ever receives `toRefs(snapshot)`. A vault
	 * failure writes nothing at all, so the last sanitized value survives and the
	 * next state change retries — plaintext is never the fallback. The per-key
	 * sequence makes an older in-flight run drop out once the vault answers.
	 *
	 * @returns whether the snapshot reached storage.
	 */
	const persistWithSecrets = useCallback(async (key, snapshot, secretEntries, toRefs) => {
		if (vaultReady !== true) return false; // no vault: never fall back to plaintext in localStorage
		const seq = (persistSeqRef.current[key] ?? 0) + 1;
		persistSeqRef.current[key] = seq;
		if (secretEntries.length > 0) {
			const entries = secretEntries.map(({ stableKey, value }) => ({ key: stableKey, id: secretIdByKeyRef.current[stableKey], value }));
			const res = await api("vault", { action: "set", entries }).catch(() => null);
			if (!res?.ok) return false;
			for (const [stableKey, id] of Object.entries(res.value.ids ?? {})) { secretIdByKeyRef.current[stableKey] = id; secretCacheRef.current[id] = entries.find((e) => e.key === stableKey)?.value ?? ""; }
		}
		if (persistSeqRef.current[key] !== seq) return false;
		storeJson(key, toRefs(snapshot));
		return true;
	}, [vaultReady]);

	/**
	 * Replace plaintext secrets in a snapshot with vault refs for storage.
	 *
	 * With a vault available a secret always leaves storage as a ref: no id yet
	 * (the vault write failed) empties the field instead, because a history row
	 * that needs its auth retyped is recoverable and a token in localStorage is
	 * not.
	 */
	const snapshotWithRefs = useCallback((snap) => {
		const out = { ...snap, auth: { ...(snap?.auth ?? {}) } };
		if (vaultReady !== true) {
			for (const field of ["token", "pass"]) {
				if (isSecretRef(out.auth[field])) continue;
				if (String(out.auth[field] ?? "") !== "") out.auth[field] = "";
			}
			return out;
		}
		for (const field of ["token", "pass"]) {
			if (isSecretRef(out.auth?.[field])) continue;
			const id = secretIdByKeyRef.current[`auth.${field}`];
			if (String(out.auth?.[field] ?? "") !== "") out.auth[field] = id ? secretRef(id) : "";
		}
		return out;
	}, [vaultReady]);

	/** The stored form of the environment store: every var value is a vault ref. */
	const envStoreWithRefs = useCallback((store) => {
		if (vaultReady !== true) {
			return { ...store, envs: (store.envs ?? []).map((env) => ({ ...env, vars: (env.vars ?? []).map((v) => (isSecretRef(v?.value) ? v : { ...v, value: "" })) })) };
		}
		return { ...store, envs: (store.envs ?? []).map((env) => ({ ...env, vars: (env.vars ?? []).map((v) => {
			const id = secretIdByKeyRef.current[`env:${env.id}:${v?.name}`];
			return id && String(v?.value ?? "") !== "" && !isSecretRef(v?.value) ? { ...v, value: secretRef(id) } : v;
		}) })) };
	}, [vaultReady]);

	// Draft persistence: auth token/pass become vault refs; the editor keeps plaintext.
	useEffect(() => {
		if (loadScopeRef.current !== scopeCwd) return;
		const snapshot = requestSnapshot({ method, url, headers, bodyType, rawSub, formPairs, body, paramPairs, timeoutMs, auth, extracts, insecureTls });
		pendingDraftRef.current = persistWithSecrets(keys.draft, snapshot, vaultReady === true ? authSecrets(auth) : [], snapshotWithRefs).catch(() => false);
	}, [scopeCwd, method, url, headers, bodyType, rawSub, formPairs, body, paramPairs, timeoutMs, auth, extracts, insecureTls, keys.draft, vaultReady, persistWithSecrets, snapshotWithRefs]);

	// Environment persistence: every non-empty var value becomes a vault ref.
	useEffect(() => {
		if (loadScopeRef.current !== scopeCwd) return;
		const entries = [];
		if (vaultReady) for (const env of envStore.envs ?? []) for (const v of env.vars ?? []) {
			const value = String(v?.value ?? "");
			if (value !== "" && !isSecretRef(value)) entries.push({ stableKey: `env:${env.id}:${v?.name}`, value });
		}
		void persistWithSecrets(keys.env, envStore, entries, envStoreWithRefs);
	}, [scopeCwd, envStore, keys.env, vaultReady, persistWithSecrets, envStoreWithRefs]);
	useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);

	const beautify = useCallback(() => {
		try {
			setBody(JSON.stringify(JSON.parse(body), null, 2));
			setBeautifyErr("");
		} catch {
			setBeautifyErr(t("api.beautifyErr"));
		}
	}, [body, t]);

	/** The full editor state — one shape feeds snapshots and resolveRequest. */
	const editorState = useCallback(
		() => ({ method, url, headers, bodyType, rawSub, formPairs, body, paramPairs, timeoutMs, auth, extracts, insecureTls }),
		[method, url, headers, bodyType, rawSub, formPairs, body, paramPairs, timeoutMs, auth, extracts, insecureTls],
	);
	const snapshot = useCallback(() => requestSnapshot(editorState()), [editorState]);

	const restoreRequest = useCallback((req) => {
		if (!req || typeof req !== "object") return;
		// History/favorite rows may carry secret refs: resolve from the cache.
		const r = resolveSecrets(req, secretCacheRef.current);
		if (typeof r.method === "string") setMethod(r.method);
		const restored = restoredUrlParams(r);
		setUrl(restored.url);
		setParamPairs(restored.pairs);
		if (Array.isArray(r.headers)) setHeaders(r.headers);
		if (typeof r.bodyType === "string") { setBodyType(r.bodyType); setRequestTab(r.bodyType === "none" ? "params" : "body"); }
		if (typeof r.rawSub === "string") setRawSub(r.rawSub);
		if (Array.isArray(r.formPairs)) setFormPairs(r.formPairs);
		if (typeof r.body === "string") setBody(r.body);
		setAuth(normalizeAuth(r.auth));
		if (Array.isArray(r.extracts)) setExtracts(r.extracts); else setExtracts([]);
		if (Number.isFinite(r.timeoutMs) && r.timeoutMs >= 1000) setTimeoutMs(Math.min(120000, r.timeoutMs));
		setInsecureTls(r.insecureTls === true);
		setResponse(null);
		setHistOpen(false);
	}, []);

	// A row picked in the workbench's merged history arrives once; it is the only
	// way that panel drives this one.
	useEffect(() => {
		if (!incoming || incoming.protocol !== "http" || !incoming.entry) return;
		restoreRequest(incoming.entry.request);
	}, [incoming?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

	/**
	 * Send the editor state, optionally with one-shot overrides. The TLS error
	 * hint uses an override because React has not applied the new checkbox
	 * state yet when the retry is clicked.
	 */
	const sendWith = useCallback((overrides) => {
		if (url.trim() === "" || sending) return;
		// One resolution for wire, timeline and history: {{var}} placeholders
		// resolve from the active environment here; editors keep the template.
		const state = overrides ? { ...editorState(), ...overrides } : editorState();
		const resolved = resolveRequest(state, envMapOf(envStore));
		setSending(true);
		setResponseCopied(false);
		const pendingDraft = pendingDraftRef.current;
		api("api.send", resolved).then(async (res) => {
			// The draft effect vaults the token on its own schedule: wait for it, or a
			// fast send would store a row whose secret never reached the vault.
			await pendingDraft;
			const sentSnapshot = snapshotWithRefs(requestSnapshot(state));
			setSending(false);
			const value = res.ok ? res.value : { error: res.error };
			if (value?.streaming) {
				// SSE response: hand the panel a live stream view instead of
				// a finished body; extracts/history still record what arrives.
				setResponse({ ...value, sent: resolved, text: "" });
				setRespTab("stream");
				streamEpoch.current += 1;
				setStream({
					id: value.id,
					pollEpoch: streamEpoch.current,
					status: value.status,
					headers: value.headers ?? [],
					state: foldStream({ raw: "", events: [], seq: 0, baseSeq: 0, done: false, error: "", dropped: false, sse: emptySseState() }, { chunks: value.chunks ?? [], seq: value.seq ?? 0, baseSeq: value.baseSeq ?? 0, done: value.done === true, error: value.error ?? "", dropped: false, reset: false }),
				});
			} else {
				if (streamRef.current) { void api("api.streamStop", { id: streamRef.current.id }); streamEpoch.current += 1; setStream(null); }
				setResponse({ ...value, sent: resolved });
				if (value?.error) setRespTab("body");
			}
			// Every settled send lands in the HTTP slice of the shared history
			// (newest first, capped), carrying the full request so one click restores it.
			const entry = {
				id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				ts: Date.now(),
				method: resolved.method,
				url: resolved.url,
				status: value?.status,
				ms: value?.ms,
				error: value?.error ?? void 0,
				request: sentSnapshot,
			};
			setHistory((prev) => {
				const next = pushEntry(prev, entry, HISTORY_CAP);
				writeScopedRows(keys.history, next, "http");
				return next;
			});
			// Post-response extracts: write hits into the ACTIVE environment
			// (misses only get reported, never half-written as empty vars).
			const { store: nextStore, applied, missed } = applyExtracts(extracts, value, resolved, envStore);
			if (applied.length > 0) setEnvStore(nextStore);
			if (applied.length + missed.length > 0) {
				setExtractNote(applied.length > 0
					? `${applied.map((a) => a.name).join(", ")}${missed.length > 0 ? ` · ${missed.map((m) => m).join(", ")} ${t("api.extractMissed")}` : ""}`
					: t("api.extractAllMissed"));
			} else {
				setExtractNote("");
			}
		});
	}, [url, sending, editorState, snapshotWithRefs, envStore, extracts, t, keys.history]);

	const send = useCallback(() => sendWith(null), [sendWith]);

	// Drain a live SSE capture with the same long-poll cursor protocol used
	// by watch/tasks; a newer start (pollEpoch) makes older answers no-ops.
	const streamEpoch = useRef(0);
	useEffect(() => {
		if (!stream || stream.state.done) return undefined;
		const id = stream.id;
		const epoch = stream.pollEpoch;
		let stop = false;
		let cursor = stream.state.seq;
		const pump = async () => {
			while (!stop && cursor >= 0) {
				const res = await api("api.streamPoll", { id, since: cursor, waitMs: 18000 });
				if (stop || epoch !== streamEpoch.current) break;
				if (!res.ok || res.value?.error) break;
				const snap = res.value;
				cursor = snap.done ? -1 : snap.seq;
				setStream((prev) => (prev === null || prev.id !== id || prev.pollEpoch !== epoch ? prev : { ...prev, state: foldStream(prev.state, snap) }));
			}
		};
		void pump();
		return () => { stop = true; };
	}, [stream?.id, stream?.pollEpoch, stream?.state.done]);

	const flashCopied = useCallback(() => {
		setCopied(true);
		if (copiedTimer.current) clearTimeout(copiedTimer.current);
		copiedTimer.current = setTimeout(() => setCopied(false), 1500);
	}, []);

	const copyText = useCallback((text) => {
		try {
			const p = navigator.clipboard?.writeText(text);
			return p && typeof p.then === "function" ? p : Promise.resolve();
		} catch {
			return Promise.resolve();
		}
	}, []);

	const copyCurl = useCallback(() => {
		// The toolbar button exports the editor template ({{var}} unresolved),
		// matching what the request editor shows.
		copyText(toCurl(editorState())).then(flashCopied);
	}, [copyText, editorState, flashCopied]);

	const copySnippet = useCallback((kind) => {
		// Snippets are generated from the *resolved* request, so the copied
		// code runs as-is — the same record the Timeline shows (Bruno codegen).
		const text = kind.build(resolveRequest(editorState(), envMapOf(envStore)), editorState());
		copyText(text).then(() => {
			setCopiedCode(kind.id);
			if (copiedTimer.current) clearTimeout(copiedTimer.current);
			copiedTimer.current = setTimeout(() => setCopiedCode(""), 1500);
		});
	}, [copyText, editorState, envStore]);

	const doImport = useCallback(() => {
		// Collection documents (OpenAPI / Postman) import as a SET: every
		// operation becomes a favorite and the first one lands in the editor.
		let collection = null;
		try {
			collection = detectCollectionImport(importText);
		} catch {
			collection = null;
		}
		if (collection) {
			if (collection.error || collection.requests.length === 0) {
				setImportError(`${t("api.importFailed")}: ${collection.error ?? t("api.importEmpty")}`);
				return;
			}
			const entries = collection.requests.map((req, i) => ({
				id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`,
				name: req.name,
				ts: Date.now(),
				request: requestSnapshot({ method: req.method, url: req.url, headers: req.headers, bodyType: req.bodyType, rawSub: req.rawSub, formPairs: [], body: req.body, paramPairs: req.paramPairs, timeoutMs: 30000, auth: normalizeAuth(null), extracts: [] }),
			}));
			setSaved((prev) => {
				const names = new Set(entries.map((e) => e.name));
				const next = [...entries, ...prev.filter((e) => e && !names.has(e.name))].slice(0, SAVED_CAP);
				writeScopedRows(keys.saved, next, "http");
				return next;
			});
			const first = collection.requests[0];
			setMethod(first.method);
			setUrl(first.url);
			setParamPairs(syncParamsFromUrl(first.url, first.paramPairs));
			setHeaders(first.headers);
			setBody(first.body);
			setBodyType(first.bodyType);
			setRawSub(first.rawSub);
			setImportText("");
			setImportOpen(false);
			setHistTab("saved");
			setHistOpen(true);
			return;
		}
		// The import dialog accepts curl commands and Bruno .bru documents;
		// .bru carries its own param rows (disabled + path included), curl
		// projects the URL query into the table.
		const isBru = looksLikeBru(importText);
		const bru = isBru ? parseBru(importText) : null;
		const p = isBru
			? {
				method: bru.method,
				url: bru.url,
				headers: bru.headers,
				auth: bru.auth,
				body: bru.bodyType === "raw" ? bru.body : "",
				multipart: bru.bodyType === "multipart" ? bru.formPairs : null,
				form: bru.bodyType === "form" ? bru.formPairs : null,
				insecureTls: bru.insecureTls,
			}
			: parseCurl(importText);
		// parseCurl now reports what it could not do instead of quietly loading a
		// request aimed at a socket path or a flag argument.
		if (p.error) {
			setImportError(`${t("api.importFailed")}: ${p.error}`);
			return;
		}
		const seedPairs = isBru ? bru.paramPairs : [];
		const syncedUrl = isBru ? applyParamsToUrl(p.url, seedPairs) : p.url;
		setMethod(p.method);
		setUrl(syncedUrl);
		setParamPairs(syncParamsFromUrl(syncedUrl, seedPairs));
		setHeaders(p.headers);
		setAuth(normalizeAuth(p.auth));
		setInsecureTls(p.insecureTls === true);
		setResponse(null);
		if (p.multipart) {
			setFormPairs(p.multipart);
			setBodyType("multipart");
			setRequestTab("body");
		} else if (p.form) {
			setFormPairs(p.form);
			setBodyType("form");
			setRequestTab("body");
		} else if (p.body !== "") {
			setBody(p.body);
			setRawSub(isBru ? bru.rawSub : guessRawSubType(p.headers, p.body));
			setBodyType("raw");
			setRequestTab("body");
		} else {
			setFormPairs([]);
			setBody(p.body ?? "");
			setBodyType("none");
			setRequestTab("params");
		}
		// A partial import (`--next` truncation, an unhandled flag) lands what it
		// understood and stays visible: the request is in the editor behind this
		// dialog, but the part that was dropped has to be read before it is lost.
		if (p.note) {
			setImportError(p.note);
			return;
		}
		setImportText("");
		setImportOpen(false);
	}, [importText, t, keys.saved]);

	// Read the on-disk .bru collection folder: parse each file with the same
	// brucol reader the import dialog uses; results land as favorites (dedup
	// by name) and the first is applied to the editor when nothing is dirty.
	const loadCollection = useCallback(async () => {
		if (collectionDir.trim() === "") return;
		try { localStorage.setItem(keys.colldir, collectionDir); } catch { /* storage may be denied */ }
		const res = await api("collection.load", { cwd: cwd ?? "", dir: collectionDir.trim() });
		if (!res.ok || res.value.error) {
			setImportError(`${t("api.collectionLoadFailed")}: ${res.value?.error ?? res.error ?? ""}`);
			return;
		}
		const parsed = [];
		for (const f of res.value.files ?? []) {
			try {
				const bru = parseBru(f.text);
				parsed.push({ file: f.path, bru });
			} catch { /* not a parseable .bru: skip */ }
		}
		if (parsed.length === 0) {
			setImportError(t("api.collectionEmpty"));
			return;
		}
		const entries = parsed.map(({ file, bru }, i) => ({
			id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`,
			name: bru.name || file.replace(/\.bru$/, ""),
			ts: Date.now(),
			request: requestSnapshot({ method: bru.method, url: applyParamsToUrl(bru.url, bru.paramPairs), headers: bru.headers, bodyType: bru.bodyType, rawSub: bru.rawSub, formPairs: bru.formPairs ?? [], body: bru.bodyType === "raw" ? bru.body : "", paramPairs: syncParamsFromUrl(applyParamsToUrl(bru.url, bru.paramPairs), bru.paramPairs), timeoutMs: 30000, auth: normalizeAuth(bru.auth), extracts: [], insecureTls: bru.insecureTls === true }),
		}));
		setSaved((prev) => {
			const names = new Set(entries.map((e) => e.name));
			const next = [...entries, ...prev.filter((e) => e && !names.has(e.name))].slice(0, SAVED_CAP);
			writeScopedRows(keys.saved, next, "http");
			return next;
		});
		// The import row's error line is the quiet confirmation; keep the
		// saved panel closed so the dialog's buttons stay reachable.
		setImportNote(`${(res.value.files ?? []).length} · ${t("api.collectionLoaded")}`);
	}, [collectionDir, cwd, t, keys.colldir, keys.saved]);

	const doSaveFavorite = useCallback(async () => {
		const name = saveName.trim();
		if (name === "") return;
		const snap = snapshot();
		// Optional mirror into the on-disk .bru collection: serialize first so
		// a serializer failure cannot leave favorite and disk half-written.
		let bruText = "";
		if (saveToCollection && collectionDir.trim() !== "" && cwd) {
			try {
				bruText = requestToBru({ ...snap, name });
			} catch (error) {
				bruText = "";
			}
			if (bruText === "") {
				setImportError(t("api.collectionSerializeFailed"));
				return;
			}
			const res = await api("collection.save", { cwd: cwd ?? "", dir: collectionDir, name, text: bruText });
			if (!res.ok || res.value.error) {
				setImportError(`${t("api.collectionSaveFailed")}: ${res.value?.error ?? res.error ?? ""}`);
				return;
			}
		}
		const entry = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, ts: Date.now(), request: snapshotWithRefs(snap) };
		setSaved((prev) => {
			// Same name replaces the old favorite, inside this protocol's rows only.
			const next = [entry, ...prev.filter((e) => e && e.name !== name)].slice(0, SAVED_CAP);
			writeScopedRows(keys.saved, next, "http");
			return next;
		});
		setSaveName("");
		setSaveOpen(false);
		setHistTab("saved");
		setHistOpen(true);
	}, [saveName, snapshot, snapshotWithRefs, saveToCollection, collectionDir, cwd, keys.saved]);

	const removeHistory = useCallback((id) => {
		setHistory((prev) => {
			const next = prev.filter((e) => e && e.id !== id);
			writeScopedRows(keys.history, next, "http");
			return next;
		});
	}, [keys.history]);
	const removeSaved = useCallback((id) => {
		setSaved((prev) => {
			const next = prev.filter((e) => e && e.id !== id);
			writeScopedRows(keys.saved, next, "http");
			return next;
		});
	}, [keys.saved]);
	const clearHistory = useCallback(() => {
		setHistory([]);
		clearScopedRows(keys.history, "http");
	}, [keys.history]);

	/* environments (Bruno-style named variable sets with an active selector) */
	const activeEnv = activeEnvOf(envStore);
	const envDraftName = envNameDraft && activeEnv && envNameDraft.id === activeEnv.id ? envNameDraft.name : activeEnv?.name ?? "";
	const createEnv = useCallback(() => {
		setEnvStore((store) => addEnv(store));
		setEnvNameDraft(null);
		setEnvDeleteArmed(false);
	}, []);
	const commitEnvName = useCallback(() => {
		const draft = envNameDraft;
		setEnvNameDraft(null);
		if (draft) setEnvStore((store) => renameEnv(store, draft.id, draft.name));
	}, [envNameDraft]);
	const deleteActiveEnv = useCallback(() => {
		if (!envDeleteArmed) {
			setEnvDeleteArmed(true);
			return;
		}
		if (activeEnv) setEnvStore((store) => removeEnv(store, activeEnv.id));
		setEnvDeleteArmed(false);
		setEnvNameDraft(null);
	}, [envDeleteArmed, activeEnv]);

	/* URL ↔ params two-way sync: each direction runs only in its own input
	 * handler (never in an effect), so the URL bar and the params table are two
	 * projections of one query string without ping-ponging. Path rows (`:name`)
	 * never touch the editor URL — they substitute at send time only. */
	const onUrlChange = useCallback((value) => {
		setUrl(value);
		setParamPairs((prev) => syncParamsFromUrl(value, prev));
	}, []);
	const onQueryPairsChange = useCallback((rows) => {
		const paths = paramPairs.filter((p) => p.kind === "path");
		const next = [...rows.map((r) => (r.kind === "path" ? r : { ...r, kind: "query" })), ...paths];
		setParamPairs(next);
		setUrl((prev) => applyParamsToUrl(prev, next));
	}, [paramPairs]);
	const onPathPairsChange = useCallback((rows) => {
		const queries = paramPairs.filter((p) => p.kind !== "path");
		setParamPairs([...queries, ...rows.map((r) => ({ ...r, kind: "path" }))]);
	}, [paramPairs]);

	const respJson = useMemo(() => {
		if (!response || response.error || typeof response.text !== "string") return null;
		const ct = (response.headers ?? []).find((hd) => hd[0].toLowerCase() === "content-type")?.[1] ?? "";
		if (!/json/i.test(ct)) return null;
		try {
			return JSON.stringify(JSON.parse(response.text), null, 2);
		} catch {
			return null;
		}
	}, [response]);

	const activeParamCount = paramPairs.filter((p) => p?.kind !== "path" && p?.enabled !== false && String(p?.name ?? "").trim() !== "").length;
	const pathPairs = paramPairs.filter((p) => p?.kind === "path");
	const activeEnvVarCount = (activeEnv?.vars ?? []).filter((p) => p?.enabled !== false && String(p?.name ?? "").trim() !== "").length;
	const sent = response?.sent;

	return h("div", { className: "ce-root cea-root", onKeyDown: (e) => {
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !importOpen && !saveOpen && !codeMenuOpen && !histOpen) {
			e.preventDefault(); e.stopPropagation(); send();
		}
	} },
		vaultReady === false
			? h("div", { className: "ce-banner ce-banner-warn", role: "status" }, h("span", { className: "ce-banner-text" }, t("api.vaultUnavailable")))
			: null,
		h("div", { className: "cea-tools" },
			h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", title: t("api.importTitle"), "data-ce-popup-trigger": "api-import", "aria-expanded": importOpen, onClick: () => { setImportOpen((value) => !value); setHistOpen(false); setSaveOpen(false); setCodeMenuOpen(false); } }, t("api.import")),
			h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", title: t("api.copyCurl"), disabled: url.trim() === "", onClick: copyCurl }, copied ? t("api.copied") : t("api.copyCurl")),
			h("button", { type: "button", className: `ce-sk-btn ce-sk-btn-ghost${codeMenuOpen ? " cea-btn-on" : ""}`, title: t("api.codeTitle"), disabled: url.trim() === "", "data-ce-popup-trigger": "api-code", "aria-expanded": codeMenuOpen, onClick: () => { setCodeMenuOpen((value) => !value); setHistOpen(false); setSaveOpen(false); setImportOpen(false); } }, copiedCode ? t("api.copied") : t("api.code")),
			h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", title: t("api.saveTitle"), "data-ce-popup-trigger": "api-save", "aria-expanded": saveOpen, onClick: () => { setSaveOpen((value) => !value); setHistOpen(false); setImportOpen(false); setCodeMenuOpen(false); } }, t("api.saveBtn")),
			h("button", { type: "button", className: `ce-sk-btn ce-sk-btn-ghost${histOpen ? " cea-btn-on" : ""}`, title: t("api.history"), "data-ce-popup-trigger": "api-history", "aria-expanded": histOpen, onClick: () => { setHistOpen((v) => !v); setSaveOpen(false); setImportOpen(false); setCodeMenuOpen(false); } }, `${t("api.history")}${history.length ? ` ${history.length}` : ""}`),
			h("span", { className: "ce-spacer" }),
			h("select", {
				className: "cea-method cea-env",
				"aria-label": t("api.envSelect"),
				title: t("api.envSelect"),
				value: envStore.activeId ?? "",
				onChange: (e) => { setEnvStore((store) => selectEnv(store, e.target.value || null)); setEnvDeleteArmed(false); },
			},
				h("option", { value: "" }, t("api.envNone")),
				envStore.envs.map((env) => h("option", { key: env.id, value: env.id }, env.name))),
		),
		h("div", { className: "cea-bar" },
			h("select", { className: `cea-method cea-request-method cea-m-${method.toLowerCase()}`, "aria-label": t("api.method"), value: method, onChange: (e) => setMethod(e.target.value) },
				["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].map((m) => h("option", { key: m, value: m }, m))),
			h("input", {
				className: "ce-input cea-url",
				placeholder: t("api.urlPlaceholder"),
				"aria-label": t("api.urlPlaceholder"),
				value: url,
				onChange: (e) => onUrlChange(e.target.value),
				onKeyDown: (e) => {
					if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); send(); }
				},
			}),
			h("button", { type: "button", className: "ce-sk-btn cea-send", title: t("api.sendShortcut"), disabled: sending || url.trim() === "", onClick: send }, sending ? t("api.sending") : t("api.send")),
		),

		codeMenuOpen
			? h("div", { className: "cea-hist cea-codemenu", ref: codeMenuRef, role: "dialog", "aria-label": t("api.codeTitle") },
				h("div", { className: "cea-hist-tabs" },
					h("span", null, t("api.codeTitle")),
					h("span", { className: "ce-spacer" }),
					h("button", { type: "button", className: "ce-tool ce-tiny", title: t("close"), onClick: () => setCodeMenuOpen(false) }, "✕"),
				),
				h("div", { className: "cea-hist-list ce-scroll" },
					SNIPPET_KINDS.map((kind) => h("button", { key: kind.id, type: "button", className: "cea-hmain cea-code-item", title: t("api.codeItemTitle"), onClick: () => copySnippet(kind) },
						h("span", { className: "cea-code-label" }, kind.label),
						copiedCode === kind.id ? h("span", { className: "cea-ok cea-code-copied" }, "✓") : null,
					))),
			)
			: null,
		histOpen
			? h("div", { className: "cea-hist", ref: historyRef, role: "dialog", "aria-label": t("api.history") },
				h("div", { className: "cea-hist-tabs" },
					h("button", { type: "button", className: `cea-tab${histTab === "history" ? " cea-tab-on" : ""}`, onClick: () => setHistTab("history") }, `${t("api.history")} · ${history.length}`),
					h("button", { type: "button", className: `cea-tab${histTab === "saved" ? " cea-tab-on" : ""}`, onClick: () => setHistTab("saved") }, `${t("api.saved")} · ${saved.length}`),
					h("span", { className: "ce-spacer" }),
					histTab === "history" && history.length > 0
						? h("button", { type: "button", className: "ce-link", title: t("api.clear"), onClick: clearHistory }, t("api.clear"))
						: null,
					h("button", { type: "button", className: "ce-tool ce-tiny", title: t("close"), onClick: () => setHistOpen(false) }, "✕"),
				),
				h("div", { className: "cea-hist-list ce-scroll" },
					histTab === "history"
						? (history.length === 0
							? h("div", { className: "ce-note" }, t("api.histEmpty"))
							: history.map((e) => h("div", { key: e.id, className: "cea-hrow2" },
								h("button", { type: "button", className: "cea-hmain", title: t("api.restoreTitle"), onClick: () => restoreRequest(e.request) },
									h("span", { className: `cea-mbadge cea-m-${String(e.method ?? "get").toLowerCase()}` }, e.method),
									h("span", { className: "cea-hurl" }, e.url),
									e.error
										? h("span", { className: "cea-hstatus cea-err" }, "✕")
										: h("span", { className: `cea-hstatus ${statusClass(e.status ?? 0)}` }, String(e.status ?? "")),
									h("span", { className: "cea-hts" }, `${relTimeAgo(e.ts)}${e.ms != null ? ` · ${e.ms}ms` : ""}`),
								),
								h("button", { type: "button", className: "ce-tool ce-tiny", title: t("api.delete"), onClick: () => removeHistory(e.id) }, "✕"),
							)))
						: (saved.length === 0
							? h("div", { className: "ce-note" }, t("api.savedEmpty"))
							: saved.map((e) => h("div", { key: e.id, className: "cea-hrow2" },
								h("button", { type: "button", className: "cea-hmain", title: t("api.restoreTitle"), onClick: () => restoreRequest(e.request) },
									h("span", { className: "cea-hname" }, `★ ${e.name}`),
									h("span", { className: `cea-mbadge cea-m-${String(e.request?.method ?? "get").toLowerCase()}` }, e.request?.method),
									h("span", { className: "cea-hurl" }, e.request?.url ?? ""),
								),
								h("button", { type: "button", className: "ce-tool ce-tiny", title: t("api.delete"), onClick: () => removeSaved(e.id) }, "✕"),
							))),
				),
			)
			: null,
		h("div", { className: "cea-scroll cea-workspace", ref: workspaceRef, style: { gridTemplateRows: `minmax(0, ${requestShare}fr) 10px minmax(0, ${100 - requestShare}fr)` } },
			h("section", { className: "cea-request", "aria-label": t("api.requestConfig") },
			h("div", { className: "cea-request-tabs", role: "group", "aria-label": t("api.requestConfig") },
				[ ["params", t("api.params"), activeParamCount], ["headers", t("api.headers"), headers.filter((p) => p.enabled !== false && p.name?.trim()).length], ["body", t("api.body"), bodyType === "none" ? 0 : 1], ["auth", t("api.auth"), auth.mode === "none" ? 0 : 1], ["variables", t("api.environment"), activeEnvVarCount], ["extracts", t("api.extracts"), extracts.filter((r) => r && r.enabled !== false && String(r.name ?? "").trim() !== "" && String(r.expr ?? "").trim() !== "").length], ["settings", t("api.settings"), 0] ].map(([id, label, count]) =>
					h("button", { type: "button", key: id, className: `cea-config-tab${requestTab === id ? " cea-config-tab-on" : ""}`, "aria-pressed": requestTab === id, onClick: () => { setRequestTab(id); setEnvDeleteArmed(false); } }, label, count ? h("span", { className: "cea-tab-count" }, count) : null)),
			),
			h("div", { className: "cea-request-panel" },
			requestTab === "settings" ? h("div", { className: "cea-settings" }, h("label", { className: "cea-tmo" }, t("api.timeout"),
					h("input", {
						className: "ce-input cea-tmo-in",
						type: "number",
						min: 1000,
						max: 120000,
						step: 1000,
						value: timeoutMs,
						onChange: (e) => setTimeoutMs(Math.max(1000, Math.min(120000, Number(e.target.value) || 30000))),
					}),
				),
				// TLS override, the same posture the RPC panel offers: internal
				// certificates are not in Node's trust store, and without this
				// the request dies as an unreadable "fetch failed".
				h("label", { className: "cea-tmo cea-tls" },
					h("input", { type: "checkbox", checked: insecureTls, onChange: (e) => setInsecureTls(e.target.checked) }),
					t("api.insecureTls")),
				insecureTls ? h("div", { className: "ce-note" }, t("api.insecureTlsOn")) : null,
				h("label", { className: "cea-tmo" }, t("api.collectionDir"),
					h("input", {
						className: "ce-input",
						type: "text",
						spellcheck: false,
						autoComplete: "off",
						placeholder: t("api.collectionDirPlaceholder"),
						value: collectionDir,
						onChange: (e) => setCollectionDir(e.target.value),
					}),
					h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", disabled: collectionDir.trim() === "" || cwd === void 0, title: t("api.collectionLoad"), onClick: () => void loadCollection() }, `⇪ ${t("api.collectionLoad")}`),
				),
				cwd === void 0 ? h("div", { className: "cea-meta" }, t("api.collectionNoSession")) : null,
			) : null,
			requestTab === "params" ? h(Fragment, null,
				h(RequestFields, { t, label: t("api.params"), rows: paramPairs.filter((p) => p?.kind !== "path"), onChange: onQueryPairsChange, hint: t("api.paramsHint") }),
				pathPairs.length > 0
					? h(RequestFields, { t, label: t("api.pathParams"), rows: pathPairs, onChange: onPathPairsChange, hint: t("api.pathParamsHint") })
					: null,
			) : null,
			requestTab === "headers" ? h(RequestFields, { t, label: t("api.headers"), rows: headers, onChange: setHeaders }) : null,
			requestTab === "variables" ? h(Fragment, null,
				h("div", { className: "cea-envbar" },
					h("input", {
						className: "ce-input cea-env-name",
						"aria-label": t("api.envName"),
						placeholder: t("api.envName"),
						value: envDraftName,
						disabled: !activeEnv,
						spellCheck: false,
						onChange: (e) => activeEnv && setEnvNameDraft({ id: activeEnv.id, name: e.target.value }),
						onBlur: commitEnvName,
						onKeyDown: (e) => {
							e.stopPropagation();
							if (e.key === "Enter") { commitEnvName(); e.currentTarget?.blur?.(); }
						},
					}),
					h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", title: t("api.envNewTitle"), onClick: createEnv }, `＋ ${t("api.envNew")}`),
					activeEnv
						? h("button", { type: "button", className: `ce-sk-btn ce-sk-btn-ghost${envDeleteArmed ? " cea-danger" : ""}`, title: t("api.envDelete"), onClick: deleteActiveEnv }, envDeleteArmed ? t("api.envDeleteConfirm") : t("api.envDelete"))
						: null,
				),
				activeEnv
					? h(RequestFields, { t, label: t("api.environment"), rows: activeEnv.vars, onChange: (rows) => setEnvStore((store) => setEnvVars(store, activeEnv.id, rows)), hint: t("api.envTitle") })
					: h("div", { className: "cea-empty" }, h("span", null, t("api.envNoActive"))),
			) : null,
			requestTab === "extracts" ? h(Fragment, null,
				h("div", { className: "cea-fields-footer" }, h("span", null, t("api.extractHint"))),
				activeEnv === null ? h("div", { className: "cea-fields-footer" }, h("span", { className: "cea-warn" }, t("api.extractNoEnv"))) : null,
				h("div", { className: "cea-fields" },
					h("div", { className: "cea-fields-scroll" },
						h("table", { className: "cea-fields-table", "aria-label": t("api.extracts") },
							h("colgroup", null, h("col", { className: "cea-fields-check" }), h("col", { className: "cea-fields-name" }), h("col", { className: "cea-fields-value" }), h("col", { className: "cea-fields-description" }), h("col", { className: "cea-fields-action" })),
							h("thead", null,
								h("tr", null,
									h("th", { scope: "col" }, h("span", { className: "cea-sr-only" }, t("api.fieldEnabled"))),
									h("th", { scope: "col" }, t("api.extractName")),
									h("th", { scope: "col" }, t("api.extractSource")),
									h("th", { scope: "col" }, t("api.extractExpr")),
									h("th", { scope: "col" }, h("span", { className: "cea-sr-only" }, t("api.delete"))),
								),
							),
							h("tbody", null,
								extracts.map((rule, index) => h("tr", { key: index, className: rule.enabled === false ? "cea-field-disabled" : undefined },
									h("td", null, h("input", { type: "checkbox", checked: rule.enabled !== false, "aria-label": `${t("api.extracts")} · ${t("api.fieldEnabled")} ${index + 1}`, onChange: (e) => setExtracts((prev) => prev.map((r, j) => (j === index ? { ...r, enabled: e.target.checked } : r))) })),
									h("td", null, h("input", { className: "cea-field-input", type: "text", spellCheck: false, autoComplete: "off", placeholder: t("api.extractName"), "aria-label": `${t("api.extracts")} · ${t("api.extractName")} ${index + 1}`, value: rule.name ?? "", onChange: (e) => setExtracts((prev) => prev.map((r, j) => (j === index ? { ...r, name: e.target.value } : r))) })),
									h("td", null, h("select", {
										className: "cea-field-input",
										"aria-label": `${t("api.extracts")} · ${t("api.extractSource")} ${index + 1}`,
										value: rule.source ?? "json",
										onChange: (e) => setExtracts((prev) => prev.map((r, j) => (j === index ? { ...r, source: e.target.value } : r))),
									}, ["json", "header", "status", "body", "regex", "query"].map((s) => h("option", { key: s, value: s }, t(`api.extractSrc.${s}`))))),
									h("td", null, h("input", { className: "cea-field-input", type: "text", spellCheck: false, autoComplete: "off", placeholder: t("api.extractExpr"), "aria-label": `${t("api.extracts")} · ${t("api.extractExpr")} ${index + 1}`, value: rule.expr ?? "", onChange: (e) => setExtracts((prev) => prev.map((r, j) => (j === index ? { ...r, expr: e.target.value } : r))) })),
									h("td", null, h("button", { type: "button", className: "ce-tool cea-field-delete", title: t("api.delete"), "aria-label": `${t("api.delete")} ${t("api.extracts")} ${index + 1}`, onClick: () => setExtracts((prev) => prev.filter((_, j) => j !== index)) }, "×")),
								)),
							),
						),
					),
					h("div", { className: "cea-fields-footer" },
						h("button", { type: "button", className: "ce-tool cea-link", onClick: () => setExtracts((prev) => [...prev, { name: "", source: "json", expr: "", enabled: true }]) }, `+ ${t("api.addExtract")}`),
						extracts.length === 0 ? h("span", null, t("api.extractEmpty")) : null,
					),
				),
				extractNote !== "" ? h("div", { className: "cea-fields-footer", role: "status" }, h("span", null, extractNote)) : null,
			) : null,
			requestTab === "auth" ? h("div", { className: "cea-auth" },
				h("div", { className: "cea-sec" },
					h("span", null, t("api.auth")),
					h("select", { className: "cea-method", "aria-label": t("api.auth"), value: auth.mode, onChange: (e) => setAuth({ ...auth, mode: e.target.value }) },
						h("option", { value: "none" }, t("api.authNone")),
						h("option", { value: "bearer" }, t("api.authBearer")),
						h("option", { value: "basic" }, t("api.authBasic")),
					),
				),
				auth.mode === "bearer"
					? h("label", { className: "cea-auth-row" },
						h("span", null, t("api.authToken")),
						h("div", { className: "cea-auth-input" },
							h("input", { className: "ce-input", type: showAuth ? "text" : "password", "aria-label": t("api.authToken"), placeholder: t("api.authTokenPlaceholder"), value: auth.token, spellCheck: false, autoComplete: "off", onChange: (e) => setAuth({ ...auth, token: e.target.value }) }),
							h("button", { type: "button", className: "ce-tool ce-tiny", title: showAuth ? t("api.hideSecret") : t("api.showSecret"), onClick: () => setShowAuth((value) => !value) }, showAuth ? "🙈" : "👁")))
					: null,
				auth.mode === "basic"
					? h(Fragment, null,
						h("label", { className: "cea-auth-row" },
							h("span", null, t("api.authUser")),
							h("input", { className: "ce-input", "aria-label": t("api.authUser"), value: auth.user, spellCheck: false, autoComplete: "off", onChange: (e) => setAuth({ ...auth, user: e.target.value }) })),
						h("label", { className: "cea-auth-row" },
							h("span", null, t("api.authPass")),
							h("div", { className: "cea-auth-input" },
								h("input", { className: "ce-input", type: showAuth ? "text" : "password", "aria-label": t("api.authPass"), placeholder: t("api.authPassPlaceholder"), value: auth.pass, spellCheck: false, autoComplete: "off", onChange: (e) => setAuth({ ...auth, pass: e.target.value }) }),
								h("button", { type: "button", className: "ce-tool ce-tiny", title: showAuth ? t("api.hideSecret") : t("api.showSecret"), onClick: () => setShowAuth((value) => !value) }, showAuth ? "🙈" : "👁"))))
					: null,
				h("div", { className: "cea-fields-footer" }, h("span", null, t("api.authHint"))),
			) : null,
			requestTab === "body" ? h(Fragment, null,
			h("div", { className: "cea-sec" },
				h("span", null, t("api.body")),
				h("select", { className: "cea-method", value: bodyType, onChange: (e) => setBodyType(e.target.value) },
					h("option", { value: "none" }, t("api.bodyNone")),
					h("option", { value: "form" }, t("api.bodyForm")),
					h("option", { value: "multipart" }, t("api.bodyMultipart")),
					h("option", { value: "raw" }, t("api.bodyRaw")),
				),
				bodyType === "raw"
					? h(Fragment, null,
						h("select", { className: "cea-method", value: rawSub, onChange: (e) => setRawSub(e.target.value) },
							["json", "text", "html", "xml"].map((s) => h("option", { key: s, value: s }, s))),
						rawSub === "json"
							? h(Fragment, null,
								h("button", { type: "button", className: "ce-sk-btn ce-sk-btn-ghost", onClick: beautify }, t("api.beautify")),
								beautifyErr ? h("span", { className: "cea-err" }, beautifyErr) : null,
							)
							: null,
					)
					: null,

			),
			bodyType === "form" || bodyType === "multipart"
				? h(RequestFields, { t, label: t("api.body"), rows: formPairs, onChange: setFormPairs })
				: null,
			bodyType === "raw"
				? h("textarea", { className: "cea-body", "aria-label": t("api.body"), placeholder: rawSub === "json" ? '{\n  "key": "value"\n}' : t("api.body"), value: body, spellcheck: false, onKeyDown: (e) => {
					if (e.key !== "Tab" || e.shiftKey) return;
					e.preventDefault();
					const el = e.currentTarget; const start = el.selectionStart; const end = el.selectionEnd;
					setBody(body.slice(0, start) + "  " + body.slice(end));
					requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
				}, onChange: (e) => { setBody(e.target.value); setBeautifyErr(""); } })
				: null,
			bodyType === "none" ? h("div", { className: "cea-empty" }, t("api.bodyEmpty")) : null,
			) : null,
			),
			),
			h("div", {
				className: "cea-resizer", role: "separator", tabIndex: 0,
				"aria-label": t("api.resizePanels"), "aria-orientation": "horizontal",
				"aria-valuemin": 24, "aria-valuemax": 72, "aria-valuenow": Math.round(requestShare),
				title: t("api.resizeHint"),
				onPointerDown: (e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); splitDrag.current = e.pointerId; splitPointer(e); },
				onPointerMove: (e) => { if (splitDrag.current === e.pointerId) splitPointer(e); },
				onPointerUp: (e) => { if (splitDrag.current !== e.pointerId) return; splitDrag.current = null; e.currentTarget.releasePointerCapture(e.pointerId); },
				onLostPointerCapture: () => { splitDrag.current = null; },
				onDoubleClick: () => setRequestShare(42),
				onKeyDown: (e) => {
					if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
					e.preventDefault(); e.stopPropagation();
					setSplit(e.key === "Home" ? 24 : e.key === "End" ? 72 : requestShare + (e.key === "ArrowDown" ? 5 : -5));
				},
			}, h("span", { "aria-hidden": true })),
			h("section", { className: "cea-response", "aria-label": t("api.resp"), "aria-busy": sending },
			sending ? h("div", { className: "cea-response-wait", role: "status" }, t("api.sending")) : null,
			response
				? h(Fragment, null,
					h("div", { className: "cea-sec" }, h("span", null, t("api.resp")), h("span", { className: "ce-spacer" }),
						!response.error ? h("button", { type: "button", className: "ce-link", onClick: async () => {
							try { await navigator.clipboard.writeText(respJson ?? response.text ?? ""); setResponseCopied(true); } catch { setResponseCopied(false); }
						} }, responseCopied ? t("api.copied") : t("api.copyResponse")) : null),
					h("div", { className: "cea-status" },
						response.error
							? h("span", { className: "cea-err", role: "alert" }, `${t("api.err")}: ${errorHeadline(response, t)}`)
							: h(Fragment, null,
								h("span", { className: statusClass(response.status) }, `${response.status} ${response.statusText ?? ""}`),
								h("span", { className: "cea-meta" }, `${response.ms ?? 0}ms · ${prettySize(response.size ?? 0)}${response.truncated ? " · truncated" : ""}`),
							),
					),
					// The reason is a sentence, not a badge: it reads below the
					// status line, next to the one action that fixes a TLS failure.
					response.error ? h("div", { className: "cea-errdetail" },
						h("span", null, response.error),
						response.errorKind === "tls" && !insecureTls
							? h("button", { type: "button", className: "ce-link", onClick: () => { setInsecureTls(true); sendWith({ insecureTls: true }); } }, t("api.retryInsecure"))
							: null,
					) : null,
					h("div", { className: "cea-hist-tabs cea-resp-tabs", role: "tablist", "aria-label": t("api.resp") },
						[["body", t("api.respBody")], ["headers", t("api.respHeaders")], ["timeline", t("api.timeline")], ...(stream ? [["stream", `${t("api.streamTab")} · ${stream.state.events.length}${stream.state.done ? "" : " ●"}`]] : [])].map(([id, label]) =>
							h("button", { type: "button", role: "tab", key: id, className: `cea-tab${respTab === id ? " cea-tab-on" : ""}`, "aria-selected": respTab === id, onClick: () => setRespTab(id) }, label))),
					h("div", { className: "cea-response-content ce-scroll" },
						respTab === "headers"
							? (response.error
								? h("div", { className: "ce-note" }, `${t("api.err")}: ${response.error}`)
								: h("div", { className: "cea-hlist" }, (response.headers ?? []).map((hd, i) =>
									h("div", { key: i }, h("span", { className: "cea-hk" }, hd[0]), h("span", null, hd[1])))))
								: respTab === "stream" ? (stream
								? h("div", { className: "cea-stream" },
									stream.state.error !== "" ? h("div", { className: "cea-err" }, `${t("api.err")}: ${stream.state.error}`) : null,
									stream.state.dropped ? h("div", { className: "cea-meta" }, t("api.streamDropped")) : null,
									stream.state.events.length === 0 && !stream.state.error ? h("div", { className: "ce-note" }, stream.state.done ? t("api.streamEmptyDone") : t("api.streamEmptyWaiting")) : null,
									stream.state.events.slice(-300).map((ev, i) => h("div", { className: "cea-sse-row", key: `${stream.state.seq}-${i}` },
										h("span", { className: "cea-sse-kind" }, ev.event),
										typeof ev.retry === "number" ? h("span", { className: "cea-sse-retry" }, `${ev.retry}ms`) : null,
										ev.id ? h("span", { className: "cea-sse-id" }, `#${ev.id}`) : null,
										h("span", { className: "cea-sse-data" }, sseEventLabel(ev)),
									))
								)
								: h("div", { className: "ce-note" }, t("api.streamEmpty")))
								: respTab === "timeline"
								? (sent
									? h("div", { className: "cea-timeline" },
										h("div", { className: "cea-tl-req" },
											h("span", { className: `cea-mbadge cea-m-${String(sent.method).toLowerCase()}` }, sent.method),
											h("span", { className: "cea-hurl" }, sent.url)),
										h("div", { className: "cea-hlist" }, (sent.headers ?? []).map((hd, i) =>
											h("div", { key: i }, h("span", { className: "cea-hk" }, hd.name), h("span", null, hd.value)))),
										Array.isArray(sent.multipart)
											? h("div", { className: "cea-hlist" }, sent.multipart.map((f, i) =>
												h("div", { key: i }, h("span", { className: "cea-hk" }, `[form] ${f.name}`), h("span", null, f.value))))
											: null,
										typeof sent.body === "string" && sent.body !== ""
											? h("pre", { className: "cea-resp cea-tl-body" }, sent.body)
											: null,
										h("div", { className: "cea-tl-meta" }, `${t("api.timeout")}: ${sent.timeoutMs ?? 30000}ms${response.error ? "" : ` · ${response.status} · ${response.ms ?? 0}ms · ${prettySize(response.size ?? 0)}`}`),
									)
									: h("div", { className: "ce-note" }, t("api.timelineEmpty")))
								: h("pre", { className: "cea-resp" }, !response.error ? (respJson ?? response.text ?? "") : `${t("api.err")}: ${response.error}`),
					),
				)
				: h("div", { className: "cea-empty" }, h("strong", null, t("api.responseEmpty")), h("span", null, t("api.sendShortcut"))),
			),
		),
		importOpen
			? h("div", { className: "ce-overlay", ref: importRef, role: "dialog", "aria-label": t("api.importTitle") },
				h("div", { className: "ce-overlay-head" },
					h("span", null, t("api.importTitle")),
					h("button", { type: "button", className: "ce-tool ce-tiny", onClick: () => setImportOpen(false) }, "✕"),
				),
				h("textarea", { className: "cea-body cea-import", autoFocus: true, "aria-label": t("api.importTitle"), value: importText, spellcheck: false, placeholder: t("api.importPlaceholder"), onChange: (e) => { setImportText(e.target.value); if (importError !== "") setImportError(""); } }),
				importError !== "" ? h("div", { className: "cea-bar" }, h("span", { className: "cea-warn", role: "status" }, importError)) : null,
				importNote !== "" ? h("div", { className: "cea-bar" }, h("span", { role: "status" }, importNote)) : null,
				h("div", { className: "cea-bar" },
					h("span", { className: "ce-spacer" }),
					h("button", { type: "button", className: "ce-sk-btn", disabled: importText.trim() === "", onClick: doImport }, t("api.importBtn")),
				),
			)
			: null,
		saveOpen
			? h("div", { className: "ce-overlay", ref: saveRef, role: "dialog", "aria-label": t("api.saveTitle") },
				h("div", { className: "ce-overlay-head" },
					h("span", null, t("api.saveTitle")),
					h("button", { type: "button", className: "ce-tool ce-tiny", onClick: () => setSaveOpen(false) }, "✕"),
				),
				h("div", { className: "cea-bar" },
					h("input", {
						className: "ce-input",
						placeholder: t("api.savePlaceholder"),
						"aria-label": t("api.savePlaceholder"),
						value: saveName,
						autoFocus: true,
						onChange: (e) => setSaveName(e.target.value),
						onKeyDown: (e) => {
							e.stopPropagation();
							if (e.key === "Enter") doSaveFavorite();
							else if (e.key === "Escape") setSaveOpen(false);
						},
					}),
					h("label", { className: "cea-save-coll" },
						h("input", {
							type: "checkbox",
							checked: saveToCollection && collectionDir.trim() !== "" && cwd !== void 0,
							disabled: collectionDir.trim() === "" || cwd === void 0,
							onChange: (e) => setSaveToCollection(e.target.checked),
						}),
						h("span", null, t("api.saveToCollection")),
					),
					h("button", { type: "button", className: "ce-sk-btn", disabled: saveName.trim() === "", onClick: doSaveFavorite }, t("api.saveConfirm")),
				),
			)
			: null,
	);
}

const ApiGlyph = () => h("svg", { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", style: { display: "block" } },
	h("path", { d: "M6 2v4M10 2v4" }),
	h("path", { d: "M4 6h8v3a4 4 0 0 1-8 0z" }),
	h("path", { d: "M8 13v1.5" }),
);

export function ApiTitle({ useTabInfo }) {
	const tabInfo = useTabInfo ? useTabInfo() : null;
	return h(Fragment, null, h("span", { className: "ce-title-ico" }, h(ApiGlyph)), tabInfo?.tab?.title ?? "API");
}
