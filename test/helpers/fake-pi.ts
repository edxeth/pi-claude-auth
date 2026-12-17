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
function unexpected(member: string): () => never {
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

function throwingUI(): ExtensionUIContext {
	const ui: ExtensionUIContext = {
		select: unexpected("ui.select"),
		confirm: unexpected("ui.confirm"),
		input: unexpected("ui.input"),
		notify: unexpected("ui.notify"),
		onTerminalInput: unexpected("ui.onTerminalInput"),
		setStatus: unexpected("ui.setStatus"),
		setWorkingMessage: unexpected("ui.setWorkingMessage"),
		setWorkingVisible: unexpected("ui.setWorkingVisible"),
		setWorkingIndicator: unexpected("ui.setWorkingIndicator"),
		setHiddenThinkingLabel: unexpected("ui.setHiddenThinkingLabel"),
		setWidget: unexpected("ui.setWidget"),
		setFooter: unexpected("ui.setFooter"),
		setHeader: unexpected("ui.setHeader"),
		setTitle: unexpected("ui.setTitle"),
		custom: unexpected("ui.custom"),
		pasteToEditor: unexpected("ui.pasteToEditor"),
		setEditorText: unexpected("ui.setEditorText"),
		getEditorText: unexpected("ui.getEditorText"),
		editor: unexpected("ui.editor"),
		addAutocompleteProvider: unexpected("ui.addAutocompleteProvider"),
		setEditorComponent: unexpected("ui.setEditorComponent"),
		getEditorComponent: unexpected("ui.getEditorComponent"),
		get theme() {
			return unexpected("ui.theme")();
		},
		getAllThemes: unexpected("ui.getAllThemes"),
		getTheme: unexpected("ui.getTheme"),
		setTheme: unexpected("ui.setTheme"),
		getToolsExpanded: unexpected("ui.getToolsExpanded"),
		setToolsExpanded: unexpected("ui.setToolsExpanded"),
	};
	// pi copies a bound UI context with object spread, which reads every
	// enumerable property; hide the throwing getter from the copy so only a
	// real use of the theme fails.
	return Object.defineProperty(ui, "theme", { enumerable: false });
}

/** An ExtensionUIContext with the members a test supplies. */
export function fakeUI(parts: Partial<ExtensionUIContext>): ExtensionUIContext {
	return Object.defineProperties(
		throwingUI(),
		Object.getOwnPropertyDescriptors(parts),
	);
}

function throwingContext(): ExtensionContext {
	return {
		get ui() {
			return unexpected("ctx.ui")();
		},
		mode: "tui",
		hasUI: true,
		get cwd() {
			return unexpected("ctx.cwd")();
		},
		get sessionManager() {
			return unexpected("ctx.sessionManager")();
		},
		get modelRegistry() {
			return unexpected("ctx.modelRegistry")();
		},
		model: undefined,
		scopedModels: [],
		isIdle: unexpected("ctx.isIdle"),
		isProjectTrusted: unexpected("ctx.isProjectTrusted"),
		signal: undefined,
		abort: unexpected("ctx.abort"),
		hasPendingMessages: unexpected("ctx.hasPendingMessages"),
		shutdown: unexpected("ctx.shutdown"),
		getContextUsage: unexpected("ctx.getContextUsage"),
		compact: unexpected("ctx.compact"),
		getSystemPrompt: unexpected("ctx.getSystemPrompt"),
	};
}

/** An ExtensionContext (mode "tui" with a UI by default) with the members a test supplies. */
export function fakeContext(
	parts: Partial<ExtensionContext>,
): ExtensionContext {
	return Object.defineProperties(
		throwingContext(),
		Object.getOwnPropertyDescriptors(parts),
	);
}

/** An ExtensionCommandContext with the members a test supplies. */
export function fakeCommandContext(
	parts: Partial<ExtensionCommandContext>,
): ExtensionCommandContext {
	const ctx = Object.assign(throwingContext(), {
		getSystemPromptOptions: unexpected("ctx.getSystemPromptOptions"),
		waitForIdle: unexpected("ctx.waitForIdle"),
		newSession: unexpected("ctx.newSession"),
		fork: unexpected("ctx.fork"),
		navigateTree: unexpected("ctx.navigateTree"),
		switchSession: unexpected("ctx.switchSession"),
		reload: unexpected("ctx.reload"),
	});
	return Object.defineProperties(ctx, Object.getOwnPropertyDescriptors(parts));
}
