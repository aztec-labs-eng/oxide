# deploy-boundary

The permissions boundary on a deploy role: a service ceiling the caller supplies, and a Deny on IAM
and organizations writes that every deployable shares.

The Deny is the control, so it has one home. Each of the three trees — protocol `10-core`, resolver
`00-core`, relayer `bootstrap` — used to carry a byte-identical copy, which is how a security control
drifts: one gets edited, the other two do not, and nothing notices.

A boundary caps; it does not grant. An action absent from `ceiling_actions` is denied however wide
the role's own inline policies are — which is the first thing to check when a deploy is denied
something its policy plainly allows.

The ceilings genuinely differ and stay with the callers: the protocol runs a fleet (ECS, autoscaling,
ELB), the resolver runs a database and a function (RDS, ElastiCache, API Gateway), the relayer runs
one host and gets neither.
