# @oxide/enclave-lib

This package contains only the code that the enclave (`@oxide/tee-enclave`) imports. The enclave image includes this package, so a change here changes the enclave PCR0.

Add a module here only if the enclave imports it. Put all other shared code in `@oxide/oxide-lib`. Exceptions are `encryption.ts`, which keeps both sides of the HPKE protocol together, and the generated `oxide_constants.gen.ts`.

When the enclave uses only part of a module, the other part is in `@oxide/oxide-lib` under a different module name. For example, the enclave side of the RPC codec is `codec.ts` here, and the client side is `client_codec.ts` in `@oxide/oxide-lib`. No module path is in both packages, and `@oxide/oxide-lib` does not re-export this package. Import each symbol from the package that defines it.

The tests for this package are in `@oxide/oxide-lib`, together with the test helpers. Most of these tests also use `@oxide/oxide-lib` code, and a dependency from this package on `@oxide/oxide-lib` would make a cycle.
