# secure-role

Convention wrapper around `aws_iam_role` that rejects, at plan time, inline policy statements with wildcard actions or without a `Condition` block (relaxable per statement via an `OxideAllow*` Sid).
