# 0020 — Session replay: opt-in DOM recording stored as numbered segments next to the session's events

**Context.** ADR 0019 gave APILens the browser side of an API call: sessions, views, web vitals, fetch calls and errors. It left session replay out as "not about the API" and the largest cost in bundle size, main-thread time, storage and privacy review. Both points still hold. What changed is the question people ask once the events are there: a fetch failed on `/checkout`, the trace shows the 500, and the next question is what the person did before it and what they saw after it. The event list answers that in words. A recording answers it in ten seconds.

This ADR reverses that one line of ADR 0019, with the costs it named handled as constraints, not ignored: the recorder is a separate bundle that is never loaded unless asked for, recording is off by default, everything on the page is masked by default, and a recording is always tied to the session's API calls.

Research behind the decision: the open-source replay products and the `rrweb` recorder they share. They converge on one architecture, which is adopted:

- The recorder serialises the DOM once (a full snapshot) and then records mutations, pointer moves, scrolls, inputs and viewport changes as incremental events. It records the DOM, not video.
- The SDK buffers events and sends them as small numbered **segments** every few seconds, compressed in the browser. A segment is immutable once sent.
- Two sampling modes. *Session* mode records the whole session from the start. *Buffer* mode keeps only the last minute in memory and sends nothing until an error happens, then sends the buffer and keeps recording. The second is what makes replay affordable: most of its value is the recordings that end in an error.
- Privacy is decided in the browser, before anything leaves it: text and inputs are masked and media is blocked by default, and the page opts elements out, not in.
- The server stores segment payloads as opaque blobs with a small metadata row each, and builds the list of recordings by aggregating that metadata at query time.
- The player rebuilds the DOM in a sandboxed iframe and puts the session's other events (page views, network calls, errors) on the same time axis.

What is not copied:

- An object store for the payloads. APILens is one binary with Postgres and ClickHouse; a recording must work on that install.
- Canvas, WebGL, cross-origin iframe and network body recording. Each multiplies size and privacy risk for a narrow use.
- Console capture, heatmaps, rage and dead click detection. They are features built on a recording, not part of storing and playing one.
- A second session concept. A recording belongs to the RUM session and uses its id.

**Decision.**

*Identity.* A replay is the recording of one RUM session. Its id is the `session_id` of ADR 0019, so the replay, the session's `rum_events` and, through `trace_id`, the API requests and traces are one join away from each other. A session has at most one replay.

*Recorder.* The browser SDK gets a second entry point, `apilens-browser-sdk/replay`, that carries `rrweb`'s recorder. The main bundle does not import it; an app that does not ask for replay downloads nothing more. It plugs into `init` as an integration:

```js
import { init } from "apilens-browser-sdk";
import { replay } from "apilens-browser-sdk/replay";

init({ key: "apl_pub_…", replay: replay({ sessionSampleRate: 0, onErrorSampleRate: 1 }) });
```

- `sessionSampleRate` (default 0) is the share of sessions recorded from their start. `onErrorSampleRate` (default 0) is the share of the remaining sessions that keep a rolling buffer and are stored only if an error happens. The decision is made once per session and kept in `sessionStorage`, so a multi-page session keeps its mode and its segment counter. Replay follows the RUM session sample: a session that is not sampled for RUM is not recorded.
- The buffer holds the events since the full snapshot before last; a new full snapshot is taken every 60 seconds, so the buffer is between one and two minutes long and always starts with a snapshot.
- A segment is flushed every 5 seconds, when it reaches 512 KiB uncompressed, and when the page becomes hidden, loses focus or is left; while it is hidden, everything that waits is sent, one segment after the other. Segments are numbered from 0 with no gaps. One request is in flight at a time. A segment that gets no answer or a 5xx is sent again under the same number three times, 5, 10 and 30 seconds apart; after a fourth failure, or an answer of 401, 403, 413, 422 or 429, the recorder stops for the rest of the session. The segment counter moves only when the endpoint has stored a segment, so a segment lost while the page was closing is replaced by the next page's first one and never leaves a hole. A recording with a hole cannot be played, so the recorder never skips a segment.
- A recording stops after 60 minutes, and starts again under the new id when the RUM session rotates.

*Privacy defaults.* All on unless the app turns them off:

- `maskAllText`: every text node is replaced by asterisks of the same length in the browser. The attributes that carry text (`placeholder`, `title`, `aria-label`) and the label of an `input` button are masked the same way, in each event before it is kept, because the recorder itself leaves them readable.
- `maskAllInputs`: every input value is masked. Password inputs are masked whatever the option says.
- `blockAllMedia`: `img`, `video`, `audio`, `picture`, `svg`, `canvas`, `object`, `embed`, `iframe`, `map` and icon links are recorded as a grey box of the same size, and images named in CSS are left out: every `url()` of an inline style, of a stylesheet and of a rule added from script is recorded as `none`. Fonts, imported stylesheets and references into the page (`url(#clip)`) are kept, since they are not images and the replay needs them. `unblock` exempts elements by selector.
- `recordCanvas`, off by default: the drawings on `<canvas>` elements are recorded as pictures, two a second, also while media is blocked. A canvas has no text or elements to mask, so the choice is all or nothing and belongs to the app. Pictures were chosen over recording every drawing call because their cost on the page does not grow with how busy the canvas is. The player shows them by painting each picture behind its canvas from outside the replay frame, so the frame keeps its sandbox and no script from a recording runs. A picture is accepted only as WebP, PNG or JPEG data. WebGL and drawing recorded call by call are not played back.
- Classes on the page override per element: `apilens-block` (box), `apilens-mask` (mask text) and `apilens-ignore` (do not record input events). The `unmask` option keeps the text, labels and input values of chosen elements readable while the rest is masked. The closest mark wins, so `apilens-mask` inside such an element masks again; passwords stay masked, also while the page shows them as text. `maskPatterns` masks what a pattern matches in text that is readable, for an app that knows its own formats: it runs in the browser, before the scrubber of ADR 0023, which is set per install.
- The page URL in the recording is cut to origin and path, like every other RUM URL. Attributes inside the DOM, link targets among them, are recorded as they are.
- Canvas content is recorded only with `recordCanvas`. Cross-origin iframes are never recorded, and no option turns them on. A `<base>` element, a frame written inline (`srcdoc`) and the name of a file chosen in a file input are never recorded either.
- The recorder pauses when nobody has done anything for five minutes, and after a single DOM change of more than 10,000 nodes, which is dropped. It writes an `apilens.pause` event with the reason and starts over with a full snapshot at the next click, key, scroll or touch. After three pauses for DOM changes the recording ends at the fourth. Request and response bodies and headers, and console output, are not recorded unless the app turns them on (ADR 0022).
- Masking happens in the browser: what an app leaves masked never reaches the server. The server adds a second pass for secrets with a fixed shape (ADR 0023).

*Ingest.* `POST /v1/rum/replay?key=apl_pub_…` on the ingest role, next to `POST /v1/rum`, with the same browser key, origin check, quota and User-Agent reduction. The body is sent as `text/plain`, so the browser sends no preflight. It is one JSON header line, a newline, then the payload:

```
{"session_id":"…","segment_id":3,"replay_type":"session","encoding":"gzip","started_at":"…","ended_at":"…","events":118,"full_snapshot":false,"sdk":"apilens-browser-sdk/0.2.0","environment":"production","release":"web@1.4.2"}
<gzip bytes of the JSON array of recorder events>
```

- `encoding` is `gzip` (the browser's `CompressionStream`) or `identity` where that API is missing. The header is always plain, so the edge validates and routes a segment without inflating it first.
- Limits: 4 MiB per request, 20 MiB inflated (the inflater stops there, so a small body cannot expand without bound). They were 2 MiB and 8 MiB at first; the first snapshot of a page with several megabytes of stylesheets did not fit, and such a page recorded nothing, `segment_id` below 4000. The inflated payload must be a JSON array. The edge does not parse the recorder events: their format belongs to the recorder and the player.
- A segment counts as one record against the key's rate limit and its stored bytes against the project's ingest volume.
- A segment sent twice replaces itself: the table keeps one row per session and segment.
- Answer: `200 {"accepted": 1}`.

*Storage.* One ClickHouse table, `rum_replay_segments`: one row per segment with its metadata (project, app, environment, session, segment number, time span, event count, inflated size, whether it holds a full snapshot, replay type, release, SDK, origin, reduced User-Agent) and the payload as the JSON text, compressed by the column codec (`ZSTD(3)`). `ReplacingMergeTree` ordered by `(project_id, session_id, segment_id)`, partitioned by day, TTL from the retention key `rum_replays` (30 days by default, 1 to 3650). The table is in the project purge list.

There is no object store. A recorded minute is 50 to 300 KiB of JSON before compression and compresses about ten to one; the list and the session page read the metadata columns only, and the player reads payloads a few segments at a time by primary key. The payload is behind a narrow read (`segments of session S from N`), so moving it to object storage later changes one query and one insert, not the API.

*Read API.* Three endpoints on the query role, with dashboard authentication and the project read permission:

- `GET /api/v1/rum/replays`: the recordings in a window, newest first, aggregated per session from the segment metadata and joined with the session's `rum_events` counts (views, API calls, errors), its first view and its browser, OS and device. A recording whose last segment arrived in the last 30 seconds is `live`.
- `GET /api/v1/rum/replays/{session_id}`: one recording: the same summary, its segment index, and the session's events (views, fetch calls with status, duration and trace id, errors, capped) for the timeline.
- `GET /api/v1/rum/replays/{session_id}/segments?from=N`: recorder events from segment N on, as stored, up to a byte budget, with `next` when there are more.

*UI.* Under the `rum` section flag: a **Session replay** list, and a player page. The player rebuilds the DOM with `rrweb`'s replayer in a sandboxed iframe (scripts in the recording never run), with play, pause, speed, skip inactivity and a scrubber that marks page views and errors. Next to it, the session's events in time order: clicking one seeks the recording to it, and a fetch call links to its request and trace. Segments load progressively. While a recording is live the player polls for new segments every 5 seconds and appends them, which is how a session is watched while it happens: about ten seconds behind the person.

*Section flag.* Replay ships under `sections.rum`. It has no flag of its own on the server: a browser that is not told to record sends nothing.

**Consequences.**

- An app that does not opt in is unaffected: same bundle, same requests, same storage.
- Masking by default means the first recording a team sees is rows of asterisks. That is the intended first impression. Readable text is a decision the team makes per app and can reverse.
- Recording costs main-thread time on the recorded page: one DOM serialisation per snapshot and a mutation observer. Buffer mode pays that cost for sessions that are then thrown away. Both rates default to 0.
- Payloads in ClickHouse make the table heavy per row. The read paths never select the payload unless they play it, and inserts are batched by bytes. An install recording a large share of a busy site will want object storage: ADR 0021 adds it as an optional backend.
- A recording shows what the masking let through. Operators who turn masking off take on the review of what their pages render.
- The recorder's event format is stored as is. A recorder upgrade must stay readable by the player in the console; the SDK and console pin the same major version of `rrweb`.

**Out of scope.** Canvas and WebGL, cross-origin iframes, console and network body capture, heatmaps and click analytics, mobile, search inside recordings, server-side scrubbing, sharing a recording outside the project, a billing meter. An object store backend was out of scope here and is ADR 0021. Clicks, console output and network details were out of scope here and are ADR 0022. Server-side scrubbing was out of scope here and is ADR 0023. Search inside recordings was out of scope here and is ADR 0024.
