# Changelog

## Unreleased

- First version: page views, web vitals, fetch and XHR calls, and errors,
  sent to `POST /v1/rum` (ADR 0019).
- Session replay as a second entry, `apilens-browser-sdk/replay`: an opt-in
  recording of the DOM, masked in the browser, sent to `POST /v1/rum/replay`
  as numbered segments (ADR 0020). Off unless imported and given a sample
  rate; the main bundle does not carry the recorder.
