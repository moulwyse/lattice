<p align="center">
  <img src="docs/assets/lattice-mark.png" alt="Lattice mark" width="80">
</p>

<h1 align="center">Lattice</h1>

<p align="center">
  <strong>Bounded context, opaque edit handles, and isolated worktree verification for Claude Code and Codex.</strong>
</p>

<p align="center">
  <a href="https://github.com/moulwyse/lattice/actions/workflows/ci.yml"><img src="https://github.com/moulwyse/lattice/actions/workflows/ci.yml/badge.svg" alt="Build and test"></a>
  <a href="https://github.com/moulwyse/lattice/actions/workflows/quality.yml"><img src="https://github.com/moulwyse/lattice/actions/workflows/quality.yml/badge.svg" alt="Quality"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License"></a>
  <a href="https://github.com/moulwyse/lattice/releases"><img src="https://img.shields.io/github/v/release/moulwyse/lattice?display_name=tag" alt="Release"></a>
</p>

Plain coding agents spend most of their tokens exploring files, writing directly into your working tree, and deciding for themselves when a task is done. Lattice moves file writes and verification back into deterministic local code: the model receives a budgeted slice of context and opaque edit handles (`E1`, `E2`, ...), and any proposed change only touches your working directory after passing allowlisted tests inside a throwaway Git worktree.

---

## Benchmark: 1 turn instead of 8

In the cleanest like-for-like paired run (`Claude Opus 5.5 / high` on `fixtures/reset-token`, identical prompt in both arms, patch cache off, native tools off in Lattice), Lattice cut:

- **Model turns:** `8 -> 1` (0 context faults, 0 protocol repairs)
- **Fresh tokens (input + output):** `37,279 -> 4,747` (`-87.3%`) plus `194,670` cached input tokens avoided
- **End-to-end time:** `35.0 s -> 10.3 s` (`-70.4%`)
- **Provider-reported cost:** `$0.362 -> $0.048` (`-86.8%`)
- **Acceptance tests:** `4/4` passing in both arms

### All paired measurements (`fixtures/reset-token`)

| Model / effort | Lattice | Operator | Fresh in+out (plain -> Lattice) | Token reduction | Time (plain -> Lattice) | Time reduction |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Claude Opus 5.5 / high | v2.0.1 | owner | 37,279 -> 4,747 | **-87.3%** | 35.0 s -> 10.3 s | **-70.4%** |
| GPT-5.6 Luna | v1.0.0 | owner | 73,394 -> 10,541 | -85.6% | 100.8 s -> 22.3 s | -77.9% |
| Claude Opus 5 | v1.0.0 | community | 21,020 -> 3,901 | -81.4% | 46.6 s -> 13.6 s | -70.8% |
| GPT-6 Astra / medium | v1.0.0 | owner | 16,872 -> 4,005 | -76.3% | 70.2 s -> 27.0 s | -61.6%* |
| GPT-5.6 Sol | v1.0.0 | owner | 24,985 -> 10,555 | -57.8% | 63.4 s -> 30.7 s | -51.7% |

<sub>* Arm time excluding setup, checkpoint, and cleanup. Community Claude Opus 5 also reported cost: `$0.280 -> $0.048` (`-82.8%`).</sub>

**What these numbers do and do not mean:** every row is a single pair on a 5-file Node.js fixture (`fixtures/reset-token`). On a repo this small, the savings come from collapsing 8 agent exploration/edit/test turns into 1, not from compressing a massive codebase. The four `v1.0.0` runs gave the Lattice arm extra fixture-specific acceptance criteria that the plain arm did not receive, so only the `Opus 5.5` pair is strictly like-for-like. Full pre-registered protocol for larger evaluations: [docs/evaluation.md](docs/evaluation.md) and raw artifacts in [docs/evidence/](docs/evidence/README.md).

**Reproducible without an API key:** `lattice benchmark --worker mock` executes the full state machine and worktree test transaction locally, `npm run evidence:frontier` verifies `240/240` safety contract cases ([JSON](docs/evidence/economy-frontier.json)), `npm run test:security` exhaustively checks all `256` (`16×16`) state transitions plus dangling-symlink/TOCTOU/injection defenses, `npm run benchmark:scaling` measures O(1) bounded context overhead from `10` to `1,000` files, and `npm run benchmark:swebench:smoke` validates the SWE-bench Lite predictions harness locally.

---

## Quick Start (30 seconds, no API key required)

Requires Git and Node.js `20.19+` or `22.12+`.

```sh
npm install --global https://github.com/moulwyse/lattice/releases/download/v2.1.1/lattice-v2-2.1.1.tgz
lattice doctor --workspace .
lattice benchmark --worker mock        # expect: Status: passed
```

Attach to **Claude Code** (per-repository, opt-in) or **Codex** (experimental transparent mode):

```sh
lattice integration claude enable --workspace .
lattice claude                           # use --raw to bypass Lattice

lattice integration codex doctor --workspace .
lattice integration codex enable
```

Prefer platform installers or building from source:

- Installers: `scripts/install.ps1` (Windows) and `scripts/install.sh` (Linux, macOS)
- From source: `git clone https://github.com/moulwyse/lattice.git && cd lattice && npm ci && npm run build && npm link` (direct `npm install -g git+...` fails on npm 11+ because dev dependencies are skipped)
- Clean removal: `lattice integration claude disable` / `lattice integration codex disable` and `npm uninstall --global lattice-v2`

---

## How it works

1. **Task compiler & budgeted context kernel.** A goal is compiled into acceptance criteria, invariants (`do not ...` / `don't ...` / `must not ...` / `never ...` / `preserve ...`), a risk class (`low`, `medium`, `high`), a budget (`12,000` context tokens, `20` pages, `3` context faults, `4` worker turns), and an allowlist of non-interactive verification commands derived from repository manifests (`package.json` scripts plus detected Python/`pytest`, Go, and Rust test runners). Files are ranked with token-boundary-aware lexical scoring (`+8` exact path token, `+5` exact symbol token, `+2` reference, `+2` test prior), honoring `.gitignore` and `.latticeignore` without following symlinks out of the repo. Unseen files appear in a capped 12,000-character repo map; extra reads happen as bounded `context_request` faults.
2. **Capability-scoped edit handles.** Editable context pages receive opaque handles (`E1`, `E2`, ...) bound to `(task, session, repository id, base commit, epoch, path, Git fingerprint, line range)` and protected by a SHA-256 registry digest. The model never passes a file path to modify or delete existing files:
   - `replace_text`: any editable handle (`oldContent` must match once inside the granted range)
   - `replace_file`, `delete_file`: whole-file grants only
   - `create_file`: only for new, non-ignored, non-hidden paths (blocks `.github/`, `.husky/`, `.vscode/`, `.envrc`, `.git/`, `.lattice/`)
   Test and configuration files are served read-only so the model cannot rewrite a test to make a broken patch pass.
3. **Isolated Git worktree verification.** The validated response is lowered into an internal patch IR and replayed in a throwaway Git worktree under `.lattice/`, on top of your uncommitted dirty changes and linked `node_modules`. Lattice captures the patch diff before running allowlisted tests (so test side-effects never leak into the patch), returns failures to the worker for up to 2 revision turns, and re-checks every source fingerprint before running `git apply` (or prints the diff without applying under `--no-apply`).

Every step moves through an explicit 16-state machine (`CREATED` -> `COMPILED` -> `INDEXED` -> `CONTEXT_GRANTED` -> `WORKER_RUNNING` -> ... -> `PASSED | FAILED | CANCELLED`) with timestamped telemetry.

---

## Workers and commands

| Worker | Status | Isolation |
| --- | --- | --- |
| `mock` | available | Deterministic local fixture worker, no model call |
| `manual` | available | File-based request/response handoff via operator |
| `claude` | available | Claude Agent SDK (`0.3.281`), native tools disabled, empty MCP config |
| `codex` | beta | Codex SDK (`0.153.4`), empty scratch dir, no user MCP servers, hooks, or plugins |
| `openai-compat` | available | Zero-dependency Chat Completions client (OpenAI, OpenRouter, Gemini, Groq, vLLM, Ollama); no tools or filesystem access |

```text
lattice run "<task>" --worker mock|manual|codex|claude|openai-compat [--model <id>] [--base-url <url>] [--no-apply] [--no-verified-cache]
lattice continue <task-id>
lattice handoff validate <task-id>
lattice session new|show|reset
lattice doctor | benchmark --worker mock|claude|codex|openai-compat
lattice integration claude status|enable|disable
lattice integration codex status|doctor|enable|disable
lattice claude [--raw]
lattice sidecar status|stop
```

---

## Limitations and security notes

- **Not an OS sandbox:** Lattice treats all model output as untrusted structured input, but if you run it alongside an agent whose native tools stay enabled, those tools can still read outside Lattice.
- **Lexical context & test coverage:** lexical scoring can miss files an unconstrained agent would grep for, and transactional verification is only as strong as your repository's tests.
- **Verified-patch cache:** exact patch reuse is enabled by default for identical `(repo, commit, task, file fingerprints)` and still re-verifies inside a worktree before applying; pass `--no-verified-cache` to force a fresh model run.
- **Local state:** runtime indexes, diffs, and worktrees live in `.lattice/` (added automatically to `.git/info/exclude`) and should be treated as sensitive.

---

## Documentation

- **Full technical report (paper format, threat model, BibTeX):** [docs/whitepaper.md](docs/whitepaper.md)
- **Guides:** [installation](docs/installation.md) · [Claude Code](docs/claude-code.md) · [Codex quick start](docs/quick-start.md) · [configuration](docs/configuration.md) · [troubleshooting](docs/troubleshooting.md)
- **Internals & benchmarks:** [architecture](docs/architecture.md) · [protocol](docs/protocol.md) · [persistence schemas](docs/persistence-schemas.md) · [evaluation protocol](docs/evaluation.md) · [limitations](docs/limitations.md) · [security](SECURITY.md)

---

<sub>
Apache-2.0 · <a href="CONTRIBUTING.md">CONTRIBUTING.md</a> · <a href="CODE_OF_CONDUCT.md">Code of Conduct</a> · <a href="SUPPORT.md">SUPPORT.md</a> · <a href="SECURITY.md">SECURITY.md</a> · <a href="CITATION.cff">Citation</a> · Contact: <a href="mailto:ptech1500@gmail.com?subject=Lattice%20support">ptech1500@gmail.com</a> · <a href="https://www.patreon.com/c/moulwyse">Patreon</a>
</sub>
