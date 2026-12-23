# Gemini-Web provider implementation

`@dawn2766/dsh-gemini-web` registers `gemini-web` in DeepSeek Harness (DSH). The host process talks directly to the configured website. It opens no additional listener and uses no external runtime dependencies. The site receives login data, prompts, selected conversation history and uploads. It can also direct file transfers to other origins. Use a site you trust.

This document describes the 2.9.1 JavaScript provider for DSH `^0.4.0-alpha.1`. DSH 0.3 is no longer supported. The provider ID, account key and model settings are unchanged. See the [quick start](INTRO.en.md) and [installation guide](../README.md).

## From installation to the first turn

The bundle patch in `cordis.patch.yml` loads the package by name. `index.js` requests `llm`, `credentials` and `attachments`, registers the adapter once through `ctx.llm.registerAdapter`, and mounts its route if `webServer` is available. The model selector reads the live adapter. The browser component in `client.js` uses the bundle’s own `plugins.bundle.config` slot. The generic model settings form does not edit this account.

The adapter implements the host method set without importing a second copy of the host runtime. `GeminiWebError` owns matching `code` and `failure.code` properties so DSH can normalize failures across module boundaries. Internal flags guide local recovery. The DSH retry plugin makes its decision from the normalized failure code and the route policy.

| Component | Responsibility |
| --- | --- |
| `index.js`, `client.js` | Credentials, host services, plugin lifecycle and bilingual configuration |
| `src/session.mjs` | Shared login, account changes, site instance selection, snapshot and cookie persistence |
| `src/site.mjs` | HTTP, RPC framing, background jobs, upload and download |
| `src/adapter.mjs` | Model catalog, turn sequencing, thread validation, usage and delivery |
| `src/context.mjs`, `src/replay.mjs` | DSH projection, digests, attachment selection and byte-bounded replay |
| `src/tools.mjs`, `src/links.mjs` | Tool envelopes, argument checks, URL and Markdown restoration |
| `src/stream.mjs`, `src/output.mjs` | Append-only events, cumulative snapshots, stop strings and output cap |
| `src/attachments.mjs`, `src/media.mjs` | Input files, private media requests, generated files and presentation |
| `src/failure.mjs`, `src/recovery.mjs` | Host failure contract and bounded recovery decisions |

### Configuration and lifetime

The exact route `/__dsh-gemini-web/api` requires host authentication and an owner peer. All POST bodies must be JSON objects. The request reader limits them to 16 KiB and 10 seconds. Responses use `Cache-Control: no-store`. A read-only lookup can stop on disconnect. A committed write still needs to finish its account cleanup and model notification.

| Operation | Method | Effect |
| --- | --- | --- |
| `read` | GET or POST | Return the account view, session status and any cached plan |
| `plan` | GET or POST | Read the plan with a five-minute cache and optional forced refresh |
| `listCars` | GET or POST | Show usable site instances, remaining quotas and local cooldowns |
| `save` | POST | Validate, store the account, reset live work and try to connect |
| `saveLimits` | POST | Update the context and output limits without reconnecting |
| `test` | POST | Clear local cooldowns and reconnect with a fresh login |
| `selectCar` | POST | Select a named instance while keeping the previous session if selection fails |
| `forget` | POST | Clear login details and the snapshot, retaining the origin and limits |

The DSH credential key is `dsh-gemini-web/account`. The public view includes `hasPassword`. It omits the password, cookies and page tokens. A submitted path is normalized to the HTTP(S) origin. Embedded credentials, query parameters and fragments are rejected. A blank password can reuse a stored password only for that same origin. Account storage precedes connection testing, so a failed login can leave saved settings available for correction.

The browser deadline is 65 seconds. The host allows 55 seconds for session operations, including the account lookup. This deadline does not forcibly interrupt a credential store’s own committed write. The browser ignores superseded replies. Account changes and disposal cancel older work and clear the conversation and private-tool state.

### Login and instance selection

A site instance is called a *car* in the web protocol. A login snapshot stores the origin, user, car family, password digest, car ID, cookie pairs, page tokens and authentication time. The digest detects a changed password. The password itself remains in the credential record for future logins. Snapshots must match the account and be younger than 20 hours. A matching snapshot can start without network access. After a turn, an idle adapter can refresh a session once 66% of its lifetime has elapsed.

1. `POST /frontend-api/login` obtains the login cookies. Login and session construction are shared across concurrent callers. Cancelling one caller need not cancel the work another caller awaits.
2. The manager tries a remembered eligible car first. Otherwise it fetches `/frontend-api/geminiCarpage` and resolves the account tier from `/frontend-api/getme` in parallel. It pages at most ten times with a requested page size of 200. Car IDs are normalized before exclusion and ranking.
3. Structured tier flags, status, pending resets and the smaller of five-hour and weekly remaining percentages determine eligibility and rank. Pro excludes identified Ultra and free cars. Ultra excludes free cars and prefers Ultra. Other tiers exclude identified Ultra cars. A profile lookup failure can fall back to the last available tier.
4. `/auth/loginSession` binds cookies to the selected car. `/app/` supplies `SNlM0e`, `FdrFJe` and `cfb2h`. The reader stops as soon as all three tokens have arrived.
5. A successful re-entry advances the session epoch and clears old conversation cursors, even for the same car ID. Cookie updates merge only changed names into the current jar. Later commits win for a shared name. Snapshot writes run serially and only the latest queued snapshot is needed.

The fallback pool probes up to five candidates after a remembered car. If only cooling candidates remain, it probes up to two in expiry order, excluding cars already refused or avoided in the request. A local cooldown changes priority. It cannot by itself establish that the account has no quota.

## From a DSH request to a site prompt

### Models and wire format

| Model | Header slot 14 | Reasoning |
| --- | --- | --- |
| `gemini-auto` | 6 | No effort selector |
| `gemini-helium` | 1 | Low, medium or high, default high |
| `gemini-neon` | 3 | Low, medium or high, default high |

`x-goog-ext-525001261-jspb` carries the mode. An explicit low, medium or high effort sets slot 15 and `inner[80]` to 1, 4 or 2 respectively. `buildInner` places the text in `inner[0][0]`, upload references in `inner[0][3]` and optional conversation and response IDs in `inner[2]`. `StreamGenerate` receives a URL-encoded form containing two JSON encodings of the inner request. The encoded form is checked against 10 MiB minus 1 KiB. The site has no reliable `temperature` mapping or precise token counter.

### When continuation is valid

The active cursor is keyed by `sessionId` or, for calls without a session ID, a digest of the first direct user text and first attachment ID. A key match alone is insufficient. The adapter checks the model and effective head, current epoch and car, age, turn count, preceding history and the last assistant’s text and tool calls. It checks the last assistant’s provider and model when the source specifies them. Tool result IDs, error status, attachment identities and relative order of text and calls contribute to continuity. Ephemeral time samples and DSH tool-registry developer messages do not force a new cursor.

A match sends all inputs since the last assistant, including interleaved tool results and user steering. A miss sends a new conversation with the effective head, available history, current step and, where applicable, a reminder to continue from the latest task. An oversized incremental result also takes this route. Cursors expire after 20 hours of inactivity or 200 upstream turns. At most 200 are retained in memory. Auxiliary calls such as title generation and checkpoint compaction use independent conversations.

`systemPromptOf` puts an explicit one-shot `system` first. For DSH section updates it keeps the latest active content per name, removes retired sections and honors `reset` and `complete`. Current sections are sorted by order and name. The provider does not claim native in-history system updates. The resulting head contains current instructions, while historical assistant quotations can still mention a superseded instruction. Current tool schemas replace registry updates. The latest time snapshot survives a switch. A newer runtime snapshot supersedes older runtime reminders, including a cleared working directory.

### Two different kinds of compaction

**Adapter replay** constructs a request without rewriting DSH history. Direct replay must satisfy both limits. The second cost counts the prompt after two JSON string encodings, excluding their enclosing quotes.

| Material | UTF-8 | Double-escaped |
| --- | ---: | ---: |
| Complete prompt | 660 KiB | 750 KiB |
| Excerpt for one summary | 560 KiB | 640 KiB |
| Retained running summary | 32 KiB | 40 KiB |

An oversized ordinary replay first tries removing only the necessary middle of older, large successful tool results. It keeps their ends, leaves the two newest history entries intact and marks omissions. If a summary is still needed, the planner first tries the original history. It uses the pruned variant if necessary to fit. A normal plan has at most four requests including the final answer. An auxiliary plan has at most twelve. Retries and private-tool rounds have separate budgets.

The planner prefers whole recent entries, then paragraphs or lines, then dense packing at Unicode code point boundaries. If a long tool result must be split, its surviving tail carries the result or error label and call ID when available. A short task that would otherwise appear only in a summary can be pinned verbatim. A very large user request can itself be partially summarized. The site receives each excerpt with the previous bounded summary on an independent conversation, with no files or tools. The final request carries the effective head, summary, retained text and selected uploads. Completed summaries can be reused within the same step only when the chunk count and completed excerpts still match. No summary cache is shared across users or turns.

**DSH checkpoint compaction** requests `purpose: 'compaction'` and appends its own final user directive. This provider preserves that directive, omits tools, and keeps the main conversation cursor untouched. A media result or an accepted background job cannot supply a checkpoint. A rolling summary will not wait for a media job. Empty or recognized canned summaries cannot be accepted as a successful replacement. DSH rejects a summary that finishes with `max-tokens`. If a plan cannot fit, the adapter raises `CONTEXT_WINDOW_EXCEEDED`.

DSH 0.4 can replace the entire answered history with a user-role message whose `source.kind` is `compact-checkpoint`. The adapter uses that marker, not the visible tags, to separate prior work from a new request or tool result. It keeps the summary and quoted `<recent-messages>` together in their original order. Quoted file references do not trigger uploads. With no newer request or tool result, the checkpoint stays in the current turn so work can resume.

### Budget accounting

The default combined window `W` is 400,000 tokens with `O` = 128,000 reserved for completion. The output reservation must be smaller than the window. DSH 0.4 defaults to `retainTail: false`: recent messages are quoted in the checkpoint, not reserved as a separate tail. The pressure threshold is `floor(min(0.8 × W, W − O − 65,536))`, or 206,464 tokens here. The settings page warns when `W − O ≤ 65,536` but allows a custom host policy.

Text costs roughly one token per four UTF-8 bytes. Image pricing is synchronous and estimates 256 visual tokens for each inline occurrence. Offloaded images contribute placeholder text. The input estimate uses the final prompt and selected images. The cache-read estimate follows only the surviving site conversation, including prior private exchanges. The adapter omits `totalTokens` because DSH treats that field as authoritative. Independent summaries, uploads, video, PDF and hidden upstream work make these estimates unsuitable for billing.

The local output guard caps the raw candidate at `4 × maxTokens` bytes less previously committed progress. Only a viable prefix of a stop string or a split surrogate pair waits across frames. A local cut releases the reader, preserves received cookie changes, suppresses incomplete tool calls and discards the shortened response’s cursor. Reasoning titles, local file receipts, retries and hidden protocol traffic are separate from the visible answer budget.

For long inputs DSH may lower `maxTokens` for one call. The adapter reports `max-tokens` without adding a cap or retrying. The host annotates a cut at a lowered cap and can retry once after attempting compaction. Until the step succeeds, a matching external tool result can recover its deferred upload from the original call and working directory. An unrelated step discards it. No file bytes are cached for a retry.

## From site output to DSH events

### Streaming and tools

`site.mjs` uses a streaming UTF-8 decoder and a balanced JSON-array scanner. It tracks strings and escapes across chunks because upstream length lines are unreliable. An individual frame may buffer up to 16 MiB. A later usable candidate can recover from an earlier damaged row. A broken trailer, lost connection or terminal RPC failure normally fails the turn. A legacy `er 500` trailer after usable output has a narrow compatibility exception.

`AnswerStream` translates cumulative snapshots into append-only DSH blocks. It emits distinct thinking titles in one reasoning block and keeps progress and final prose in one text block. The first roughly 40 characters are held for classification. A plausible short fallback or refusal can wait up to 120 characters. Incomplete links, escapes and possible trailing tool blocks are held until their meaning is known. A site edit to text already emitted cannot be retracted. The adapter uses nearby matching text to append a reliable continuation when possible.

The website exposes no native tool field. The prompt asks for a standalone `{"tool_calls":[...]}` object or progress followed by a trailing `tool_calls` fence. An exact standalone call or JSON fence remains compatible. Indented code, outer example fences and ordinary explanations are treated as prose. A standalone example identical to a request is inherently ambiguous.

The parser tries strict JSON before limited repairs for common quoting, escape and trailing-comma errors. It checks every call’s name, argument object, required keys and recognized link damage before dispatching any call. DSH still owns full external-tool validation and execution. Format, required-key and URL corrections have separate one-shot budgets per private round. A dead conversation during correction replays the unexecuted draft and instruction together. The adapter does not accept fabricated tool results. Prose link repair has a separate one-shot continuation path. Local filename detection is heuristic and an ambiguous remote path may remain a link.

The provider adds private tools only to ordinary calls that already offer tools. A caller-supplied tool wins a name collision. `attach_media` accepts up to ten paths per call for audio, video or PDF. `switch_car` requests another instance. Internal rounds are capped at four, followed by a limit notice, and private switch attempts at three. A mixed batch returns external calls to DSH and defers local file reads until a matching external result arrives. The original directory travels with the deferred request. Only the 32 most recent pending batches and 32 presentation notes are kept. These are process-local and cleared on account change.

### Attachments and generated media

The projection and upload paths share one attachment selector. On continuation it considers new inputs. On replay it can include the current user’s references and the most recent parallel tool-image group. If needed, it looks back at most three earlier direct user turns, stopping at a checkpoint. A fresh attachment can replace the need to search older results. Offloaded or unreadable DSH blocks retain omission hints where available. An omitted attachment is not silently fetched through a guessed local path.

The host reads DSH image and file blocks through the attachment service. Projected file handles, user `@` references and private `attach_media` requests resolve against the execution filesystem when available. Relative names are resolved in the workspace associated with that message. A refused workspace operation does not fall back to a same-named host file. Without a compatible read service the standalone path uses local files. Local referenced files and non-image file reads have a 100 MiB per-file limit. DSH owns normalization of image blocks.

Reads and uploads use up to four workers per batch. Uploads start at `/gemini/push/upload/`, then send file bytes to the returned destination. A failed upload stops queued work and cancels siblings. Same-origin file requests can use site cookies. A different origin must supply its own authorization. An external destination may still receive file data and site origin information.

Generated media is deduplicated by URL and can be prefetched while generation finishes. A download is limited to 150 MiB. Known binary signatures take precedence over a mistaken MIME type. Obvious JSON and HTML errors are rejected. Some unknown formats rely on the declared type. Saving failures are reported per asset, so a failed sibling does not remove successful files.

With an active workspace, files go into `gemini-media/`. A DSH filesystem provider must support `resolve`, `processPath` and `writeBytes` with exclusive creation. Unsupported or denied writes are reported. Local output uses exclusive creation and cleans up an incomplete write. With no workspace, the host uses `dsh-gemini-web-media` under its temporary directory. If `present` is offered, up to four saved files are sent as native deliverables and the matching receipt can finish locally without another generation.

### Recovery and deadlines

A normal chat step uses one `StreamGenerate` call. Local recovery operates on the smallest repeatable part of the step. The site transport makes one generation POST per attempt. Other HTTP operations have their own bounded transport retries. In the default provider policy, DSH can retry `RATE_LIMIT`, `SERVER`, `TIMEOUT` and `TRANSPORT` up to five times with exponential delay starting at 500 ms, capped at 10 seconds, with 20% jitter. A host override can change that policy.

| Observation | Decision |
| --- | --- |
| Reader lost before visible prose | One local retry after 400–800 ms. A continuing transport failure can reach DSH. |
| Dead thread `1097` or ambiguous invalid argument `3` while threaded | Clear the cursor and replay once on the same car. Persistent `3` can request compaction. A new-thread `1097` can probe one alternative without restarting the outer budget. |
| Authentication failure | Refresh login once within local recovery unless the job is already accepted. |
| Quota `1003` or `1173`, unavailable account `1061` | Share at most twelve quick switches per DSH call. Affected cars are deprioritized for 60 minutes. Preserve the upstream code on failure. |
| Rate limit or empty answer | Share at most three slower switches per DSH call. Rate limits cool for two minutes. An empty response alone does not cool a car. |
| Timeout or retryable server failure | Share one alternative per private round. Two nearby server errors on the same car, or a proven successful alternative after a server error, can trigger two minutes of cooldown. |
| Explicit car refusal | Use a ten-minute cooldown and try another eligible car locally. An explicit upload refusal reports `FILES_API`. |
| Canned fallback or refusal | Try a thread reset or a short same-car retry, then at most one alternative. A large replay of at least 300 KiB or a rolling replay skips the extra same-car attempt. Repeated canned replies on large inputs can request compaction. This is a heuristic. |
| Explicit site content rejection | Distinguish it from a rejected login. The existing compatibility path may rewrite named terms with zero-width separators on up to three retries. This can affect literal code, identifiers and paths. |
| Already emitted prose or committed progress | A failure that would trigger automatic retry or compaction becomes `STREAM_CLOSED` with the original error as its cause. An unseen private follow-up may still recover locally. |
| Background job accepted with a conversation ID | Prefer status lookup by ID after a broken stream. Confirm inline text after the stream settles. An accepted job failure cannot resubmit the generation through the default retry policy. |

| Stage | Default limit |
| --- | --- |
| Ordinary HTTP headers and non-generation body idle gap | 20 seconds and 30 seconds respectively |
| Generation headers | 45–120 seconds based on encoded size, at least 90 seconds for non-image attachments |
| Generation body idle gap | 90 seconds between reads |
| Background `hNvQHb` polling | 5-second interval, 240 seconds overall, early exit after three consecutive transient lookup failures |
| Video or audio still answering HTTP 206 | 5-second interval, up to 180 seconds for readiness, then a separate body idle limit |

Polling checks recent turns against the requested IDs. A timeout may return the site’s own waiting notice. Loss of the connection before any job acknowledgement remains ambiguous. The protocol provides no end-to-end guarantee of exactly-once remote execution.

## Verification

Run `npm test` for the offline suite, `npm run test:package` for a clean temporary consumer, and `npm run bench` for local timing probes. The package smoke test checks the complete file set, DSH version requirement and registration, the three models, request identification, two turns and disposal. The JS workflow covers Linux and Windows. The [2.9.0 audit](AUDIT-2.9.0.md) records historical measurements, not validation of this release.
