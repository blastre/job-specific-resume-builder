import {
  ENTRY_SCHEMAS,
  ResumeStoreSchema,
  type AnyEntry,
  type ResumeStore,
  type SectionKey,
} from "../types.js";
import type { ResolvedConfig } from "../util/config.js";

export class StoreError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface GenerationRecord {
  jobTitle: string;
  jobDigest: string;
  storeVersion: number;
  selected: Record<string, string[]>;
  outputs: string[];
}

/**
 * Thin typed client over the Cloudflare Worker. Every read is validated through
 * the zod schema so a malformed remote store surfaces here rather than as a
 * broken .tex three steps later.
 */
export class WorkerStore {
  constructor(private readonly config: ResolvedConfig) {}

  private async request<T>(
    method: string,
    route: string,
    options: { body?: unknown; ifMatch?: number } = {},
  ): Promise<T> {
    const url = `${this.config.workerUrl}${route}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.config.token}`,
      accept: "application/json",
    };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.ifMatch !== undefined) headers["if-match"] = String(options.ifMatch);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new StoreError(
        `Cannot reach the ResGen worker at ${this.config.workerUrl} (${message}). ` +
          `Check the URL, or deploy it with \`npm run worker:deploy\`.`,
      );
    }

    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { error: text.slice(0, 400) };
      }
    }

    if (!response.ok) {
      const detail =
        payload && typeof payload === "object" && "error" in payload
          ? String((payload as { error: unknown }).error)
          : `HTTP ${response.status}`;
      throw new StoreError(`${method} ${route} failed: ${detail}`, response.status);
    }
    return payload as T;
  }

  async health(): Promise<{ ok: boolean; seeded: boolean; version: number; updatedAt: string | null }> {
    return this.request("GET", "/health");
  }

  async get(): Promise<ResumeStore> {
    const raw = await this.request<unknown>("GET", "/store");
    const parsed = ResumeStoreSchema.safeParse(raw);
    if (!parsed.success) {
      throw new StoreError(
        `The remote store does not match the resume schema:\n${formatIssues(parsed.error.issues)}`,
      );
    }
    return parsed.data;
  }

  /** Full replace. Pass `ifMatch` to refuse the write if someone else moved first. */
  async put(store: ResumeStore, ifMatch?: number): Promise<ResumeStore> {
    const validated = ResumeStoreSchema.parse(store);
    const raw = await this.request<unknown>("PUT", "/store", { body: validated, ifMatch });
    return ResumeStoreSchema.parse(raw);
  }

  async addEntry(section: SectionKey, entry: unknown, ifMatch?: number): Promise<AnyEntry> {
    const validated = ENTRY_SCHEMAS[section].parse(entry);
    const res = await this.request<{ entry: AnyEntry }>("POST", `/sections/${section}`, {
      body: validated,
      ifMatch,
    });
    return res.entry;
  }

  async replaceEntry(section: SectionKey, entry: unknown, ifMatch?: number): Promise<AnyEntry> {
    const validated = ENTRY_SCHEMAS[section].parse(entry) as AnyEntry;
    const res = await this.request<{ entry: AnyEntry }>(
      "PUT",
      `/sections/${section}/${encodeURIComponent(validated.id)}`,
      { body: validated, ifMatch },
    );
    return res.entry;
  }

  async patchEntry(
    section: SectionKey,
    id: string,
    patch: Record<string, unknown>,
    ifMatch?: number,
  ): Promise<AnyEntry> {
    const res = await this.request<{ entry: AnyEntry }>(
      "PATCH",
      `/sections/${section}/${encodeURIComponent(id)}`,
      { body: patch, ifMatch },
    );
    return res.entry;
  }

  async deleteEntry(section: SectionKey, id: string, ifMatch?: number): Promise<void> {
    await this.request("DELETE", `/sections/${section}/${encodeURIComponent(id)}`, { ifMatch });
  }

  async recordGeneration(record: GenerationRecord): Promise<void> {
    await this.request("POST", "/history", { body: record });
  }

  async history(): Promise<Array<GenerationRecord & { at: string }>> {
    const res = await this.request<{ records: Array<GenerationRecord & { at: string }> }>(
      "GET",
      "/history",
    );
    return res.records;
  }

  async snapshots(): Promise<number[]> {
    const res = await this.request<{ versions: number[] }>("GET", "/snapshots");
    return res.versions;
  }

  async restore(version: number): Promise<{ version: number }> {
    return this.request("POST", `/snapshots/${version}`);
  }
}

function formatIssues(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): string {
  return issues
    .slice(0, 10)
    .map((i) => `  - ${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("\n");
}
