import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type {
	AgentEndEvent,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUIContext,
	SessionBeforeTreeEvent,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	computeBranchTarget,
	getRefusalMode,
	registerRetryAfterRefusal,
	shouldHandleRefusal,
	supportsCommandDispatch,
} from "../src/retry-refusal.ts";
import {
	createFakePi,
	fakeCommandContext,
	fakeContext,
	fakeUI,
} from "./helpers/fake-pi.ts";
import type { FakePi, HandlerRegistry } from "./helpers/fake-pi.ts";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type ToolCall = { id: string; name: string };

function appendUser(session: SessionManager, content: string): string {
	return session.appendMessage({
		role: "user",
		content,
		timestamp: Date.now(),
	});
}

function appendToolCalls(
	session: SessionManager,
	calls: Array<ToolCall>,
	text?: string,
): string {
	return session.appendMessage({
		role: "assistant",
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...calls.map((call) => ({
				type: "toolCall" as const,
				id: call.id,
				name: call.name,
				arguments: {},
			})),
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-fable-5",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
}

function appendToolResult(
	session: SessionManager,
	call: ToolCall,
	text: string,
): string {
	return session.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	});
}

/** A session with one user prompt and one completed tool batch. */
function makeToolBatchSession(): SessionManager {
	const session = SessionManager.inMemory();
	appendUser(session, "Do the task");
	const call = { id: "t1", name: "read" };
	appendToolCalls(session, [call]);
	appendToolResult(session, call, "file contents");
	return session;
}

/** The role of a message entry; fails for any other entry. */
function messageRole(entry: SessionEntry | undefined): string {
	expect(entry?.type).toBe("message");
	if (entry?.type !== "message") {
		throw new Error(`expected a message entry, got ${entry?.type}`);
	}
	return entry.message.role;
}

function leafIdOf(session: SessionManager): string {
	const leafId = session.getLeafId();
	if (leafId === null) {
		throw new Error("the session has no leaf");
	}
	return leafId;
}

function lastEntryId(entries: Array<SessionEntry>): string {
	const last = entries.at(-1);
	if (!last) {
		throw new Error("the session has no entries");
	}
	return last.id;
}

let savedMode: string | undefined;
beforeEach(() => {
	savedMode = process.env.PI_CLAUDE_AUTH_REFUSAL_MODE;
	delete process.env.PI_CLAUDE_AUTH_REFUSAL_MODE;
});
afterEach(() => {
	if (savedMode === undefined) {
		delete process.env.PI_CLAUDE_AUTH_REFUSAL_MODE;
	} else {
		process.env.PI_CLAUDE_AUTH_REFUSAL_MODE = savedMode;
	}
});

// A ModelRegistry needs a runtime; one offline runtime serves every harness.
let runtimeDir: string;
let modelRuntime: ModelRuntime;
beforeAll(async () => {
	runtimeDir = mkdtempSync(join(tmpdir(), "pi-claude-auth-refusal-models-"));
	modelRuntime = await ModelRuntime.create({
		authPath: join(runtimeDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(runtimeDir, "models-store.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
});
afterAll(() => {
	rmSync(runtimeDir, { recursive: true, force: true });
});

/** A real ModelRegistry whose lookups answer from a fixed model list. */
class FixedModelRegistry extends ModelRegistry {
	constructor(
		runtime: ModelRuntime,
		private readonly fixedModels: Array<Model<Api>>,
	) {
		super(runtime);
	}

	override find(provider: string, modelId: string): Model<Api> | undefined {
		return this.fixedModels.find(
			(model) => model.provider === provider && model.id === modelId,
		);
	}
}

function anthropicModel(id: string, name: string): Model<Api> {
	return {
		id,
		name,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	};
}

const fableRefusal = {
	role: "assistant",
	provider: "anthropic",
	model: "claude-fable-5",
	stopReason: "error",
	errorMessage: "The request was blocked by a safety classifier",
} as const;

/** A complete assistant message as pi stores it, built from refusal fields. */
function assistantMessage(
	fields: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		...fableRefusal,
		content: [],
		api: "anthropic-messages",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
		...fields,
	};
}

// The exact error pi-ai throws when an Anthropic fallback block arrives after
// output has started (pi-ai dist/api/anthropic-messages.js).
const MID_OUTPUT_FALLBACK_ERROR =
	"Anthropic performed an unsupported mid-output model fallback";

interface HarnessOptions {
	action?: "continue" | "edit";
	mode?: "tui" | "rpc" | "json" | "print";
	editorDraft?: string;
	piVersion?: string;
	/** Simulate another extension owning the bare command name (pi renames
	 * duplicates with numeric suffixes, breaking bare-name dispatch). */
	commandNameCollision?: boolean;
	session?: SessionManager;
	trigger?: "toolResult" | "user";
	setupSession?: (session: SessionManager) => void;
}

/** The harness session: the caller's setup, or a prompt plus one tool batch. */
function harnessSession(options: HarnessOptions): SessionManager {
	const session = options.session ?? SessionManager.inMemory();
	if (options.setupSession) {
		options.setupSession(session);
		return session;
	}
	appendUser(session, "Do the task");
	if (options.trigger !== "user") {
		const call = { id: "t1", name: "read" };
		appendToolCalls(session, [call]);
		appendToolResult(session, call, "binary contents");
	}
	return session;
}

/** The menu choice for the configured action; undefined cancels the menu. */
function menuChoice(
	action: HarnessOptions["action"],
	choices: Array<string>,
): string | undefined {
	if (action === "continue") {
		return choices[0];
	}
	return action === "edit" ? choices[1] : undefined;
}

/** True when a session_before_tree result cancels the navigation. */
function cancelsNavigation(result: unknown): boolean {
	return (
		typeof result === "object" &&
		result !== null &&
		"cancel" in result &&
		Boolean(result.cancel)
	);
}

/**
 * Where pi's tree navigation moves the leaf: user and custom messages lift
 * their text to the editor and rewind to their parent; anything else becomes
 * the leaf.
 */
function navigationTarget(
	entry: SessionEntry,
	targetId: string,
): { newLeafId: string | null; editorText?: string } {
	const lifts =
		(entry.type === "message" && entry.message.role === "user") ||
		entry.type === "custom_message";
	return lifts
		? { newLeafId: entry.parentId, editorText: "" }
		: { newLeafId: targetId };
}

function moveLeaf(session: SessionManager, newLeafId: string | null): void {
	if (newLeafId === null) {
		session.resetLeaf();
	} else {
		session.branch(newLeafId);
	}
}

/**
 * Fake pi session around the real refusal handler: a typed fake ExtensionAPI,
 * event and command contexts, and a real SessionManager. It records what the
 * extension asks pi to do.
 */
class RefusalHarness {
	readonly appendedEntries: Array<{ customType: string; data: unknown }> = [];
	readonly notifications: Array<{ message: string; kind?: string }> = [];
	readonly sentMessages: Array<{ message: unknown; options: unknown }> = [];
	readonly sentUserMessages: Array<{ text: string; options: unknown }> = [];
	readonly editorValues: Array<string> = [];
	readonly selectedModels: Array<Model<Api>> = [];
	readonly navigateTreeCalls: Array<{ targetId: string }> = [];
	readonly menuTitles: Array<string> = [];
	readonly refusedModel = anthropicModel("claude-fable-5", "Claude Fable 5");
	readonly fallbackModel = anthropicModel("claude-opus-4-8", "Claude Opus 4.8");
	readonly session: SessionManager;
	readonly triggerId: string;
	readonly pi: FakePi;
	readonly ctx: ExtensionContext;
	readonly commandCtx: ExtensionCommandContext;
	private readonly dispatches: Array<Promise<void>> = [];
	private editorText: string;
	private idleGateOpen = true;
	private idleWaiters: Array<() => void> = [];

	constructor(private readonly options: HarnessOptions) {
		this.editorText = options.editorDraft ?? "";
		this.session = harnessSession(options);
		this.triggerId = leafIdOf(this.session);
		this.pi = this.createPi();
		const mode = options.mode ?? "tui";
		const parts = {
			mode,
			hasUI: mode === "tui" || mode === "rpc",
			model: this.refusedModel,
			modelRegistry: new FixedModelRegistry(modelRuntime, [
				this.fallbackModel,
				this.refusedModel,
			]),
			sessionManager: this.session,
			ui: this.createUI(),
		};
		this.ctx = fakeContext(parts);
		this.commandCtx = fakeCommandContext({
			...parts,
			waitForIdle: () => this.waitForIdle(),
			navigateTree: (targetId) => this.navigateTree(targetId),
		});
		registerRetryAfterRefusal(this.pi.api, {
			piVersion: options.piVersion ?? "0.84.2",
		});
	}

	get handlers(): HandlerRegistry {
		return this.pi.handlers;
	}

	get commands(): FakePi["commands"] {
		return this.pi.commands;
	}

	get menuCalls(): number {
		return this.menuTitles.length;
	}

	blockIdle(): void {
		this.idleGateOpen = false;
	}

	releaseIdle(): void {
		this.idleGateOpen = true;
		for (const resolve of this.idleWaiters) {
			resolve();
		}
		this.idleWaiters = [];
	}

	/** Wait for every command the extension dispatched. */
	async settle(): Promise<void> {
		await Promise.all(this.dispatches);
	}

	/** Fire agent_end for a run that ended with `messages`. */
	async endRun(messages: AgentEndEvent["messages"]): Promise<void> {
		// A negative test must exercise the real handler, not pass because
		// nothing listened.
		if (this.handlers.agent_end.length === 0) {
			throw new Error("the extension registered no agent_end handler");
		}
		for (const handler of this.handlers.agent_end) {
			await handler({ type: "agent_end", messages }, this.ctx);
		}
	}

	/**
	 * Persist the refusal like Pi does, then fire agent_end carrying the same
	 * message object Pi stored. `beforeHandlers` simulates another extension
	 * appending an entry — and moving the leaf — ahead of this one.
	 */
	async refuse(
		beforeHandlers?: () => void,
		errorMessage?: string,
	): Promise<string> {
		const refusal = assistantMessage(
			errorMessage === undefined ? {} : { errorMessage },
		);
		const refusalId = this.session.appendMessage(refusal);
		beforeHandlers?.();
		await this.endRun([refusal]);
		return refusalId;
	}

	private createPi(): FakePi {
		return createFakePi({
			...(this.options.commandNameCollision ? { getCommands: () => [] } : null),
			appendEntry: (customType, data) => {
				this.appendedEntries.push({ customType, data });
				this.session.appendCustomEntry(customType, data);
			},
			sendMessage: (message, options) => {
				this.sentMessages.push({ message, options });
			},
			sendUserMessage: (content, options) => {
				if (typeof content !== "string") {
					throw new Error("expected a text user message");
				}
				this.sentUserMessages.push({ text: content, options });
				// Mirror AgentSession.prompt(): commands dispatched with
				// expandPromptTemplates execute immediately and record nothing.
				if (options?.expandPromptTemplates && content.startsWith("/")) {
					this.dispatch(content);
				}
			},
			setModel: async (model) => {
				this.selectedModels.push(model);
				return true;
			},
		});
	}

	private dispatch(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const name = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);
		const command = this.commands[name];
		if (command) {
			this.dispatches.push(
				(async () => command.handler(args, this.commandCtx))(),
			);
		}
	}

	private createUI(): ExtensionUIContext {
		return fakeUI({
			notify: (message, kind) => {
				this.notifications.push({ message, kind });
			},
			setEditorText: (value) => {
				this.editorText = value;
				this.editorValues.push(value);
			},
			getEditorText: () => this.editorText,
			select: async (title, choices) => {
				this.menuTitles.push(title);
				return menuChoice(this.options.action, choices);
			},
		});
	}

	private async waitForIdle(): Promise<void> {
		if (!this.idleGateOpen) {
			await new Promise<void>((resolve) => {
				this.idleWaiters.push(resolve);
			});
		}
	}

	private async beforeTreeCancelled(
		targetId: string,
		oldLeafId: string | null,
	): Promise<boolean> {
		const event: SessionBeforeTreeEvent = {
			type: "session_before_tree",
			preparation: {
				targetId,
				oldLeafId,
				commonAncestorId: null,
				entriesToSummarize: [],
				userWantsSummary: false,
			},
			signal: new AbortController().signal,
		};
		for (const handler of this.handlers.session_before_tree) {
			if (cancelsNavigation(await handler(event, this.ctx))) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Mirrors pi 0.84.2 AgentSession.navigateTree() ordering exactly: the
	 * current-leaf no-op returns first (before any hook), then
	 * session_before_tree handlers are awaited, and only afterwards does the
	 * branch move happen.
	 */
	private async navigateTree(
		targetId: string,
	): Promise<{ cancelled: boolean; editorText?: string }> {
		this.navigateTreeCalls.push({ targetId });
		const oldLeafId = this.session.getLeafId();
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}
		const entry = this.session.getEntry(targetId);
		if (!entry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		if (await this.beforeTreeCancelled(targetId, oldLeafId)) {
			return { cancelled: true };
		}
		const { newLeafId, editorText } = navigationTarget(entry, targetId);
		moveLeaf(this.session, newLeafId);
		for (const handler of this.handlers.session_tree) {
			await handler({ type: "session_tree", newLeafId, oldLeafId }, this.ctx);
		}
		return { editorText, cancelled: false };
	}
}

function createHarness(options: HarnessOptions = {}): RefusalHarness {
	return new RefusalHarness(options);
}

/** A real SessionManager that lacks one leaf-moving method. */
function sessionWithout(method: "branch" | "resetLeaf"): SessionManager {
	const session = SessionManager.inMemory();
	Object.defineProperty(session, method, { value: undefined });
	return session;
}

/**
 * A real SessionManager whose leaf-moving method is a getter that hands out
 * the unbound prototype method on its first read only, counting reads.
 */
function sessionWithOneShot(
	method: "branch" | "resetLeaf",
	reads: { count: number },
): SessionManager {
	const session = SessionManager.inMemory();
	const unbound = SessionManager.prototype[method];
	Object.defineProperty(session, method, {
		get() {
			reads.count += 1;
			return reads.count === 1 ? unbound : undefined;
		},
	});
	return session;
}

describe("refusal detection", () => {
	it("handles Anthropic Fable 5-family and Opus 5-family classifier refusals", () => {
		expect(shouldHandleRefusal(fableRefusal)).toBe(true);
		expect(
			shouldHandleRefusal({
				...fableRefusal,
				model: "claude-opus-5",
				errorMessage: "Safeguards flagged this response",
			}),
		).toBe(true);
		expect(
			shouldHandleRefusal({
				...fableRefusal,
				model: "claude-opus-5-5",
				errorMessage: "Safeguards flagged this response",
			}),
		).toBe(true);
	});

	it("handles the wording Anthropic and Pi actually send", () => {
		// Anthropic's documented explanation text, which never says "refusal".
		for (const category of ["cyber", "biological", "frontier model"]) {
			expect(
				shouldHandleRefusal({
					...fableRefusal,
					errorMessage: `This request was declined because it could enable ${category} harm.`,
				}),
			).toBe(true);
		}
		// Pi's substitute when Anthropic sends no explanation.
		expect(
			shouldHandleRefusal({
				...fableRefusal,
				errorMessage: "The model refused to complete the request",
			}),
		).toBe(true);
	});

	it("handles pi's mid-output model fallback error from Opus 5-family models", () => {
		expect(
			shouldHandleRefusal({
				...fableRefusal,
				model: "claude-opus-5-5",
				errorMessage: MID_OUTPUT_FALLBACK_ERROR,
			}),
		).toBe(true);
		expect(
			shouldHandleRefusal({
				...fableRefusal,
				model: "claude-sonnet-5-5",
				errorMessage: MID_OUTPUT_FALLBACK_ERROR,
			}),
		).toBe(false);
	});

	it("does not treat other errors that mention a fallback as a model switch", () => {
		for (const errorMessage of [
			"No cached version — using fallback 2.1.295 which may be stale",
			"Anthropic stream ended without a stop reason",
			"model fallback",
		]) {
			expect(shouldHandleRefusal({ ...fableRefusal, errorMessage })).toBe(
				false,
			);
		}
	});

	it("does not handle other model families or unrelated errors", () => {
		expect(
			shouldHandleRefusal({ ...fableRefusal, model: "claude-sonnet-4-5" }),
		).toBe(false);
		for (const errorMessage of [
			"network timeout",
			"overloaded_error: Overloaded",
			"503 service unavailable",
			"fetch failed",
		]) {
			expect(shouldHandleRefusal({ ...fableRefusal, errorMessage })).toBe(
				false,
			);
		}
	});

	it("ignores runs that did not end in a refusal", async () => {
		const harness = createHarness({ action: "continue" });
		await harness.endRun([
			{ role: "user", content: "hi", timestamp: Date.now() },
			assistantMessage({
				model: "claude-opus-4-8",
				stopReason: "stop",
				errorMessage: undefined,
			}),
		]);
		expect(harness.menuCalls).toBe(0);
		expect(harness.sentMessages).toEqual([]);
	});

	it("does not reopen the menu on the continuation run", async () => {
		const harness = createHarness({ action: "continue" });
		await harness.refuse();
		expect(harness.menuCalls).toBe(1);

		// The Opus 4.8 continuation ends in a normal assistant message.
		await harness.endRun([
			assistantMessage({
				model: "claude-opus-4-8",
				stopReason: "stop",
				errorMessage: undefined,
			}),
		]);
		expect(harness.menuCalls).toBe(1);
		expect(harness.sentMessages).toHaveLength(1);
	});
});

describe("refusal mode", () => {
	it("asks by default and supports automatic continuation", () => {
		expect(getRefusalMode()).toBe("ask");
		process.env.PI_CLAUDE_AUTH_REFUSAL_MODE = "auto";
		expect(getRefusalMode()).toBe("auto");
	});

	it("falls back to ask for unknown values", () => {
		process.env.PI_CLAUDE_AUTH_REFUSAL_MODE = "unknown";
		expect(getRefusalMode()).toBe("ask");
	});
});

describe("branch target computation", () => {
	it("targets the tool-call batch parent when the trigger is a tool result", () => {
		const session = makeToolBatchSession();
		const leafId = session.getLeafId()!;
		const target = computeBranchTarget(session, leafId);
		expect(target).not.toBeNull();
		expect(messageRole(session.getEntry(target!))).toBe("user");
	});

	it("targets the parent when the trigger is a user message", () => {
		const session = SessionManager.inMemory();
		const userId = appendUser(session, "Risky request");
		const target = computeBranchTarget(session, userId);
		expect(target).toBeNull();
	});

	it("walks back through multiple tool results to find the batch start", () => {
		const session = SessionManager.inMemory();
		appendUser(session, "Do multi-step task");
		const readCall = { id: "a", name: "read" };
		const bashCall = { id: "b", name: "bash" };
		appendToolCalls(session, [readCall, bashCall]);
		appendToolResult(session, readCall, "output a");
		appendToolResult(session, bashCall, "output b");
		const leafId = session.getLeafId()!;
		const target = computeBranchTarget(session, leafId);
		expect(target).not.toBeNull();
		expect(messageRole(session.getEntry(target!))).toBe("user");
	});
});

describe("interactive refusal handling", () => {
	it("switches after refusal persistence, sends hidden lowercase continue, and keeps Opus selected", async () => {
		const harness = createHarness({ action: "continue" });

		await harness.refuse();
		expect(harness.selectedModels).toEqual([harness.fallbackModel]);
		expect(harness.sentMessages).toEqual([
			{
				message: {
					customType: "claude-refusal-continue",
					content: "continue",
					display: false,
				},
				options: { deliverAs: "followUp", triggerTurn: true },
			},
		]);
	});

	it("describes a mid-output fallback as a mid-reply safeguards flag and continues with Opus 4.8", async () => {
		const harness = createHarness({ action: "continue" });
		await harness.refuse(undefined, MID_OUTPUT_FALLBACK_ERROR);
		expect(harness.menuTitles).toEqual([
			"Claude Fable 5's safeguards flagged this response mid-reply.",
		]);
		expect(harness.selectedModels).toEqual([harness.fallbackModel]);
		expect(harness.sentMessages).toHaveLength(1);
	});

	it("keeps the safeguards wording for classifier refusals", async () => {
		const harness = createHarness({ action: "continue" });
		await harness.refuse();
		expect(harness.menuTitles).toEqual([
			"Claude Fable 5's safeguards flagged this response.",
		]);
	});

	it("dispatches a no-op refresh to the marker leaf and restores the draft", async () => {
		const harness = createHarness({
			action: "edit",
			editorDraft: "steer away",
		});

		await harness.refuse();
		await harness.settle();

		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
			data: { triggerId: harness.triggerId },
		});
		expect(harness.appendedEntries).toHaveLength(1);
		expect(harness.editorValues).toEqual(["steer away"]);
		// The refresh no-op-navigates to the marker leaf: the view re-renders
		// without any branch move, so nothing can be branched over.
		expect(harness.sentUserMessages).toEqual([
			{
				text: "/claude-refusal-rewind",
				options: { expandPromptTemplates: true },
			},
		]);
		expect(harness.navigateTreeCalls).toEqual([
			{ targetId: leafIdOf(harness.session) },
		]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
	});

	it("preserves tool B and rolls back the separate tool C turn", async () => {
		let toolBResultId = "";
		let toolCAssistantId = "";
		let toolCResultId = "";
		const harness = createHarness({
			action: "edit",
			editorDraft: "change course before tool C",
			setupSession(session) {
				const baselineCall = { id: "baseline-read", name: "read" };
				const logCall = { id: "log-scan", name: "bash" };
				const artifactCall = { id: "artifact-read", name: "read" };

				appendUser(session, "Investigate the failing deployment");
				appendToolCalls(
					session,
					[baselineCall],
					"I found an earlier lead worth preserving.",
				);
				appendToolResult(session, baselineCall, "baseline configuration");
				appendToolCalls(
					session,
					[logCall],
					"The baseline is useful; I will verify it against the logs.",
				);
				toolBResultId = appendToolResult(session, logCall, "log scan output");
				toolCAssistantId = appendToolCalls(
					session,
					[artifactCall],
					"I will inspect the deployed artifact now.",
				);
				toolCResultId = appendToolResult(
					session,
					artifactCall,
					"artifact contents",
				);
			},
		});

		const refusalId = await harness.refuse();
		await harness.settle();

		const activeBranchIds = harness.session
			.getBranch()
			.map((entry) => entry.id);
		expect(activeBranchIds).toContain(toolBResultId);
		expect(activeBranchIds).not.toContain(toolCAssistantId);
		expect(activeBranchIds).not.toContain(toolCResultId);
		expect(activeBranchIds).not.toContain(refusalId);

		const activeContext = harness.session.buildSessionContext().messages;
		expect(activeContext.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
		]);
		const activeToolCallIds = activeContext.flatMap((message) =>
			message.role === "assistant"
				? message.content
						.filter((content) => content.type === "toolCall")
						.map((content) => content.id)
				: [],
		);
		const activeToolResultIds = activeContext.flatMap((message) =>
			message.role === "toolResult" ? [message.toolCallId] : [],
		);
		expect(activeToolCallIds).toEqual(["baseline-read", "log-scan"]);
		expect(activeToolResultIds).toEqual(activeToolCallIds);
		const fileEntries = harness.session.getEntries();
		expect(fileEntries.at(-1)).toMatchObject({
			type: "custom",
			parentId: toolBResultId,
			customType: "claude-refusal-branch",
		});
		// The no-op refresh keeps the marker as the leaf.
		expect(harness.session.getLeafId()).toBe(lastEntryId(fileEntries));
		expect(harness.editorValues).toEqual(["change course before tool C"]);

		// Pi's canonical branch retains the completed tool work.
		const repaired = harness.session.buildSessionContext();
		expect(repaired.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
		]);
	});

	it("branches from the refusal entry even when another extension moved the leaf", async () => {
		const harness = createHarness({ action: "edit" });
		await harness.refuse(() => {
			harness.session.appendCustomEntry("other-extension", { note: "noise" });
		});

		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
	});

	it("removes a root user trigger instead of keeping it on the active branch", async () => {
		const harness = createHarness({ action: "edit", trigger: "user" });

		await harness.refuse();

		expect(harness.session.buildSessionContext().messages).toEqual([]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			parentId: null,
			customType: "claude-refusal-branch",
		});
	});

	it("reopens on the selected branch instead of the abandoned refusal", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "pi-claude-auth-refusal-"));
		try {
			const session = SessionManager.create("/tmp/refusal-test", sessionDir);
			const harness = createHarness({ action: "edit", session });
			await harness.refuse();

			const reopened = SessionManager.open(
				session.getSessionFile()!,
				sessionDir,
			);
			expect(
				reopened.buildSessionContext().messages.map((message) => message.role),
			).toEqual(["user"]);
			expect(reopened.getLeafEntry()).toMatchObject({
				type: "custom",
				customType: "claude-refusal-branch",
			});
		} finally {
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("rewinds to a non-root target with branch alone (no resetLeaf)", async () => {
		// Regression: the rewind required both leaf methods although a
		// non-root target needs only branch.
		const harness = createHarness({
			action: "edit",
			mode: "rpc",
			session: sessionWithout("resetLeaf"),
		});

		await harness.refuse();

		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
	});

	it("rewinds to before the root with resetLeaf alone (no branch)", async () => {
		const harness = createHarness({
			action: "edit",
			mode: "rpc",
			trigger: "user",
			session: sessionWithout("branch"),
		});

		await harness.refuse();

		expect(harness.session.buildSessionContext().messages).toEqual([]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			parentId: null,
			customType: "claude-refusal-branch",
		});
	});

	it("reads the branch method once and calls it on the session manager", async () => {
		// Regression: the rewind probed sessionManager.branch before reading it
		// again for the call; baseline read it once, inside the guarded call.
		const reads = { count: 0 };
		const harness = createHarness({
			action: "edit",
			mode: "rpc",
			session: sessionWithOneShot("branch", reads),
		});

		await harness.refuse();

		expect(reads.count).toBe(1);
		expect(harness.notifications).toEqual([]);
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
	});

	it("reads the resetLeaf method once and calls it on the session manager", async () => {
		// Regression: same single read for the rewind to before the root.
		const reads = { count: 0 };
		const harness = createHarness({
			action: "edit",
			mode: "rpc",
			trigger: "user",
			session: sessionWithOneShot("resetLeaf", reads),
		});

		await harness.refuse();

		expect(reads.count).toBe(1);
		expect(harness.notifications).toEqual([]);
		expect(harness.session.buildSessionContext().messages).toEqual([]);
	});

	it("leaves the refused branch unchanged when the menu is cancelled", async () => {
		const harness = createHarness();
		const refusalId = await harness.refuse();
		expect(harness.sentMessages).toEqual([]);
		expect(harness.sentUserMessages).toEqual([]);
		expect(harness.selectedModels).toEqual([]);
		expect(harness.session.getLeafId()).toBe(refusalId);
		expect(harness.appendedEntries).toEqual([]);
	});
});

describe("dispatched rewind (pi >= 0.84.2)", () => {
	it("rewinds synchronously, then no-op-refreshes the transcript at the marker leaf", async () => {
		let toolAResultId = "";
		const harness = createHarness({
			action: "edit",
			editorDraft: "try a safer tool",
			setupSession(session) {
				const callA = { id: "read-a", name: "read" };
				const callB = { id: "bash-b", name: "bash" };
				appendUser(session, "Investigate the deployment");
				appendToolCalls(session, [callA]);
				toolAResultId = appendToolResult(session, callA, "configuration");
				appendToolCalls(session, [callB]);
				appendToolResult(session, callB, "log scan output");
			},
		});

		const refusalId = await harness.refuse();
		await harness.settle();

		// The rewind targets the first batch's tool result; the marker that
		// persists the selection becomes the leaf the refresh navigates to.
		expect(harness.navigateTreeCalls).toEqual([
			{ targetId: leafIdOf(harness.session) },
		]);
		expect(harness.sentUserMessages).toEqual([
			{
				text: "/claude-refusal-rewind",
				options: { expandPromptTemplates: true },
			},
		]);

		// The marker is appended when the rewind runs (before the dispatch), so
		// the selected branch survives session reopenings: the file's last entry
		// is the marker, parented at the navigation target.
		expect(harness.appendedEntries).toEqual([
			{
				customType: "claude-refusal-branch",
				data: { triggerId: harness.triggerId, targetId: toolAResultId },
			},
		]);
		const fileEntries = harness.session.getEntries();
		expect(fileEntries.at(-1)).toMatchObject({
			type: "custom",
			parentId: toolAResultId,
			customType: "claude-refusal-branch",
		});
		// The no-op navigation moves nothing: the marker stays the leaf.
		expect(harness.session.getLeafId()).toBe(lastEntryId(fileEntries));
		expect(harness.session.getBranch().map((entry) => entry.id)).not.toContain(
			refusalId,
		);
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user", "assistant", "toolResult"]);
		// The view refresh does not change the branch used for provider requests.
		const repaired = harness.session.buildSessionContext();
		expect(repaired.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
		// The draft survives: the TUI wrapper only fills an empty editor.
		expect(harness.editorValues).toEqual(["try a safer tool"]);
	});

	it("keeps the rewound branch when the session is reopened", async () => {
		const sessionDir = mkdtempSync(join(tmpdir(), "pi-claude-auth-rewind-"));
		try {
			const session = SessionManager.create("/tmp/rewind-test", sessionDir);
			let toolResultId = "";
			const harness = createHarness({
				action: "edit",
				session,
				setupSession(sm) {
					const callA = { id: "read-a", name: "read" };
					const callB = { id: "bash-b", name: "bash" };
					appendUser(sm, "Do the task");
					appendToolCalls(sm, [callA]);
					toolResultId = appendToolResult(sm, callA, "configuration");
					appendToolCalls(sm, [callB]);
					appendToolResult(sm, callB, "log scan output");
				},
			});
			await harness.refuse();
			await harness.settle();

			const reopened = SessionManager.open(
				session.getSessionFile()!,
				sessionDir,
			);
			expect(
				reopened.buildSessionContext().messages.map((message) => message.role),
			).toEqual(["user", "assistant", "toolResult"]);
			expect(reopened.getLeafEntry()).toMatchObject({
				type: "custom",
				parentId: toolResultId,
				customType: "claude-refusal-branch",
			});
		} finally {
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("cannot branch over input arriving during the navigation window", async () => {
		const harness = createHarness({
			action: "edit",
			setupSession(session) {
				const callA = { id: "read-a", name: "read" };
				const callB = { id: "bash-b", name: "bash" };
				appendUser(session, "Investigate the deployment");
				appendToolCalls(session, [callA]);
				appendToolResult(session, callA, "configuration");
				appendToolCalls(session, [callB]);
				appendToolResult(session, callB, "log scan output");
			},
		});

		// Worst case from the first iteration: input lands while pi awaits
		// session_before_tree hooks inside navigateTree(). A branch-moving
		// navigation would run this handler and drop that input off the active
		// branch; the no-op refresh returns before any hook, so the window
		// never opens.
		let treeHookRan = false;
		harness.handlers.session_before_tree = [
			async () => {
				treeHookRan = true;
				appendUser(harness.session, "input during tree hooks");
				return undefined;
			},
		];

		await harness.refuse();
		await harness.settle();

		expect(treeHookRan).toBe(false);
		expect(harness.navigateTreeCalls).toEqual([
			{ targetId: leafIdOf(harness.session) },
		]);
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user", "assistant", "toolResult"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
		// The retained branch remains intact after the no-op navigation.
		const context = harness.session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
	});

	it("stays on the pre-0.84.2 behavior when command dispatch is unavailable", async () => {
		const harness = createHarness({
			action: "edit",
			piVersion: "0.84.1",
		});

		await harness.refuse();
		await harness.settle();

		expect(harness.commands).toEqual({});
		expect(harness.sentUserMessages).toEqual([]);
		expect(harness.navigateTreeCalls).toEqual([]);
		// A disabled command dispatch still preserves the branch and marker.
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
		const context = harness.session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual(["user"]);
	});

	it("rewinds without dispatching a refresh outside the TUI (rpc)", async () => {
		// RPC has a remote UI, so the menu opens, but there is no TUI
		// transcript to rebuild: the rewind must work without dispatching anything.
		const harness = createHarness({ action: "edit", mode: "rpc" });

		await harness.refuse();
		await harness.settle();

		expect(harness.sentUserMessages).toEqual([]);
		expect(harness.navigateTreeCalls).toEqual([]);
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user"]);
		expect(harness.session.getLeafEntry()).toMatchObject({
			type: "custom",
			customType: "claude-refusal-branch",
		});
		const context = harness.session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual(["user"]);
	});

	it("keeps queued input that ran after the rewind instead of branching over it", async () => {
		const harness = createHarness({
			action: "edit",
			setupSession(session) {
				const callA = { id: "read-a", name: "read" };
				const callB = { id: "bash-b", name: "bash" };
				appendUser(session, "Investigate the deployment");
				appendToolCalls(session, [callA]);
				appendToolResult(session, callA, "configuration");
				appendToolCalls(session, [callB]);
				appendToolResult(session, callB, "log scan output");
			},
		});

		// The dispatched refresh parks on waitForIdle() while pi drains the
		// input the user submitted during the refusal onto the repaired branch.
		harness.blockIdle();
		await harness.refuse();
		// Nothing runs while the agent is still settling.
		expect(harness.navigateTreeCalls).toEqual([]);
		appendUser(harness.session, "queued while the refusal settled");
		harness.releaseIdle();
		await harness.settle();

		// The navigation was skipped: branching to the rewind target would have
		// removed the queued prompt from the active conversation.
		expect(harness.navigateTreeCalls).toEqual([]);
		expect(harness.notifications).toContainEqual({
			message:
				"New input arrived after the rewind, so the transcript was not refreshed. Visit /tree to refresh the view.",
			kind: "info",
		});
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user", // the queued prompt, still on the repaired branch
		]);
		// Queued input belongs to the active branch used for provider requests.
		const context = harness.session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
	});

	it("ignores manual invocations with no pending refresh", async () => {
		const harness = createHarness({
			action: "edit",
			setupSession(session) {
				const callA = { id: "read-a", name: "read" };
				const callB = { id: "bash-b", name: "bash" };
				appendUser(session, "Investigate the deployment");
				appendToolCalls(session, [callA]);
				appendToolResult(session, callA, "configuration");
				appendToolCalls(session, [callB]);
				appendToolResult(session, callB, "log scan output");
			},
		});
		await harness.refuse();
		await harness.settle();

		const command = harness.commands["claude-refusal-rewind"];
		expect(command).toBeDefined();
		const navigationsBefore = harness.navigateTreeCalls.length;
		const markersBefore = harness.appendedEntries.length;
		const targetEntry = harness.session.getLeafId()!;

		// After the dispatched refresh consumed the pending leaf, further manual
		// runs have nothing to act on and must not touch the session.
		await command.handler("anything", harness.commandCtx);
		await command.handler("", harness.commandCtx);
		expect(harness.navigateTreeCalls).toHaveLength(navigationsBefore);
		expect(harness.appendedEntries).toHaveLength(markersBefore);
		expect(harness.session.getLeafId()).toBe(targetEntry);
		expect(harness.notifications).toEqual([]);
	});

	it("falls back to the legacy behavior when another extension owns the command name", async () => {
		const harness = createHarness({
			action: "edit",
			commandNameCollision: true,
			setupSession(session) {
				const callA = { id: "read-a", name: "read" };
				const callB = { id: "bash-b", name: "bash" };
				appendUser(session, "Investigate the deployment");
				appendToolCalls(session, [callA]);
				appendToolResult(session, callA, "configuration");
				appendToolCalls(session, [callB]);
				appendToolResult(session, callB, "log scan output");
			},
		});

		await harness.refuse();
		await harness.settle();

		// pi renamed the duplicate command, so bare-name dispatch would submit
		// literal text: the extension must not dispatch at all.
		expect(harness.sentUserMessages).toEqual([]);
		expect(harness.navigateTreeCalls).toEqual([]);
		expect(
			harness.session
				.buildSessionContext()
				.messages.map((message) => message.role),
		).toEqual(["user", "assistant", "toolResult"]);
		const context = harness.session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
	});
});

describe("command dispatch support", () => {
	it("tracks the pi release that added expandPromptTemplates", () => {
		expect(supportsCommandDispatch("0.84.2")).toBe(true);
		expect(supportsCommandDispatch("0.84.3")).toBe(true);
		expect(supportsCommandDispatch("0.85.0")).toBe(true);
		expect(supportsCommandDispatch("1.0.0")).toBe(true);
		expect(supportsCommandDispatch("0.84.1")).toBe(false);
		expect(supportsCommandDispatch("0.84.0")).toBe(false);
		expect(supportsCommandDispatch("0.83.9")).toBe(false);
	});
	it("rejects prerelease, branch, and unparseable versions", () => {
		// These may predate the dispatch feature; fail closed instead of
		// guessing (a wrong guess submits command text as a literal prompt).
		expect(supportsCommandDispatch("0.84.2-beta.1")).toBe(false);
		expect(supportsCommandDispatch("0.84.2-dev.1")).toBe(false);
		expect(supportsCommandDispatch("0.85.0-rc.1")).toBe(false);
		expect(supportsCommandDispatch("0.84.2+build.5")).toBe(false);
		expect(supportsCommandDispatch("main")).toBe(false);
		expect(supportsCommandDispatch("")).toBe(false);
		expect(supportsCommandDispatch("0.84")).toBe(false);
	});
});

describe("automatic and non-interactive handling", () => {
	it("auto mode skips the menu and continues after the refusal is persisted", async () => {
		process.env.PI_CLAUDE_AUTH_REFUSAL_MODE = "auto";
		const harness = createHarness();
		await harness.refuse();
		expect(harness.menuCalls).toBe(0);
		expect(harness.sentMessages).toHaveLength(1);
	});

	it("ask mode stops instead of silently choosing without an interactive UI", async () => {
		const harness = createHarness({ mode: "print" });
		await harness.refuse();
		expect(harness.menuCalls).toBe(0);
		expect(harness.sentMessages).toEqual([]);
		expect(harness.notifications).toEqual([
			{
				message:
					"Claude Fable 5 returned an Anthropic classifier refusal. Interactive refusal handling requires an interactive UI.",
				kind: "error",
			},
		]);
	});

	it("names a mid-output fallback correctly without an interactive UI", async () => {
		const harness = createHarness({ mode: "print" });
		await harness.refuse(undefined, MID_OUTPUT_FALLBACK_ERROR);
		expect(harness.sentMessages).toEqual([]);
		expect(harness.notifications).toEqual([
			{
				message:
					"Claude Fable 5's safeguards flagged this response mid-reply. Interactive refusal handling requires an interactive UI.",
				kind: "error",
			},
		]);
	});
});
