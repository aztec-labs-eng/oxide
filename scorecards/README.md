# Scorecards

One `<component>-scorecard.md` per component group, built from [`scorecard-template.md`](scorecard-template.md).

## Motivation

Maintain a comprehensive view of the state of the whole system, so we can see what the weakest link is and what the different failure modes are.

## Component groupings

- Oxide core (L1 and L2) ([scorecard](oxide-core-scorecard.md))
- Oxide Periphery (L1 and L2): SIPA, pools, account registry, CCIP resolvers, OxideAccount ([scorecard](oxide-periphery-scorecard.md))
- TEE ([scorecard](tee-scorecard.md))
- Relayer ([scorecard](relayer-scorecard.md))
- Resolver ([scorecard](resolver-scorecard.md))
- Deployment-env manifest ([scorecard](deployment-env-manifest-scorecard.md))
- Docs / Recovery Kit

Each card defines its own scope under **Component Description** and **Interfaces**.

## Filling out a card

- Five pillars: CI/CD, Security, Observability, Scalability, Resilience. No more than 3 checks per pillar.
- Every check gets a value, a status of GREEN, YELLOW or RED, and a one line justification.
- Unknown is RED, never blank.
- Group status is the worst check, not the average.
- Re-review on an agreed cadence and update **Last reviewed**.
