# nitro-cli for laptops: build-enclave (unlike run-enclave) needs no Nitro hardware, only the
# Docker daemon, so any box can assemble the EIF and measure PCR0 by mounting its docker socket
# into this image. Used by deploy/fleet-stage.sh.
#
# These pins are PCR0 inputs: build-enclave packages nitro-cli's kernel and init blobs into the EIF, so
# bumping either changes the measurement. --releasever pins the AL2023 repo snapshot.
FROM amazonlinux:2023@sha256:c4b0d324eaacbc5805ab5f147ba71963184752da90340bf0803c1034a170c8d1
ARG AL2023_RELEASEVER=2023.12.20260724
ARG NITRO_CLI_VERSION=1.4.4-0.amzn2023
RUN dnf --releasever="${AL2023_RELEASEVER}" install -y \
      "aws-nitro-enclaves-cli-${NITRO_CLI_VERSION}" \
      "aws-nitro-enclaves-cli-devel-${NITRO_CLI_VERSION}" \
      jq \
    && dnf clean all
ENTRYPOINT ["nitro-cli"]
