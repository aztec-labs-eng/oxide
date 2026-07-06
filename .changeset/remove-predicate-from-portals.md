---
"@oxide/oxide-client": patch
---

Remove the deposit-gating compliance predicate from the portal. The `OxidePortal` no longer binds a predicate contract at construction, and `deposit` drops its `predicateAuth` argument — `deposit(recipientHash, amount)` is now the full signature. The shared `MockPredicate`/`IPredicate` and the `predicate-docs` static site that surfaced it are gone, along with the `/oxide/<env>/l1/predicate` shared SSM handle. The env-registry `predicate` field is dropped from the schema entirely; existing published registries are migrated to remove it.
