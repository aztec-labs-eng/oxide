# Withdraw-and-Execute

Status: Superseded

The earlier CREATE2 executor design is no longer active.

[L1 Contract Refactor and Withdraw-and-Execute](./l1_contract_boundary_refactor.md) defines the active design.

The active design uses a committed executor address and user payload hash. It keeps the existing L2-to-L1 transport and Portal actor envelope.

The active design also keeps the FPC funding cut. The Portal transfers the remaining amount to the committed executor and calls it atomically.
