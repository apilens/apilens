# AI demo data

`feed.mjs` fills a project with recorded AI traffic, so the AI view, the
request drawer and the Consumers page show tokens and spend without any
provider key. It calls no provider. It posts request rows to
`POST /v1/requests` and the LLM calls those requests made to
`POST /v1/llm-calls`, with the same trace id, method, path and consumer, so
each call links to its request.

It needs Node 20 or later and nothing else.

It writes to whatever project the API key belongs to, into the `demo`
environment unless you set another. Use a key of a demo project, not of a
project whose data you care about: the calls and their spend look real.

## Run

```bash
# Print what would be sent, send nothing:
node examples/ai-demo/feed.mjs --dry-run

# Send to a local stack:
APILENS_API_KEY=<project key> node examples/ai-demo/feed.mjs

# Another edge, app or environment, and other data:
APILENS_INGEST_URL=http://localhost:8080 APILENS_APP=ai-demo APILENS_ENVIRONMENT=demo \
APILENS_API_KEY=<project key> node examples/ai-demo/feed.mjs --seed 7 --hours 12
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `APILENS_INGEST_URL` | `http://localhost:8080` | The ingest edge. A trailing `/v1` is fine. |
| `APILENS_API_KEY` | none | A project API key that may create apps (the app is created on first use). Not needed with `--dry-run`. |
| `APILENS_APP` | `ai-demo` | The app the rows are sent as. |
| `APILENS_ENVIRONMENT` | `demo` | The environment. The key must allow it. Keep the default so demo calls stay out of your real environments. |
| `--seed N` | `1` | Another seed gives other tokens, consumers and timings. The same seed at the same time gives the same data. |
| `--hours H` | `6` | The rows spread over the last H hours (1 to 72). |

Each run sends new rows with new ids, so running it twice doubles the
traffic. Calls older than 7 days are refused by the edge, so the timestamps
are always recent.

## What it sends

About 70 requests and 100 LLM calls:

- `POST /summarize`: Claude Sonnet 4.5 with cache reads, and some cache writes.
- `POST /chat`: streamed GPT-4o with time to first token.
- `POST /search`: an embedding, then GPT-4o mini.
- `GET /recommendations`: Gemini 2.5 Flash (with reasoning tokens), and Claude 3.5 Haiku on Bedrock.
- `POST /agent/run`: an agent loop. One request makes 12 calls in one
  conversation (`research-agent`), each with a tool call, the input growing
  every turn.
- A call that fails with `rate_limit_error` and its retry (attempt 2) that works.
- A stream whose tokens are estimated (`usage_estimated`).
- A call through OpenRouter that reports its own cost.
- `POST /classify` on `selfhosted/acme-llm-7b`, a model no catalog prices. It
  shows as unpriced until a price is set in Project settings, AI pricing.
- A background job (`nightly_digest`) on the batch tier, outside any request.

Five consumers share the traffic, in three groups.

## Test

```bash
node --test examples/ai-demo/feed.test.mjs
```

The test builds the batches only; it sends nothing.
