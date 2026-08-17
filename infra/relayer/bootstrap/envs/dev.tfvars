# Dev relayer. Account and region are in infra/relayer/envs.json; only relayer-bootstrap settings
# live here.

# Disposable: lets `bootstrap destroy` run at all, and sets the key deletion window to AWS's 7-day
# minimum instead of 30. Must be set BEFORE 30-keys is applied.
ephemeral = true
