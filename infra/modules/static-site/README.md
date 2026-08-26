# static-site

Private S3 bucket + CloudFront with Origin Access Control. Two modes via inputs:

- **Routed SPA** (default): `spa_fallback = true` rewrites 403/404 to `/index.html` (200) for deep links; the writer syncs assets (`allow_writer_delete = true`). Used for `apps/registration-ui/`.
- **Path-served single file**: `spa_fallback = false`, `default_root_object = ""` (a bare `/` 404s rather than silently 200-ing), `allow_writer_delete = false` (overwrite-only writer). Used for the env registry's `<env>.json`.

The bucket stays private in both modes — CloudFront-with-OAC is the only reader and writes are gated on SSE-KMS. Set `enforce_writer_kms_key_id = true` when the publisher can send the exact customer-managed key ARN; the bucket then denies missing or different KMS key headers before an unreadable object can be published.
