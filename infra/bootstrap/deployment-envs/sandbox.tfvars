# Disposable integration environment in the labs sandbox account. The lower
# resolver limits keep an end-to-end bootstrap test deliberately inexpensive.

account_id          = "936303389581"
deployment_env_name = "sandbox"
region              = "us-east-1"
ec2_key_name        = "oxide-tee-sandbox"
l1_chain_id         = "11155111" # Sepolia

svc_host_instance_type = "t3.2xlarge"
ephemeral              = true

resolver_gateway_reserved_concurrency = 4
resolver_api_throttle_rate            = 0.5
resolver_api_throttle_burst           = 1
budget_limit_usd                      = 250
