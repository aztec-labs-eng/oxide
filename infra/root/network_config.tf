# One VPC per deployment environment. The first /20 is reserved for network
# services and the second /20 contains that environment's four subnet tiers.
locals {
  network_configs = {
    dev = {
      vpc_cidr = "10.82.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
    devnext = {
      vpc_cidr = "10.87.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
    v6-dev = {
      vpc_cidr = "10.89.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
    global-dev = {
      vpc_cidr = "10.91.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
    postquantum = {
      vpc_cidr = "10.93.0.0/16"
      availability_zones = [
        "eu-west-2b",
        "eu-west-2c",
      ]
    }
    v6-prod = {
      vpc_cidr = "10.88.0.0/16"
      availability_zones = [
        "us-east-1a",
        "us-east-1b",
      ]
    }
    v6-staging = {
      vpc_cidr = "10.90.0.0/16"
      availability_zones = [
        "us-east-1a",
        "us-east-1b",
      ]
    }
    sky-staging = {
      vpc_cidr = "10.85.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
    sky-prod = {
      vpc_cidr = "10.86.0.0/16"
      availability_zones = [
        "eu-west-2a",
        "eu-west-2b",
      ]
    }
  }
}
