---
"@oxide/tee-attestation": patch
---

`generateTestCertChain` now retries `openssl x509 -req` until the emitted outer ECDSA signature has both R and S encoded with effective length 48 (the on-chain `Asn1Decode.uint384At` decoder positionally reads bytes assuming exactly 48-byte scalars and silently mangles shorter ones). Without the retry, ~1.5% of e2e portal runs landed on a chain whose `verifyTeeClientCert` reverted with `"invalid sig"` despite the signature being mathematically valid.
