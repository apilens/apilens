# 0023 — Session replay: the ingest role scrubs secrets out of a segment before it is stored

**Context.** ADR 0020 masks a recording in the browser and stores it as sent. That was enough while a recording held only the DOM: with the defaults, all text and every input value arrive as asterisks. Two things changed what a segment can carry:

- An app that turns `maskAllText` off sends readable text, and marks what is sensitive itself. Whatever it forgets to mark is recorded.
- ADR 0022 added console output and the headers and bodies of listed calls. Console output is free text. Bodies are redacted by field name in the browser, which misses a secret under a name nobody thought of, or inside a string.

In both cases the browser is the only line of defence, and it is configured per app by whoever integrated the SDK. An operator has no way to say "no card number is ever stored here" for the whole install.

How the open-source replay products handle it: masking stays in the browser, and the server runs a second pass over the recording's text for a short list of patterns that are secrets wherever they appear (card numbers, tokens), replacing the matches before storage. The server pass is a net under the browser's masking, not a replacement for it. That shape is adopted.

**Decision.**

*Where.* The ingest role scrubs the recorder events of every segment after it has inflated and validated them and before it stores them, in ClickHouse or in the bucket (ADR 0021). What is stored and what the player reads is the scrubbed text. Nothing is scrubbed at read time, so a rule added later does not reach recordings already stored.

*What is looked at.* Only the JSON string literals of the payload. Numbers, booleans and structure are never changed, so a scrubbed payload is the same JSON document with some string contents replaced. Literals shorter than 13 bytes are skipped: none of the rules can match in them, and most literals of a recording are tag and attribute names.

*What a match becomes.* Asterisks of the same length, like the browser's masking. The payload keeps its size, the recorder events keep their layout, and a watcher sees that something was there. An escape sequence inside a match is left as it is, so the literal stays valid JSON.

*Built-in rules.* On whenever scrubbing is on:

| Rule | Matches |
|---|---|
| `card` | 13 to 19 digits that pass the Luhn check and start with 2 to 6, written without separators or in the groupings cards are printed in (4-4-4-4, 4-4-4-4-3, 4-6-5, 4-6-4) with spaces or dashes, and not part of a longer number |
| `jwt` | Three base64url parts joined by dots, the first starting with `eyJ` |
| `bearer` | The token after the word `Bearer` (16 or more token characters) |
| `aws_key` | An AWS access key id: `AKIA` or `ASIA` and 16 upper-case letters or digits |

The list is short on purpose. Each rule matches something that is a secret in every app and has a shape that seldom occurs by accident. Email addresses, phone numbers and names are personal data, not secrets with a fixed shape; they are what browser masking is for, and matching them here would blank ordinary page text.

*Custom rules.* `replay.scrub.patterns` holds more patterns as RE2 regular expressions, separated by white space (a pattern that needs a space writes `\s` or `\x20`). An install adds its own token formats or customer id formats there. At most 20 patterns of at most 500 characters each. A pattern that does not compile, or that matches the empty string, stops APILens at start-up with a message naming it. Custom rules are counted together as `custom`.

*Configuration.* `replay.scrub.enabled` is `true` by default. Turning it off stores segments as sent, which is what ADR 0020 did. The setting is per install, like retention: the ingest role has no per-project settings on its hot path for replay, and the built-in rules are not something a project should be able to turn off.

*Cost.* One pass over the payload to find literals, a linear scan for digit runs, and a regular expression only on literals that contain the rule's fixed prefix (`eyJ`, `bearer`, `AKIA`, `ASIA`). Custom patterns run on every literal of 13 bytes or more, so they are the part an operator pays for. RE2 has no backtracking: a pattern cannot be made to take more than linear time.

*Visibility.* `apilens_ingest_replay_scrubbed_total{rule}` counts replaced matches per rule. A rule that fires all the time on an install is a sign that an app records something it should mask in the browser.

**Consequences.**

- A card number typed into an unmasked field, a token printed to the console or echoed in a response body is not stored, whatever the app's SDK options are.
- The net is coarse. It knows shapes, not meaning: a secret with no fixed shape passes, and a 16 digit order number that happens to pass the Luhn check is blanked. Browser masking stays the place where an app decides what is recorded.
- The ingest role now changes replay payloads. ADR 0020's "stored as sent" becomes "stored as sent, minus what the scrubber replaced". The payload stays opaque otherwise: the scrubber does not parse recorder events.
- Scrubbing is not retroactive. Recordings stored before a rule existed keep what they have until retention removes them.
- A segment costs more CPU to ingest. The limit of 20 MiB per inflated segment bounds the work per request.

**Out of scope.** Rules per project or per app, scrubbing at read time, re-scrubbing stored recordings, detection of personal data without a fixed shape (names, addresses), scrubbing of other signals (requests, logs and LLM content have their own privacy policy).
