# deploy-boundary

Creates the permissions boundary shared by deploy roles. It allows a caller-supplied service ceiling
and denies IAM, Organizations, and account mutations.

A boundary grants nothing; each role’s policies still define effective access. Protocol, resolver,
and relayer callers provide separate ceilings.
