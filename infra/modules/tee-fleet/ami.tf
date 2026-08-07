# ---------- Fleet host AMI (Image Builder) ----------
#
# Hosts launch from a pre-baked AMI carrying the whole host toolchain, so scale-out — and the
# replacement path every failure mode relies on — installs nothing from the internet: boot-time
# dependencies collapse to S3 (EIF + boot bundle, via the gateway endpoint) and ECR. The image is
# built by `terraform apply` itself (aws_imagebuilder_image blocks until the build finishes,
# ~20 min) and rebuilds only when the recipe content changes; a routine apply is a no-op. The AL2023
# parent resolves to the latest release at build time, so bumping `bake_revision` alone is enough to
# pick up base + package patches.
#
# Replaced images leave their old AMI registered — existing launch templates keep referencing it
# until the next per-version deploy. Prune superseded AMIs by hand.

locals {
  # Node runs the tee-proxy and the host agents' probe. Must stay on the major the proxy image is
  # built and tested on (node:24-slim in the Dockerfiles). Pin from
  # https://nodejs.org/dist/<version>/SHASUMS256.txt (linux-x64.tar.xz).
  node_version = "v24.19.0"
  node_sha256  = "14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647"

  # Bump to force a rebake with unchanged contents (fresh AL2023 base + package patches).
  bake_revision = 1

  host_component_yaml = yamlencode({
    name          = "oxide-tee-host"
    description   = "TEE fleet host toolchain: Nitro CLI, Docker, socat, jq, pinned Node."
    schemaVersion = "1.0"
    phases = [
      {
        name = "build"
        steps = [
          {
            name   = "packages"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "dnf install -y aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel docker jq socat tar gzip amazon-cloudwatch-agent logrotate",
                "systemctl enable docker",
                "usermod -aG ne ec2-user",
                "usermod -aG docker ec2-user",
              ]
            }
          },
          {
            name   = "node"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "curl -fsSLo /tmp/node.tar.xz https://nodejs.org/dist/${local.node_version}/node-${local.node_version}-linux-x64.tar.xz",
                "echo '${local.node_sha256}  /tmp/node.tar.xz' | sha256sum -c -",
                "mkdir -p /opt/node",
                "tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1",
                "ln -sf /opt/node/bin/node /usr/bin/node",
                "rm /tmp/node.tar.xz",
              ]
            }
          },
        ]
      },
      {
        name = "validate"
        steps = [
          {
            name   = "versions"
            action = "ExecuteBash"
            inputs = {
              commands = [
                "/usr/bin/node --version",
                "nitro-cli --version",
                "docker --version",
                "socat -V | head -1",
              ]
            }
          },
        ]
      },
    ]
  })

  # Components and recipes are immutable per (name, version); deriving the patch from the content
  # makes any change mint a new version (create-before-destroy, then a rebuild) while an unchanged
  # config keeps the existing image.
  bake_version = "1.0.${parseint(substr(sha256("${local.bake_revision}:${local.host_component_yaml}"), 0, 5), 16)}"
}

data "aws_iam_policy_document" "ec2_trust" {
  statement {
    sid     = "EC2AssumesThisRole"
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ami_builder" {
  name               = "oxide-tee-ami-builder-${var.deployment_env_name}"
  description        = "Image Builder build instance for the fleet host AMI."
  assume_role_policy = data.aws_iam_policy_document.ec2_trust.json
}

resource "aws_iam_role_policy_attachment" "ami_builder" {
  for_each = toset([
    "arn:aws:iam::aws:policy/EC2InstanceProfileForImageBuilder",
    "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.ami_builder.name
  policy_arn = each.value
}

resource "aws_iam_instance_profile" "ami_builder" {
  name = "oxide-tee-ami-builder-${var.deployment_env_name}"
  role = aws_iam_role.ami_builder.name
}

resource "aws_imagebuilder_component" "host" {
  name     = "oxide-tee-host-${var.deployment_env_name}"
  platform = "Linux"
  version  = local.bake_version
  data     = local.host_component_yaml
  tags     = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_imagebuilder_image_recipe" "host" {
  name         = "oxide-tee-host-${var.deployment_env_name}"
  version      = local.bake_version
  parent_image = "arn:aws:imagebuilder:${var.region}:aws:image/amazon-linux-2023-x86/x.x.x"
  tags         = var.tags

  component {
    component_arn = aws_imagebuilder_component.host.arn
  }

  lifecycle {
    create_before_destroy = true
  }
}

# No subnet/SG: the builder runs in the default VPC's default subnet with a public IP — it needs the
# AL2023 repos and nodejs.org, and fleet hosts' private subnets deliberately have no such access.
resource "aws_imagebuilder_infrastructure_configuration" "host" {
  name                          = "oxide-tee-host-${var.deployment_env_name}"
  instance_profile_name         = aws_iam_instance_profile.ami_builder.name
  instance_types                = ["t3.medium"]
  terminate_instance_on_failure = true
  tags                          = var.tags
}

resource "aws_imagebuilder_image" "host" {
  image_recipe_arn                 = aws_imagebuilder_image_recipe.host.arn
  infrastructure_configuration_arn = aws_imagebuilder_infrastructure_configuration.host.arn
  tags                             = var.tags

  timeouts {
    create = "90m"
  }

  lifecycle {
    create_before_destroy = true
  }
}
