# Withdrawal and swap broadcasts

A withdrawal broadcast uses `MessageInOutbox` and belongs to the same L2 transaction as the burn. Its calldata contains `Pool.processWithdrawals` with an empty request array. The relayer reads the burn, obtains the message witness and completes the request before submission. The stored operation ID includes the burn transaction hash. Equal withdrawal payloads from different transactions therefore have separate jobs.

`broadcast_l1_operation_pair_2k` publishes two bounded operation payloads in one private call. A wallet can use it to publish a withdrawal operation and a swap operation while retaining a four-call sponsored batch: authorization, burn, paired broadcast and data publication. The withdrawal waits for its outbox message. The swap uses a balance condition on its escrow. Both broadcasts belong to the burn transaction; their L1 settlements are separate.

Discovery stores all accepted operations from one transaction in one SQL statement. A failed insert leaves none of that batch's new rows. Success telemetry follows persistence. A retry preserves existing pending jobs. Stored jobs from previous versions keep their IDs.

This change does not reconstruct operations lost before this version stored a complete batch. An old partial transaction can contain a surviving row and a missing payload. Retain its old service and recovery path until its outstanding withdrawals settle or refund. The desired staging rollout uses a new version and state store; existing versions remain external resources. Do not treat a storage-format update as evidence that historical withdrawals have settled.
