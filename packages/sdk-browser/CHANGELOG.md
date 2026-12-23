# Changelog

## Unreleased

- First version: page views, web vitals, fetch and XHR calls, and errors,
  sent to `POST /v1/rum` (ADR 0019).
- Session replay as a second entry, `apilens-browser-sdk/replay`: an opt-in
  recording of the DOM, masked in the browser, sent to `POST /v1/rum/replay`
  as numbered segments (ADR 0020). Off unless imported and given a sample
  rate; the main bundle does not carry the recorder.
- A recording carries the person's clicks, and, when turned on, console
  output (`console`) and the headers and bodies of calls to listed URLs
  (`networkDetailUrls`), with credentials and secret fields left out
  (ADR 0022).
- Replay segments are compressed in a worker, off the page's main thread,
  with the main thread as the fallback where a worker cannot start
  (`compressionWorker: false` turns the worker off).
- A page with megabytes of stylesheets is recorded: a snapshot of up to
  18 MB (4 MB compressed) is sent as one segment, where one over 6 MB used
  to end the recording before it began.
- A recording says how it was made (what is masked and blocked) after every
  snapshot, so the player can tell the viewer why it differs from the page.
- Fonts the page loads from script are recorded.
- While text is masked, so are `placeholder`, `title`, `aria-label` and the
  label of an `input` button, which used to be recorded as written. While
  media is blocked, images named in an inline style are left out. The name
  of a chosen file, a `<base>` element and an inline frame are never
  recorded.
- `unmask` and `unblock` keep chosen elements readable while the rest is
  masked and blocked. What `apilens-mask` or `mask` marks inside an unmasked
  element stays masked, in the page, in its attributes and in clicks, and so
  does a password that the page shows as text.
- `maskPatterns` masks what a RegExp matches in text that is otherwise
  readable, before it leaves the browser.
- A segment that fails is sent again three times, 5, 10 and 30 seconds
  apart, where one retry used to end the recording. Everything that waits
  is sent when the page is hidden, loses focus or is left.
- The recorder pauses after five minutes without activity and after a DOM
  change of more than 10,000 elements, and starts over with a new snapshot
  at the next activity.
- An error inside the recorder is no longer thrown into the page.
- A click carries the recorder's id of its element, so the player can point
  at it.
- While media is blocked, images named in a stylesheet are left out too:
  in the stylesheets of a snapshot, in ones that load or change later, and
  in rules and properties set from script. Fonts, imported stylesheets and
  references into the page (`url(#clip)`) are kept.
- `recordCanvas` records what the page draws on `<canvas>` elements, as two
  pictures a second. Off by default, because a canvas cannot be masked.
