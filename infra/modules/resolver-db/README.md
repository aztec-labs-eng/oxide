# resolver-db

The resolver's shared SQL store: a single-AZ Postgres instance in private subnets, fronted by RDS Proxy so a scaling gateway fleet multiplexes onto a handful of backend connections instead of one per instance. Reachable only from the gateway's security group and from `peer_cidr_block` (the peered VPC carrying the singleton watcher host — VPC peering gives no cross-VPC security-group references, so that side is admitted by CIDR).

Also mints the RDS Proxy IAM role: the deploy role can never create roles, so it has to be bootstrap-owned.

Clients must issue **unnamed** statements only. A named prepared statement pins the proxy's client connection to one backend connection for the session, degrading pooling to 1:1.

TLS is required, even inside the VPC — this store holds sender↔recipient linkage. Clients verify the proxy against a pinned AWS CA bundle (baked into the service image) rather than the public roots, and `ca_cert_identifier` pins the instance's CA so a rotation is a deliberate change. Operator sessions need `sslmode=verify-full` with that bundle.

## Static master credential

`random_password` into a module-owned `{username, password}` secret (the shape `aws_db_proxy.auth` requires), with **no rotation schedule** — rotation would invalidate the connection URL the gateway and watcher read, and the URL has no way to learn the new one. One master role serves both.

A dedicated least-privilege app role would need a manual `CREATE ROLE` per deployment env: the instance sits in private subnets, so Terraform has no path to run DDL against it.

The password transits Terraform state. The real controls are SSE-KMS state, private subnets, and security-group scoping to the gateway SG plus the peer CIDR — not the secrecy of state. Changing the password is a manual procedure: `ALTER ROLE` on the instance, then update both the credential secret and the composed connection-URL secret.

This store holds sender↔recipient linkage. If the credential surface widens — more consumers, a non-peered reader, state shared beyond the deploy role — revisit least-privilege first. Do not relax its SG or KMS scoping by analogy to the cache, whose contents are throwaway counters.

## Inputs

`name`, `region`, `vpc_id`, `private_subnet_ids`, `gateway_security_group_id`, `peer_cidr_block`, `kms_key_arn`, `credential_secret_name` (required); `master_username`, `database_name`, `engine_version`, `instance_class`, `allocated_storage_gb`, `backup_retention_days`, `ca_cert_identifier`, `tags`.

## Outputs

`proxy_endpoint`, `instance_endpoint`, `database_name`, `master_username`, `master_password` (sensitive), `credential_secret_arn`, `db_security_group_id`, `proxy_security_group_id`.
