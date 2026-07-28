# AWS Nitro Enclave

## Performance bottlenecks

- Poseidon2 sponge for ancestor effect proofs requires one BB call per permutation
- Performance bounded by TS single core (no host instance scaling)
- Worst case (64 spends all included in blocks that use 6 blobs) maxes out the enclave for 60s+

See the [report](./tee_benchmark.md)
