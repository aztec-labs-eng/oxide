# @oxide/oxide-lib-tee

This package contains only the code that the enclave (`@oxide/tee-enclave`) needs. The enclave image includes this package, so a change here changes the enclave PCR0.

Add a module here only if the enclave imports it. Put all other shared code in `@oxide/oxide-lib`. When a module holds both enclave code and client code, keep the client code in the `@oxide/oxide-lib` module with the same name. Exceptions are `encryption.ts`, which keeps both sides of the HPKE protocol together, and the generated `oxide_constants.gen.ts`. Only the client's MLKEM1024-P384 implementation, from `@noble/post-quantum`, is in `@oxide/oxide-lib/encryption.ts`, so it stays out of the enclave image. The tests and test helpers for this package are in `@oxide/oxide-lib`, so a change to a test does not change the enclave.

Only `@oxide/tee-enclave` imports this package. `@oxide/oxide-lib` compiles its own copy of `src/` in `oxide-lib/src/tee/`, against its own `@aztec-labs/*` versions, and re-exports each module at the same path. Thus the enclave can stay on older Aztec versions, and an Aztec bump in the other packages does not change the PCR0. `oxide-lib/scripts/copy_tee_sources.mjs` writes the copy. Edit the code here, never in the copy.
