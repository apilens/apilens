# 0024 — Session replay: finding a recording by what was clicked or printed in it

**Context.** The Session replay list is ordered by time and filtered by environment. That finds "the recording from ten minutes ago". It does not find "a recording where somebody pressed *Pay now*" or "the sessions that printed `payment declined`", which is how a recording is looked for once there are more than a screen of them.

What happened inside a recording is in its recorder events, and the server does not read those: they are an opaque payload, in ClickHouse or in a bucket (ADR 0021). Searching them at read time would mean fetching and decoding every payload of the window.

ADR 0022 changed what is possible. Clicks and console lines are now written by the SDK as tagged custom events with a small, fixed payload. They can be picked out of a segment without understanding the recorder's format.

How the open-source replay products do it: at ingest, a few kinds of event are copied out of the recording into columns that can be filtered, the list filters on those columns, and a result opens the player at the moment of the match. The recording itself is never searched. That shape is adopted.

**Decision.**

*What is indexed.* When the ingest role stores a segment it reads the segment's events once more and copies out the two kinds a person searches for:

| Kind | From | Kept |
|---|---|---|
| Click | `apilens.click` events | time, the element (`selector`), and what it said (`text`, or `label` when there is no text) |
| Console line | `apilens.console` events | time, level, message |

At most 200 clicks and 200 console lines per segment; an element's text is cut at 200 characters and a message at 500. A segment is five seconds, so the limits only bound a page that misbehaves. Everything else in the payload is skipped without being decoded.

The copy is made after the scrubber ran (ADR 0023), so the index never holds what the scrubber replaced. Text the browser masked is not in a click event at all (ADR 0022): with the default masking a click is found by its element, not by its words.

*Where.* Six array columns on the segment's own row in `rum_replay_segments`: `click_at`, `click_target`, `click_text`, `console_at`, `console_level`, `console_message`. No new table: the index lives and dies with the segment, so retention, project purge and the replace-on-resend rule need nothing new, and it is the same row whether the payload is in ClickHouse or in a bucket.

*How it is searched.* `GET /api/v1/rum/replays` takes three more filters:

- `click`: recordings with a click whose element or text contains this, ignoring case.
- `console`: recordings with a console line whose message contains this, ignoring case.
- `console_level`: only console lines of this level (`log`, `info`, `warn`, `error`, `debug`); alone it finds recordings that printed anything at that level.

A filter is 2 to 100 characters. With `click` and a console filter together a recording must match both, anywhere in the window. Each listed recording then carries `match`: the earliest matching click or line in the window, with its time and its offset from the start of the recording.

The filter is a scan of the index columns of the project's segments in the window. The table is ordered by project and partitioned by day, the columns are small and compress well, and the payload column is not read. There is no token or n-gram index: a substring search over arrays would not use one, and the scan is bounded by project and window. If an install outgrows that, a separate inverted table is the next step and changes this one query.

*In the console.* The list gets two search fields, **Clicked** and **Console**, kept in the URL like its other state. A recording that matched shows what matched and when, and opens the player at that moment (`?t=` in milliseconds from the start, two seconds early so the click is seen happening). The player accepts `t` on any link.

*Old recordings.* Segments stored before this change have empty index columns. They play as before and do not match a search. Nothing is back-filled: the payloads would have to be read back from the bucket, and they age out with retention.

**Consequences.**

- A recording is found by what the person did or what the page said, for apps that record clicks (all that record) and console output (those that turned it on).
- Ingest decodes the outer array of each segment a second time to find the tagged events. Events without an `apilens.` tag are skipped as raw bytes.
- The segment row grows by the text of its clicks and console lines. Both are already in the payload; with the bucket backend this is the first recording text kept in ClickHouse.
- Search is by substring, on clicks and console lines only. Text shown on the page, typed input and network bodies are not indexed: the first is masked by default and all three are where personal data is.
- A search covers the window's limit of 100 recordings like the list does; `more` says when to narrow it.

**Out of scope.** Search over page text, input or network bodies, regular expressions, ranking, saved searches, an inverted index table, back-filling stored recordings, rage and dead click detection.
