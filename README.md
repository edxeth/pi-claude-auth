# pi-claude-auth

`pi-claude-auth` helps Pi recognize transient Anthropic transport failures. In its default mode it also makes Pi's subscription (OAuth) requests to Anthropic look like Claude Code requests, aiming to have them count against a Claude Pro or Max plan, and steps in when Claude refuses a request.

> [!WARNING]
> **Pro/Max billing is not guaranteed.** Anthropic's [third-party tools policy](https://support.claude.com/en/articles/13189465-third-party-harnesses-and-claude) prohibits third-party tools that misrepresent their identity to Anthropic or route third-party traffic against subscription limits, may enforce against such use, and reserves the right to charge usage credits for third-party use. A successful reply, this extension's debug log or a captured request cannot show how a request was billed. [Settings > Usage](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) separates included plan usage from usage credits. Anthropic does not document a per-request breakdown there. For Pi, prefer a Console API key in [transport-only mode](#recommended-transport-only-mode); for subscription use, Anthropic supports the unmodified Claude Code client.

Pi handles the login and chooses the credential. This extension never reads or writes Pi's `auth.json`, and `/login` keeps working the way it always has.

## 🌐 **Join the Community**

> [!NOTE]
> **Building with AI doesn’t have to be a solo grind.**  
> Join our Discord community to meet other people exploring the latest models, tools, workflows, and ideas: **https://discord.gg/whhrDtCrSS**
>
> We talk about what’s new, what’s useful, and what’s actually worth paying attention to in AI.  
> _And if you want more than conversation,_ members also get access to **heavily discounted AI products and services** — including deals on tools like **ChatGPT Plus** and more for just a few dollars.

## Install

Requires Pi 1.1.0 or newer. Pi owns request-context reconstruction on these versions.

```bash
pi install git:github.com/edxeth/pi-claude-auth
```

## Recommended: transport-only mode

Use Pi's native Anthropic provider with a Console API key, and load only the transport-failure handling:

```bash
export ANTHROPIC_API_KEY=sk-ant-...   # or store the key with /login
PI_CLAUDE_AUTH_TRANSPORT_ONLY=1 pi
```

With `PI_CLAUDE_AUTH_TRANSPORT_ONLY=1` (exactly `1`), the extension registers only the [transport-failure handler](#transport-failures). It adds no billing header, identity, fingerprint or provider overlay, reads no `~/.claude.json`, looks up no Claude Code version, writes no debug log, and offers no [refusal menu](#when-claude-refuses). Pi sends requests as it normally would.

This mode does not choose a credential. A stored Anthropic login can take precedence over `ANTHROPIC_API_KEY`. Check which credential Pi is using before sending requests.

## Default mode

Without `PI_CLAUDE_AUTH_TRANSPORT_ONLY=1`, the extension changes subscription requests as described below. Read the billing warning at the top first. Pi's `/login anthropic` stores the subscription credential in `auth.json` and refreshes it; Pi prefers it over `ANTHROPIC_API_KEY`.

## How it works

Pi supplies the login and the Claude Code identity line. In the default mode, this extension adds a billing header carrying a current Claude Code version and keeps that version fresh.

Anthropic rejects requests that carry someone else's system prompt next to the Claude Code identity, so the extension moves Pi's system prompt into your first message. Your instructions still reach the model.

The billing header also carries a `cch` checksum that Claude Code computes over the request body. This extension computes it the same way Claude Code does — a seeded hash of the normalized, serialized body, applied after Pi serializes the request — so the request matches real Claude Code traffic. The algorithm and every field of the billing block are verified byte-for-byte against real Claude Code 2.1.295 first-party traffic. Alongside the checksum, the block carries the prompt/turn stamps real Claude Code sends (`cc_prompt_id`, `cc_turn_origin`, `cc_prompt_index`, `cc_turn_index`), tracked per session with tool-result continuations counted as further turns of the same prompt. The matching `x-claude-code-prompt-id` and `x-claude-code-request-class` transport headers ride along on every OAuth request.

Real Claude Code also fingerprints the machine in the request body (`metadata.user_id` with a device id, an account uuid, and the session id). If you have ever run Claude Code on this machine, the extension reads that device id and account uuid from `~/.claude.json` and sends the same fingerprint. Without that file there is nothing faithful to send, so `metadata.user_id` is omitted rather than invented.

All of this applies only to your subscription (OAuth) login; plain API-key requests pass through unchanged. The default mode still looks up the version and reads `~/.claude.json` at startup when you only use an API key; transport-only mode skips both. Subscription requests also opt out of Pi's Anthropic message threads, which real Claude Code does not use: Pi adds no `thread` field and no `message-threads` beta to them. A beta header or payload hook that you configure yourself is still sent as you set it, and an OAuth token supplied through `ANTHROPIC_AUTH_TOKEN` instead of `/login` bypasses the extension, threads included. Otherwise the `anthropic-beta` feature flags follow Pi's built-in provider (feature-driven), which is an intentional divergence from Claude Code's own longer list: claiming betas whose wire effects Pi does not implement would risk unparseable responses for a weak fidelity gain.

### Staying on the current version

The default mode caches the Claude Code version in `~/.pi/agent/pi-claude-auth.json` (under `claudeCode`; the directory follows `PI_CODING_AGENT_DIR` and `--agent-dir`). On the next start, an old `claude-code-version.json` from earlier versions is deleted. Its version is copied into `pi-claude-auth.json` first, unless that file already exists or the old file holds no valid version.

The extension uses a cached version immediately. Without a cache, it waits up to 2.5 seconds for npm. If that lookup fails, it uses a built-in version without saving it, so the next load tries again. A valid `ANTHROPIC_CLI_VERSION` overrides the lookup and is written to the cache. Otherwise, `PI_OFFLINE=1` skips npm and silently uses the cache or the built-in version.

Only at initial interactive startup (`session_start` with reason `startup`) does the extension refresh a cached version in the background or show a red warning after a failed uncached lookup. Background failures are silent. Launching interactive Pi with `--resume` or `--fork` still counts as startup. Neither the background refresh nor the warning runs when you switch sessions or reload inside an existing Pi process, or in print, JSON or RPC mode.

## When Claude refuses

The Fable 5 family (Fable 5, Fable 5.1) and the Opus 5 family (Opus 5, Opus 5 Fast, Opus 5.5) run some requests past a safety classifier. When it blocks one, your turn dies with an error instead of an answer, often after Claude has already done real work.

Instead of leaving you with a dead turn, this extension pauses and offers two ways out.

**Continue with Claude Opus 4.8** switches models and carries on from where things stopped. Finished tool work stays. Opus 4.8 stays selected for the rest of the session, so you keep going without another interruption.

**Edit and retry** rewinds to just before whatever set the classifier off and gives you the prompt box back, still on the original model. Work finished earlier in the turn stays put. If the refusal followed a batch of tool calls, the whole batch goes, since keeping half of it would leave a tool call with no result. Anything you had typed comes back in the editor. The refused path is still there under `/tree` if you want to look at it.

Press Escape to take neither and keep the refusal.

This workflow runs only in the default mode. In transport-only mode a refusal ends the turn as it does in plain Pi.

The same menu appears when Anthropic switches models in the middle of a reply and Pi ends the turn with `Anthropic performed an unsupported mid-output model fallback`. Anthropic does that only after its safety classifier declines the reply, and only when a fallback model was requested, for example by a proxy such as CLIProxyAPI.

Only the Fable 5 and Opus 5 families count, matched on the model ID prefix (`claude-fable-5*`, `claude-opus-5*`). This refusal workflow ignores network timeouts, proxy errors, and other models, and the Opus 4.8 continuation cannot set it off again. Transport-error handling is separate, as described below.

Set `PI_CLAUDE_AUTH_REFUSAL_MODE=auto` to skip the question and always continue with Opus 4.8. Outside an interactive terminal (`-p`, JSON output) you get a message saying the turn was refused, and nothing else happens.

### Where Edit and retry stops

Edit and retry refreshes the chat automatically when the session is still at the rewind point. If newer input already moved the branch, that input is kept and the view stays as it is. Visit `/tree` to refresh it.

Pi builds each model request from the active session branch. The extension does not replace request history after a rewind. Retained system messages, tool declarations, and signed thinking therefore keep their original order.

The rewind covers the conversation. Files written, commands run, and requests sent during the abandoned turn stay exactly as the model left them.

Anything you typed while the refusal was landing still runs after the rewind. Pi gives extensions no way to clear that queue.

The extension steps in once the refusal has fully arrived. A stream that hangs instead never gets that far, and you are back to aborting the turn yourself.

## Transport failures

The extension helps Pi's native retry mechanism recognize these Anthropic errors:

- `connection reset by peer`, including Go's `read tcp …: read: connection reset by peer`
- `ECONNRESET` and `read ECONNRESET`
- `unexpected EOF`

It accepts a complete matching transport diagnostic, either as plain error text or
inside an Anthropic `api_error` envelope. Other error types, malformed envelopes,
and messages that only quote those phrases remain unchanged.

This applies to the built-in `anthropic` provider using `anthropic-messages`,
with OAuth or an API key. **CLIProxyAPI is not required.** Direct connections and
other compatible proxies work the same way. Other providers, including GPT, are
not changed.

Before Pi decides whether to retry, the extension prefixes the error with
`connection error:` and preserves the original diagnostic, content, and failed
status. Pi then owns the retry, backoff, cancellation, and context handling.
The extension sends no new user message, changes no model, and runs no retry loop.

In transport-only mode the extension prefixes only errors that the running Pi
would not already retry, so the others stay byte-identical. Pi 1.10.0 already
retries most of these errors itself; in a local check on that version, the prefix
changed Pi's decision only for a bare `unexpected EOF`.

Pi's `retry.enabled` and `retry.maxRetries` settings still apply. Disabling retries
prevents recovery; exhausting the budget leaves a failed turn. Cancellation,
authentication errors, refusals, and quota errors are not converted into retries.
This does not repair the network, resume an already stopped turn, or detect a
stream that hangs without reporting an error.

The handler requires Pi's `message_end` replacement contract. Keep the CLI
integration tests green after Pi upgrades. In JSON mode, inspect the final
assistant `stopReason`: a zero process exit code does not establish success.

## Development checks

Run `bun test` for the suite. The transport integration tests require `pi` on
`PATH` and run that CLI against a loopback-only Anthropic fixture. They use an
isolated configuration, synthetic credentials, no personal context files, and no
paid model calls.

Focused checks:

```bash
bun test test/transport-errors.test.ts
bun test test/transport-retry-cli.test.ts
```

These cover native recovery without new prompts, retry limits, disabled retries,
cancellation, preserved tool results, and an interrupted tool call that must not
execute.

To see when Anthropic reports dropping earlier thinking blocks, enable
`notices.reasoningDrops` under Notices in Pi's `/settings` (off by default in Pi 1.10).
A local retry test can check what Pi sent, not what Anthropic retained.

## Environment variables

In transport-only mode the extension ignores every variable here except `PI_CLAUDE_AUTH_TRANSPORT_ONLY`.

| Variable                        | Use                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ANTHROPIC_CLI_VERSION`         | Override the Claude Code version. Must be valid semver, or the extension ignores it and uses the resolved version.                                                                                           |
| `CLAUDE_CODE_ENTRYPOINT`        | Override the entrypoint name sent in the billing header and user-agent.                                                                                                                                      |
| `ANTHROPIC_USER_AGENT`          | Override the whole user-agent string.                                                                                                                                                                        |
| `PI_CLAUDE_AUTH_DEBUG`          | Off by default. Set `1` to write diagnostics to `pi-claude-auth-debug.log` in Pi's agent directory, or set a file path. See [Debug log](#debug-log) for sharing and file lifetime.                           |
| `PI_CLAUDE_AUTH_TRANSPORT_ONLY` | Set exactly `1` for [transport-only mode](#recommended-transport-only-mode).                                                                                                                                 |
| `PI_CLAUDE_AUTH_REFUSAL_MODE`   | Refusal policy for the Fable 5 and Opus 5 families: `ask` (default) or `auto`.                                                                                                                               |
| `ENABLE_PROMPT_CACHING_1H`      | Set `1`, `true`, `yes`, or `on` to use Claude Code's one-hour prompt-cache TTL for subscription requests. This overrides short retention. Pi's equivalent process-wide setting is `PI_CACHE_RETENTION=long`. |

### Debug log

The first open clears the file. Overlapping sessions using the same extension instance in one Pi process share the log until the last session closes. Loading with a different debug path redirects all of them to the new file. Another Pi process opening the same file clears it, so use separate paths for separate processes.

The log keeps only selected diagnostic fields. It replaces error text with a redaction marker and the message length. Timestamps and the event sequence remain, so review the file before sharing it.

## Credits

- upstream foundation: [pankajudhas81/pi-claude-auth](https://github.com/pankajudhas81/pi-claude-auth)
- this fork: [edxeth/pi-claude-auth](https://github.com/edxeth/pi-claude-auth)

## License

MIT
