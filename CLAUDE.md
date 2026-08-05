# Oxide

The full system design lives in [engineering-design-docs/oxide.md](./engineering-design-docs/oxide.md). Read it before making any non-trivial change — it covers the portal protocol (deposit / withdraw / freeze / refund), the TEE registration & signing flow, and the L1 / L2 / enclave trust model. The off-chain relayer (deposit/withdrawal watchers, submitter, profitability) has its own spec in [engineering-design-docs/relayer.md](./engineering-design-docs/relayer.md).

## Workflow rule: keep the engineering-design-docs in lockstep with code

Any change to:

- `l1-contracts/src/core/**` (OxidePortal, Caps, TEERegistrationLib, the CertManager/NitroValidator attestation forks), `l1-contracts/src/periphery/**` (stealth-deposit SIPA/DepositPool, the name registry + resolver, the atlatl tipped-portal/Pool), `l1-contracts/src/generated/**` (the bb-emitted refund + resolver verifiers)
- `noir-projects/**` (oxide_token_contract, oxide_token_lib, frozen_notes_refund, frozen_deposit_refund)
- `yarn-project/oxide-lib/**`, `yarn-project/oxide-client/**` (protocol library + client flows)
- `yarn-project/tee-enclave/**`, `yarn-project/tee-proxy/**` (enclave runtime, proxy), `yarn-project/oxide-lib/src/attestation/**` (attestation verification)
- `enclave/**` (Dockerfile, build/deploy scripts, systemd units, CloudFormation)

MUST be reflected in engineering-design-docs/oxide.md in the same change. Changes to `yarn-project/oxide-relayer/**` (relayer watchers, submitter, CLI/config) MUST instead be reflected in engineering-design-docs/relayer.md. If the code change is genuinely doc-irrelevant (typo fix, comment-only, test-only with no protocol impact), explicitly note that and skip the doc update — but make it a deliberate decision, not an omission.

## Workflow rule: `infra/bootstrap/keys` is the key inventory — keep it complete

`infra/bootstrap/keys/prod.keys.yaml` is the authoritative list of every piece of signing or derivation material oxide's mainnet protocol depends on; `infra/bootstrap/keys/README.md` is its human summary. Read both before touching anything that handles a private key, and treat them a 'soon-to-be' authoritative source of truth.

Prod is the only environment under KMS custody — dev and staging have no manifest and manage no KMS keys, because their material is testnet throwaway that stays in Secrets Manager. Declare mainnet material only.

Any change that adds, removes, moves or re-scopes mainnet key material MUST update the manifest and the README table in the same change. If you find material that exists in code but is missing from the manifest, flag it, then add the declaration — a gap in the inventory is a bug in the inventory. Adding a `provision:` block provisions a real KMS key on the next apply, so add one only when the consumer can actually use a KMS-backed signer; otherwise declare the entry without it.

A declaration is `id`, `owner`, `tier`, `signs`, `rotatable` and `blast_radius`, plus `use_case` (A1–A5) for anything that signs, plus `scheme`, `wrap_reason`, `justification` and `expiry` for `kms-wrapped`. `blast_radius` is one sentence — the plan fails past 200 characters. A credential that is not a key (an API key, a URL embedding one) goes in `secrets:` instead, with `what`, `leak_cost` and `rotation`.

## Design-doc style

BE EXTREMELY TERSE. DO NOT REPEAT YOURSELF.

Design docs should progress from:

- system overview, high level purpose and function
- functional interface (what it does, inputs/outputs, how the user uses it)
- technical design

engineering-design-docs/oxide.md is read fresh by people who don't know what it used to say. Write each edit declaratively, as if the prior draft never existed.

Anti-patterns (all warning signs you're narrating a transition rather than describing state):

- "X is not Y — it is Z" / "rather than Y, X does Z" / "the binding is to A, not B"
- parenthetical corrections like "(this one is actually …)", "(unlike earlier)"
- "in practice, users should not …" used to argue against a strawman
- explaining what changed and why; just describe what is

Sniff test: if the new wording only reads naturally because you remember the wording it replaced, rewrite it from scratch.

engineering-design-docs/oxide.md is a high-level protocol spec, not an implementation handbook. Keep it at that level:

- **Yes:** the protocol's actors, trust model, message flows, signature shapes (including concrete schemes — "ECDSA over secp256k1", "Schnorr over Grumpkin", "SHA-256 over the public-input layout"), validity conditions the enclave attests to, why each check exists, the freeze model, the refund flows. Naming concrete standards (EIP numbers, cipher suites, RFCs) is fine where they're a real protocol-level constraint and would otherwise be vague (e.g. "exceeds the EIP-7883 per-tx gas limit", "ECDSA over secp256k1 P-384 leaf cert").
- **No:** Solidity function signatures, storage slot numbers, file paths, capsule/log encoding specifics, library version numbers, CI/build/deploy/IaC content, test layouts, dev workflow. Concrete gas numbers and benchmarks are out; named gas constraints that shape the protocol (like an EIP-defined per-tx limit forcing a staging pipeline) are in.

Tone is narrative and succinct, not exhaustive. Use full sentences and short paragraphs; lean on bullet lists for properties/checks but not for everything. Math (`$$ … $$`) and short fenced code blocks are fine when they clarify a protocol-level shape (a hash preimage, a public-input layout, a one-line conditional capturing a freeze rule). They are not fine as a substitute for prose, and never quote actual Solidity / Noir / TS code from the repo.

Target audience: a reader who wants to understand the protocol's design and trust assumptions, not someone who wants to implement or modify it. If a sentence would only matter to someone working on the code, it belongs in code comments or a separate doc.

## Code comments

BE EXTREMELY TERSE IN COMMENTS. DO NOTE EXHAUSTIVELY COMMENT. THE CODE SHOULD GENERALLY DOCUMENT ITSELF. USE SIMPLE WORDS.

Do not document the same idea in two different places.

Use long code comments only to explain a subtle or difficult idea.

Doc comments should say what the thing is for and why it exists. Skip step-by-step implementation walkthroughs, formula reproductions, and verbatim restatements of constants.

The "describe the system, not the diff" principle applies to code comments too. A comment is read by someone who has never seen the prior version of the code — write it as if no prior version existed.

Anti-patterns to avoid when writing or editing comments:

- "X used to do Y" / "the old signer hashed it as Z" / "previously this returned …" — refers to deleted code that a future reader cannot see.
- "now calls into X instead of Y" / "we switched from X to Y" / "rather than X, this does Y" — narrates a transition rather than the current behavior. (Exception: fork-divergence docs that contrast with an upstream that still exists.)
- "TODO: not necessary for now" / "for now we skip …" — "for now" hides an unsupported case behind temporal language. Say what is missing, not what is temporary.
- References to functions, types, or fields that no longer exist (e.g. `Grumpkin signer`, `signTokenOperation` after a rename) — every named identifier in a comment is a claim that it exists today.

When editing code, check that the surrounding comments still describe what the code now does. If a comment names something that was renamed or removed, fix or delete the comment in the same change — stale comments are worse than missing ones.

FOR EACH COMMENT, RUN THIS TEST: if the comment:

- only makes sense to someone who remembers the prior implementation
- provides no additional information than the immediately surrounding code
- includes anything that could be construed as fluff by a stringent reviewer

THEN DELETE OR REWRITE IT.

REMEMBER: BE TERSE!

### Style

- **Line width**: 120 characters (`printWidth: 120` in `.prettierrc.json`). Wrap comments and code at 120, not 80. Fill each comment line up to 120 before wrapping — do not break early at ~80/100; a multi-line comment should look like prettier reflowed it, with only the last line short.
- **File names**: name a file after the primary class/type it contains (snake_case of the symbol — `RateLimiter` → `rate_limiter.ts`). When a file has no single dominant export (a grab-bag of helpers, a barrel), name it for its role instead.

## Markdown style

Markdown in this repo (notably engineering-design-docs/oxide.md) is NOT hard-wrapped at 80 chars — paragraphs are single long lines and the editor handles soft-wrap. Preserve that style on edits.

## Pre-push checks: run format + lint before every push

CI gates are split across three toolchains (`forge fmt`, `nargo fmt`, `prettier`, plus `eslint`), and a single unformatted Solidity import or stray Noir whitespace turns the whole PR red. Before any `git push` (including a force-push after a rebase), run:

```
./bootstrap.sh format            # writes fixes in place across noir-projects, l1-contracts, yarn-project
(cd yarn-project && ./bootstrap.sh lint)   # eslint across every @oxide workspace
```

If anything was reformatted or auto-fixed, commit it (`git commit --amend` if the change should belong to the last commit; a separate `chore: format` commit otherwise) BEFORE pushing. The check-only equivalents are `./bootstrap.sh format --check` and `(cd yarn-project && ./bootstrap.sh lint)` — use them when you only want to confirm the tree is clean. Pushing without this step is what turns `ci-format` / `ci-required` red and forces a follow-up commit.

The CI checks themselves are listed in `.github/workflows/ci-format.yml` and `.github/workflows/ci-lint.yml`; keep this section aligned with whatever those jobs actually run.

## Pull requests: open as drafts

`gh pr create` MUST include `--draft`. Only mark a PR ready for review when the user explicitly asks to.
