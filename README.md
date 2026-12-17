# pi-claude-auth

`pi-claude-auth` makes Pi's `anthropic` provider bill against your Claude Pro or Max subscription.

When Pi calls Anthropic with an OAuth token, Anthropic treats it as third-party harness traffic. It routes those requests through a separate "extra usage" bucket and bills them per token, outside your plan window. This extension sends the Claude Code billing header and identity, so Anthropic sees the request as Claude Code traffic and draws it from your plan quota.

Pi handles the login itself. This extension adds the two headers Pi does not send, helps Pi recognize transient Anthropic transport failures, and steps in when Claude refuses a request. It stays out of your credentials: `/login` keeps working the way it always has.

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

## Setup

Run `/login anthropic` and finish the browser flow. That is the whole setup.

Pi stores the credential in `~/.pi/agent/auth.json` and refreshes it when it expires. This extension never touches that file. If you also have `ANTHROPIC_API_KEY` set, Pi still prefers your subscription login.

## How it works

Three things have to line up before Anthropic bills a request to your plan: a valid login, the Claude Code identity in the system prompt, and a header carrying the current Claude Code version. Pi covers the first two. This extension adds the header and keeps the version fresh.

Anthropic rejects requests that carry someone else's system prompt next to the Claude Code identity, so the extension moves Pi's system prompt into your first message. Your instructions still reach the model.

The billing header also carries a `cch` checksum that Claude Code computes over the request body. This extension computes it the same way Claude Code does — a seeded hash of the normalized, serialized body, applied after Pi serializes the request — so the request matches real Claude Code traffic. The algorithm and every field of the billing block are verified byte-for-byte against real Claude Code 2.1.295 first-party traffic. Alongside the checksum, the block carries the prompt/turn stamps real Claude Code sends (`cc_prompt_id`, `cc_turn_origin`, `cc_prompt_index`, `cc_turn_index`), tracked per session with tool-result continuations counted as further turns of the same prompt. The matching `x-claude-code-prompt-id` and `x-claude-code-request-class` transport headers ride along on every OAuth request.

Real Claude Code also fingerprints the machine in the request body (`metadata.user_id` with a device id, an account uuid, and the session id). If you have ever run Claude Code on this machine, the extension reads that device id and account uuid from `~/.claude.json` and sends the same fingerprint. Without that file there is nothing faithful to send, so `metadata.user_id` is omitted rather than invented.

All of this applies only to your subscription (OAuth) login; plain API-key requests pass through unchanged. Subscription requests also opt out of Pi's Anthropic message threads, which real Claude Code does not use: Pi adds no `thread` field and no `message-threads` beta to them. A beta header or payload hook that you configure yourself is still sent as you set it, and an OAuth token supplied through `ANTHROPIC_AUTH_TOKEN` instead of `/login` bypasses the extension, threads included. Otherwise the `anthropic-beta` feature flags follow Pi's built-in provider (feature-driven), which is an intentional divergence from Claude Code's own longer list: claiming betas whose wire effects Pi does not implement would risk unparseable responses for a weak fidelity gain.

### Staying on the current version

Anthropic rejects the header if the version does not match a real Claude Code release, so the extension looks up the newest release on npm at startup and caches it in `~/.pi/agent/pi-claude-auth.json` (under `claudeCode`; the directory follows `PI_CODING_AGENT_DIR` and `--agent-dir`). On the next start, an old `claude-code-version.json` from earlier versions is deleted. Its version is copied into `pi-claude-auth.json` first, unless that file already exists or the old file holds no valid version.

If npm is unreachable, it falls back to that cache and shows a yellow notification. With no cache to fall back on, it uses a built-in version and shows a red notification, which means requests may be rejected or billed as extra usage. These notifications do not interrupt typing or session startup. Offline runs stay quiet.

## When Claude refuses

The Fable 5 family (Fable 5, Fable 5.1) and the Opus 5 family (Opus 5, Opus 5 Fast, Opus 5.5) run some requests past a safety classifier. When it blocks one, your turn dies with an error instead of an answer, often after Claude has already done real work.

Instead of leaving you with a dead turn, this extension pauses and offers two ways out.

**Continue with Claude Opus 4.8** switches models and carries on from where things stopped. Finished tool work stays. Opus 4.8 stays selected for the rest of the session, so you keep going without another interruption.

**Edit and retry** rewinds to just before whatever set the classifier off and gives you the prompt box back, still on the original model. Work finished earlier in the turn stays put. If the refusal followed a batch of tool calls, the whole batch goes, since keeping half of it would leave a tool call with no result. Anything you had typed comes back in the editor. The refused path is still there under `/tree` if you want to look at it.

Press Escape to take neither and keep the refusal.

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

## Environment variables

| Variable                      | Use                                                                                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ANTHROPIC_CLI_VERSION`       | Override the Claude Code version. Must be valid semver, or the extension ignores it and uses the resolved version.                                                                                           |
| `CLAUDE_CODE_ENTRYPOINT`      | Override the entrypoint name sent in the billing header and user-agent.                                                                                                                                      |
| `ANTHROPIC_USER_AGENT`        | Override the whole user-agent string.                                                                                                                                                                        |
| `PI_CLAUDE_AUTH_DEBUG`        | Set `1` to write diagnostics to `~/.pi/agent/pi-claude-auth-debug.log`. The log redacts secrets.                                                                                                             |
| `PI_CLAUDE_AUTH_REFUSAL_MODE` | Refusal policy for the Fable 5 and Opus 5 families: `ask` (default) or `auto`.                                                                                                                               |
| `ENABLE_PROMPT_CACHING_1H`    | Set `1`, `true`, `yes`, or `on` to use Claude Code's one-hour prompt-cache TTL for subscription requests. This overrides short retention. Pi's equivalent process-wide setting is `PI_CACHE_RETENTION=long`. |

## Credits

- upstream foundation: [pankajudhas81/pi-claude-auth](https://github.com/pankajudhas81/pi-claude-auth)
- this fork: [edxeth/pi-claude-auth](https://github.com/edxeth/pi-claude-auth)

## License

MIT
