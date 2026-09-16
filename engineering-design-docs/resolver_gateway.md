# Resolver gateway deployment

## Deployment serialization

The stage holds an S3 lock during image staging and function updates. This prevents overlapping deployments from mixing code and configuration. The existing manifest bucket stores the lock. The AWS CLI must support conditional S3 puts.

The script does not steal locks. After a crash, inspect `resolver-gateway/deploy-lock` in the manifest bucket. Confirm that its recorded run stopped before deleting the object. Manual AWS changes require operator coordination.
