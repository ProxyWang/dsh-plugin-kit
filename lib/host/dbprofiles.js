/** Saved database connections: the profile list, with passwords in the vault.
 *
 * A connection you have to retype every session is not a saved connection. The
 * profile holds what a person would recognise (a label, the target address and
 * the driver), while the password lives in the plugin's secret vault
 * (`vault.js`) and never enters the profile record, the client, or any
 * response this service makes.
 *
 * Storage is DSH's `storageDomain`, so the list survives a restart and is
 * shared by every window on the profile. Writes are revision-checked: two
 * windows saving at once cannot silently drop one of the profiles.
 */

import { randomUUID } from "node:crypto";

import { ApiError } from "./errors.js";
import { z } from "zod";

const profileSchema = z.object({
	id: z.string().max(80),
	label: z.string().max(120),
	// A colour tag and a free note: dbx lets a connection be recognisable at a
	// glance, and two servers called "prod" need exactly that.
	color: z.string().max(24).default(""),
	note: z.string().max(500).default(""),
	// TLS, tunnel and client options as the dialog collected them: one free-form
	// bag beats a schema field per feature that the dialog may grow.
	options: z.record(z.string(), z.any()).default({}),
	driver: z.enum(["sqlite", "mysql", "postgres"]),
	address: z.string().max(2048),
	// The fields are kept beside the address so the dialog can open a profile
	// without re-parsing (and so a future address syntax cannot lose them).
	path: z.string().max(4096).default(""),
	host: z.string().max(255).default(""),
	port: z.number().int().min(0).max(65535).default(0),
	user: z.string().max(255).default(""),
	database: z.string().max(255).default(""),
	secretId: z.string().max(120).default(""),
	updatedAt: z.number().default(0),
});

const schema = z.object({
	revision: z.number().int().nonnegative(),
	profiles: z.array(profileSchema).max(200),
});

const initial = () => ({ revision: 0, profiles: [] });

/**
 * One saved connection, built once so the same record is what gets validated
 * before the password is written to the vault and what gets stored after it.
 *
 * @param entry - the client's draft
 * @param existing - the record being updated, when there is one
 * @param id - the id this record will be stored under
 * @param secretId - the vault entry holding its password
 */
function draftRecord(entry, existing, id, secretId) {
	const label = redactAddress(String(entry.label ?? existing?.label ?? "").slice(0, 120))
		|| redactAddress(String(entry.address ?? existing?.address ?? "")).slice(0, 120);
	return {
		id,
		label,
		color: String(entry.color ?? existing?.color ?? "").slice(0, 24),
		note: String(entry.note ?? existing?.note ?? "").slice(0, 500),
		options: (entry.options && typeof entry.options === "object" ? entry.options : existing?.options) ?? {},
		driver: entry.driver ?? existing?.driver ?? "sqlite",
		// The pasted connection string can carry its password in the userinfo, and
		// this field is persisted AND returned by db.profile.list — so it is stored
		// without it. The password belongs in the vault, nowhere else.
		address: redactAddress(String(entry.address ?? existing?.address ?? "")).slice(0, 2048),
		path: String(entry.path ?? existing?.path ?? ""),
		host: String(entry.host ?? existing?.host ?? ""),
		port: Number(entry.port ?? existing?.port ?? 0) || 0,
		user: String(entry.user ?? existing?.user ?? ""),
		database: String(entry.database ?? existing?.database ?? ""),
		secretId,
		updatedAt: Date.now(),
	};
}

/** A stored profile with any password-shaped text removed from its label and address. */
function stripAddressSecret(profile) {
	if (!profile || typeof profile !== "object") return profile;
	let next = profile;
	if (typeof next.address === "string" && next.address !== "") {
		const clean = redactAddress(next.address);
		if (clean !== next.address) next = { ...next, address: clean };
	}
	if (typeof next.label === "string" && next.label !== "") {
		const clean = redactAddress(next.label);
		if (clean !== next.label) next = { ...next, label: clean };
	}
	return next;
}

/** Strip `//user:password@` down to `//user@` in a connection URL. */
function redactAddress(address) {
	return String(address ?? "").replace(/^(\w+(?:\w+\+\w+)*:\/\/[^\s/?#@]*?):[^@\s]+(@)/, (_all, head, at) => `${head}${at}`);
}

/**
 * @param storageDomain - DSH storage service
 * @param vault - the plugin's secret vault (same one the API workbench uses)
 */
export function createDbProfileService(storageDomain, vault) {
	let domain;
	let opening;
	let tail = Promise.resolve();
	let closed = false;
	const open = () => opening ??= storageDomain.open({
		name: "dsh_plugin_kit_db_profiles",
		version: 1,
		tables: {},
		global: { schema, initial: initial() },
	}).then((value) => { domain = value; return value; }).catch((error) => { opening = undefined; throw error; });

	const read = async () => (await open()).global.get();

	return {
		/** Every saved profile, without secrets. */
		async list() {
			if (closed) throw new Error("Database profiles are closed");
			const current = await read();
			// Records saved before the write path started redacting `address` still hold a
			// pasted password, and this list goes to the browser — scrub on the way out
			// rather than waiting for a save that may never happen.
			return { revision: current.revision, profiles: current.profiles.map(stripAddressSecret) };
		},

		/**
		 * Create or update one profile.
		 *
		 * @param entry - `{id?, label, driver, address, path, host, port, user,
		 *   database, password?}`; an empty password keeps the stored one.
		 */
		save(entry) {
			if (closed) return Promise.reject(Error("Database profiles are closed"));
			const result = tail.then(async () => {
				const handle = await open();
				const current = handle.global.get();
				if (entry.baseRevision !== undefined && entry.baseRevision !== current.revision) {
					// 409 with the current revision: the message used to be a bare
					// locale key shown to the user, and without `meta` the window had no
					// way to resync, so every later save in that tab failed forever.
					throw new ApiError("conflict", "saved connections changed in another window", { revision: current.revision });
				}
				const id = typeof entry.id === "string" && entry.id !== "" ? entry.id : randomUUID();
				const existing = current.profiles.find((profile) => profile.id === id);
				let secretId = existing?.secretId ?? "";
				// An explicit password writes a vault entry; an empty one keeps the
				// stored secret, which is what "leave the field blank" must mean.
				if (typeof entry.password === "string" && entry.password !== "") {
					if (!vault) throw new ApiError("unavailable", "the secret vault is unavailable, so the password cannot be saved");
					// The record is validated FIRST. Parsing after the vault write left an
					// orphan secret on disk for every rejected save (port out of range,
					// bad driver, array options), eating the vault's entry budget.
					profileSchema.parse(draftRecord(entry, existing, id, secretId));
					const wrote = await vault.execute({ action: "set", entries: [{ id: secretId || undefined, key: "password", value: entry.password }] });
					secretId = wrote.ids.password;
				}
				const profile = draftRecord(entry, existing, id, secretId);
				const profiles = [profile, ...current.profiles.filter((item) => item.id !== id)].slice(0, 200);
				const next = { revision: current.revision + 1, profiles };
				// An invalid field is the caller's input problem, not a Host bug: zod's
				// raw text used to arrive as HTTP 500.
				const parsed = schema.safeParse(next);
				if (!parsed.success) {
					const issue = parsed.error.issues[0];
					throw new ApiError("bad-request", `invalid saved connection: ${issue?.path?.join(".") ?? "?"} ${issue?.message ?? ""}`.trim());
				}
				await handle.global.set(parsed.data);
				return { revision: next.revision, profile };
			});
			tail = result.catch(() => {});
			return result;
		},

		/** Delete one profile and the secret behind it. */
		remove(id) {
			if (closed) return Promise.reject(Error("Database profiles are closed"));
			const result = tail.then(async () => {
				const handle = await open();
				const current = handle.global.get();
				const profile = current.profiles.find((item) => item.id === String(id));
				// The panel deletes optimistically, so a silent "nothing removed" left a
				// connection (and its password) on disk that reappeared on reload.
				if (!profile) throw new ApiError("not-found", "no saved connection with that id");
				if (profile.secretId !== "" && vault) {
					await vault.execute({ action: "delete", ids: [profile.secretId] }).catch(() => {});
				}
				const next = { revision: current.revision + 1, profiles: current.profiles.filter((item) => item.id !== profile.id) };
				await handle.global.set(schema.parse(next));
				return { removed: true, revision: next.revision };
			});
			tail = result.catch(() => {});
			return result;
		},

		/** The plaintext password for one profile (host-side use only). */
		async passwordOf(id) {
			const current = await read();
			const profile = current.profiles.find((item) => item.id === String(id));
			if (!profile || profile.secretId === "" || !vault) return "";
			const got = await vault.execute({ action: "get", ids: [profile.secretId] });
			return got.values?.[profile.secretId] ?? "";
		},

		/** One profile with its password resolved, for the connect path. */
		async resolve(id) {
			const current = await read();
			const profile = stripAddressSecret(current.profiles.find((item) => item.id === String(id)));
			if (!profile) return null;
			return { ...profile, password: await this.passwordOf(id) };
		},

		async close() {
			closed = true;
			await tail;
			if (opening) await opening.catch(() => {});
			await domain?.close();
		},
	};
}
