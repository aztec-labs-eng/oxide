# secure-bucket

S3 bucket wrapper enforcing versioning, customer-managed KMS encryption, a full public-access block, and `BucketOwnerEnforced` ownership; there is no flag to make the bucket public (front it with CloudFront + OAC instead).
