# Gemini-Web provider — implementation detail

Adds the Gemini models of a Gemini-Web proxy site to DeepSeek Harness as a
**native** provider: provider id `gemini-web`, display name `Gemini-Web`, three
models. The site address is per-machine configuration, entered on the plugin's own
config page (插件 → Gemini-Web) — this package ships no endpoint of its own.

Nothing leaves the DSH process. There is no gateway, no local port, and no
OpenAI-protocol hop: the adapter speaks the site's own HTTP protocol directly.

## Layout

| File | Role |
|---|---|
| `index.js` | Host half: credential-backed account, Settings route, LLM route registration |
| `src/adapter.mjs` | `LlmAdapter` implementation: request building, stream translation |
| `src/site.mjs` | The site's HTTP protocol: login, car entry, page tokens, upload, StreamGenerate, media download |
| `src/media.mjs` | Generated media persistence (`gemini-media/`) and DSH `present` deliverable bridge |
| `src/session.mjs` | One long-lived site session: reuse, persistence, car choice, refresh |
| `src/failure.mjs` | Failure class that survives the Harness boundary |
| `client.js` | Browser half: the configuration page on the plugin's own card |
| `cordis.patch.yml` | Bundle patch row |

## One registration, and why there is not a second

`ctx.llm.registerAdapter()` is the whole of it: it makes the route run, and the
composer's model selector reads the live route table plus `listModels()`, so
nothing else is needed for the provider to be usable.

DSH also offers `ctx.llm.registerConfigurableProviders()`, which feeds 设置 → 模型.
This bundle deliberately does not call it. That page edits every row through one
generic provider form whose curated layouts exist only for the two adapter
families DSH ships, so a third-party route lands on its `unknown` layout: a hint
where the fields go and a permanently disabled Apply button. Listing this provider
there would therefore offer a card that cannot be configured, and imply its account
is set up the way the others are. The account is machine state in the credential
store, edited on the plugin's own page, so that page is the only correct place for
it — and the models page stays honest by not mentioning this provider at all.

Had a row been wanted, it would have taken a directory entry *plus* a `Config`
schema projecting at least one **volatile** field: the settings service publishes
namespaces only for entries that do, and an empty `z.object({})` yields no form, so
the row is dropped silently with no error. `settingsNs` would have had to equal
the loader entry id (`gemini-web` from `cordis.patch.yml`), not the package name.

## The configuration page is a plugin page, not a settings section

`settings.section` adds a row to the application settings sidebar. An account for
one plugin is not an application-wide setting, so the page registers into
`plugins.bundle.config` instead: keyed by package name, rendered inside the plugin
manager's own `data-plugin-config` container on that bundle's card, and it also
marks the bundle as one that has configuration. The component receives
`{ view: 'page' }` and no `form`; the slot supplies the container, so the page
draws none of its own.

## What this package may import

A bundle installed from GitHub (`github:owner/repo#sha`) resolves only what it
declares: the profile's `node_modules` holds the bundle's own dependency tree.
The published `@deepseek-ai/*` copies are also different module instances than the
running Host's, so `instanceof` cannot work across that boundary even when a name
resolves.

Hence the adapter extends nothing and imports nothing from the Host: it is a plain
class with the method set the registry calls, and `GeminiWebError` sets its own
`code` and `failure` data properties because the runtime's normalization reads
those rather than the class. That is why `src/failure.mjs` exists. The package
therefore declares **no runtime dependencies at all**.

The site address, user name and password live in **one credential record** —
`credentialKey('dsh-gemini-web', 'account')` — whose payload also holds the
session snapshot. Consequences:

- nothing secret is in the package, the profile patch, or any file GitHub ships;
- installing the repo on another machine provisions nothing; each machine fills
  its own account;
- the password is write-only over the route: the page learns `hasPassword`, never
  the value, and a blank password on save keeps the stored one.

The record is read and written only through the credentials seam
(`readRecord` / `modifyRecord`), which is also what makes a concurrent write safe.

## Settings route

`/__dsh-gemini-web/api`, registered on `webServer` as an exact route.

| op | method | effect |
|---|---|---|
| `read` | GET/POST | Current account state and session status |
| `plan` | GET/POST | Fetch cached or live Gemini subscription plan summary |
| `listCars` | GET/POST | List usable cars with quota and local cooldown status |
| `save` | POST | Validate, store, then log in to prove it |
| `saveLimits` | POST | Validate and store custom contextWindow / maxTokens limits |
| `test` | POST | Rebuild the session with the stored account |
| `selectCar` | POST | Manually switch the active session to a specific car |
| `forget` | POST | Clear the user name and password |

Guards: registered with `auth: 'required'` on `webServer` and gated on an
admitted `owner` Peer (`peer?.principal?.kind === 'owner'`); 16 KB body cap; a 10 s body
read deadline; a JSON content type required on POST (a cross-origin form post cannot
set one without a preflight, adding CSRF defense-in-depth alongside `auth: 'required'`
and the `owner` Peer gate); JSON only; unknown operations refused; and a **GET may never
run a mutating op**, so an `<img>` tag cannot rewrite a secret. A response is only
written when the client is still connected: a `save` can outlive the page that asked
for it.

`save` normalizes the account **inside** the credential record's write path, so the
read it validates against and the write it produces cannot be split by a snapshot
being persisted in between. The address is stored as its origin: the site client
only ever builds `${origin}/...` URLs, so a path, query, fragment or embedded
credentials would be silently dropped.

Saving doubles as the connection test. A page that only stored values would let a
typo survive until the first chat turn, where the error surfaces far from its
cause.

## Session: why it is not built per turn

Measured on this machine:

| Path | Cost |
|---|---|
| Login | 1.6–2.3 s |
| Car entry + page-token scrape | ~3.4 s |
| Full build (login + car + tokens) | 4.6–7.4 s |
| **Adopt a persisted snapshot** | **~1 ms** |

The site's own session cookie lives about a day. So the jar, the chosen car and
the page tokens are persisted as one snapshot and **adopted directly on the next
run with no network call**. A snapshot the site has since stopped honouring is
discovered on the first RPC, and the adapter heals that turn: drop the session,
rebuild once, repeat the identical request. Retrying there is safe because the
healing happens before anything has been streamed to the user.

`invalidate()` also marks the persisted copy as dead, so the rebuild that follows
logs in instead of re-adopting the snapshot that was just rejected. It takes the
session it is rejecting as an optional second argument: with two concurrent turns
holding the same dead session, the first one to rebuild must not be undone by the
second one calling `invalidate()` after the new session is already held.

`rebuild()` is single-flight. The agent loop issues one request at a time, but a
title generator or a compaction summarizer can run beside a turn, and two
concurrent logins would mint two cars and two unrelated conversation spaces. A
build belongs to a generation counter, and a build that finishes after an
invalidation is discarded rather than published.

`warm()` refreshes in the background once two thirds of the TTL has passed, and it
**forces** the rebuild: an ordinary rebuild would re-adopt the same persisted
snapshot, because that snapshot is still inside its TTL, and the refresh would
never happen.

## Car (车道) selection

The site's account pool offers many "cars". Three rules matter:

- **Tier-aware car filtering up front.** Cars are classified by structured fields
  (`isUltra`, `isPro`, `accountType` — never by `carID` name) and matched against
  the account tier from `/frontend-api/getme` (fetched in parallel with `listCars`
  when uncached): Pro accounts exclude both Ultra and Free cars (so `gemini-neon`
  never routes to a Free car); Ultra accounts exclude Free cars and prefer Ultra
  before Pro; unknown/free accounts exclude Ultra.
- **The chosen car is sticky.** A working car is remembered and reused; ranking
  the pool costs a round trip and only happens when no remembered car is left.
- **Typed car cooldowns and cookie reuse.** A car that fails a turn is put into
  cooldown via a strict allowlist `carCooldownFor(code, upstreamCode, { carScoped })`
  without re-logging in (`authCookies` are reused unless `AUTH` fails): `QUOTA`
  (`1003`/`1173`) and account-unavailable `1061` cool for **60 min** (`QUOTA_CAR_TTL_MS`),
  `RATE_LIMIT` cools for **2 min** (`TRANSIENT_CAR_TTL_MS`), and `carScoped` entry
  failures cool for **10 min** (`DEAD_CAR_TTL_MS`). Platform/transient errors
  (`TIMEOUT`, `TRANSPORT`, non-`carScoped` `SERVER`, `EMPTY`, canned responses) return
  `0` and only use request-scoped `avoidCarIds` so one-shot platform outages never
  poison healthy cars; a car that hits 2 consecutive retryable `SERVER` (5xx) errors
  within 2 min—or fails with 5xx while another car succeeds on the same turn—is
  cooled for **2 min** (`TRANSIENT_CAR_TTL_MS`) so retries do not loop back to it.
  A cooldown only orders the pool, it never vetoes it: when every usable car is
  cooled, up to 2 earliest-expiring ones are probed and the site's own answer
  decides. Only the site reporting zero usable cars fails with non-retryable
  `QUOTA`.

A different car means a different conversation space, so threads minted under the
previous one are unreachable and history falls back to text replay. Any re-entry,
even onto the same car, mints a new space, so the thread map is cleared whenever a
session is rebuilt after the first one.

## Stream translation

One turn is one `StreamGenerate` RPC. The response is `)]}'` followed by blocks
whose declared lengths are unreliable, so frames are found by scanning to a
balanced closing bracket. The scanner keeps its own cursor, depth and string state
across chunks: rescanning the accumulated buffer from the start on every chunk is
quadratic, and a long answer arrives as many small chunks.

Steps and answer text each grow monotonically and independently. A frame may carry
only one of the two, so assigning both together from that frame blanked the other.

The site genuinely streams: thinking titles land seconds before any answer text.
They become one reasoning block; the answer becomes a text block. Block indices
are assigned in first-seen order rather than assuming which arrives first.

`reasoning-delta` is emitted only on a **strict extension** of the accumulated
steps, because a retried turn replays its steps from the top and may word them
differently — slicing a reworded prefix would send a fragment cut out of a
sentence.

## The three site quirks this handles

1. **No tool protocol.** `tools` is bridged: the prompt head asks for one strict
   JSON envelope, and the settled answer is parsed back into tool calls. The
   envelope is cut out by a balanced-brace scanner, so a nested `arguments` object
   is not truncated at its first inner `}`. A JSON object is only treated as a call
   when it names an **offered** tool *and* carries an object `arguments`; that is
   what keeps an answer quoting `{"name":"read_file"}` as an example from being
   executed as a call and swallowing the whole answer. Every tool result of a step
   is sent, not only the last one, and an envelope recognized after a text block
   has already opened still closes that block before the calls are emitted.

   A top-level `tool_calls` fence can follow a progress note. If Gemini appends
   `End of tool calls.` alone or with a known simulated waiting message, the
   adapter holds back the fence and requests a clean reply in the same thread.
   This requires valid JSON naming only offered tools and skips user-quoted
   notices. The original block never executes. The correction shares the
   malformed-envelope retry budget. A repeated notice or missing thread raises
   a non-retryable `UNKNOWN` error to avoid an outer retry loop. Ordinary
   explanations after a fence remain visible as prose.
2. **Canned fallback vs. refusal.** Short whole-message-anchored site templates
   (`<= 120` chars) are split into transient **fallback** errors (error phrase +
   retry prompt, e.g. "Something went wrong… Please try again", "出了点问题。请稍后重试。")
   and **refusal** templates (e.g. "I seem to be encountering an error…", "As a
   language model…", "我只是一个语言模型…"). A threaded hit resets only that
   thread on the same car once. Unthreaded normal prompts allow one same-car
   retry (skipped when the full replay is `>= 300 KiB`), then at most **one**
   car switch (request-scoped `ttl = 0`, without writing global cooldown). If the second car also hits, the turn
   fails fast (`retryable: false`) without poisoning that car: `>= 300 KiB`
   replays raise `CONTEXT_WINDOW_EXCEEDED` (triggering compaction), refusals
   raise `CONTENT_REFUSED`, and fallbacks raise non-retryable `UNKNOWN` (outside
   `providerRetryPolicy.retryableCodes`, avoiding 20× outer retries). Broken or
   `[invalid URL]`-corrupted tool envelopes—and unrepaired `[invalid URL]` prose
   responses—get a one-shot corrective retry in the same thread.
3. **First 40 characters held back.** Both the envelope and the refusal are
   recognizable from the first characters, so text streams only once it is
   plainly prose.

## Models

| id | Site mode (header slot 14) | Efforts |
|---|---|---|
| `gemini-auto` | `6` 自动 | none — the site ignores a level here |
| `gemini-helium` | `1` 日常帮助 | low/medium/high |
| `gemini-neon` | `3` 更深入的分析 | low/medium/high |

Thinking level is header slot 15, mirrored into `inner[80]`: low `1`, medium `4`,
high `2`. `off` is not offered on purpose — the site's "no thinking" path is the
same as asking for its fastest level, so `low` is the honest name for it.

Carbon is a paywall on this account (`upsell_MODE_CATEGORY_ULTRA` opens a
US$99.99/month dialog and the mode never changes), so no model is invented for it.

All three models default to `DEFAULT_CONTEXT_WINDOW = 400_000` and
`DEFAULT_MAX_TOKENS = 128_000`, both configurable from Settings via `saveLimits`.

## Timeouts

- Session calls (login, car, tokens, upload): 20 s whole-request deadline, 4 tries
  by default (2 for `enterCar`, `pageTokens`, and `uploadImage` finalize, where
  upload finalize scales its timeout across 30–300 s by payload size). A 5xx body
  is cancelled before the retry so the keep-alive connection returns to the pool.
- `StreamGenerate`: **45–120 s dynamic header deadline** (45 s base + 1 s per
  20 KB prompt, minimum 90 s when heavy non-image media is attached, capped at
  120 s) plus a **90 s** body idle deadline (`STALL_MS`). Sent with a single try
  so higher-level recovery controls retries and car switching.
- The Settings page waits 65 s for a login; the Host's own deadline is 55 s, so the
  page reports the failure instead of the Host dropping the connection under it.
- Request bodies on the Settings route are read with a 10 s deadline, so a slow
  client cannot hold a connection open.
- A cancelled request (the user stopping a turn) is never retried and never drops
  the held session: it is a cancellation, not a failure.

## HTTP status classification

`StreamGenerate` validates the encoded body against `MAX_REQUEST_BYTES` (`10 MiB -
1 KiB`) up front (raising `CONTEXT_WINDOW_EXCEEDED`), then routes non-2xx
responses through a single `classifyHttpError` classifier: content-filter hits
(`CONTENT_REFUSED`, extracting `【...】` words for up to 3 zero-width-space
respelling retries) take precedence over `401`/`403` → `AUTH`; `413` or a `400`
overflow → `CONTEXT_WINDOW_EXCEEDED`; `429` → `RATE_LIMIT` and `408` → `TIMEOUT`
(both retryable); `>= 500` → retryable `SERVER`; other `4xx` → non-retryable
`SERVER`. An HTTP 200 `text/html` login wall or an empty-stream JSON error body
is also classified (`AUTH` / `CONTENT_REFUSED` / `CONTEXT_WINDOW_EXCEEDED` /
`RATE_LIMIT` / `SERVER`) instead of falling through as `EMPTY_RESPONSE`.

Upstream RPC error frames route through `classifyUpstreamError`: overflow and
content-filter messages take precedence over `401`/`403`/`16` (and `er` `400`) → `AUTH`;
`1003`/`1173` → `QUOTA`; `429`/`1155`/`8` (gRPC `RESOURCE_EXHAUSTED`) → `RATE_LIMIT`;
`4` (gRPC `DEADLINE_EXCEEDED`) → `TIMEOUT`; `13`/`14`/`1061`/`1097` and `5xx` → retryable
`SERVER`; `3` → `CONTEXT_WINDOW_EXCEEDED` (when threaded, `1097` and `3` first reset
only the thread on the same car before any car switch or fail). Any remaining
unclassified upstream code probes one other car before failing fast as `UNKNOWN`,
preventing a broken car from self-locking the persisted session.

Cookie jars are merged by cookie **name**, keeping the newer value. Concatenating
them sent a renewed session cookie twice in one header, and the site reads the
first — the stale one.

## Layered recovery ladder & retry policy

Before surfacing a failure to the harness, `run()` walks a 6-tier recovery ladder
(only while no text has streamed yet):

1. **Request-fixable**: `CONTENT_REFUSED` respells flagged words (≤3 rounds);
   malformed or `[invalid URL]`-corrupted tool envelopes and unrepaired
   `[invalid URL]` prose responses retry once in-thread.
2. **Thread-scoped**: `1097`, threaded `3`, or threaded empty/canned responses
   call `resetThread()` once on the same car without discarding it.
3. **Transport blip**: `TRANSPORT` pauses briefly (400–800 ms jittered) and
   retries once on the same healthy car/thread without discarding cars; sustained
   site/network outages (`site unreachable: fetch failed`) bubble to the outer
   retry policy without poisoning healthy cars. `TIMEOUT` skips same-car retry
   and switches cars immediately to avoid a second 45–120 s wait.
4. **Session/auth**: `AUTH` invalidates auth once, re-logs in, and replays.
5. **Car failover**: `RATE_LIMIT` and `EMPTY` switch cars up to `MAX_CAR_SWITCHES = 3`,
   platform-level `TIMEOUT` / retryable `SERVER` switch at most once (`platformCarSwitches < 1`,
   `ttl = 0`) before outer backoff, while fast-failing `QUOTA` and account-unavailable
   `1061` get a separate `MAX_FAST_CAR_SWITCHES = 12` switches per turn with 60-min TTL
   (fenced by `invalidate() !== false` so stale sessions never poison a new car).
6. **Canned fallback/refusal**: at most 1 car switch, then fail fast
   (`retryable: false`).

Above this, `providerRetryPolicy` asks for `maxRetries: 20` over
`EMPTY_RESPONSE/MALFORMED_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT` with a
500 ms→10 s backoff and `jitterRatio: 0.2` (~2.5 min total recovery window for
intermittent proxy/network outages).

The backoff fields are returned **flat** (`initialDelayMs`, `maxDelayMs`,
`jitterRatio` beside `mode`/`maxRetries`), not nested under `backoff`. A config file's
policy goes through `resolveRetryPolicy()`, which validates the nested form and
spreads it flat; a route's own value skips that step and is used as-is. Returning
the nested form made the retry loop read `initialDelayMs` off the top level, compute
a `NaN` delay, and fail the turn on a durable `llm/retry` event that refused a
non-JSON number.

## Images

An image reaches the model two ways and both are handled: attached to the user's
message, or returned by a tool such as `read_image`. They are the same block shape on
different roles. The site takes images only alongside the prompt text of the step
being sent, so both are uploaded first and referenced in `inner[0][3]`.

**Which images are sent depends on whether there is an upstream thread.** A live
thread already holds the earlier turns' pictures, so only the current step's are
uploaded. With no thread — a fresh session, or one this process never adopted after
a restart — the history is replayed as text, and an image cannot be replayed as text:
its bytes have to be uploaded again or the model sees a conversation with no pictures
in it. Getting this wrong is what produced "I see no image" about a photo pasted
several turns earlier, while the same picture worked after switching to another
provider. The replayed window is the same slice the text transcript covers, so a
picture that rolled out of the transcript is not uploaded again.

Reads and uploads run at most four at a time. An upload that is refused with
`401`/`403` classifies as `AUTH`, so it takes part in the same session heal as the
turn itself instead of failing the turn outright.

Binary images and uploadable media/PDF files travel as uploaded attachments,
paired with compact count markers (`[N image(s)]`, `[N file(s)]`). When older
attachments fall outside the replay lookback window, the transcript marks them
omitted alongside their host path or filename unless that path is already present
in the message text (plain text/code files stay as path references and are never
binary-uploaded or marked omitted).

Reading is `attachments.readImage(ref)`, which answers `{ ref, data }` — the media
type lives on the nested `ref`. Reading it off the top level yields `undefined`, the
upload then names an undefined MIME type, and the site refuses the image without an
error the model can see.

## The adapter contract

The registry calls `providerInfo`, `providerRetryPolicy`, `imageRequestPricing`,
`imageRequestTarget`, `listModels`, `resolveModel`, and `prepareCall` on every
adapter without a guard. This adapter is a plain object, not a subclass of the
published base class (a GitHub bundle cannot depend on the Host's own packages), so
every one of those must be implemented here. A missing `imageRequestPricing` threw
`is not a function` inside context compaction and refused the model switch outright;
`imageRequestTarget` missing would break every request carrying an image.
`imageRequestPricing` answers `undefined` (the site bills per account, not per image
token), and `imageRequestTarget` returns the image unchanged, which is what the base
class default does.

`clearThreads()` is not part of that contract, but the Host calls it: a rebuilt
session, a saved account and a cleared account all invalidate every upstream
conversation, and a thread left in the map would answer with the old context.

## Thread identity

A thread is keyed by a SHA-256 digest of the first user message's full text plus its
first attachment id. A prefix of that text was the old key, and two unrelated chats
that opened with the same boilerplate shared one upstream conversation. The entry
also records how many messages the request had when the thread answered: a shorter
request means the conversation was rewound or forked, so the thread is dropped
rather than continued.

## Generated media (images, videos, music)

Gemini-Web returns generated media inside `StreamGenerate` candidates across
four slots (`extractMedia` in `src/site.mjs`):

- plain images (`candidate[12][7][0]`) and image-to-image edits (`candidate[12][0]["8"][0]`);
- Veo videos (`candidate[12][59]` and protobuf extension map `candidate[12][0]["60"]`);
- Lyria audio tracks and companion music videos (`candidate[12][86]` and `candidate[12][0]["87"]`).

When `StreamGenerate` returns an asynchronous generation notice (such as
`video_generation` in `data[2]["7"]`) without a completed candidate, `streamTurn`
polls `batchexecute` (`hNvQHb`) until the turn settles with text or media (or
falls back to Gemini's status notice on timeout rather than retrying a duplicate job).

Internal Google placeholder lines (`image_generation_content`, `card_content`,
including suffixed ids such as `0_1101`) are stripped from user-facing text,
whitespace-only remnants are suppressed, and `card_content` falls back to
`candidate[22][0]`.

Because upstream media URLs are temporary and session-authenticated, `downloadMedia`
fetches them while the turn's cookies are still live — and `adapter.mjs` starts
prefetching newly discovered media items as soon as their frame arrives during
`StreamGenerate` so transfer overlaps with the remainder of the stream:

- generated image URLs (both Google hosts and proxied `/gg/` or `/gg-dl/` paths)
  are upgraded to `=s2048-rj` with automatic fallback to the raw URL;
- cookies are attached only to the configured site origin and Google media hosts;
- Veo/Lyria `HTTP 206` responses are polled until `HTTP 200` settles (bounded by timeout);
- downloaded bytes are sniffed by magic header (`sniffMediaType`) so mismatched `Content-Type` headers (e.g. `image/jpeg` on PNG bytes) still save with the accurate MIME type and extension;
- HTML login walls are classified as `AUTH`, and response bodies are size-bounded.

`src/media.mjs` saves downloaded files into `<cwd>/gemini-media/` (resolving the
session working directory from DSH's system prompt and working-directory change
notices, with OS temp fallback, and omitting noisy `watermarked_img_*` auto-names
from slugs and descriptions) and bridges them into DSH:

- when the `present` tool is declared, the adapter emits a synthetic `present` tool
  call (up to 4 files) so DSH renders native deliverable cards, and short-circuits
  the follow-up tool-result turn locally with the saved file summary (zero extra
  upstream round trips);
- when `present` is unavailable, the Markdown file summary is appended directly to
  the assistant response.

## Provider-private virtual tools (`attach_media` & `switch_car`)

Because Gemini-Web bridges tools in its own prompt preamble rather than through
DSH's global tool registry, two Gemini-Web-only virtual tools are injected into
`offeredTools` (on non-auxiliary turns with tools) and executed entirely inside
`GeminiWebAdapter.generate()`, keeping other model providers completely unaffected:

- **`attach_media`**: lets the model attach local video, audio, or PDF files (up to
  100 MiB each, 10 per call) directly into `inner[0][3]` on the same upstream thread
  so Gemini-Web can view, listen to, or read them natively. Non-media paths and
  images return a structured error (directing images to `read_image`). When batched
  with external DSH tools, loaded attachments are queued per session for the next
  turn while only external calls are emitted to DSH.
- **`switch_car`**: lets the model switch to another account instance (car) when
  image, video, or music generation hits a quota or account/feature restriction (or
  when the user asks to switch). Omitting `car_id` discards the current car for the
  current request only (`avoidCarIds`, `ttl = 0`) without writing global cooldown,
  and rebuilds on the best other car; passing `car_id` routes through
  `sessions.selectCar()`. Both replay the turn in a fresh session on the new car,
  bounded by `MAX_INTERNAL_CAR_SWITCHES` per turn.

## Known limits

- **Not an official Gemini API.** The site is a third-party account pool; its
  upstream can refuse an account or run out of quota, which surfaces honestly as
  `AUTH` / `QUOTA` rather than a fake success.
- **Tools and images reuse the site's current behaviour**, so a site revamp breaks
  them.
- **A TLS reset mid-body cannot be resumed.** The stream errors and the turn is
  retried from the top.
  `shortcut: body reads are not resumable, upgrade by persisting the frame offset and re-issuing with a resume token if the site ever offers one.`
- **A replayed history re-uploads every image it covers**, so a very long
  image-heavy conversation pays that upload again after a restart. Full replay
  preserves the active conversation surface without silent truncation, relying on
  the 400K window, harness compaction, the `660 KiB` / `750 KiB` single-turn
  replay ceiling (with old tool-output slimming and rolling summary fallback),
  the `10 MiB` encoded body cap, and the `300 KiB` large-replay refusal guard.
- **Token counts are estimates.** The site reports none, so usage is derived from
  character counts to keep the meter populated without pretending to measure.
- **Snapshots expire after 20 h**, comfortably inside the cookie's own day, so a
  rebuild happens on an idle machine rather than mid-turn.
- Quota is metered by the site per account and per car; this bundle does not add a
  local limit.
- **No row in 设置 → 模型.** See the earlier section: that page's generic editor
  cannot configure a third-party account, so this bundle claims no seat there and
  the account is configured on the plugin's own page. Models are still selectable
  in the composer, which reads the live route rather than that page.
