# deploy-role

Attaches protocol deployment access to an existing role. Identity, OIDC trust, and the permissions
boundary are created by the bootstrap core stack.

The module grants artifact, compute, state, SSM, secret, KMS, and optional fleet access. Resolver and
relayer roles define separate policies in their own trees.

Required inputs identify the role, account, writable SSM prefixes, readable cross-layer handles,
secret names, artifact stores, distributions, host identity, CMK, and Terraform state prefix.
Optional fleet inputs add TEE bucket, task-role, registrar-role, and Route 53 access.
Optional remote-builder inputs add read-only cross-layer ECR discovery, a tag-scoped SSM/EC2 path,
read-only access to the SSM command log group, and PassRole on one explicit builder role.

SSM, secret, and state inputs must remain layer-scoped. The shared state bucket is narrowed by
`state_key_prefix`.

The module outputs `role_name`.
