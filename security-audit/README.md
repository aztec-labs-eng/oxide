# Security audit: malicious-host attacks on the oxide TEE boundary

`2026-08-tee-host-threat-model.md` is the report. `repro/` holds the runnable proof for finding H-1.

The threat model is the one behind the 2026 Signal SGX contact-discovery vulnerabilities: the enclave image is
trusted and its PCR0 is verified correctly, but the parent instance is fully attacker-controlled, and the attacker
can also launch clones of the same image. No hardware or microarchitectural side channel is assumed.
