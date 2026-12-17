import type { Provider } from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type {
	ModelRuntime,
	ProviderConfig,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionEvent,
	ExtensionHandler,
	ExtensionUIContext,
	ProjectTrustHandler,
	RegisteredCommand,
	SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";

/**
 * Typed fakes for pi's extension boundary. Every member of ExtensionAPI,
 * ExtensionContext and ExtensionUIContext exists; members a test does not
 * supply throw when used, so an unexpected call fails the test loudly instead
 * of being silently ignored.
 */

type EventType = ExtensionEvent["type"];
type EventOf<K extends EventType> = Extract<ExtensionEvent, { type: K }>;

/** The handler pi accepts for one event, keyed by event name. */
type HandlerFor = {
	[K in EventType]: K extends "project_trust"
		? ProjectTrustHandler
		: ExtensionHandler<EventOf<K>, unknown>;
};

/** Handlers recorded per event, in registration order. */
export type HandlerRegistry = { [K in EventType]: Array<HandlerFor[K]> };

function emptyRegistry(): HandlerRegistry {
	return {
		project_trust: [],
		resources_discover: [],
		session_start: [],
		session_info_changed: [],
		session_before_switch: [],
		session_before_fork: [],
		session_before_compact: [],
		session_compact: [],
		session_compact_failed: [],
		session_shutdown: [],
		mcp_servers_change: [],
		session_before_tree: [],
		session_tree: [],
		context: [],
		context_with_system: [],
		cache_warming_decision: [],
		before_provider_request: [],
		before_provider_headers: [],
		after_provider_response: [],
		provider_stream_event: [],
		before_agent_start: [],
		agent_start: [],
		agent_end: [],
		agent_before_settle: [],
		agent_settled: [],
		ui_prompt_start: [],
		ui_prompt_end: [],
		turn_start: [],
		turn_end: [],
		message_start: [],
		message_update: [],
		message_end: [],
		tool_execution_start: [],
		tool_execution_update: [],
		tool_execution_end: [],
		model_select: [],
		thinking_level_select: [],
		tool_call: [],
		tool_result: [],
		user_bash: [],
		input: [],
	};
}

type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;

export interface FakePi {
	api: ExtensionAPI;
	handlers: HandlerRegistry;
	commands: Record<string, CommandOptions>;
}

/** A function that fails the test when called. */
export function unexpected(member: string): () => never {
	return () => {
		throw new Error(`fake pi: unexpected use of ${member}`);
	};
}

function commandInfo(name: string): SlashCommandInfo {
	return {
		name,
		source: "extension",
		sourceInfo: {
			path: "<fake-pi>",
			source: "extension",
			scope: "temporary",
			origin: "top-level",
		},
	};
}

/**
 * An ExtensionAPI that records event handlers and commands. `overrides`
 * replaces any member, for example to forward `registerProvider` to a real
 * ModelRuntime or to record `sendMessage` calls.
 */
export function createFakePi(overrides: Partial<ExtensionAPI> = {}): FakePi {
	const handlers = emptyRegistry();
	const commands: Record<string, CommandOptions> = {};
	function on<K extends EventType>(event: K, handler: HandlerFor[K]) {
		const list = handlers[event];
		list.push(handler);
		return () => {
			const index = list.indexOf(handler);
			if (index !== -1) {
				list.splice(index, 1);
			}
		};
	}
	const api: ExtensionAPI = {
		on,
		registerTool: unexpected("pi.registerTool"),
		registerCommand(name, options) {
			commands[name] = options;
		},
		registerShortcut: unexpected("pi.registerShortcut"),
		registerFlag: unexpected("pi.registerFlag"),
		getFlag: unexpected("pi.getFlag"),
		registerMessageRenderer: unexpected("pi.registerMessageRenderer"),
		registerMarkdownTransformer: unexpected("pi.registerMarkdownTransformer"),
		registerEntryRenderer: unexpected("pi.registerEntryRenderer"),
		registerToolRenderer: unexpected("pi.registerToolRenderer"),
		sendMessage: unexpected("pi.sendMessage"),
		sendUserMessage: unexpected("pi.sendUserMessage"),
		appendEntry: unexpected("pi.appendEntry"),
		appendUsage: unexpected("pi.appendUsage"),
		setSessionName: unexpected("pi.setSessionName"),
		getSessionName: unexpected("pi.getSessionName"),
		setLabel: unexpected("pi.setLabel"),
		exec: unexpected("pi.exec"),
		getActiveTools: unexpected("pi.getActiveTools"),
		getAllTools: unexpected("pi.getAllTools"),
		registerPendingNamespace: unexpected("pi.registerPendingNamespace"),
		getPendingNamespaces: unexpected("pi.getPendingNamespaces"),
		getSettings: unexpected("pi.getSettings"),
		setActiveTools: unexpected("pi.setActiveTools"),
		getCommands() {
			return Object.keys(commands).map(commandInfo);
		},
		setModel: unexpected("pi.setModel"),
		getThinkingLevel: unexpected("pi.getThinkingLevel"),
		setThinkingLevel: unexpected("pi.setThinkingLevel"),
		registerProvider: unexpected("pi.registerProvider"),
		unregisterProvider: unexpected("pi.unregisterProvider"),
		registerMcpServer: unexpected("pi.registerMcpServer"),
		unregisterMcpServer: unexpected("pi.unregisterMcpServer"),
		getMcpServers: unexpected("pi.getMcpServers"),
		registerVirtualModel: unexpected("pi.registerVirtualModel"),
		unregisterVirtualModel: unexpected("pi.unregisterVirtualModel"),
		events: createEventBus(),
		...overrides,
	};
	return { api, handlers, commands };
}

/**
 * A fake pi whose provider registrations apply directly to a real
 * ModelRuntime, the composition layer the CLI uses.
 */
export function createRuntimePi(runtime: ModelRuntime): FakePi {
	return createFakePi({
		registerProvider(
			nameOrProvider: string | Provider,
			config?: ProviderConfig,
		) {
			if (typeof nameOrProvider !== "string") {
				runtime.registerNativeProvider(nameOrProvider);
			} else if (config === undefined) {
				throw new Error(`registerProvider("${nameOrProvider}") needs a config`);
			} else {
				runtime.registerProvider(nameOrProvider, config);
			}
		},
	});
}

/** An ExtensionUIContext built from the members a test supplies. */
export function fakeUI(parts: Partial<ExtensionUIContext>): ExtensionUIContext {
	const ui: ExtensionUIContext = {
		select: parts.select ?? unexpected("ui.select"),
		confirm: parts.confirm ?? unexpected("ui.confirm"),
		input: parts.input ?? unexpected("ui.input"),
		notify: parts.notify ?? unexpected("ui.notify"),
		onTerminalInput: parts.onTerminalInput ?? unexpected("ui.onTerminalInput"),
		setStatus: parts.setStatus ?? unexpected("ui.setStatus"),
		setWorkingMessage:
			parts.setWorkingMessage ?? unexpected("ui.setWorkingMessage"),
		setWorkingVisible:
			parts.setWorkingVisible ?? unexpected("ui.setWorkingVisible"),
		setWorkingIndicator:
			parts.setWorkingIndicator ?? unexpected("ui.setWorkingIndicator"),
		setHiddenThinkingLabel:
			parts.setHiddenThinkingLabel ?? unexpected("ui.setHiddenThinkingLabel"),
		setWidget: parts.setWidget ?? unexpected("ui.setWidget"),
		setFooter: parts.setFooter ?? unexpected("ui.setFooter"),
		setHeader: parts.setHeader ?? unexpected("ui.setHeader"),
		setTitle: parts.setTitle ?? unexpected("ui.setTitle"),
		custom: parts.custom ?? unexpected("ui.custom"),
		pasteToEditor: parts.pasteToEditor ?? unexpected("ui.pasteToEditor"),
		setEditorText: parts.setEditorText ?? unexpected("ui.setEditorText"),
		getEditorText: parts.getEditorText ?? unexpected("ui.getEditorText"),
		editor: parts.editor ?? unexpected("ui.editor"),
		addAutocompleteProvider:
			parts.addAutocompleteProvider ?? unexpected("ui.addAutocompleteProvider"),
		setEditorComponent:
			parts.setEditorComponent ?? unexpected("ui.setEditorComponent"),
		getEditorComponent:
			parts.getEditorComponent ?? unexpected("ui.getEditorComponent"),
		get theme() {
			return parts.theme ?? unexpected("ui.theme")();
		},
		getAllThemes: parts.getAllThemes ?? unexpected("ui.getAllThemes"),
		getTheme: parts.getTheme ?? unexpected("ui.getTheme"),
		setTheme: parts.setTheme ?? unexpected("ui.setTheme"),
		getToolsExpanded:
			parts.getToolsExpanded ?? unexpected("ui.getToolsExpanded"),
		setToolsExpanded:
			parts.setToolsExpanded ?? unexpected("ui.setToolsExpanded"),
	};
	if (parts.theme === undefined) {
		// pi copies a bound UI context with object spread, which reads every
		// enumerable property; hide the throwing getter from the copy so only a
		// real use of the theme fails.
		Object.defineProperty(ui, "theme", { enumerable: false });
	}
	return ui;
}

/** An ExtensionContext built from the members a test supplies. */
export function fakeContext(
	parts: Partial<ExtensionContext>,
): ExtensionContext {
	return {
		get ui() {
			return parts.ui ?? unexpected("ctx.ui")();
		},
		mode: parts.mode ?? "tui",
		hasUI: parts.hasUI ?? true,
		get cwd() {
			return parts.cwd ?? unexpected("ctx.cwd")();
		},
		get sessionManager() {
			return parts.sessionManager ?? unexpected("ctx.sessionManager")();
		},
		get modelRegistry() {
			return parts.modelRegistry ?? unexpected("ctx.modelRegistry")();
		},
		model: parts.model,
		scopedModels: parts.scopedModels ?? [],
		thinkingLevel: parts.thinkingLevel,
		isIdle: parts.isIdle ?? unexpected("ctx.isIdle"),
		isProjectTrusted:
			parts.isProjectTrusted ?? unexpected("ctx.isProjectTrusted"),
		signal: parts.signal,
		abort: parts.abort ?? unexpected("ctx.abort"),
		hasPendingMessages:
			parts.hasPendingMessages ?? unexpected("ctx.hasPendingMessages"),
		shutdown: parts.shutdown ?? unexpected("ctx.shutdown"),
		getContextUsage: parts.getContextUsage ?? unexpected("ctx.getContextUsage"),
		compact: parts.compact ?? unexpected("ctx.compact"),
		getSystemPrompt: parts.getSystemPrompt ?? unexpected("ctx.getSystemPrompt"),
	};
}

/** An ExtensionCommandContext built from the members a test supplies. */
export function fakeCommandContext(
	parts: Partial<ExtensionCommandContext>,
): ExtensionCommandContext {
	return Object.assign(fakeContext(parts), {
		getSystemPromptOptions:
			parts.getSystemPromptOptions ?? unexpected("ctx.getSystemPromptOptions"),
		waitForIdle: parts.waitForIdle ?? unexpected("ctx.waitForIdle"),
		newSession: parts.newSession ?? unexpected("ctx.newSession"),
		fork: parts.fork ?? unexpected("ctx.fork"),
		navigateTree: parts.navigateTree ?? unexpected("ctx.navigateTree"),
		switchSession: parts.switchSession ?? unexpected("ctx.switchSession"),
		reload: parts.reload ?? unexpected("ctx.reload"),
	});
}
