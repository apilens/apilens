# 0022 — Session replay: clicks, console output and network details travel inside the recording

**Context.** ADR 0020 records the DOM and plays it next to the session's page views, calls and errors. Three questions it cannot answer came up as soon as recordings were watched:

- *When did the person click, and on what?* The recorder stores a click as a pointer event on a node number. The player shows it for a fraction of a second. Nothing lists the clicks or names what was clicked.
- *What did the page print?* A failed call is in the timeline. The warning the app logged just before it is not.
- *What did the call carry?* The timeline has method, path, status and duration. The request that was rejected and the error body that came back are what explain a 422.

ADR 0020 ruled console and network bodies out: each is a way for personal data to leave the page. That is still the default. This ADR adds them as things an app turns on, with limits that hold whatever the app configures.

How the open-source replay products do it: the SDK writes these as *custom events* into the same recorder stream (the recorder has an event type for it), time-stamped like every other event. Network bodies are opt-in per URL. Nothing new is stored or served by the server. That shape is adopted.

**Decision.**

*Custom events in the stream.* The replay entry of the browser SDK adds recorder events of type 5 (custom) with a tag and a payload. They ride in the segment they happened in, are stored and returned with it, and the player reads them from the events it already loads. No new endpoint, table or read.

| Tag | When | Payload |
|---|---|---|
| `apilens.click` | The person clicked or tapped | `selector`, `tag`, `id`, `classes`, `role`, `testid`, and `label` and `text` when text is not masked |
| `apilens.console` | The page called `console.*` | `level`, `message` |
| `apilens.network` | A fetch or XMLHttpRequest call to an allow-listed URL ended | `method`, `url`, `status`, `started_at`, `duration_ms`, `request` and `response`, each with `headers`, `body`, `size`, `truncated` |

*Clicks: on with the recording.* A click names the element the way a developer would find it: tag, id, the first classes, `role`, `data-testid`. All of these are already in the recorded DOM, so a click adds no new kind of data. The element's text and its `aria-label` or `title` are added only when the app turned `maskAllText` off and the element is not inside a masked or blocked one. The element described is the nearest button, link, form control or element with a test id above the click target, or the target itself. `clicks: false` turns them off.

*Console: off by default.* `console: true` records `log`, `info`, `warn`, `error` and `debug`; a list picks levels. Arguments are turned into one line of text, cut at 1000 characters. At most 100 messages are recorded per 5 seconds; the rest are dropped. The SDK's own debug output is not recorded. Console output is free text written by the app, so it is not masked: an app that logs personal data to the console should leave this off.

*Network details: off by default, per URL.* `networkDetailUrls` lists the URLs whose calls are recorded with details, matched like `traceTargets` (a string is an origin or a URL prefix on a path boundary, a RegExp is tested against the full URL). The page's own origin is not included unless listed. For a matching call:

- The URL is origin and path. The query string is never recorded.
- Headers: `content-type`, `content-length` and `accept`, plus the names in `networkRequestHeaders` and `networkResponseHeaders`. A header whose name looks like a credential (`authorization`, `cookie`, `set-cookie`, or any name containing `token`, `secret`, `password`, `key`, `auth`, `session` or `csrf`) is never recorded, listed or not.
- Bodies (`networkBodies`, default true once URLs are listed): text formats only (JSON, text, XML, form-encoded). In JSON and form bodies the value of every field whose name looks like a secret (`password`, `secret`, `token`, `authorization`, `api_key`, `card`, `cvv`, `ssn`, and the patterns in `redactBodyFields`) is replaced by `[redacted]`, at any depth, before the body is cut at 10 KiB. A streamed response (`text/event-stream`) and a binary one are not read. A response body is read from a clone, so the page's own read is not affected, and for at most 3 seconds.

Calls not on the list stay what ADR 0019 records for every call: method, host, path, status, duration, trace id.

*Player.* The panel next to the recording gets three tabs:

- **Timeline**: the session's page views, calls and errors as before, with the recorded clicks between them. Clicks are also marked on the scrubber.
- **Console**: the recorded console output in time order. Choosing a line moves the recording to it.
- **Network**: the session's calls. A call whose details were recorded opens to its headers and bodies. A detail is matched to its call by method, host and path and the nearest start time.

A tab with nothing in it says why: console and network details are recorded only when the app turns them on.

**Consequences.**

- Recordings made before this change play as before; their Console and Network detail are empty and their clicks are not listed.
- A segment grows by what the app turns on. The per-message, per-body and per-window limits bound it; the segment size limits of ADR 0020 still apply.
- The SDK patches `console` methods and, when URLs are listed, `fetch` and `XMLHttpRequest` a second time, on top of the patches of ADR 0019. Both are removed on shutdown, the recorder's first.
- Custom events are part of the stored recording, so retention, purge and the object store of ADR 0021 cover them with no further work.
- What the app turns on here can carry personal data that masking does not see. ADR 0023 adds a server-side pass over the stored payload for the patterns that must never be kept.

**Out of scope.** Recording the query string, binary bodies, WebSocket frames, response bodies of streamed calls, rage and dead click detection, heatmaps.
