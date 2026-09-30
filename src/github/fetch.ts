export class GithubError extends Error {}

export interface RepoRef {
  owner: string;
  repo: string;
}

/** Accepts `owner/repo`, a full github.com URL, or a `git@github.com:` remote. */
export function parseRepoRef(input: string): RepoRef {
  const cleaned = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const patterns = [
    /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)/i,
    /^git@github\.com:([^/]+)\/([^/]+)$/i,
    /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/,
  ];
  for (const re of patterns) {
    const m = cleaned.match(re);
    if (m?.[1] && m[2]) return { owner: m[1], repo: m[2] };
  }
  throw new GithubError(
    `Could not read '${input}' as a GitHub repository. Use owner/repo or a github.com URL.`,
  );
}

export interface RepoSnapshot {
  ref: RepoRef;
  fullName: string;
  description: string | null;
  homepage: string | null;
  topics: string[];
  primaryLanguage: string | null;
  languages: Record<string, number>;
  stars: number;
  pushedAt: string | null;
  license: string | null;
  readme: string | null;
  tree: string[];
  manifests: Array<{ path: string; content: string }>;
  htmlUrl: string;
}

const API = "https://api.github.com";
const README_CHAR_LIMIT = 24_000;
const MANIFEST_CHAR_LIMIT = 4_000;
const TREE_LIMIT = 400;

const MANIFEST_FILES = [
  "package.json",
  "requirements.txt",
  "pyproject.toml",
  "environment.yml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "CMakeLists.txt",
  "Makefile",
  "Dockerfile",
];

function headers(token: string | null, accept = "application/vnd.github+json"): Record<string, string> {
  const h: Record<string, string> = {
    accept,
    "user-agent": "resgen-cli",
    "x-github-api-version": "2022-11-28",
  };
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

/** One request, retried once on a network-level failure (DNS blips, dropped TLS). */
async function request(url: string, token: string | null, accept?: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(url, { headers: headers(token, accept) });
    } catch (err) {
      lastError = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 750));
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new GithubError(
    `Could not reach the GitHub API (${detail}). Check your connection and retry; ` +
      "nothing was saved.",
  );
}

async function api<T>(path: string, token: string | null, accept?: string): Promise<T | null> {
  const res = await request(`${API}${path}`, token, accept);
  if (res.status === 404) return null;
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining === "0") {
      throw new GithubError(
        token
          ? "GitHub rate limit reached for this token. Wait for the window to reset."
          : "GitHub rate limit reached for unauthenticated requests (60/hour). Set GITHUB_TOKEN or run `resgen config --github-token <pat>`.",
      );
    }
    throw new GithubError(`GitHub refused the request (${res.status}). ${await res.text()}`);
  }
  if (!res.ok) {
    throw new GithubError(`GitHub request failed (${res.status}) for ${path}: ${await res.text()}`);
  }
  return accept === "application/vnd.github.raw" ? ((await res.text()) as T) : ((await res.json()) as T);
}

interface RepoPayload {
  full_name: string;
  description: string | null;
  homepage: string | null;
  topics?: string[];
  language: string | null;
  stargazers_count: number;
  pushed_at: string | null;
  default_branch: string;
  license: { spdx_id?: string | null } | null;
  html_url: string;
  private: boolean;
}

/** Pulls everything the scanner reasons over in one pass. */
export async function fetchRepoSnapshot(ref: RepoRef, token: string | null): Promise<RepoSnapshot> {
  const base = `/repos/${ref.owner}/${ref.repo}`;
  const repo = await api<RepoPayload>(base, token);
  if (!repo) {
    throw new GithubError(
      `Repository ${ref.owner}/${ref.repo} was not found.` +
        (token ? "" : " If it is private, set GITHUB_TOKEN or run `resgen config --github-token <pat>`."),
    );
  }

  const [languages, readmeRaw, treePayload] = await Promise.all([
    api<Record<string, number>>(`${base}/languages`, token),
    api<string>(`${base}/readme`, token, "application/vnd.github.raw"),
    api<{ tree: Array<{ path: string; type: string }>; truncated: boolean }>(
      `${base}/git/trees/${encodeURIComponent(repo.default_branch)}?recursive=1`,
      token,
    ),
  ]);

  const files = (treePayload?.tree ?? []).filter((n) => n.type === "blob").map((n) => n.path);
  const tree = files.slice(0, TREE_LIMIT);

  const wanted = MANIFEST_FILES.filter((name) => files.includes(name));
  const manifests: Array<{ path: string; content: string }> = [];
  for (const path of wanted.slice(0, 4)) {
    const content = await api<string>(
      `${base}/contents/${encodeURIComponent(path)}`,
      token,
      "application/vnd.github.raw",
    );
    if (content) manifests.push({ path, content: content.slice(0, MANIFEST_CHAR_LIMIT) });
  }

  return {
    ref,
    fullName: repo.full_name,
    description: repo.description,
    homepage: repo.homepage && repo.homepage.trim() ? repo.homepage.trim() : null,
    topics: repo.topics ?? [],
    primaryLanguage: repo.language,
    languages: languages ?? {},
    stars: repo.stargazers_count,
    pushedAt: repo.pushed_at,
    license: repo.license?.spdx_id ?? null,
    readme: readmeRaw ? readmeRaw.slice(0, README_CHAR_LIMIT) : null,
    tree,
    manifests,
    htmlUrl: repo.html_url,
  };
}

/** Compact, token-frugal rendering of the snapshot for the model. */
export function describeSnapshot(snap: RepoSnapshot): string {
  const langTotal = Object.values(snap.languages).reduce((a, b) => a + b, 0) || 1;
  const langShare = Object.entries(snap.languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, bytes]) => `${name} ${Math.round((bytes / langTotal) * 100)}%`)
    .join(", ");

  return [
    `repository: ${snap.fullName}`,
    `url: ${snap.htmlUrl}`,
    `description: ${snap.description ?? "(none)"}`,
    `homepage: ${snap.homepage ?? "(none)"}`,
    `topics: ${snap.topics.join(", ") || "(none)"}`,
    `languages: ${langShare || "(unknown)"}`,
    `last pushed: ${snap.pushedAt ?? "(unknown)"}`,
    "",
    "file tree (truncated):",
    snap.tree.join("\n") || "(empty)",
    "",
    ...snap.manifests.flatMap((m) => [`--- ${m.path} ---`, m.content, ""]),
    "--- README ---",
    snap.readme ?? "(no README)",
  ].join("\n");
}
