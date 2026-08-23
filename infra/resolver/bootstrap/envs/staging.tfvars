# Staging resolver, on Sepolia. Its account is SHARED with the obsidion wallet's tiers, so every
# resource here stays oxide-prefixed. Account and region are in infra/resolver/envs.json.

# 30-keys identity inputs, verified against the staging account on 2026-08-23. The resolver's A2
# record owner takes the narrower `ops` signer declared in keys/staging.keys.yaml; the raw role here
# is the operator path for the A1 resolver deployer.
key_provisioning_role_arn = "arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"
key_admin_role_arns       = ["arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"]
human_signer_role_arns    = ["arn:aws:iam::469938015483:role/aws-reserved/sso.amazonaws.com/ap-southeast-2/AWSReservedSSO_AdministratorAccess_8f35e64f52458178"]
key_step_up_mechanism     = "none"
organization_id           = "o-ccp18nu0g2"
