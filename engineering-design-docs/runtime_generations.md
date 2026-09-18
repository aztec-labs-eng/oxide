# Runtime generations

A staging generation has a separate registry, service host, gateway and deployment state. Existing accounts keep the services and contracts recorded for their registry.

Bootstrap owns the generation's public IP allocation, gateway API, execution role, security groups and discovery parameters. The environment root owns the service instance, IP association, gateway Lambda and invoke permission. The gateway API can exist before its Lambda. The version root owns each version's enclave fleet and optional relayer host.

Each runtime root writes an ownership marker before it creates resources. A failed initial apply can leave an incomplete set of resources with that marker. Save a new residual plan for recovery. A legacy state without the marker must have its complete import set before it can be managed.

Version runtime inputs contain the selected contract addresses and versioned secret references. Services resolve those exact secret versions at startup. A version with desired runtime inputs does not fall back to old per-version parameters. The gateway uses the same pinned secret versions. Resolver storage uses a schema and cache namespace derived from the registry address.

Apply bootstrap under the environment administrator before planning runtime resources. Bootstrap plans use the read-only CI role on pull requests or on manual runs from `main`. That role does not accept feature-branch dispatches. Runtime plans use the scoped deploy role and must verify the selected AWS account before reading generation handles.
