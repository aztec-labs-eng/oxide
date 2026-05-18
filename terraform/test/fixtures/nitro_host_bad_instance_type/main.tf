terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40, < 7.0"
    }
  }
}

provider "aws" {
  region                      = "us-east-1"
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}

# T-family — not Nitro-Enclaves-capable. nitro-host validation must refuse.
module "nitro_host" {
  source        = "../../../modules/nitro-host"
  name          = "ok-name"
  key_name      = "k"
  instance_type = "t3.large"
  ami_id        = "ami-00000000000000000"
  vpc_id        = "vpc-deadbeef"
  subnet_id     = "subnet-deadbeef"
}
