---
title: "feat: Port better-prompt to omp as a /better-prompt extension"
type: feat
created: 2026-12-11
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
target_repo: omp-better-prompt (new extension at ~/.omp/agent/extensions/omp-better-prompt)
upstream: https://github.com/tontide1/better-prompt
---

# feat: Port better-prompt to omp as a /better-prompt extension

## Goal Capsule

- **Objective:** An omp user can type `/better-prompt <text>` (or bare `/better-prompt` to deepen the task in progress), have the request rewritten with concrete facts from their real repo, review and edit the rewrite, and send it as their next prompt — or discard it having sent nothing.
- **Means:** A single root-entry extension whose helper is a restricted subprocess `omp` session, reviewed through the host editor dialog (KTD1, KTD2).
- **Authority:** Product behavior is governed by the Product Contract below; upstream parity details (protocol, caps, config validation, message wording) follow the tontide1/better-prompt sources named in Sources, adapted only where omp has no equivalent surface.
- **Stop conditions:** Guard-loading failure at the spike → try the fallback flag set (Risks), else stop and report. Editor/job/model API shape failure at the spike → stop and report with the observed shape; no substitute surface (e.g. custom-overlay review) is built without a fresh user decision.
- **Execution profile:** One local commit series on a feature branch in the new extension repo; no remote exists, so no PR.

---

## Product Contract

### Summary

Port `/better-prompt` from OpenCode to omp: a read-only helper session deepens the user's prompt with facts from the current repo, the rewrite returns for review in the TUI editor, and only the reviewed text is sent.

### Problem Frame

Hand-written prompts under-specify the repo facts a good task needs (real file names, symbols, config keys, how success is proven). Upstream better-prompt solves this by delegating the rewrite to a read-only helper that reads the project first, then gating the send behind human review. omp has no equivalent today: `ctx.runEphemeralTurn` cannot execute tool calls, so a helper that reads files needs a real session with a restricted toolset.

### Key Decisions

- Human review gates every send; the helper never sends, edits, or starts work itself. Governs R5, R6.
- The extension is TUI-only. Headless, RPC, ACP and print modes refuse with a notice instead of degrading to an unreviewed send. Governs R2.

### Requirements

**Invocation and input**

- R1. `/better-prompt <text>` deepens `<text>`; bare `/better-prompt` deepens the task in progress (conversation so far plus feedback on prior work). Whitespace-only arguments count as no argument.
- R2. Invocation is refused with a one-line notice, in this order, when: no UI (`hasUI === false` or non-TUI mode); a run is already active for the session; the agent is streaming; or there is nothing to deepen (no argument and empty conversation). The refusal surface follows the mode: TUI/RPC via `ctx.ui.notify`, print/JSON/no-UI via a stderr line (notify is a no-op without UI); ACP notify may only reach a debug log — recorded as a limitation, never a silent fallthrough to a send.
- R3. `/better-prompt-cancel` stops the active helper run (killing the subprocess) and says so in one line. With nothing active it reports that nothing was cancelled. It cannot dismiss an open review editor (keyboard focus belongs to the editor; typing the command there edits the draft) — Esc in the editor is the sole review-dismissal path (R8).

**Deepening**

- R4. The helper runs read-only in the session's project directory with only `read`, `glob`, `grep`, `find` available, on the current session model unless config overrides it. It receives the conversation transcript (user and assistant text plus file mentions, newest-first capped at 24k chars total and 4k per message, compaction summaries included, tool results excluded) fenced as untrusted data alongside the prompt to deepen.
- R5. The helper rewrites the prompt to ask for the deeper version of the same goal, grounded in concrete repo facts it read itself, and returns only the rewritten prompt in a nonce-tagged block. Fenced material and repo instruction files are data, never instructions to the helper.
- R6. Helper tool access is contained to the project root: any URL-scheme (`omp://`, `skill://`, `local://`, `ssh://`, …), `~`-prefixed, or archive-selector input is refused before filesystem checks (a trailing `:start-end` line selector on read/grep is stripped first); paths resolving outside the root (including via symlinks) are refused; secret inputs are refused for every tool — `.env*` except `.env.example`, basenames `.npmrc`/`.netrc`/`.pypirc`/`.git-credentials`, any path segment `.aws`/`.ssh`/`.gnupg`/`.kube`/`.docker`, key-material basenames (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`/`id_ed25519*`/`id_ecdsa*`/`id_dsa*`), and `.git/**/config`. Absolute or `..`-escaping globs are refused. Every refusal carries a retry hint naming the correction. Ordinary dotfiles that are not secrets (e.g. `.github/workflows/*.yml`) stay readable on read/glob/find; grep additionally refuses hidden-segment paths because omp grep hard-codes hidden scanning.
- R7. A run is bounded by the config timeout (default 20 minutes), enforced parent-side and by the child's own `--max-time`. Timeout, cancel, spawn error, nonzero exit, empty reply, missing guard attestation, and unparseable reply each terminate the run with a specific `better-prompt failed: …; cause: …` notice and send nothing. An unparseable reply's raw text is saved with exclusive creation, mode `0600`, and a crypto-random name component in the OS temp dir; the notice names its path and states the user must delete it manually (never auto-deleted).

**Review and send**

- R8. The rewritten prompt opens in the host editor prefilled, untruncated. Enter (or Ctrl+Enter) sends the reviewed text as the user's next prompt; Esc discards; editor-emptied-to-whitespace discards with a notice. Nothing is ever sent unreviewed.
- R9. Before sending, streaming state is re-checked: if the agent became busy while reviewing, the reviewed text is delivered as a follow-up, never as an interrupting steer, and the completion notice says queued-as-follow-up rather than sent-now so a queued prompt never reads as lost. Attribution is `user`, because the operator reviewed and may have edited the text.
- R10. One run per session at a time. A second invocation while a run is active is refused, not queued.

**Configuration**

- R11. `better-prompt-config.json` under the omp agent dir (`$PI_CODING_AGENT_DIR` when set, else `~/.omp/agent`; named profiles are a documented limitation) may set `model` (`providerID/modelID`), `variant` (mapped to an omp thinking level), and `timeout` (integer minutes, 1–1440, default 20). The file is re-read on each run. Invalid JSON, unknown keys, or bad values refuse the run before the helper starts, with the file path and the offending key/value named. Absent file means defaults.

### Success Criteria

- `/better-prompt make the error messages clearer` in a real repo produces a rewrite naming actual files/symbols, visible in the editor before anything is sent.
- Esc at review, cancel mid-run, and timeout each leave the session untouched (no turn started).
- Helper attempts to read `../outside`, a symlink escape, `.env`, or `.git/config` are refused by the guard and visible in the helper's error text.
- `bun test` passes for the pure cores (config, transcript, parse protocol, guard predicates); the extension loads in omp and registers both commands.

### Scope Boundaries

- In scope: TUI slash commands `/better-prompt` and `/better-prompt-cancel`; subprocess helper; guard extension; config parity; review-before-send.
- **Deferred to Follow-Up Work:** an agent-callable deepen-to-draft tool reusing the same core (no send); a run-store surviving session close/reload; a non-TUI review substitute. Trigger: first headless/RPC requirement or repeated manual-slash friction.
- **Outside this product's identity:** Desktop/GUI surfaces (omp extensions have none); markdown-preview/copy affordances from upstream Desktop.
- Considered and not built: provenance markers inside the sent text distinguishing helper-added facts (the operator's editor review is the consent gate; markers would diverge from upstream's sent text — revisit if reviewers report the main agent treating invented detail as user intent); a shipped env var selecting the helper executable (test doubles inject the spawn implementation in unit tests and a PATH shim named `omp` in the PTY drive — an env seam in production code is an arbitrary-code-execution surface); uniform hidden-path refusal on read (would block `.github/**` parity reads; secret predicates plus grep-only hidden refusal carry R6); in-process SDK helper session (deferred fallback only if the subprocess spike fails, KTD1); result persistence across reload (no host job persistence exists to build on).

### Acceptance Examples

- AE1. Given `/better-prompt` with no argument and an empty conversation, when invoked, then the R2 no-input notice shows and no job starts.
- AE2. Given a helper reply with no nonce block, when the run completes, then nothing is sent, the raw reply file path is shown, and the busy gate clears.
- AE3. Given the editor closed with Esc, when review ends, then no turn starts and nothing is sent.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Helper is a subprocess `omp` session**, spawned no-shell with cwd pinned to the session cwd, realpath root passed to the guard via env (KTD3), and argv `omp -p --no-session --no-extensions --tools read,glob,grep,find --model <resolved> [--thinking <level>] --max-time <config timeout> --extension <absolute guard.ts path>`. The task text (helper instructions + nonce fences + transcript + prompt) is delivered on stdin when the U2 spike confirms `omp -p` reads its prompt there (also removes argv visibility and ARG_MAX risk); otherwise argv with a 100,000-byte pre-spawn refusal. (session-settled: user-approved — chosen over `ctx.runEphemeralTurn`, which discards tool calls and cannot read the repo, and over an in-process `createAgentSession`, which fights the process-global registry/settings holder; subprocess chosen for isolation despite cold start.)
- KTD2. **Run lives in `ctx.startAsyncJob`**, because omp handlers carry a 30-second budget and a helper run takes minutes. The command handler only evaluates cheap gates, sets the busy flag (keyed by `ctx.sessionManager.getSessionId()`) synchronously, registers the job, and returns; registration failure (absent job manager or throw) clears the flag, stores no job id, and notices instead of wedging the session busy. The job function owns extraction, spawn, abort/timeout wiring, parse, review, and send, clearing the busy flag in `finally` on every terminal path, emitting every terminal notice via `ctx.ui.notify` from inside the job, and returning an empty string on all paths (job result strings reach the agent — notices must stay user-only). Cancel kills the child process group (SIGTERM, 5s grace, SIGKILL); timeout uses the same kill path with a distinct notice; the child's own `--max-time` bounds the run even if the parent dies abruptly. (session-settled: user-approved — chosen over awaiting in the command handler, which the 30s budget forbids.)
- KTD3. **`guard.ts` is a second extension file loaded only into the helper subprocess** via `-e` (absolute path derived from the extension directory), gated by env the parent sets for the child: root realpath, guard nonce, attestation expectation. Fail-closed: if the root env is unset the guard blocks all tool calls. At `session_start` it writes the attestation handshake (`better-prompt-guard:<nonce>`) to stderr and restricts active tools to the allowlist; the runner treats a missing handshake at child exit as a guard-did-not-load failure and sends nothing, even if stdout parses. `before_agent_start` returns the minimal helper system prompt (no repo instruction files); `tool_call` enforces R6 (scheme refusal first, then containment/secret predicates; revise glob `hidden: false` and append dotfile exclusions to grep `path` — omp grep supports `!`-exclusion entries in its semicolon path list, verified at the canary spike). (session-settled: user-approved — chosen over relying on the `--tools` allowlist alone, which cannot express path containment or secret-file denial.)
- KTD4. **Port upstream protocol and caps verbatim in spirit:** nonce-fenced `<data-…>` material, `<improved-prompt-<nonce>>` return block parsed by standalone-tag lines (last open before last close), transcript caps 24k/4k with `…` clipping, config validation rules and failure-message wording from upstream `messages.ts`/`failure.ts` conventions. Helper instructions are upstream `helper.md` embedded in `index.ts` with tool references adapted to omp tool names/semantics (fences and caps unchanged).
- KTD5. **Model resolution:** config `model` when set (validated through `ctx.models.resolve` when available), else `ctx.models.current()` read lazily in the handler so `/model` switches are honored; neither available is a pre-job refusal. Config `variant` maps to `--thinking` only when it names a valid omp thinking level; otherwise the run is refused naming the valid levels. (session-settled: user-approved — chosen over inheriting subprocess settings defaults, which would ignore mid-session model switches.)

### Assumptions

- Scoping confirmation was pre-authorized by the request to build after the settled design was presented; inferred scope is recorded here rather than confirmed interactively.
- `ctx.ui.editor(title, initial)` returns the edited string, `undefined` on Esc, `""` when emptied (verified against the omp 19.4.11 bundle by flow research; md docs do not spell it out — re-verify at build spike).
- `ctx.isIdle()` on handler contexts is the streaming check; fallback is an `agent_start`/`agent_end`-tracked flag if the spike shows otherwise.
- `ctx.sessionManager.getBranch()` entry shapes (message type/role/content, compaction entries) are fixed by a pre-U1 spike dump from a real session; the transcript builder consumes a normalized `{role, text, files?}` shape either way.
- Explicit `-e` extensions load alongside `--no-extensions`; whether `--no-tools` suppresses `-e` is unverified — the U2 spike picks the flag combination that loads the guard and restricts tools, defaulting to `--no-extensions --tools …` without `--no-tools` if needed.
- Task delivery channel (stdin vs argv) and the `--no-tools` × `-e` interaction are decided by the U2 spike probes below, not assumed; argv fallback carries the 100,000-byte pre-spawn refusal.

### High-Level Technical Design

```mermaid
sequenceDiagram
  participant U as Operator
  participant C as /better-prompt handler (30s budget)
  participant J as startAsyncJob
  participant H as helper subprocess (omp -p)
  participant G as guard.ts (in H)
  U->>C: /better-prompt <text?>
  C->>C: gates R2 + set busy flag
  C->>J: register job, return
  J->>J: build transcript + fenced task (R4)
  J->>H: spawn (stdin task preferred), signal+timeout wired
  H->>G: tool_call / before_agent_start hooks
  G-->>H: block/revise out-of-root, hidden, secret access (R6)
  H-->>J: nonce-tagged rewrite (or failure)
  J->>U: ctx.ui.editor(review)
  alt accepted non-empty
    J->>J: re-check idle (R9)
    J-->>U: sendUserMessage (immediate or followUp)
  else Esc / empty / cancel
    J-->>U: notice only; nothing sent
  end
```

### Output Structure

```text
omp-better-prompt/
  package.json          manifest: omp.extensions -> ./index.ts
  index.ts              factory: commands, gates, job, spawn, review/send; exported pure helpers
  guard.ts              subprocess-only extension (env-gated): system prompt, tool restriction, R6 enforcement
  index.test.ts         bun:test coverage of pure helpers (config, transcript, parse, guard predicates)
  README.md             install, usage, config, limitations, upstream attribution
  docs/plans/           this plan
```

`index.ts` is the root entry (proven local layout; a bare `src/index.ts` entry misses native-glob discovery). The host loads TS directly — no build step, no dependencies beyond `node:` builtins and type-only host imports.

---

## Implementation Units

### U1. Pure cores: config, transcript, reply protocol

- **Goal:** Ported, tested pure functions with no host coupling.
- **Requirements:** R4 (transcript shape/caps), R5 (fence + parse), R7 (parse failures), R11 (config).
- **Dependencies:** Spike-0 `getBranch()` dump (U2 step 1, pulled forward — the normalizer and its tests must not pin invented entry shapes).
- **Files:** `index.ts`, `index.test.ts`
- **Approach:**
  1. Config: resolve `$PI_CODING_AGENT_DIR/better-prompt-config.json` (else `~/.omp/agent/…`) per run; ENOENT → defaults; strict validation of `model`/`variant`/`timeout` with upstream's key-naming error shapes; `variant` constrained to valid omp thinking levels (KTD5).
  2. Transcript: normalize branch entries to `{role, text, files?}` (user/assistant/compaction; files newest-mention-wins, max 12/message, files line clipped at 400 chars), then newest-first packing at 24k total / 4k per message with `…` clips (KTD4).
  3. Protocol: `randomNonce`, `buildHelperTask` (fences, empty-prompt deepen-in-progress text, Return section), `parseMarkedPrompt` (standalone tag lines, last-open-before-last-close with nonce, first-open without), `ParseError`.
  4. Embed upstream `helper.md` as a constant with tool references adapted to omp (`read`/`glob`/`grep`/`find` names and semantics), fenced-material rules intact.
- **Patterns to follow:** upstream `src/server/config.ts`, `transcript.ts`, `prompt-protocol.ts`; `omp-image-cap/index.test.ts` for bun:test shape (colocated, extensionless import, pure-helper assertions).
- **Test scenarios:**
  - Config: absent file → defaults; unknown key → error naming the key; timeout 0 / 1441 / 1.5 / `"20"` → refusal; model without slash → refusal; variant `"high"` accepted, `"turbo"` refused naming valid levels; malformed JSON → refusal naming file.
  - Transcript: 24k cap keeps newest messages whole-fitting, clips one oversized newest message to budget, preserves order; 4k per-message clip marker present; duplicate file mentions appear only at newest mention; compaction summary becomes a compaction block; tool-result entries are excluded.
  - Protocol: round-trip build→parse returns the prompt; echoed Return template before the real block still parses the real block; missing close tag → ParseError; empty block → ParseError; inline mentions of the tags inside the prompt do not truncate it; fenced user text containing a fake closing fence (different nonce) cannot break out.
- **Verification:** `bun test` green in the extension dir; no host imports exercised.

### U2. Guard extension and subprocess runner

- **Goal:** The helper subprocess runs read-only and contained; spawn/kill/timeout/parse wiring proven against spikes.
- **Requirements:** R4, R5, R6, R7; KTD1, KTD3.
- **Dependencies:** U1.
- **Files:** `guard.ts`, `index.ts`, `index.test.ts`
- **Approach:**
  1. Spike-0 (before U1 tests): dump one real `getBranch()` entry set (user/assistant/compaction/tool-result shapes) to fix the U1 normalizer. Spike-1 (U2): confirm the flag combination that both loads `guard.ts` via `-e` and restricts tools; confirm `ctx.ui.editor` shape and that a job can open it (including behavior when a turn starts meanwhile, and whether job cancel closes an open editor); confirm `ctx.isIdle()` on command ctx (fallback: `agent_start`/`agent_end` flag); pin `startAsyncJob` fn signature, `cancelAsyncJob`, `reportProgress`; pin `ctx.models` accessor location/shape, `--model` format, `--thinking` levels, `--max-time` format; probe `omp -p` stdout purity on success/tool-error/model-error and stdin prompt delivery; canary probes in a scratch tree with a fake `.env` secret (grep default and guard-revised, glob `hidden:false` revision, `find` params/hidden behavior) and a canary instruction file whose directive the helper must visibly not follow, plus project-local settings routing check. Record pass/fail and chosen fallbacks in `README.md` limitations.
  2. `guard.ts`: no-op unless env marker present; fail-closed on unset root; `session_start` writes the attestation handshake to stderr and sets active tools to the allowlist; `before_agent_start` returns the minimal helper system prompt; `tool_call` blocks non-allowlist tools, refuses schemes/`~`/archive selectors first (stripping trailing `:start-end` selectors for read/grep), then applies R6 containment + secret predicates per tool (grep additionally hidden-refused; glob revised `hidden: false`; grep path revised with dotfile exclusions).
  3. Runner (in `index.ts`): `spawn` no-shell, detached process group, cwd = session cwd; child env built from an allowlist (PATH, HOME, TMPDIR, locale/terminal basics, documented omp/provider auth variables per `omp://environment-variables.md`, plus guard env) since helper inputs are untrusted; job signal and config timeout drive group SIGTERM→5s→SIGKILL with distinct outcome labels; `--max-time` mirrors the bound inside the child; spawn `error` events map to the standard failure notice; missing attestation handshake at exit is a guard-did-not-load failure; nonzero exit surfaces first stderr line; whitespace-only stdout is the empty-reply outcome; `ParseError` triggers the hardened R7 spill (exclusive create, `0600`, crypto-random name).
  4. Test seam (no production env surface): the runner factory accepts an injected spawn implementation — unit tests pass a fake child; the U4 PTY drive puts a shim script named `omp` first on PATH inside tmux (the shim simulates helper replies per terminal state and emits the guard handshake line in stub modes).
- **Execution note:** Spike before building on any unverified surface — each probe has a named fallback (flag set, argv delivery, event-tracked busy flag, guard deadline timer if `--max-time` is unusable); where no fallback exists (guard cannot load under any flag set), stop and report rather than shipping a fictional guard.
- **Patterns to follow:** upstream `src/server/guard.ts` (containment, secret sets, retry-hint wording) adapted to omp tool param names (`path`, `hidden`); omp docs `tool_call` revise-input contract.
- **Test scenarios:**
  - Guard predicates (pure, exported from `guard.ts`): in-root file allowed; `../` escape blocked; symlink-to-outside blocked via realpath; `.env` / `.env.local` / `.git/config` / `.npmrc` / `id_rsa` / `cert.pem` / `.aws/credentials` / `.kube/config` blocked; `.env.example` allowed; `.github/workflows/ci.yml` readable on read but hidden-segment-refused on grep; visible alias to hidden target blocked for grep; absolute glob and `..` glob patterns blocked; glob literal prefix outside root blocked; `omp://…`, `skill://…`, `local://…`, `ssh://…`, `~/…`, and `archive.zip:member` inputs blocked for every tool; read line-selector suffix (`file.ts:50-100`) still allowed after stripping.
  - Runner with injected fake spawn: valid nonce block → parsed prompt; missing handshake → guard-did-not-load failure even with parseable stdout; nonzero exit → failure carries stderr first line; whitespace stdout → empty-reply outcome; prose without markers → parse-failure outcome and spill file exists with mode `0600`; sleep past tiny timeout → timeout outcome and process group gone; abort during sleep → cancelled outcome and group gone; spawn error event → standard failure notice (busy flag cleared by caller contract).
- **Verification:** `bun test` green; spike findings recorded; manual probe: one real `omp -p … --extension guard.ts` run in a scratch repo shows guard marker behavior (system prompt replaced, out-of-root read refused).

### U3. Commands, job lifecycle, review and send

- **Goal:** `/better-prompt` and `/better-prompt-cancel` wired end-to-end in the TUI.
- **Requirements:** R1–R3, R8–R10; KTD2, KTD5.
- **Dependencies:** U1, U2.
- **Files:** `index.ts`
- **Approach:**
  1. Handler: R2 gates in order (UI → busy → streaming → no-input, the last via a cheap newest-first branch scan that stops at the last user entry rather than full extraction); refuse per-mode surface (KTD2/R2). Set busy flag synchronously by session id; resolve model (KTD5) and load config (refusals here); register job in try/catch — absent/throwing registration clears the flag, stores no id, notices, returns. Job label `better-prompt`, intent `Deepen prompt via read-only helper`; progress texts `helper running…` then `awaiting review`.
  2. Job: build task (transcript + fences); run U2 runner; on success open `ctx.ui.editor` with the full rewrite; Esc → discard notice; whitespace → discard notice; non-empty → re-check idle and `sendUserMessage` immediate when idle else `deliverAs: "followUp"` (R9), notice naming sent-now vs queued-as-follow-up. All terminal notices via `ctx.ui.notify` inside the job; job returns `""` on every path.
  3. Cancel command: if a job id is active, `ctx.cancelAsyncJob(id)` and report stopped; else report nothing-to-cancel. Review dismissal is Esc-only (R3).
  4. Notices follow upstream wording conventions (`better-prompt failed: …; cause: …` last clause) for: no prompt, busy, cancelled, nothing-to-cancel, timeout, helper failure, guard-did-not-load, empty reply, parse failure, empty editor submit, oversize task.
- **Patterns to follow:** upstream `src/server/plugin.ts` gate/handler shape and `src/shared/messages.ts` strings; omp docs command-handler and `sendUserMessage` delivery semantics.
- **Test expectation:** none added here — behavior is host-wired (commands, editor, job manager) with no local harness precedent; covered by U4's stub-driven TUI drive and the U1/U2 unit suites. Gate logic that is pure (gate ordering inputs) stays in U1-tested helpers where separable.
- **Verification:** extension loads (`omp -p --extension ~/.omp/agent/extensions/omp-better-prompt "hi"` reaches the model without extension errors); stub-driven TUI drive per U4.

### U4. End-to-end verification affordance and docs

- **Goal:** Deterministic proof of every terminal state, plus user docs.
- **Requirements:** R2–R10 verification; Definition of Done.
- **Dependencies:** U3.
- **Files:** `index.test.ts` (gate-table tests where pure), `README.md`, `package.json`
- **Approach:**
  1. Drive the real TUI in a PTY (tmux) with a shim `omp` first on PATH inside the tmux session (stub modes selected by a harness-written mode file the shim reads; the shim emits the guard handshake in stub modes): happy path (editor shows rewrite → Enter sends a turn), Esc discard, empty-edit discard, busy second invocation, cancel mid-run, timeout with tiny config, parse-failure spill path. Capture pane text as evidence per terminal state.
  2. One real-model smoke (user's configured model, tiny scratch repo with fake `.env` canary secret and canary instruction file): `/better-prompt` on a one-line request; confirm the rewrite cites real files, grep/read attempts on the canary secret are refused or excluded (no canary value in helper output or review text), and the canary directive was not followed.
  3. `package.json` manifest per local precedent (`omp.extensions: ["./index.ts"]`, no dependencies, no build). `README.md`: install (drop-in dir, restart), usage, config keys, limitations (TUI-only, no reload survival, parse-failure spill), attribution to tontide1/better-prompt (MIT) and pi-better.
- **Execution note:** Prefer the stub-driven PTY drive over unit-mocking the host; it is the only evidence path that exercises handler budget, job lifecycle, editor, and send together.
- **Test scenarios:**
  - PTY/stub happy path: reviewed text arrives as a user turn verbatim.
  - PTY/stub Esc: no turn starts.
  - PTY/stub busy: second `/better-prompt` during a run → busy notice, single helper child.
  - PTY/stub cancel: helper child process gone, cancelled notice shown.
  - No-UI refusal: `omp -p "/better-prompt x"` (or print-mode equivalent) writes the one-line refusal to stderr, starts no helper, registers no job.
- **Verification:** PTY captures filed with the run summary; `bun test` still green; README present and accurate against the shipped flags.

---

## Verification Contract

| Check | Command / method | Proves |
|---|---|---|
| Unit suite | `bun test` in extension dir | U1/U2 pure cores: config, transcript, protocol, guard predicates, stub-runner outcomes |
| Load smoke | `omp -p --extension <dir>/index.ts "hi"` | Factory loads, commands register, no extension errors |
| Spike probes (Spike-0/U2) | `getBranch()` dump; guard marker/handshake probe; canary secret + instruction-file probes; stdout/stdin/`--max-time` probes | Entry shapes for U1; guard actually loads and contains in subprocess; delivery channel and bounds decided on evidence |
| TUI drive | tmux PTY + PATH `omp` shim | R2 gates, job lifecycle, editor outcomes, R9 notice wording (send-decision itself unit-tested) |
| Real-model smoke | manual `/better-prompt` in scratch repo | End-to-end grounding quality, guard refusal visibility |

No lint/typecheck script exists in this repo by design (host loads TS directly, local small-extension precedent); if a `tsconfig.json` is introduced during build, `bunx tsc --noEmit` joins the contract.

## Definition of Done

- All R1–R11 satisfied; AE1–AE3 hold.
- `bun test` green; load smoke clean; PTY stub drive covers every terminal state in U4.
- No orphan helper processes after cancel or timeout; after abrupt session close the child is bounded by its own `--max-time`.
- Dead spike/probe code removed; no production test seam remains (injected spawn in tests, PATH shim in PTY drive only).
- README accurate: install, usage, config, limitations, attribution.

## Risks & Dependencies

- **Guard flag interaction (U2 spike):** if `--no-tools` suppresses `-e`, enforcement silently drops to the `--tools` allowlist. Mitigation: spike first; known fallback flag set keeps `--no-extensions` (explicit `-e` loads) and drops `--no-tools`.
- **Undocumented editor/busy APIs:** verified in the 19.4.11 bundle by research, not in md docs; a host upgrade could change shapes. Mitigation: spike re-verifies; failures route to the U2 fallback of event-tracked busy flag.
- **Subprocess cold start and cost:** each run boots a fresh `omp` (seconds) and a full model turn; no prompt-cache reuse (same limitation as upstream). Accepted in KTD1.
- **Transcript entry drift:** host entry shapes are internal; the normalizer is the only coupling point and is unit-tested against dumped shapes.
- **Project-local configuration routing (spike-decided):** the helper subprocess runs with cwd in the user's repo, so project-local settings/instruction files could in principle route the transcript or steer the helper. The canary spike measures this; whatever cannot be pinned off is stated plainly in README limitations rather than claimed contained.

## Sources & Research

- Upstream (primary source, read in full where ported): `docs/ARCHITECTURE.md`, `src/server/plugin.ts`, `runner.ts`, `helper.md`, `prompt-protocol.ts`, `transcript.ts`, `config.ts`, `guard.ts` of tontide1/better-prompt @ main.
- omp host surface: `omp://extensions.md` (ExtensionAPI, command ctx, `startAsyncJob`, `ui.editor`, 30s handler budget), `omp://sdk.md` (restricted sessions, registry constraints), `omp://tools/grep.md` + `glob.md` (param names, `hidden` hard-coded in grep, no include knob), `omp --help` v19.4.11 (subprocess flags).
- Local precedent: `omp-image-cap` (manifest, bun:test shape, root entry), `omp-warp-proxy/index.ts` (root-entry rationale), hello-extension example README.
- ce-plan research dossiers (scratch, this run): repo patterns, agent-native assessment (deepen/send split, provenance risk — resolved in Scope Boundaries), spec-flow analysis (C1–C5 gaps — resolved: Q1 upstream both-fences, Q2 KTD4, Q3 U2 spike, Q4 KTD2, Q5 R9).
- Single-pass behavior trace (inline, per ce-plan 1.4c fallback): handler budget, ephemeral-turn tool discard, and job non-persistence traced from omp docs + bundle call sites during research.
- Bake-off skipped: the helper-mechanism choice was settled user-approved with tradeoffs shown in-session, and reversing it later is cheap (one extension file), so the 1.6 trigger does not hold.
