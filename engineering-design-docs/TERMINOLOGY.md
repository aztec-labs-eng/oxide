# Terminology

| Term                    | Meaning                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exit                    | An L1 portal call that releases funds to an executor. It is a withdrawal finalization or a refund.                                                                                                      |
| Withdrawal              | The normal way to move funds from L2 to L1. It has two steps: the withdrawal initiation, then the withdrawal finalization.                                                                              |
| Withdrawal initiation   | The L2 transaction (the initiation transaction) that spends notes and sends a withdrawal message to the portal.                                                                                         |
| Withdrawal finalization | The L1 `withdraw` call. It consumes the withdrawal message from the Outbox and releases the funds. It needs a proven initiation transaction and an enclave co-signature.                                |
| Refund                  | An exit for funds that have no withdrawal message after a portal freeze. It is one L1 call with a proof against the frozen archive. The kinds are unprocessed deposit, frozen deposit and frozen notes. |

```
exit = withdrawal finalization | refund
withdrawal = withdrawal initiation (L2) + withdrawal finalization (L1)
```

A refund has no L2 step. See [Withdrawal](./oxide.md#withdrawal) and [Recovering stuck funds](./oxide.md#recovering-stuck-funds).
