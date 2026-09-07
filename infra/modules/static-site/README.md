# static-site

Private S3 bucket + CloudFront with Origin Access Control. Two modes via inputs:

- **Routed SPA** (default): `spa_fallback = true` rewrites 403/404 to `/index.html` (200) for deep links; the writer syncs assets (`allow_writer_delete = true`).
- **Path-served single file**: `spa_fallback = false`, `default_root_object = ""` (a bare `/` 404s rather than silently 200-ing), `allow_writer_delete = false` (the bucket policy withholds `DeleteObject`). Used for the deployment-env manifest `<deployment-env>.v4.json`.

The bucket stays private in both modes: CloudFront-with-OAC is the only reader. The bucket-policy write grant carries an `s3:x-amz-server-side-encryption = aws:kms` condition, and `secure-bucket` default-encrypts the bucket with the same key.
