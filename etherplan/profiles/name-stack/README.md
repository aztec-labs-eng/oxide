# Name-stack Etherplan profiles

Use one checked-in profile at `<environment>/<name stack ID>.ethpvars` for
each name stack; new IDs use 1-4 lowercase letters followed by `-vN` and carry no environment, so the
directory supplies it. The name-stack workflow reads the exact file from its
checkout, validates its eight quoted string assignments, and records the file
SHA-256 and parsed choices in the provisioned receipt. It fails before any
apply if the file is absent or invalid. The profile contains only owners and
fees. Portal, token, Registry, OperationExecutor, and Broadcaster data come
from verified receipts, and bytecode comes from the contract builds. The
AccountFactory creation-proof pins are computed during provision, so a new
name stack ID needs only owners and fees. The parsed choices are part of the
name stack's anchor: changing a value in an existing profile is refused
under that ID, and needs a new ID and profile.

`local/ns-v1.ethpvars` mirrors the local rehearsal inputs.
The dev profile (`dev/ns-v1.ethpvars`) uses
the dev owner key `0x8fBe…701A` as owner, domain owner, and initial
beneficiary, and borrow the fees of the live staging v12 deployment on
Sepolia. The domain owner signs name-claim authorizations, so the dev smoke
registration needs its key.

Profile values use Etherplan's `name = "value"` assignment form, one per
line. Comments and blank lines are allowed; unknown fields, duplicates,
missing fields, and unquoted values are rejected. The deployment signer and
owner key come from the SSM deployment inputs and must correspond to the
profile's owner address.
