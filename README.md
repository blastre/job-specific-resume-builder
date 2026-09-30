# ResGen

A personal CLI that generates job-targeted resumes from your own verified content, rendered
through your existing LaTeX resume template so the output is indistinguishable in style from
the resume you already use.

ResGen never invents facts. It selects, orders and rewords material you have stored, and it
checks its own output against the source before writing a file.

---

## How it works

```
  job description ──▶ resgen ──▶ Cloudflare Worker (your content, the source of truth)
                        │
                        ├─▶ Claude Code CLI    (select · rank · reword, within your style rules)
                        ├─▶ grounding check    (every figure must trace back to stored text)
                        ├─▶ Jake's LaTeX template (untouched — ResGen only writes the body)
                        └─▶ pdflatex ──▶ out/Name_Role.pdf + .tex + .json
```

The **Cloudflare Worker is the only store.** There is no local data fallback: your resume
content lives in Worker KV and nowhere else, so every machine you use sees the same data and
nothing personal sits in this repository.

---

## Setup

### 1. Deploy the worker

```bash
npx wrangler login
npx wrangler kv namespace create RESGEN_STORE           # paste id into wrangler.toml
npx wrangler secret put RESGEN_TOKEN                    # the shared secret the CLI sends
npm run worker:deploy
```

`wrangler.toml` sits at the repo root and points at `worker/src/index.ts`, so **Cloudflare
Workers Builds** can deploy straight from Git with its default settings — connect the repo,
leave the root directory as `/`, and use:

| setting | value |
|---|---|
| build command | `npm ci` |
| deploy command | `npx wrangler deploy` |

`name` in `wrangler.toml` must match the Workers Builds project (Cloudflare derives it from the
repository name), or every build logs a mismatch and overrides it.

The KV namespace id must already be committed in `wrangler.toml` and `RESGEN_TOKEN` must exist
as a secret (dashboard → Settings → Variables and Secrets), or the build fails: a Worker cannot
create its own KV namespace, and secrets are deliberately not stored in the repo.

For local development, copy `.dev.vars.example` to `.dev.vars` and run `npm run worker:dev`.
`npm run worker:tail` streams logs from the deployed Worker.

### 2. Point the CLI at it

```bash
npm install && npm run build && npm link     # puts `resgen` on your PATH

resgen config \
  --worker-url https://job-specific-resume-builder.<your-subdomain>.workers.dev \
  --token <the RESGEN_TOKEN you set>
```

### 3. Choose a model backend

By default ResGen shells out to the **Claude Code CLI already installed on this machine**, so
there are no separate API credentials to manage — it reuses whatever authentication `claude`
already has. Nothing to configure.

Each call runs `claude --print` as a one-shot, non-interactive worker with **all tools
disabled and MCP servers skipped**, in a scratch working directory. The subprocess can read the
prompt and answer, nothing more: it cannot touch your filesystem, and it does not pick up this
repo's `CLAUDE.md`. Structured output is enforced by the CLI's own `--json-schema`.

```bash
resgen config --model sonnet          # cheaper/faster than the default claude-opus-5
export RESGEN_CLAUDE_BIN=/path/to/claude   # if it is not on PATH
export RESGEN_LLM_TIMEOUT_MS=900000        # default 10 minutes
```

**Amazon Bedrock** is available as an alternative backend:

```bash
resgen config --provider bedrock --aws-region us-east-1 --model anthropic.claude-opus-5
export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...
```

It uses the standard AWS credential chain (env, `~/.aws`, `AWS_PROFILE`, instance role). The
IAM principal needs `bedrock:InvokeModel` and the model must be enabled in the Bedrock console
for your region. Either backend can be overridden per run with `--provider` and `--model`.

### 4. Seed your content

```bash
cp data/seed.example.json ~/.resgen/seed.json   # fill in with your real resume
resgen init
```

The seed lives at `~/.resgen/seed.json`, **outside this repository on purpose**. Once
`resgen init` has run, the worker is authoritative and the seed is just a local backup.

### 5. Install the PDF toolchain

```bash
sudo apt install -y texlive-latex-base texlive-latex-recommended texlive-latex-extra \
                    texlive-fonts-recommended texlive-fonts-extra texlive-lang-english
```

`texlive-fonts-extra` supplies `fontawesome5` (the contact-line icons) and
`texlive-latex-extra` supplies `titlesec` and `enumitem`. Without pdflatex, ResGen still
writes the `.tex` — compile it on Overleaf instead.

Verify everything with `resgen status`.

---

## Commands

### `resgen <job-description>` — generate a targeted resume

```bash
resgen "Senior ML Engineer — PyTorch, distributed training, MLOps on AWS"
resgen @job.txt --strict
pbpaste | resgen -
```

The description can be literal text, a file path, `@file`, or `-` for stdin. Output lands in
`./out/` as three files: the `.tex`, the compiled `.pdf`, and a `.json` recording exactly
which stored entries were used and why.

**Naming the output.** By default the files are named `<your-name>_<role>`, with the role taken
from the job description. To choose the name yourself, any of these work — the name drives all
three files, and the extension is optional:

```bash
resgen --acme-cv.pdf "Backend Engineer at Acme — Go, Postgres, Kubernetes"
resgen --name acme-cv @job.txt
resgen --name "Acme Corp CV.pdf" @job.txt      # spaces are fine
resgen -o ~/Desktop/acme.pdf @job.txt          # --out may name a file, not just a folder
```

| flag | effect |
|---|---|
| `-n, --name <file>` | name the output files; accepts a bare name, a path, or `~/…` |
| `-o, --out <dir\|file>` | output directory, or a full path ending in `.pdf`/`.tex` |
| `-m, --model <id>` | override the model for this run |
| `--provider <name>` | `claude-code` (default) or `bedrock` |
| `--tex-only` | skip pdflatex |
| `--print` | write the `.tex` to stdout and nothing to disk |
| `--strict` | abort rather than repair when a figure cannot be traced to stored content |

**The page ceiling is enforced, not just warned about.** After compiling, if the resume
overruns `maxPages`, ResGen drops the weakest entry and recompiles, repeating until it fits —
trailing projects first (the model ranks them, so the last is the weakest match), then trailing
awards. Pinned entries are never dropped. Anything removed is reported, and the `.tex` written
to disk is always the version that fit. This matters once `resgen scan` has grown the pool:
selection gets denser and a one-page budget is genuinely tight.
| `--no-history` | don't record the run in the worker |

### `resgen scan <github-repo>` — turn a repository into a project entry

```bash
resgen scan your-handle/your-project
resgen scan https://github.com/your-org/another-project --pin
resgen scan owner/private-repo --dry-run
```

Reads the repository's metadata, language breakdown, file tree, dependency manifests and
README, then writes a project entry in your existing project voice and saves it to the worker.
It reports its confidence, the evidence behind each bullet, and — separately — anything it
suspected but could not prove, which is deliberately kept off the resume.

**Scanning also grows your skills.** Each scan reports the technologies the repository
actually evidences and folds the new ones into your skill groups, so the pool the tailor
draws from widens as you add projects. Items already stored are skipped, an item that does
not appear anywhere in the repository is rejected outright, and a group that would exceed
the per-group ceiling in your style rules is flagged. Pass `--no-skills` to scan without
touching them. Because generation picks a relevant subset per job, a larger pool sharpens
targeting rather than bloating the resume.

Set `GITHUB_TOKEN` (or `resgen config --github-token`) for private repos and a higher rate
limit. Re-scanning a repository updates the existing entry instead of duplicating it.

### `resgen show` — see what the worker is holding

```bash
resgen show                  # everything: entries, bullets, tags, style limits, voice rules
resgen show projects         # one section
resgen show exp-acme         # one entry
resgen show --ids            # compact: ids, pins, priorities
resgen show --json | jq .    # raw store, for scripting
```

Aliased as `resgen ls`. `--json` also accepts a section or entry id, so
`resgen show --json projects | jq '.[].name'` works.

### `resgen edit` — review, pin and prioritise

```bash
resgen edit                                    # interactive
resgen edit --list                             # print the store
resgen edit --pin proj-alpha --unpin proj-beta
resgen edit --priority proj-gamma=90
resgen edit --tag exp-acme=agentic ai,llm,aws
resgen edit --delete proj-retired
```

The interactive editor also exposes the two things that govern every generation: your **voice
rules** (the wording constraints the model must obey) and your **structural limits** (entry
counts, bullet counts, page ceiling). It can roll the store back to any earlier version —
the worker snapshots before every write.

### `resgen add <section> <entry>` — append in your own format

```bash
resgen add education "M.Tech in Computer Science, IIT Delhi, 2027-2029, Delhi"
resgen add experience "ML Engineer at Acme, Bangalore, Jan 2027 to now — built a recsys serving 2M users"
resgen add skills "Data: Postgres, DuckDB, Pandas, Polars"
resgen add projects --json '{"name":"Foo","tech":["Rust"],"bullets":["..."],"links":[]}'
```

Sections: `education`, `experience`, `awards`, `projects`, `skills`. Free text is normalised
into your resume's exact conventions — date style, how company and city are joined, bullet
voice — and anything missing is reported rather than guessed.

### `resgen status` / `resgen history` / `resgen config`

Check connectivity and toolchain, list past generations, and show or change settings.

---

## Truthfulness

Three mechanisms, in order of strictness:

1. **The model is only shown your stored content.** There is no web access and no external
   context; it cannot reach a fact you have not saved.
2. **Technology lists and skill items are set-constrained.** A tech or skill the model emits
   that is not already in the stored entry is dropped before rendering — additions are
   impossible, only reordering and narrowing.
3. **Every figure is traced.** Each number in a reworded bullet must appear in that entry's
   stored text. If it does not, the bullet is reverted to your original wording and you are
   told. With `--strict` the run aborts instead. Terms that look like tool names but are
   absent from the source are reported as warnings for you to eyeball.

Pinned entries are user policy, not advice: if the model drops one, ResGen puts it back.

---

## Format fidelity

`templates/preamble.tex` is the style contract — Jake Gutierrez's resume template, matching
the original document's packages, margins, `\titleformat`, and custom commands. **ResGen never
edits the preamble.** It only generates the body between `\begin{document}` and
`\end{document}`, and section order comes from the stored `layout` array rather than from
code, so the section flow cannot drift.

Two values in the preamble are calibrated against the source PDF rather than copied from
the stock template, both verified by measuring glyph positions in the compiled output:

- `\resumeProjectHeading` uses `tabular*{1.0\textwidth}`, not the stock `1.001\textwidth`.
  With `leftmargin=0.0in` the wider box exceeds `\linewidth` by 0.56pt, so every project
  heading wraps to a second line — **+15pt per project**, which alone pushed the resume onto
  a second page.
- The heading block's two `\vspace` values (`5.9pt` / `-5.6pt`) place the contact line and the
  Education rule within 0.2pt of the original; the stock `1pt` / `-8pt` sit ~4.9pt high.

Measured against the source PDF, the regenerated resume has identical text, identical
horizontal geometry (28.8–582.5pt), and identical within-bullet line spacing (11.95pt). It
runs ~14pt tighter by the bottom of the page, because the original is packed to its exact
one-page limit (last baseline at 778.1pt) and ResGen deliberately keeps ~12pt of headroom so
a tailored variant with slightly denser content still fits on one page. `resgen` warns
whenever a compiled resume exceeds the page ceiling in your style rules.

Every section renders through the template's own commands:

| section | command |
|---|---|
| Education, Experience, Awards | `\resumeSubheading{title}{dates}{subtitle}{right}` |
| Projects | `\resumeProjectHeading{\textbf{name} $\|$ \emph{tech} $\|$ \href{...}}{}` |
| Technical Skills | `\textbf{Category}{: items}` inside the skills `itemize` |
| bullets | `\resumeItem{...}` |

---

## Data model

One store object, one array per section. Every entry carries the same three control fields:

- **`pinned`** — always include, regardless of the job description
- **`priority`** — 0-100 manual rank, used after relevance
- **`tags`** — lowercase keywords matched against the job description

Plus two store-level controls the model is held to: `voice` (wording rules) and `style`
(entry counts, bullet counts per section, character budget per bullet, page ceiling).

### Worker API

| route | purpose |
|---|---|
| `GET /health` | reachability and store version (unauthenticated) |
| `GET/PUT/DELETE /store` | read or replace the whole store |
| `GET/POST /sections/:key` | list or append entries |
| `GET/PUT/PATCH/DELETE /sections/:key/:id` | operate on one entry |
| `GET/POST /history` | generation log |
| `GET /snapshots`, `GET/POST /snapshots/:version` | list, read, or roll back |

All routes except `/health` require `Authorization: Bearer <RESGEN_TOKEN>`. Mutating requests
accept `If-Match: <version>` and return `409` if the store moved underneath you, so two
machines cannot silently overwrite each other.

---

## Privacy

Resume content is personal data and is kept out of version control by design:

- the real seed lives at `~/.resgen/seed.json` (mode 600), never in the repo
- `data/seed.json`, `data/*.local.json`, `*.pdf` and `out/` are gitignored
- only `data/seed.example.json`, with placeholder values, is committed
- settings and the worker token live in `~/.resgen/config.json` (mode 600)

---

## Layout

```
src/
  cli.ts              command surface
  types.ts            zod schema — the single definition of the resume data model
  commands/           generate · scan · show · edit · add · init · config
  store/client.ts     typed client for the worker, validates every read
  llm/                Bedrock client, tailoring, repo scanning, free-text entry parsing
  render/             LaTeX generation and pdflatex compilation
  github/fetch.ts     repository snapshotting
worker/src/index.ts   the Cloudflare Worker (KV-backed, snapshotting, optimistic concurrency)
wrangler.toml         Worker config at the root, so Workers Builds deploys from Git
templates/preamble.tex  the style contract — not generated, not edited
```
