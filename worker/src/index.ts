/**
 * ResGen store worker — remote source of truth for the resume skeleton and the
 * content blocks the CLI generates from.
 *
 * Layout in KV:
 *   store            -> the current ResumeStore JSON
 *   snap:<version>   -> immutable snapshot taken before each mutating write
 *   hist             -> JSON array of generation records (newest first, capped)
 *
 * Every route requires `Authorization: Bearer <RESGEN_TOKEN>`.
 */

export interface Env {
  RESGEN_STORE: KVNamespace;
  RESGEN_TOKEN: string;
}

const SECTION_KEYS = ["education", "experience", "awards", "projects", "skills"] as const;
type SectionKey = (typeof SECTION_KEYS)[number];

const STORE_KEY = "store";
const HISTORY_KEY = "hist";
const SNAPSHOT_LIMIT = 30;
const HISTORY_LIMIT = 50;

interface Entry {
  id: string;
  [k: string]: unknown;
}

interface Store {
  version: number;
  updatedAt: string;
  [k: string]: unknown;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extra },
  });
}

function fail(status: number, message: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: message, ...extra }, status);
}

function isSectionKey(v: string): v is SectionKey {
  return (SECTION_KEYS as readonly string[]).includes(v);
}

/** Constant-time-ish comparison so the token is not leaked by early exit. */
function tokenMatches(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function authorize(request: Request, env: Env): Response | null {
  if (!env.RESGEN_TOKEN) {
    return fail(500, "RESGEN_TOKEN is not configured on the worker. Run: wrangler secret put RESGEN_TOKEN");
  }
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!provided || !tokenMatches(provided, env.RESGEN_TOKEN)) {
    return fail(401, "Unauthorized. Send Authorization: Bearer <RESGEN_TOKEN>.");
  }
  return null;
}

async function readStore(env: Env): Promise<Store | null> {
  return await env.RESGEN_STORE.get<Store>(STORE_KEY, "json");
}

/**
 * Persists `next`, snapshotting the previous value first and bumping the
 * version. Returns the stored object so callers can echo the new version.
 */
async function writeStore(env: Env, previous: Store | null, next: Store): Promise<Store> {
  if (previous) {
    await env.RESGEN_STORE.put(`snap:${previous.version}`, JSON.stringify(previous), {
      expirationTtl: 60 * 60 * 24 * 180,
    });
  }
  const committed: Store = {
    ...next,
    version: (previous?.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
  };
  await env.RESGEN_STORE.put(STORE_KEY, JSON.stringify(committed));
  await pruneSnapshots(env, committed.version);
  return committed;
}

async function pruneSnapshots(env: Env, currentVersion: number): Promise<void> {
  const cutoff = currentVersion - SNAPSHOT_LIMIT;
  if (cutoff <= 0) return;
  const listing = await env.RESGEN_STORE.list({ prefix: "snap:" });
  await Promise.all(
    listing.keys
      .filter((k) => {
        const v = Number(k.name.slice("snap:".length));
        return Number.isFinite(v) && v <= cutoff;
      })
      .map((k) => env.RESGEN_STORE.delete(k.name)),
  );
}

function sectionOf(store: Store, key: SectionKey): Entry[] {
  const value = store[key];
  return Array.isArray(value) ? (value as Entry[]) : [];
}

/**
 * Optimistic concurrency: when the client sends `If-Match`, refuse the write if
 * the store moved on underneath it. Two machines editing the same resume then
 * get a clear 409 instead of a silent overwrite.
 */
function versionConflict(request: Request, store: Store | null): Response | null {
  const ifMatch = request.headers.get("if-match");
  if (!ifMatch) return null;
  const expected = Number(ifMatch.replace(/"/g, ""));
  if (!Number.isFinite(expected)) return fail(400, "If-Match must be a numeric store version.");
  const actual = store?.version ?? 0;
  if (expected !== actual) {
    return fail(409, "Store version moved on. Re-read the store and retry.", {
      expected,
      actual,
    });
  }
  return null;
}

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const segments = url.pathname.split("/").filter(Boolean);
  const method = request.method.toUpperCase();

  if (segments[0] === "health" && method === "GET") {
    const store = await readStore(env);
    return json({
      ok: true,
      seeded: store !== null,
      version: store?.version ?? 0,
      updatedAt: store?.updatedAt ?? null,
    });
  }

  const denied = authorize(request, env);
  if (denied) return denied;

  // ---- /store -------------------------------------------------------------
  if (segments[0] === "store" && segments.length === 1) {
    const store = await readStore(env);
    if (method === "GET") {
      if (!store) return fail(404, "Store is empty. Run `resgen init` to seed it.");
      return json(store, 200, { etag: `"${store.version}"` });
    }
    if (method === "PUT") {
      const conflict = versionConflict(request, store);
      if (conflict) return conflict;
      let body: Store;
      try {
        body = (await request.json()) as Store;
      } catch {
        return fail(400, "Body must be valid JSON.");
      }
      if (typeof body !== "object" || body === null) return fail(400, "Body must be a JSON object.");
      const committed = await writeStore(env, store, body);
      return json(committed, 200, { etag: `"${committed.version}"` });
    }
    if (method === "DELETE") {
      if (url.searchParams.get("confirm") !== "yes") {
        return fail(400, "Refusing to wipe the store. Add ?confirm=yes.");
      }
      if (store) {
        await env.RESGEN_STORE.put(`snap:${store.version}`, JSON.stringify(store));
      }
      await env.RESGEN_STORE.delete(STORE_KEY);
      return json({ ok: true, deleted: true, snapshotVersion: store?.version ?? null });
    }
    return fail(405, `Method ${method} not allowed on /store.`);
  }

  // ---- /sections/:key[/:id] ----------------------------------------------
  if (segments[0] === "sections") {
    const key = segments[1];
    if (!key || !isSectionKey(key)) {
      return fail(404, `Unknown section. Expected one of: ${SECTION_KEYS.join(", ")}.`);
    }
    const store = await readStore(env);
    if (!store) return fail(404, "Store is empty. Run `resgen init` to seed it.");
    const entries = sectionOf(store, key);
    const id = segments[2] ? decodeURIComponent(segments[2]) : null;

    if (!id) {
      if (method === "GET") return json({ section: key, entries, version: store.version });
      if (method === "POST") {
        const conflict = versionConflict(request, store);
        if (conflict) return conflict;
        let entry: Entry;
        try {
          entry = (await request.json()) as Entry;
        } catch {
          return fail(400, "Body must be valid JSON.");
        }
        if (!entry?.id) return fail(400, "Entry must carry a non-empty `id`.");
        if (entries.some((e) => e.id === entry.id)) {
          return fail(409, `Entry '${entry.id}' already exists in ${key}. Use PUT to replace it.`);
        }
        const committed = await writeStore(env, store, { ...store, [key]: [...entries, entry] });
        return json({ section: key, entry, version: committed.version }, 201);
      }
      return fail(405, `Method ${method} not allowed on /sections/${key}.`);
    }

    const index = entries.findIndex((e) => e.id === id);

    if (method === "GET") {
      if (index < 0) return fail(404, `No entry '${id}' in ${key}.`);
      return json({ section: key, entry: entries[index], version: store.version });
    }
    if (method === "PUT" || method === "PATCH") {
      const conflict = versionConflict(request, store);
      if (conflict) return conflict;
      if (index < 0) return fail(404, `No entry '${id}' in ${key}.`);
      let patch: Partial<Entry>;
      try {
        patch = (await request.json()) as Partial<Entry>;
      } catch {
        return fail(400, "Body must be valid JSON.");
      }
      const current = entries[index] as Entry;
      const updated: Entry = method === "PUT" ? { ...(patch as Entry), id } : { ...current, ...patch, id };
      const nextEntries = [...entries];
      nextEntries[index] = updated;
      const committed = await writeStore(env, store, { ...store, [key]: nextEntries });
      return json({ section: key, entry: updated, version: committed.version });
    }
    if (method === "DELETE") {
      const conflict = versionConflict(request, store);
      if (conflict) return conflict;
      if (index < 0) return fail(404, `No entry '${id}' in ${key}.`);
      const nextEntries = entries.filter((e) => e.id !== id);
      const committed = await writeStore(env, store, { ...store, [key]: nextEntries });
      return json({ section: key, deleted: id, version: committed.version });
    }
    return fail(405, `Method ${method} not allowed on /sections/${key}/${id}.`);
  }

  // ---- /history -----------------------------------------------------------
  if (segments[0] === "history" && segments.length === 1) {
    if (method === "GET") {
      const records = (await env.RESGEN_STORE.get<unknown[]>(HISTORY_KEY, "json")) ?? [];
      return json({ records });
    }
    if (method === "POST") {
      let record: Record<string, unknown>;
      try {
        record = (await request.json()) as Record<string, unknown>;
      } catch {
        return fail(400, "Body must be valid JSON.");
      }
      const records = (await env.RESGEN_STORE.get<unknown[]>(HISTORY_KEY, "json")) ?? [];
      const next = [{ ...record, at: new Date().toISOString() }, ...records].slice(0, HISTORY_LIMIT);
      await env.RESGEN_STORE.put(HISTORY_KEY, JSON.stringify(next));
      return json({ ok: true, count: next.length }, 201);
    }
    return fail(405, `Method ${method} not allowed on /history.`);
  }

  // ---- /snapshots[/:version] ---------------------------------------------
  if (segments[0] === "snapshots") {
    const version = segments[1];
    if (!version && method === "GET") {
      const listing = await env.RESGEN_STORE.list({ prefix: "snap:" });
      const versions = listing.keys
        .map((k) => Number(k.name.slice("snap:".length)))
        .filter((v) => Number.isFinite(v))
        .sort((a, b) => b - a);
      return json({ versions });
    }
    if (version && method === "GET") {
      const snap = await env.RESGEN_STORE.get<Store>(`snap:${version}`, "json");
      if (!snap) return fail(404, `No snapshot for version ${version}.`);
      return json(snap);
    }
    if (version && method === "POST") {
      const snap = await env.RESGEN_STORE.get<Store>(`snap:${version}`, "json");
      if (!snap) return fail(404, `No snapshot for version ${version}.`);
      const current = await readStore(env);
      const committed = await writeStore(env, current, snap);
      return json({ ok: true, restoredFrom: Number(version), version: committed.version });
    }
    return fail(405, `Method ${method} not allowed on /snapshots.`);
  }

  return fail(404, `No route for ${method} ${url.pathname}.`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return fail(500, `Worker error: ${message}`);
    }
  },
} satisfies ExportedHandler<Env>;
