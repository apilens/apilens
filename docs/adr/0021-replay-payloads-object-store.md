# 0021 — Replay payloads: an optional object store, with ClickHouse as the default

**Context.** ADR 0020 stores a session replay as rows of `rum_replay_segments`, the recorder events of each segment in a `payload` column. That keeps a recording working on the smallest install: one binary, Postgres and ClickHouse. It named the cost: payloads make the table heavy per row, every background merge rewrites them, and backups and replicas carry them. It left an object store out of scope and kept the payload behind one insert and one read so that it could be added later.

It is added now, before replay is recorded at volume. An install recording a few hundred sessions a day never notices the payload column. An install recording a large share of a busy site holds hundreds of gigabytes of it, which is what object storage is for and what a column database is not.

**Decision.**

*Two backends, chosen per install.* `replay.storage.backend` is `clickhouse` (the default, ADR 0020 unchanged) or `s3`. With `s3` the payload of a segment is written to a bucket and the row keeps only its metadata and the object's key. Nothing else changes: the ingest endpoint, the read API, the SDK and the player are the same.

*S3 API only.* One client speaks the S3 API, which Amazon S3, Google Cloud Storage (interoperability endpoint), Cloudflare R2, MinIO and Ceph all serve. There is no backend per cloud. Settings: `replay.storage.s3.endpoint`, `region`, `bucket`, `prefix` (default `replays`), `access_key_id`, `secret_access_key`, `insecure` (plain HTTP, for a MinIO on the same network) and `path_style`. With no access key the client uses the credentials of the environment (the `AWS_*` variables, then the instance or workload role).

*Object layout.* One object per segment:

```
<prefix>/<project_id>/<YYYY-MM-DD>/<session_id>/<segment_id, 6 digits>.json.zst
```

The day is the UTC day of the segment's first event, the same value the table partitions by. The object is the JSON array of recorder events, zstd-compressed. The project comes first so that purging a project is deleting one prefix, and the day second so that retention is deleting whole day prefixes with no listing of sessions.

*The row says where its payload is.* `rum_replay_segments` gets a `payload_key` column. Empty means the payload is in the `payload` column; otherwise `payload` is empty and the key names the object. The read path looks at the row, not at the configuration, so an install that switches backend keeps playing what it recorded before the switch, in both directions.

*Write order.* The edge writes the object, then submits the row. An object without a row (the row's insert failed) is invisible and is removed by retention. A row without an object cannot happen through this path. A segment sent twice writes the same key twice and keeps one row. If the object store does not answer, the segment is refused with 503 and the SDK retries it under the same number.

*Reads.* The segments endpoint reads the page's rows, then fetches the objects they name, a few at a time. A segment whose object is gone (deleted by a bucket rule, say) is left out, as a row with a broken payload already is, and the player shows the hole.

*Retention.* ClickHouse drops rows by TTL; a bucket has no TTL that follows `retention.rum_replays`. A daily job lists the project prefixes and their day prefixes and deletes every day older than the retention period plus one day. Operators who prefer a bucket lifecycle rule can set one as well; the job then finds nothing to delete.

*Project purge.* The files step of the purge (which removes export files) also deletes the project's prefix. It is idempotent, like every purge step.

*No migration of existing payloads.* Rows written before the switch keep their payload in ClickHouse until their TTL. Replay data lives 30 days by default; copying it between stores is not worth a tool.

**Consequences.**

- The default install is unchanged and still needs no bucket.
- With `s3`, `rum_replay_segments` is a small metadata table: a few hundred bytes per segment.
- Playing a recording costs one object read per segment, a few in parallel. A page of segments that took one query now takes one query and up to twenty small reads.
- A bucket is one more thing that can be down. Ingest answers 503 for replay segments while it is; nothing else on the edge depends on it.
- Recordings are in a second place that holds what the page showed. The bucket must be private; the binary never hands out object URLs, it reads the objects itself after the project permission check.
- A new dependency: an S3 client (`minio-go`).

**Out of scope.** A backend per cloud SDK, presigned URLs for the player, moving existing payloads between stores, object storage for anything other than replay payloads, encryption beyond what the bucket provides.
