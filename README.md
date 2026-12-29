# omp-better-prompt

`/better-prompt` deepens a prompt with facts from your real repo, then sends it after you review it.

```
/better-prompt make the error messages clearer
```

The helper runs read-only in a background subprocess (`omp -p`) on the model assigned to the **Prompter** role (`@prompter`, set in `/models` or via `modelRoles` in config; falls back to the session's active model when the role is unset, and config `model` overrides both), in the same directory. It gets `read`, `glob`, `grep` and `find` only, reads the project, and opens the rewritten prompt in the editor for review. Ctrl+Q/Ctrl+Enter sends, Esc discards. Bare `/better-prompt` deepens the task already in progress in the conversation.

While the helper runs, a `/btw`-style overlay window shows live progress: status, elapsed time, the helper model, and its stderr tail. Esc/q closes only that view — the run continues in the background and the review editor opens when the rewrite is ready.

`/better-prompt-cancel` stops a running helper. It cannot dismiss an open review editor (focus belongs to the editor) — Esc is the review-dismissal path.

## Install

Requires [omp](https://github.com/can1357/oh-my-pi) (any recent version) and `bun` on PATH (omp uses bun to load TypeScript extensions). No npm dependencies, no build step.

```bash
git clone https://github.com/Qiiks/omp-better-prompt.git ~/.omp/agent/extensions/omp-better-prompt
```

Then restart omp (or start a new session) — `/better-prompt` and `/better-prompt-cancel` register automatically.

Notes:

- If your agent dir is not `~/.omp/agent` (custom `$PI_CODING_AGENT_DIR`), clone into `$PI_CODING_AGENT_DIR/extensions/omp-better-prompt` instead.
- To load from a different location, add the path to the `extensions` list in `~/.omp/agent/config.yml`, or launch with `omp --extension ~/.omp/agent/extensions/omp-better-prompt/index.ts`.
- The helper subprocess spawns `omp` from PATH, so `omp` must be on PATH (it normally is).
- The helper runs on the model assigned to the **Prompter** role: set it in omp's model picker by assigning the `prompter` role, or add `prompter: <provider>/<model>` under `modelRoles` in `~/.omp/agent/config.yml`. Until assigned, it falls back to your session's active model.

Updating: `git -C ~/.omp/agent/extensions/omp-better-prompt pull`, then restart omp.

## Configuration

Optional `better-prompt-config.json` in the omp agent dir (`$PI_CODING_AGENT_DIR`, else `~/.omp/agent/`; re-read on every run):

```json
{
	"model": "providerID/modelID",
	"variant": "high",
	"timeout": 30
}
```

- `model`: helper model override, above the Prompter role (validated against the session's model registry).
- `variant`: omp thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`) passed as `--thinking`.
- `timeout`: minutes, `1`–`1440`, default `20`. Enforced parent-side and by the child's own `--max-time`.

Invalid JSON, unknown keys, or bad values refuse the run before the helper starts, naming the offending key.

## How it works

1. `/better-prompt` gates cheaply in the handler (UI present, no active run, agent idle, something to deepen), then registers a background job — handlers have a 30s budget and helper runs take minutes.
2. The job resolves the helper model's `contextWindow` and builds a nonce-fenced task: helper instructions + capped conversation transcript + your prompt, delivered on the helper subprocess's stdin. With a known context window, the transcript cap is 45% of the window at 3.8 chars/token (clamped to 8k–2M chars), and per-message caps scale as cap/10 clamped to 8k–64k; unknown models retain the original 120k chars total, 8k per message. Newest messages and compaction summaries are kept first, as before.
3. The helper subprocess (`omp -p --no-session --no-extensions --tools read,glob,grep,find` plus the shipped `guard.ts` via `--extension`) replaces its system prompt, restricts itself to the four read tools, and attests loading on stderr. When the helper model uses `chatgpt-web/<model>`, it also loads the sibling `../omp-chatgpt-web/index.ts` extension because `--no-extensions` hides extension-registered providers. For known context windows, the guard also caps tool results via the model budget: 15% of the window at 3.5 chars/token total, with a per-result cap of 60% of that total (for `chatgpt-web/gpt-6-2-instant` at 41k: 12,915 chars per result, 21,525 chars across the run). Oversized results keep head and tail with a truncation marker; once the total is spent, later results become a short omit note. Unset caps leave tool results untouched. The guard refuses out-of-root paths (realpath containment, symlink-safe), URL-scheme/`~`/archive inputs, hidden grep paths, and secret files (`.env*` except `.env.example`, credential basenames, key material, `.git/**/config`). A missing attestation handshake fails the run closed.
4. The reply must contain exactly one nonce-tagged `<improved-prompt-…>` block (a reply without one is retried once with a correction). The rewrite opens in the editor; only reviewed text is sent (immediately when idle, as a follow-up when the agent became busy meanwhile).

The child environment is allowlisted (PATH/HOME, proxy vars, `PI_*`/`OMP_AUTH_BROKER_*`, provider credential variables, plus guard env) because helper inputs are untrusted text.

## Limitations

- TUI (and RPC clients with editor support) only. Print/JSON/no-UI invocations print the refusal to stderr and start nothing; under ACP the notice may only reach a debug log.
- No run-store: closing the session mid-run loses the result. The orphan child is bounded by its own `--max-time`.
- A parse-failed reply is saved to a `0600` file in the OS temp dir (path shown in the notice) — delete it yourself; it is never auto-deleted.
- The helper is a fresh subprocess, not a fork: it does not reuse your prompt cache, and it costs a cold `omp` start plus a full model turn per run.
- No Magic Context access from the helper: `ctx_search`/`ctx_memory`/`ctx_expand` are host-session tools and are not registered inside `omp -p` subprocess sessions (verified by probe), so the helper cannot search the session archive or read the memory pinboard. It gets the branch transcript (including pre-compaction entries still on the branch and compaction summaries) up to the cap above.
- Config path follows `$PI_CODING_AGENT_DIR` / `$PI_CONFIG_DIR`, else `~/.omp/agent`; named profiles use their own agent dir and are not auto-detected.
- Project-local settings/instruction files in the helper's cwd are measured by canary probes (system prompt is replaced by the guard); see the plan's Risks section for the residual surface.

## Attribution

Port of [tontide1/better-prompt](https://github.com/tontide1/better-prompt) (MIT), itself adapted from [pi-better](https://github.com/nicobailon/pi-better). Protocol, transcript caps, config validation and failure-message wording follow upstream; host mechanics are omp-native.
