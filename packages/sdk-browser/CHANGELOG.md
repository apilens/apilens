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
