import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import extensionFactory, {
	buildHelperTask,
	buildTranscript,
	createHelperRunner,
	hasDeepenableContent,
	helperContextBudget,
	helperConfigPath,
	loadHelperConfig,
	normalizeBranchEntries,
	ParseError,
	parseHelperConfig,
	parseMarkedPrompt,
	resolveHelperModel,
	resolveHelperModelSpec,
	writeReplySpill,
	type SpawnImpl,
	type TranscriptMessage,
	handleEditorInput,
	HELPER_TEXT,
	wrapLines,
} from "./index";
import guardFactory, {
	GUARD_NONCE_ENV,
	GUARD_ROOT_ENV,
	GUARD_TOOL_RESULT_MAX_CHARS_ENV,
	GUARD_TOOL_RESULT_TOTAL_CHARS_ENV,
	guardHelperToolCall,
} from "./guard";

function tmpRoot(): string {
	return mkdtempSync(join(tmpdir(), "bp-test-"));
}

function inputField(result: { input?: unknown }, key: string): unknown {
	const inp = result.input;
	if (!inp || typeof inp !== "object") return undefined;
	const rec = inp as Record<string, unknown>;
	return rec[key];
}

// ---------- config ----------

describe("parseHelperConfig", () => {
	test("absent keys default timeout 20", () => {
		expect(parseHelperConfig("{}").timeoutMinutes).toBe(20);
	});
	test("unknown key names the key", () => {
		expect(() => parseHelperConfig('{"bogus":1}')).toThrow(/unknown key "bogus"/);
	});
	test("timeout bounds", () => {
		for (const bad of ['{"timeout":0}', '{"timeout":1441}', '{"timeout":1.5}', '{"timeout":"20"}']) {
			expect(() => parseHelperConfig(bad)).toThrow(/invalid "timeout"/);
		}
		expect(parseHelperConfig('{"timeout":1440}').timeoutMinutes).toBe(1440);
	});
	test("model needs provider/id split at first slash", () => {
		expect(() => parseHelperConfig('{"model":"noslash"}')).toThrow(/invalid "model"/);
		const c = parseHelperConfig('{"model":"openrouter/anthropic/claude-x"}');
		expect(c.model).toEqual({ providerID: "openrouter", id: "anthropic/claude-x" });
	});
	test("variant must be a known thinking level", () => {
		expect(parseHelperConfig('{"variant":"high"}').variant).toBe("high");
		expect(() => parseHelperConfig('{"variant":"turbo"}')).toThrow(/valid thinking levels/);
	});
	test("malformed JSON names file", () => {
		expect(() => parseHelperConfig("{nope", "my-config.json")).toThrow(/my-config\.json is not valid JSON/);
	});
});

// ---------- transcript ----------

function user(text: string, extra: Record<string, unknown> = {}): TranscriptMessage {
	return { role: "user", text, ...extra };
}

describe("buildTranscript", () => {
	test("keeps newest messages within cap and preserves order", () => {
		const msgs = [user("old one"), user("x".repeat(100)), user("newest")];
		const out = buildTranscript(msgs);
		expect(out.indexOf("old one")).toBeLessThan(out.indexOf("newest"));
		expect(out.length).toBeLessThanOrEqual(120_000);
	});
	test("single oversized newest message is clipped to budget", () => {
		const out = buildTranscript([user("y".repeat(200_000))]);
		expect(out.length).toBeLessThanOrEqual(120_000);
		expect(out.endsWith("…")).toBe(true);
	});
	test("per-message clip at 8k", () => {
		const out = buildTranscript([user("a".repeat(9_000)), user("tail")]);
		expect(out).toContain(`${"a".repeat(8_000)}…`);
		expect(out).not.toContain("a".repeat(8_001));
	});
	test("headers per role and compaction", () => {
		const out = buildTranscript([
			user("hi"),
			{ role: "assistant", text: "yo" },
			{ role: "compaction", text: "summary text" },
		]);
		expect(out).toContain("### User");
		expect(out).toContain("### Assistant");
		expect(out).toContain("### Compaction summary");
	});
	test("empty messages dropped, files-only kept", () => {
		const out = buildTranscript([user("   "), { role: "user", text: "", files: ["a.ts"] }]);
		expect(out).toContain("Files: a.ts");
		expect(out).not.toContain("### User\n\n###");
	});
	test("custom message cap keeps more than 8k for larger models", () => {
		const text = "a".repeat(9_000);
		const out = buildTranscript([user(text)], { maxChars: 120_000, messageMaxChars: 20_000 });
		expect(out).toContain(text);
	});
	test("known-context budgets scale with the model window; unknown keeps defaults", () => {
		const small = helperContextBudget({ contextWindow: 41_000 });
		expect(small.transcriptMaxChars).toBe(70_110);
		expect(small.messageMaxChars).toBe(8_000);
		expect(small.toolResultTotalChars).toBe(21_525);
		expect(small.toolResultMaxChars).toBe(12_915);
		const big = helperContextBudget({ contextWindow: 500_000 });
		expect(big.transcriptMaxChars).toBe(855_000);
		expect(big.messageMaxChars).toBe(64_000);
		expect(big.toolResultTotalChars).toBe(262_500);
		expect(big.toolResultMaxChars).toBe(157_500);
		const unknown = helperContextBudget({});
		expect(unknown).toEqual({ transcriptMaxChars: 120_000, messageMaxChars: 8_000 });
	});
});

describe("normalizeBranchEntries", () => {
	test("message entries: user/assistant text in, toolResult out", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret thought" },
						{ type: "text", text: "answer" },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "tool out" }] } },
		];
		const out = normalizeBranchEntries(entries);
		expect(out).toEqual([
			{ role: "user", text: "hello" },
			{ role: "assistant", text: "answer" },
		]);
	});
	test("compaction entry becomes compaction message", () => {
		const out = normalizeBranchEntries([{ type: "compaction", summary: "did things" }]);
		expect(out).toEqual([{ role: "compaction", text: "did things" }]);
	});
	test("files newest-mention-wins from toolCall args", () => {
		const entries = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", name: "read", arguments: { path: "src/a.ts" } }],
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "seen" },
						{ type: "toolCall", name: "read", arguments: { path: "src/a.ts" } },
						{ type: "toolCall", name: "read", arguments: { path: "src/b.ts" } },
					],
				},
			},
		];
		const out = normalizeBranchEntries(entries);
		expect(out[0]?.files).toBeUndefined();
		expect(out[1]?.files).toEqual(["src/a.ts", "src/b.ts"]);
	});
	test("garbage entries ignored", () => {
		expect(normalizeBranchEntries([null, 42, {}, { type: "message" }])).toEqual([]);
	});
});

// ---------- protocol ----------

describe("protocol", () => {
	test("round-trip build then parse", () => {
		const task = buildHelperTask("HELPER", "fix the thing", "### User\n\nold", "NONCE123");
		expect(task).toContain("<data-NONCE123>");
		expect(task).toContain("fix the thing");
		const reply = "intro\n<improved-prompt-NONCE123>\nDo X in src/a.ts.\n</improved-prompt-NONCE123>\noutro";
		expect(parseMarkedPrompt(reply, "NONCE123")).toBe("Do X in src/a.ts.");
	});
	test("echoed return template before real block still parses real block", () => {
		const reply =
			"<improved-prompt-NONCE123>\nthe rewritten prompt\n</improved-prompt-NONCE123>\n<improved-prompt-NONCE123>\nREAL\n</improved-prompt-NONCE123>";
		expect(parseMarkedPrompt(reply, "NONCE123")).toBe("REAL");
	});
	test("missing/empty block throws ParseError", () => {
		expect(() => parseMarkedPrompt("nothing here", "N")).toThrow(ParseError);
		expect(() => parseMarkedPrompt("<improved-prompt-N>\n\n</improved-prompt-N>", "N")).toThrow(ParseError);
	});
	test("empty prompt fence says deepen in progress", () => {
		const task = buildHelperTask("H", "", "transcript here", "NN");
		expect(task).toContain("None given: deepen the task in progress");
	});
	test("inline tag mentions inside prompt do not truncate", () => {
		const reply = "<improved-prompt-N>\nMention <improved-prompt-N> inline ok.\n</improved-prompt-N>";
		expect(parseMarkedPrompt(reply, "N")).toBe("Mention <improved-prompt-N> inline ok.");
	});
});

// ---------- guard ----------

describe("guardHelperToolCall", () => {
	function setup(): string {
		const root = tmpRoot();
		writeFileSync(join(root, "ok.ts"), "export const x = 1;\n");
		writeFileSync(join(root, ".env"), "SECRET=canary\n");
		writeFileSync(join(root, ".env.example"), "SECRET=\n");
		writeFileSync(join(root, "id_rsa"), "key\n");
		writeFileSync(join(root, "cert.pem"), "pem\n");
		return root;
	}
	test("in-root read allowed", () => {
		const root = setup();
		expect(guardHelperToolCall("read", { path: "ok.ts" }, root)).toEqual({});
	});
	test("escape and symlink escape blocked", () => {
		const root = setup();
		const outside = tmpRoot();
		writeFileSync(join(outside, "secret.txt"), "s\n");
		symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
		expect(() => guardHelperToolCall("read", { path: "../outside.txt" }, root)).toThrow(/outside project root/);
		expect(() => guardHelperToolCall("read", { path: "link.txt" }, root)).toThrow(/outside project root/);
	});
	test("secret inputs blocked, example readable", () => {
		const root = setup();
		for (const p of [".env", "id_rsa", "cert.pem"]) {
			expect(() => guardHelperToolCall("read", { path: p }, root)).toThrow(/secret/);
		}
		expect(guardHelperToolCall("read", { path: ".env.example" }, root)).toEqual({});
	});
	test("schemes, tilde, archive selectors blocked for every tool", () => {
		const root = setup();
		for (const p of ["omp://tools/grep.md", "skill://x", "local://notes/a.md", "ssh://host/f", "~/x", "bundle.zip:inner.ts"]) {
			expect(() => guardHelperToolCall("read", { path: p }, root)).toThrow(/inside the project root/);
		}
		expect(() => guardHelperToolCall("find", { query: "q", path: "omp://tools" }, root)).toThrow(/inside the project root/);
	});
	test("line selector stripped for read but file still checked", () => {
		const root = setup();
		expect(guardHelperToolCall("read", { path: "ok.ts:1-1" }, root)).toEqual({});
		expect(() => guardHelperToolCall("read", { path: ".env:1-2" }, root)).toThrow(/secret/);
	});
	test("grep hidden path blocked, visible revised with exclusion", () => {
		const root = setup();
		writeFileSync(join(root, ".github"), "");
		expect(() => guardHelperToolCall("grep", { pattern: "x", path: ".env" }, root)).toThrow();
		const revised = guardHelperToolCall("grep", { pattern: "x", path: "src" }, root);
		expect(String(inputField(revised, "path"))).toContain("!.*");
	});
	test("glob absolute and dotdot patterns blocked, hidden forced false", () => {
		const root = setup();
		expect(() => guardHelperToolCall("glob", { path: "/etc/**" }, root)).toThrow();
		expect(() => guardHelperToolCall("glob", { path: "../**/*.ts" }, root)).toThrow();
		const revised = guardHelperToolCall("glob", { path: "src/**/*.ts" }, root);
		expect(inputField(revised, "hidden")).toBe(false);
	});
	test("whitespace-padded path refused with retry hint", () => {
		const root = setup();
		expect(() => guardHelperToolCall("read", { path: " ok.ts" }, root)).toThrow(/whitespace/);
	});
});

// ---------- runner ----------

class FakeChild extends EventEmitter {
	stdin = new PassThrough();
	stdout = new PassThrough();
	stderr = new PassThrough();
	pid = 424242;
	kills: string[] = [];
	constructor(private script: (c: FakeChild) => void) {
		super();
		queueMicrotask(() => this.script(this));
	}
	kill(sig?: string): boolean {
		this.kills.push(sig ?? "TERM");
		if (sig === "SIGKILL") queueMicrotask(() => this.finish(137));
		return true;
	}
	finish(code: number) {
		this.emit("exit", code, null);
		this.emit("close", code, null);
	}
	writeOut(s: string) {
		this.stdout.end(s);
	}
	writeErr(s: string) {
		this.stderr.write(s);
	}
}

const baseOpts = {
	task: "TASK",
	cwd: "/tmp",
	root: "/tmp",
	modelSpec: "p/m",
	guardNonce: "NONCE",
	timeoutMinutes: 20,
};

describe("createHelperRunner", () => {
	test("completed stdout returned when handshake present", async () => {
		const runner = createHelperRunner(
			() =>
				new FakeChild((c) => {
					c.writeErr("better-prompt-guard:NONCE\n");
					c.writeOut("REPLY");
					c.finish(0);
				}),
		);
		const r = await runner.runHelper({ ...baseOpts });
		expect(r).toMatchObject({ kind: "completed", stdout: "REPLY" });
	});
	test("missing handshake fails closed even with parseable stdout", async () => {
		const runner = createHelperRunner(
			() =>
				new FakeChild((c) => {
					c.writeOut("REPLY");
					c.finish(0);
				}),
		);
		const r = await runner.runHelper({ ...baseOpts });
		expect(r.kind).toBe("guard-missing");
	});
	test("chatgpt-web model loads sibling provider extension", async () => {
		let args: string[] = [];
		const siblingDir = mkdtempSync(join(tmpdir(), "bp-sibling-"));
		const siblingPath = join(siblingDir, "omp-chatgpt-web", "index.ts");
		mkdirSync(join(siblingDir, "omp-chatgpt-web"), { recursive: true });
		writeFileSync(siblingPath, "// stub sibling provider\n");
		const runner = createHelperRunner(
			(_cmd, childArgs) => {
				args = childArgs;
				return new FakeChild((c) => {
					c.writeErr("better-prompt-guard:NONCE\n");
					c.writeOut("REPLY");
					c.finish(0);
				});
			},
			siblingPath,
		);
		const r = await runner.runHelper({
			...baseOpts,
			modelSpec: "chatgpt-web/gpt-6-2-instant",
			guardPath: "/abs/guard.ts",
		});
		expect(r.kind).toBe("completed");
		expect(args.some((arg, i) => arg === "--extension" && args[i + 1]?.endsWith("/omp-chatgpt-web/index.ts"))).toBe(true);
	});
	test("nonzero exit surfaces first stderr line", async () => {
		const runner = createHelperRunner(
			() =>
				new FakeChild((c) => {
					c.writeErr("better-prompt-guard:NONCE\nboom first line\nsecond\n");
					c.finish(3);
				}),
		);
		const r = await runner.runHelper({ ...baseOpts });
		expect(r).toMatchObject({ kind: "nonzero", message: "boom first line" });
	});
	test("timeout kills process group and reports timeout", async () => {
		let child: FakeChild | undefined;
		const runner = createHelperRunner(() => {
			child = new FakeChild(() => {});
			return child;
		});
		const r = await runner.runHelper({ ...baseOpts, timeoutMs: 40, killGraceMs: 10 });
		expect(r.kind).toBe("timeout");
		expect(child?.kills).toContain("SIGKILL");
	});
	test("abort signal cancels and kills", async () => {
		let child: FakeChild | undefined;
		const runner = createHelperRunner(() => {
			child = new FakeChild(() => {});
			return child;
		});
		const ac = new AbortController();
		const p = runner.runHelper({ ...baseOpts, signal: ac.signal, killGraceMs: 10, timeoutMs: 60_000 });
		ac.abort();
		const r = await p;
		expect(r.kind).toBe("cancelled");
		expect(child?.kills).toContain("SIGKILL");
	});
	test("spawn error maps to spawn-error outcome", async () => {
		const runner = createHelperRunner(() => {
			const c = new FakeChild(() => {});
			queueMicrotask(() => c.emit("error", new Error("spawn omp ENOENT")));
			return c;
		});
		const r = await runner.runHelper({ ...baseOpts });
		expect(r.kind).toBe("spawn-error");
	});
});

// ---------- spill file ----------

describe("spill (via runner-independent helper export)", () => {
	test("parse failure spill helper writes 0600 exclusive file", async () => {
		const dir = tmpRoot();
		const path = await writeReplySpill("raw reply text", dir);
		expect(existsSync(path)).toBe(true);
		expect(readFileSync(path, "utf8")).toBe("raw reply text");
		if (process.platform !== "win32") {
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
	});
});

// ---------- config file loading ----------

describe("helperConfigPath / loadHelperConfig", () => {
	test("path precedence", () => {
		expect(helperConfigPath({}, "/home/x")).toBe("/home/x/.omp/agent/better-prompt-config.json");
		expect(helperConfigPath({ PI_CODING_AGENT_DIR: "/a" }, "/home/x")).toBe("/a/better-prompt-config.json");
		expect(helperConfigPath({ PI_CONFIG_DIR: "/c" }, "/home/x")).toBe("/c/agent/better-prompt-config.json");
	});
	test("absent file defaults, valid file parsed, bad shapes refused by path", () => {
		const dir = tmpRoot();
		expect(loadHelperConfig(join(dir, "nope.json")).timeoutMinutes).toBe(20);
		const good = join(dir, "good.json");
		writeFileSync(good, '{"timeout":5}');
		expect(loadHelperConfig(good).timeoutMinutes).toBe(5);
		const bad = join(dir, "bad.json");
		writeFileSync(bad, "{nope");
		expect(() => loadHelperConfig(bad)).toThrow(/bad\.json is not valid JSON/);
		writeFileSync(bad, "[]");
		expect(() => loadHelperConfig(bad)).toThrow(/not a JSON object/);
		writeFileSync(bad, "42");
		expect(() => loadHelperConfig(bad)).toThrow(/not a JSON object/);
	});
	test("parser edges: non-string model/variant, empty array", () => {
		expect(() => parseHelperConfig("[]")).toThrow(/not a JSON object/);
		expect(() => parseHelperConfig('{"model":42}')).toThrow(/invalid "model"/);
		expect(() => parseHelperConfig('{"variant":42}')).toThrow(/valid thinking levels/);
	});
});

// ---------- transcript / normalizer extras ----------

describe("transcript and normalizer extras", () => {
	test("cap break drops oldest and marks omission", () => {
		const msgs: TranscriptMessage[] = Array.from({ length: 30 }, (_, i) => ({
			role: "user" as const,
			text: `msg${i}-` + "x".repeat(5000),
		}));
		const out = buildTranscript(msgs);
		expect(out).toContain("[earlier conversation omitted: transcript cap reached]");
		expect(out).not.toContain("msg0-");
		expect(out).toContain("msg29-");
		expect(out.indexOf("msg28-")).toBeLessThan(out.indexOf("msg29-"));
	});
	test("branch_summary, string content, user file blocks, 12-file cap", () => {
		const out = normalizeBranchEntries([
			{ type: "branch_summary", summary: "earlier work" },
			{ type: "message", message: { role: "user", content: "plain string body" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: Array.from({ length: 15 }, (_, i) => ({
						type: "toolCall",
						name: "read",
						arguments: { path: `f${i}.ts` },
					})),
				},
			},
			{
				type: "message",
				message: { role: "user", content: [{ type: "file", fileName: "attached.ts" }] },
			},
		]);
		expect(out[0]).toEqual({ role: "compaction", text: "earlier work" });
		expect(out[1]).toEqual({ role: "user", text: "plain string body" });
		expect(out[2]?.files).toHaveLength(12);
		expect(out[3]?.files).toEqual(["attached.ts"]);
	});
	test("hasDeepenableContent matrix", () => {
		expect(hasDeepenableContent([{ type: "compaction", summary: "s" }])).toBe(true);
		expect(hasDeepenableContent([{ type: "message", message: { role: "user", content: "hi" } }])).toBe(true);
		expect(
			hasDeepenableContent([{ type: "message", message: { role: "user", content: [{ type: "text", text: "  " }] } }]),
		).toBe(false);
		expect(
			hasDeepenableContent([{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "t" }] } }]),
		).toBe(false);
	});
	test("wrong-nonce reply does not parse", () => {
		const reply = "<improved-prompt-OTHER>\nX\n</improved-prompt-OTHER>";
		expect(() => parseMarkedPrompt(reply, "NONCE")).toThrow(ParseError);
	});
});

// ---------- guard matrix + factory ----------

describe("guard secret matrix", () => {
	function matrixRoot(): string {
		const root = tmpRoot();
		for (const f of [".env.local", ".npmrc", ".netrc", ".pypirc", ".git-credentials", "id_ed25519", "cert.key", "cert.p12", "cert.pfx"]) {
			writeFileSync(join(root, f), "x\n");
		}
		mkdirSync(join(root, ".aws"), { recursive: true });
		writeFileSync(join(root, ".aws/credentials"), "x\n");
		mkdirSync(join(root, ".kube"), { recursive: true });
		writeFileSync(join(root, ".kube/config"), "x\n");
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFileSync(join(root, ".git/config"), "x\n");
		mkdirSync(join(root, ".github/workflows"), { recursive: true });
		writeFileSync(join(root, ".github/workflows/ci.yml"), "x\n");
		writeFileSync(join(root, "ok.ts"), "x\n");
		return root;
	}
	test("secret names blocked on read", () => {
		const root = matrixRoot();
		for (const p of [".env.local", ".npmrc", ".netrc", ".pypirc", ".git-credentials", "id_ed25519", "cert.key", "cert.p12", "cert.pfx", ".aws/credentials", ".kube/config", ".git/config"]) {
			expect(() => guardHelperToolCall("read", { path: p }, root)).toThrow(/secret/);
		}
	});
	test("hidden non-secret: read allowed, grep refused as hidden", () => {
		const root = matrixRoot();
		expect(guardHelperToolCall("read", { path: ".github/workflows/ci.yml" }, root)).toEqual({});
		expect(() => guardHelperToolCall("grep", { pattern: "x", path: ".github/workflows/ci.yml" }, root)).toThrow(/hidden/);
	});
	test("grep re-split shapes refused; existing ! path validated; secret exclusions appended", () => {
		const root = matrixRoot();
		expect(() => guardHelperToolCall("grep", { pattern: "x", path: "ok.ts,cert.key" }, root)).toThrow(/single plain path/);
		expect(() => guardHelperToolCall("grep", { pattern: "x", path: "ok.ts ../outside.txt" }, root)).toThrow(/single plain path/);
		expect(() => guardHelperToolCall("grep", { pattern: "x", path: "!cert.key" }, root)).toThrow(/secret/);
		const revised = guardHelperToolCall("grep", { pattern: "x", path: "ok.ts" }, root);
		const p = String(inputField(revised, "path"));
		expect(p).toContain("!*.pem");
		expect(p).toContain("!id_rsa*");
		expect(p).toContain("!**/.*");
	});
	test("glob secret tail refused; www refused", () => {
		const root = matrixRoot();
		expect(() => guardHelperToolCall("glob", { path: "**/*.pem" }, root)).toThrow(/secret/);
		expect(() => guardHelperToolCall("read", { path: "www.example.com/page" }, root)).toThrow(/inside the project root/);
	});
});

type GuardHandler = (event: unknown, ctx: unknown) => unknown;
function makeGuardPi() {
	const handlers = new Map<string, GuardHandler>();
	const activeTools: string[][] = [];
	const pi = {
		on(event: string, handler: GuardHandler) {
			handlers.set(event, handler);
		},
		async setActiveTools(names: string[]) {
			activeTools.push(names);
		},
	};
	return { pi, handlers, activeTools };
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
	const saved = new Map<string, string | undefined>();
	for (const [k, v] of Object.entries(vars)) {
		saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		await fn();
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

async function captureStderr(fn: () => Promise<void>): Promise<string> {
	const orig = process.stderr.write.bind(process.stderr);
	let out = "";
	process.stderr.write = ((chunk: unknown) => {
		out += String(chunk);
		return true;
	}) as unknown as typeof process.stderr.write;
	try {
		await fn();
	} finally {
		process.stderr.write = orig;
	}
	return out;
}

describe("guard factory", () => {
	test("inert without nonce", async () => {
		await withEnv({ [GUARD_NONCE_ENV]: undefined }, async () => {
			const { pi, handlers } = makeGuardPi();
			(guardFactory as unknown as (p: unknown) => void)(pi);
			expect(handlers.size).toBe(0);
		});
	});
	test("session_start restricts tools then attests", async () => {
		const root = tmpRoot();
		await withEnv({ [GUARD_NONCE_ENV]: "GN", [GUARD_ROOT_ENV]: root }, async () => {
			const { pi, handlers, activeTools } = makeGuardPi();
			(guardFactory as unknown as (p: unknown) => void)(pi);
			const err = await captureStderr(async () => {
				await handlers.get("session_start")?.({}, {});
			});
			expect(activeTools).toEqual([["read", "glob", "grep", "find"]]);
			expect(err).toContain("better-prompt-guard:GN");
			const before = handlers.get("before_agent_start")?.({}, {}) as { systemPrompt?: string } | undefined;
			expect(before?.systemPrompt).toContain("read-only");
		});
	});
	test("fail-closed without root; non-allowlist blocked; glob revision mutates input", async () => {
		await withEnv({ [GUARD_NONCE_ENV]: "GN", [GUARD_ROOT_ENV]: undefined }, async () => {
			const { pi, handlers } = makeGuardPi();
			(guardFactory as unknown as (p: unknown) => void)(pi);
			const r = handlers.get("tool_call")?.({ toolName: "read", input: { path: "x.ts" } }, {}) as { block?: boolean };
			expect(r.block).toBe(true);
		});
		const root = tmpRoot();
		await withEnv({ [GUARD_NONCE_ENV]: "GN", [GUARD_ROOT_ENV]: root }, async () => {
			const { pi, handlers } = makeGuardPi();
			(guardFactory as unknown as (p: unknown) => void)(pi);
			const toolCall = handlers.get("tool_call");
			expect((toolCall?.({ toolName: "bash", input: {} }, {}) as { block?: boolean }).block).toBe(true);
			const input: Record<string, unknown> = { path: "src/**/*.ts" };
			const r = toolCall?.({ toolName: "glob", input }, {}) as { input?: Record<string, unknown> };
			expect(r.input?.hidden).toBe(false);
			expect(input.hidden).toBe(false);
		});
	});
	test("tool_result truncation respects per-result and total caps", async () => {
		const root = tmpRoot();
		await withEnv(
			{
				[GUARD_NONCE_ENV]: "GN",
				[GUARD_ROOT_ENV]: root,
				[GUARD_TOOL_RESULT_MAX_CHARS_ENV]: "2000",
				[GUARD_TOOL_RESULT_TOTAL_CHARS_ENV]: "3000",
			},
			async () => {
				const { pi, handlers } = makeGuardPi();
				(guardFactory as unknown as (p: unknown) => void)(pi);
				const toolResult = handlers.get("tool_result");
				const first = toolResult?.(
					{ content: [{ type: "text", text: `HEAD${"x".repeat(5_000)}TAIL` }] },
					{},
				) as { content?: Array<{ text?: string }> } | undefined;
				const firstText = first?.content?.[0]?.text ?? "";
				expect(firstText.length).toBeLessThanOrEqual(2_000);
				expect(firstText).toContain("HEAD");
				expect(firstText).toContain("TAIL");
				expect(firstText).toContain("middle omitted");
				const second = toolResult?.({ content: [{ type: "text", text: "y".repeat(5_000) }] }, {}) as
					| { content?: Array<{ text?: string }> }
					| undefined;
				const secondText = second?.content?.[0]?.text ?? "";
				expect(secondText.length).toBeLessThanOrEqual(3_000 - firstText.length);
				const third = toolResult?.({ content: [{ type: "text", text: "z".repeat(5_000) }] }, {}) as
					| { content?: Array<{ text?: string }> }
					| undefined;
				expect(third?.content?.[0]?.text).toContain("tool result omitted");
			},
		);
	});
	test("tool_result untouched when caps are unset", async () => {
		const root = tmpRoot();
		await withEnv(
			{
				[GUARD_NONCE_ENV]: "GN",
				[GUARD_ROOT_ENV]: root,
				[GUARD_TOOL_RESULT_MAX_CHARS_ENV]: undefined,
				[GUARD_TOOL_RESULT_TOTAL_CHARS_ENV]: undefined,
			},
			async () => {
				const { pi, handlers } = makeGuardPi();
				(guardFactory as unknown as (p: unknown) => void)(pi);
				const r = handlers.get("tool_result")?.(
					{ content: [{ type: "text", text: "x".repeat(5_000) }] },
					{},
				);
				expect(r).toBeUndefined();
			},
		);
	});
});

// ---------- runner spawn contract / faults ----------

describe("runner spawn contract", () => {
	test("argv/env/cwd/stdin captured; sentinel env excluded", async () => {
		const seen: { args?: string[]; cwd?: string; detached?: boolean; env?: Record<string, string> } = {};
		let stdinText = "";
		const spawnImpl: SpawnImpl = (_cmd, args, opts) => {
			seen.args = args;
			seen.cwd = opts.cwd;
			seen.detached = opts.detached;
			seen.env = opts.env;
			const child = new FakeChild(() => {});
			child.stdin.on("data", (d: Buffer) => {
				stdinText += String(d);
			});
			child.stdin.on("end", () => {
				child.writeErr(`better-prompt-guard:${opts.env[GUARD_NONCE_ENV]}\n`);
				child.writeOut("OK");
				child.finish(0);
			});
			return child;
		};
		const prev = process.env.BP_SENTINEL_SECRET;
		process.env.BP_SENTINEL_SECRET = "leak-me-not";
		try {
			const runner = createHelperRunner(spawnImpl);
			const r = await runner.runHelper({
				...baseOpts,
				thinkingLevel: "high",
				guardPath: "/abs/guard.ts",
				toolResultMaxChars: 12_000,
				toolResultTotalChars: 20_000,
				task: "THE TASK",
			});
			expect(r.kind).toBe("completed");
		} finally {
			if (prev === undefined) delete process.env.BP_SENTINEL_SECRET;
			else process.env.BP_SENTINEL_SECRET = prev;
		}
		expect(seen.args).toContain("--thinking");
		expect(seen.args).toContain("high");
		expect(seen.args).toContain("20m");
		expect(seen.args).toContain("/abs/guard.ts");
		const toolsIdx = (seen.args ?? []).indexOf("--tools");
		expect((seen.args ?? [])[toolsIdx + 1]).toBe("read,glob,grep,find");
		expect(seen.cwd).toBe("/tmp");
		expect(seen.detached).toBe(true);
		expect(seen.env?.[GUARD_NONCE_ENV]).toBe("NONCE");
		expect(seen.env?.[GUARD_TOOL_RESULT_MAX_CHARS_ENV]).toBe("12000");
		expect(seen.env?.[GUARD_TOOL_RESULT_TOTAL_CHARS_ENV]).toBe("20000");
		expect(seen.env?.PATH).toBeTruthy();
		expect(seen.env?.BP_SENTINEL_SECRET).toBeUndefined();
		expect(stdinText).toContain("THE TASK");
	});
	test("stdin error settles spawn-error instead of crashing", async () => {
		const runner = createHelperRunner(() => {
			const c = new FakeChild(() => {});
			queueMicrotask(() => c.stdin.emit("error", new Error("EPIPE")));
			return c;
		});
		const r = await runner.runHelper({ ...baseOpts });
		expect(r.kind).toBe("spawn-error");
	});
	test("data arriving after exit but before close is included", async () => {
		const runner = createHelperRunner(
			() =>
				new FakeChild((c) => {
					c.writeErr("better-prompt-guard:NONCE\n");
					c.emit("exit", 0, null);
					c.writeOut("LATE");
					c.finish(0);
				}),
		);
		const r = await runner.runHelper({ ...baseOpts });
		expect(r).toMatchObject({ kind: "completed", stdout: "LATE" });
	});
	test("stdout overflow fails spawn-error and kills", async () => {
		let child: FakeChild | undefined;
		const runner = createHelperRunner(() => {
			child = new FakeChild((c) => {
				c.stdout.write("x".repeat(8 * 1024 * 1024 + 16));
			});
			return child;
		});
		const r = await runner.runHelper({ ...baseOpts, killGraceMs: 10 });
		expect(r.kind).toBe("spawn-error");
		if (r.kind === "spawn-error") expect(r.message).toContain("size cap");
		expect(child?.kills).toContain("SIGTERM");
	});
});

// ---------- spill uniqueness / failure ----------

describe("spill extras", () => {
	test("two spills distinct, contents intact", async () => {
		const dir = tmpRoot();
		const a = await writeReplySpill("first", dir);
		const b = await writeReplySpill("second", dir);
		expect(a).not.toBe(b);
		expect(readFileSync(a, "utf8")).toBe("first");
		expect(readFileSync(b, "utf8")).toBe("second");
	});
	test("unwritable spill dir rejects", async () => {
		const dir = tmpRoot();
		const filePath = join(dir, "afile");
		writeFileSync(filePath, "x");
		await expect(writeReplySpill("data", filePath)).rejects.toThrow();
	});
});

// ---------- handler gates + job lifecycle ----------

interface FakeJob {
	signal: AbortSignal;
	reportProgress: (t: string) => void;
}

function makeOkSpawn() {
	return (_cmd: string, _args: string[], opts: { env: Record<string, string> }): FakeChild => {
		const c = new FakeChild(() => {});
		let taskText = "";
		c.stdin.on("data", (d: Buffer) => {
			taskText += String(d);
		});
		c.stdin.on("end", () => {
			const m = /<improved-prompt-([0-9a-f-]+)>/.exec(taskText);
			const nonce = m?.[1] ?? "none";
			c.writeErr(`better-prompt-guard:${opts.env[GUARD_NONCE_ENV]}\n`);
			c.writeOut(`<improved-prompt-${nonce}>\nimproved text here\n</improved-prompt-${nonce}>`);
			c.finish(0);
		});
		return c;
	};
}

function makeHarness(editorResult: () => Promise<string | undefined>, spawnImpl: SpawnImpl = makeOkSpawn()) {
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const sent: { content: string; opts?: unknown }[] = [];
	const notices: { text: string; level?: string }[] = [];
	let jobFn: ((job: FakeJob) => Promise<string>) | undefined;
	let idle = true;
	let cancelResult: unknown = true;
	const cancelCalls: string[] = [];
	const pi = {
		registerCommand(name: string, def: { handler: (a: string, c: unknown) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		on() {},
		sendUserMessage(content: string, opts?: unknown) {
			sent.push({ content, opts });
		},
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: tmpRoot(),
		isIdle: () => idle,
		ui: {
			notify: (text: string, level?: string) => {
				notices.push({ text, level });
			},
			editor: async (_t: string, _i?: string) => editorResult(),
		},
		models: {
			current: () => ({ provider: "p", id: "m" }),
			resolve: (s: string) =>
				s === "@prompter" ? { provider: "role-p", id: "role-m" } : { provider: "p", id: "m" },
		},
		sessionManager: {
			getSessionId: () => "sess1",
			getBranch: () => [
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "hello task" }] } },
			],
		},
		startAsyncJob: (_label: string, fn: (job: FakeJob) => Promise<string>) => {
			jobFn = fn;
			return "job-1";
		},
		cancelAsyncJob: (id: string) => {
			cancelCalls.push(id);
			return cancelResult;
		},
	};
	const factory = extensionFactory as unknown as (p: unknown, d?: unknown) => void;
	factory(pi, { spawnImpl });
	return {
		commands,
		sent,
		notices,
		ctx,
		setIdle(v: boolean) {
			idle = v;
		},
		setCancelResult(v: unknown) {
			cancelResult = v;
		},
		cancelCalls,
		getJobFn: () => jobFn,
		runJob(signal?: AbortSignal) {
			if (!jobFn) throw new Error("no job registered");
			return jobFn({ signal: signal ?? new AbortController().signal, reportProgress: () => {} });
		},
	};
}

const userCtx = { type: "message", message: { role: "user", content: [{ type: "text", text: "hello task" }] } };

describe("handler gates", () => {
	test("no-UI refusal goes to stderr, no job", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "x");
			const ctx = { ...h.ctx, mode: "print", hasUI: false };
			const err = await captureStderr(async () => {
				await h.commands.get("better-prompt")?.("do it", ctx);
			});
			expect(err).toContain("needs an interactive UI");
			expect(h.getJobFn()).toBeUndefined();
		});
	});
	test("streaming and no-input refusals; whitespace args with history passes", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "x");
			h.setIdle(false);
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			expect(h.notices.some((n) => n.text.includes("agent is busy"))).toBe(true);
			h.setIdle(true);
			const emptyCtx = { ...h.ctx, sessionManager: { getSessionId: () => "sess1", getBranch: () => [] } };
			await h.commands.get("better-prompt")?.("   ", emptyCtx);
			expect(h.notices.some((n) => n.text.includes("no task to deepen"))).toBe(true);
			await h.commands.get("better-prompt")?.("   ", h.ctx);
			expect(h.getJobFn()).toBeDefined();
		});
	});
	test("second invocation while active refused busy", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "x");
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.commands.get("better-prompt")?.("again", h.ctx);
			expect(h.notices.some((n) => n.text.includes("already active"))).toBe(true);
		});
	});
	test("missing startAsyncJob refuses and clears busy", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "x");
			const ctx = { ...h.ctx, startAsyncJob: undefined };
			await h.commands.get("better-prompt")?.("do it", ctx);
			expect(h.notices.some((n) => n.text.includes("background jobs are unavailable"))).toBe(true);
			await h.commands.get("better-prompt-cancel")?.("", ctx);
			expect(h.notices.some((n) => n.text.includes("no run is active"))).toBe(true);
		});
	});
});

describe("job lifecycle", () => {
	test("idle accept sends verbatim and returns empty", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "edited final text");
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			const ret = await h.runJob();
			expect(ret).toBe("");
			expect(h.sent).toEqual([{ content: "edited final text", opts: undefined }]);
			expect(h.notices.some((n) => n.text === "better-prompt: sent.")).toBe(true);
		});
	});
	test("Esc discards; whitespace edit discards with corrected wording", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h1 = makeHarness(async () => undefined);
			await h1.commands.get("better-prompt")?.("do it", h1.ctx);
			await h1.runJob();
			expect(h1.sent).toEqual([]);
			expect(h1.notices.some((n) => n.text.includes("discarded"))).toBe(true);
			const h2 = makeHarness(async () => "   ");
			await h2.commands.get("better-prompt")?.("do it", h2.ctx);
			await h2.runJob();
			expect(h2.sent).toEqual([]);
			expect(h2.notices.some((n) => n.text.includes("draft was discarded"))).toBe(true);
		});
	});
	test("busy at send queues followUp", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let calls = 0;
			const h = makeHarness(async () => {
				calls++;
				h.setIdle(false);
				return "edited";
			});
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.runJob();
			expect(calls).toBe(1);
			expect(h.sent[0]?.opts).toEqual({ deliverAs: "followUp" });
			expect(h.notices.some((n) => n.text.includes("queued as a follow-up"))).toBe(true);
		});
	});
	test("abort during editor prevents send", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const ac = new AbortController();
			const h = makeHarness(async () => {
				ac.abort();
				return "edited";
			});
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.runJob(ac.signal);
			expect(h.sent).toEqual([]);
			expect(h.notices.some((n) => n.text.includes("helper was stopped"))).toBe(true);
		});
	});
	test("cancel handler: none active, success silent, failure warns", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "x");
			await h.commands.get("better-prompt-cancel")?.("", h.ctx);
			expect(h.notices.some((n) => n.text.includes("no run is active"))).toBe(true);
			h.notices.length = 0;
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.commands.get("better-prompt-cancel")?.("", h.ctx);
			expect(h.cancelCalls).toEqual(["job-1"]);
			expect(h.notices).toEqual([]);
			h.setCancelResult(false);
			await h.commands.get("better-prompt-cancel")?.("", h.ctx);
			expect(h.notices.some((n) => n.text.includes("no run is active"))).toBe(true);
		});
	});
});

describe("format retry", () => {
	test("commentary-only first reply retries once and then sends", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let spawnCount = 0;
			const seqSpawn: SpawnImpl = (_cmd, _args, opts) => {
				spawnCount++;
				const first = spawnCount === 1;
				const c = new FakeChild(() => {});
				let taskText = "";
				c.stdin.on("data", (d: Buffer) => {
					taskText += String(d);
				});
				c.stdin.on("end", () => {
					c.writeErr(`better-prompt-guard:${opts.env[GUARD_NONCE_ENV]}\n`);
					if (first) {
						c.writeOut("Verified things. Checking the next thing.");
					} else {
						const m = /<improved-prompt-([0-9a-f-]+)>/.exec(taskText);
						const nonce = m?.[1] ?? "none";
						expect(taskText).toContain("## Correction");
						c.writeOut(`<improved-prompt-${nonce}>\nsecond attempt text\n</improved-prompt-${nonce}>`);
					}
					c.finish(0);
				});
				return c;
			};
			const h = makeHarness(async () => "final edited", seqSpawn);
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			const ret = await h.runJob();
			expect(ret).toBe("");
			expect(spawnCount).toBe(2);
			expect(h.sent).toEqual([{ content: "final edited", opts: undefined }]);
		});
	});
});

describe("session model preference and progress overlay", () => {
	test("Prompter role wins over ctx.model and models.current() for the helper --model flag", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let seenArgs: string[] = [];
			const ok = makeOkSpawn();
			const capturing: SpawnImpl = (cmd, args, opts) => {
				seenArgs = args;
				return ok(cmd, args, opts);
			};
			const h = makeHarness(async () => "edited", capturing);
			const rec = h.ctx as unknown as Record<string, unknown>;
			rec.model = { provider: "session-p", id: "session-m" };
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.runJob();
			const modelIdx = seenArgs.indexOf("--model");
			expect(seenArgs[modelIdx + 1]).toBe("role-p/role-m");
		});
	});
	test("overlay opens with status, Esc closes view once, run still sends", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const h = makeHarness(async () => "edited text");
			type Rows = { render: (w: number) => string[]; handleInput: (d: string) => boolean };
			let rows: Rows | undefined;
			let overlayOpt: unknown;
			let doneCalls = 0;
			const opened = Promise.withResolvers<void>();
			const uiRec = h.ctx.ui as unknown as Record<string, unknown>;
			let customCalls = 0;
			uiRec.custom = (factory: unknown, opts: unknown) => {
				customCalls++;
				overlayOpt = opts;
				const f = factory as (
					ui: unknown,
					theme: unknown,
					kb: unknown,
					done: (v?: unknown) => void,
				) => Rows;
				if (customCalls === 1) {
					const closed = Promise.withResolvers<unknown>();
					rows = f({ requestRender: () => {} }, {}, {}, () => {
						doneCalls++;
						closed.resolve(undefined);
					});
					opened.resolve();
					return closed.promise;
				}
				const closed2 = Promise.withResolvers<unknown>();
				f({ requestRender: () => {} }, {}, {}, (v?: unknown) => closed2.resolve(v));
				closed2.resolve("edited text");
				return closed2.promise;
			};
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			const jobPromise = h.runJob();
			// wait until the job has opened the overlay (factory invoked)
			await opened.promise;
			expect(overlayOpt).toEqual({ overlay: true });
			expect(rows).toBeDefined();
			const rendered = (rows as Rows).render(90).join("\n");
			expect(rendered).toContain("better-prompt");
			expect(rendered).toContain("helper running");
			expect(rendered).toContain("role-p/role-m");
			(rows as Rows).handleInput("\x1b");
			expect(doneCalls).toBe(1);
			const ret = await jobPromise;
			expect(ret).toBe("");
			expect(doneCalls).toBe(1);
			expect(h.sent).toEqual([{ content: "edited text", opts: undefined }]);
		});
	});
	test("runner onStderr receives helper stderr chunks", async () => {
		const seen: string[] = [];
		const runner = createHelperRunner(
			() =>
				new FakeChild((c) => {
					c.writeErr("better-prompt-guard:NONCE\nprogress line\n");
					c.writeOut("OK");
					c.finish(0);
				}),
		);
		const r = await runner.runHelper({ ...baseOpts, onStderr: (t) => seen.push(t) });
		expect(r.kind).toBe("completed");
		expect(seen.join("")).toContain("progress line");
	});
});

describe("review editor pure functions", () => {
	test("wrapLines word-wraps, hard-breaks long words, tracks starts", () => {
		const w = wrapLines("hello world foo", 5);
		expect(w.lines.join("")).toBe("hello world foo");
		expect(w.starts).toEqual([0, 6, 12]);
		expect(wrapLines("abcdefghij", 4).lines).toEqual(["abcd", "efgh", "ij"]);
		expect(wrapLines("a\n\nb", 10)).toEqual({ lines: ["a", "", "b"], starts: [0, 2, 3] });
	});
	test("handleEditorInput: insert, paste, backspace, moves, submit, discard", () => {
		const s0 = { text: "abcd\nefgh", cursor: 0 };
		expect(handleEditorInput(s0, "X", 10).state).toEqual({ text: "Xabcd\nefgh", cursor: 1 });
		expect(handleEditorInput(s0, "p\nq", 10).state).toEqual({ text: "p\nqabcd\nefgh", cursor: 3 });
		expect(handleEditorInput({ text: "abc", cursor: 2 }, "\x7f", 10).state).toEqual({ text: "ac", cursor: 1 });
		expect(handleEditorInput({ text: "abc", cursor: 1 }, "\x1b[3~", 10).state).toEqual({ text: "ac", cursor: 1 });
		expect(handleEditorInput(s0, "\r", 10).state).toEqual({ text: "\nabcd\nefgh", cursor: 1 });
		const down = handleEditorInput({ text: s0.text, cursor: 2 }, "\x1b[B", 10);
		expect(down.state.cursor).toBe(7);
		const pg = handleEditorInput({ text: s0.text, cursor: 0 }, "\x1b[6~", 10, 1);
		expect(pg.state.cursor).toBe(5);
		expect(handleEditorInput(s0, "\x11", 10).action).toBe("submit");
		expect(handleEditorInput(s0, "\x1b", 10).action).toBe("discard");
		expect(handleEditorInput(s0, "\x1b[Z", 10).action).toBe("none");
	});
});

describe("review editor overlay integration", () => {
	test("long prompt scrolls with PgDn and submits edited text", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			const longSpawn: SpawnImpl = (_cmd, _args, opts) => {
				const c = new FakeChild(() => {});
				let taskText = "";
				c.stdin.on("data", (d: Buffer) => {
					taskText += String(d);
				});
				c.stdin.on("end", () => {
					const m = /<improved-prompt-([0-9a-f-]+)>/.exec(taskText);
					const nonce = m?.[1] ?? "none";
					c.writeErr(`better-prompt-guard:${opts.env[GUARD_NONCE_ENV]}\n`);
					const body = Array.from({ length: 30 }, (_, i) => `line-${String(i + 1).padStart(3, "0")} filler`).join("\n");
					c.writeOut(`<improved-prompt-${nonce}>\n${body}\n</improved-prompt-${nonce}>`);
					c.finish(0);
				});
				return c;
			};
			type Rows = { render: (w: number) => string[]; handleInput: (d: string) => boolean };
			let rows: Rows | undefined;
			const opened = Promise.withResolvers<void>();
			const doneRes = Promise.withResolvers<unknown>();
			const h = makeHarness(async () => "unused-editor-result", longSpawn);
			const uiRec = h.ctx.ui as unknown as Record<string, unknown>;
			let customCalls = 0;
			uiRec.custom = (factory: unknown, _opts: unknown) => {
				customCalls++;
				const f = factory as (
					ui: unknown,
					theme: unknown,
					kb: unknown,
					done: (v?: unknown) => void,
				) => Rows;
				if (customCalls === 1) {
					// progress overlay widget: render once, never done via test
					f({ requestRender: () => {} }, {}, {}, () => {});
					return Promise.resolve(undefined);
				}
				rows = f(
					{ requestRender: () => {}, size: () => ({ rows: 14, cols: 60 }) },
					{},
					{},
					(v?: unknown) => doneRes.resolve(v),
				);
				opened.resolve();
				return doneRes.promise;
			};
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			const jobPromise = h.runJob();
			await opened.promise;
			const clean = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
			const r1 = clean((rows as Rows).render(60).join("\n"));
			expect(r1).toContain("line-001");
			expect(r1).not.toContain("line-030");
			(rows as Rows).handleInput("\x1b[6~");
			(rows as Rows).handleInput("\x1b[6~");
			(rows as Rows).handleInput("\x1b[6~");
			(rows as Rows).handleInput("\x1b[6~");
			(rows as Rows).handleInput("\x1b[6~");
			const r2 = clean((rows as Rows).render(60).join("\n"));
			expect(r2).toContain("line-030");
			(rows as Rows).handleInput("Z");
			(rows as Rows).handleInput("\x11");
			const ret = await jobPromise;
			expect(ret).toBe("");
			expect(h.sent).toHaveLength(1);
			const sentText = h.sent[0]?.content ?? "";
			expect(sentText).toContain("line-030");
			expect(sentText).toContain("Z");
		});
	});
});

describe("resolveHelperModelSpec", () => {
	const cfg = { timeoutMinutes: 20 };
	test("config model wins and is validated through resolve", () => {
		const ctx = {
			model: { provider: "sess", id: "s1" },
			models: {
				current: () => ({ provider: "def", id: "d1" }),
				resolve: (s: string) => (s === "cfg/c1" ? { provider: "cfg", id: "c1" } : { provider: "role", id: "r1" }),
			},
		};
		expect(resolveHelperModelSpec(ctx, { ...cfg, model: { providerID: "cfg", id: "c1" } })).toBe("cfg/c1");
	});
	test("config model not found yields undefined", () => {
		const ctx = { models: { current: () => ({ provider: "def", id: "d1" }), resolve: () => undefined } };
		expect(resolveHelperModelSpec(ctx, { ...cfg, model: { providerID: "cfg", id: "gone" } })).toBeUndefined();
	});
	test("Prompter role wins over session and default models", () => {
		const ctx = {
			model: { provider: "sess", id: "s1" },
			models: {
				current: () => ({ provider: "def", id: "d1" }),
				resolve: (s: string) => (s === "@prompter" ? { provider: "role", id: "r1" } : undefined),
			},
		};
		expect(resolveHelperModelSpec(ctx, cfg)).toBe("role/r1");
	});
	test("falls back to session model, then default, then undefined", () => {
		const base = {
			models: {
				current: () => ({ provider: "def", id: "d1" }),
				resolve: () => undefined,
			},
		};
		expect(resolveHelperModelSpec({ ...base, model: { provider: "sess", id: "s1" } }, cfg)).toBe("sess/s1");
		expect(resolveHelperModelSpec({ ...base }, cfg)).toBe("def/d1");
		expect(resolveHelperModelSpec({ models: { current: () => undefined } }, cfg)).toBeUndefined();
	});
	test("resolveHelperModel preserves contextWindow and maxTokens for budgeting", () => {
		const ctx = {
			models: {
				current: () => ({ provider: "def", id: "d1", contextWindow: 500_000, maxTokens: 128_000 }),
				resolve: (spec: string) =>
					spec === "@prompter"
						? { provider: "chatgpt-web", id: "gpt-6-2-instant", contextWindow: 41_000, maxTokens: 16_384 }
						: undefined,
			},
		};
		expect(resolveHelperModel(ctx, cfg)).toEqual({
			spec: "chatgpt-web/gpt-6-2-instant",
			contextWindow: 41_000,
			maxTokens: 16_384,
		});
	});
});

describe("Prompter fallback integration", () => {
	test("resolved contextWindow caps transcript and passes tool-result budgets to guard", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let seenEnv: Record<string, string> | undefined;
			let stdinText = "";
			const ok = makeOkSpawn();
			const capturing: SpawnImpl = (cmd, args, opts) => {
				seenEnv = opts.env;
				const child = ok(cmd, args, opts);
				child.stdin.on("data", (d: Buffer) => {
					stdinText += String(d);
				});
				return child;
			};
			const h = makeHarness(async () => "edited", capturing);
			const modelsRec = h.ctx.models as unknown as Record<string, unknown>;
			modelsRec.resolve = (spec: string) =>
				spec === "@prompter"
					? { provider: "chatgpt-web", id: "gpt-6-2-instant", contextWindow: 41_000, maxTokens: 16_384 }
					: undefined;
			const messages = Array.from({ length: 500 }, (_, i) => ({
				type: "message",
				message: { role: "user", content: [{ type: "text", text: `${i}:${"x".repeat(1_000)}` }] },
			}));
			h.ctx.sessionManager.getBranch = () => messages;
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.runJob();
			expect(stdinText.length).toBeGreaterThan(60_000);
			expect(stdinText.length).toBeLessThan(80_000);
			expect(seenEnv?.[GUARD_TOOL_RESULT_MAX_CHARS_ENV]).toBe("12915");
			expect(seenEnv?.[GUARD_TOOL_RESULT_TOTAL_CHARS_ENV]).toBe("21525");
		});
	});
	test("unresolvable Prompter role falls back to ctx.model", async () => {
		const agentDir = tmpRoot();
		await withEnv({ PI_CODING_AGENT_DIR: agentDir }, async () => {
			let seenArgs: string[] = [];
			const ok = makeOkSpawn();
			const capturing: SpawnImpl = (cmd, args, opts) => {
				seenArgs = args;
				return ok(cmd, args, opts);
			};
			const h = makeHarness(async () => "edited", capturing);
			const rec = h.ctx as unknown as Record<string, unknown>;
			rec.model = { provider: "session-p", id: "session-m" };
			const modelsRec = h.ctx.models as unknown as Record<string, unknown>;
			modelsRec.resolve = (s: string) => (s === "@prompter" ? undefined : { provider: "p", id: "m" });
			await h.commands.get("better-prompt")?.("do it", h.ctx);
			await h.runJob();
			const modelIdx = seenArgs.indexOf("--model");
			expect(seenArgs[modelIdx + 1]).toBe("session-p/session-m");
		});
	});
});

describe("HELPER_TEXT boundaries", () => {
	test("rewrite-only contract: no solving, diagnosing, or deciding for the user", () => {
		expect(HELPER_TEXT).toContain("Boundaries: rewrite, never solve");
		expect(HELPER_TEXT).toContain("Never solve, diagnose, or design the fix yourself");
		expect(HELPER_TEXT).toContain("Make no decisions I did not make");
		expect(HELPER_TEXT).toContain("Treat the conversation as intent context only");
		expect(HELPER_TEXT).toContain("you may not supply the evidence or the answers");
		expect(HELPER_TEXT).toContain("reasoning that leaked in");
	});
});
