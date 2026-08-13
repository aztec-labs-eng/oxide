# nitro-cli for laptops: build-enclave (unlike run-enclave) needs no Nitro hardware, only the
# Docker daemon, so any box can assemble the EIF and measure PCR0 by mounting its docker socket
# into this image. Used by enclave/build.sh (and through it, deploy/fleet-stage.sh).
#
# Everything in this file is a PCR0 input. nitro-cli bundles its own kernel, initramfs, and init
# (shipped in aws-nitro-enclaves-cli-devel under /usr/share/nitro_enclaves/blobs) into the EIF
# sections that PCR0 measures, so a different nitro-cli version produces a different PCR0 from the
# same docker image. Three pins keep the assembly deterministic:
#   - the amazonlinux digest fixes the container filesystem,
#   - RELEASEVER fixes the dated AL2023 repo snapshot dnf resolves against (AL2023 keeps every
#     published repo version available, so old pins stay installable),
#   - the exact NVR on both nitro packages turns any drift into a loud install failure instead of
#     a silent PCR0 change.
# To rotate: bump the digest, RELEASEVER, and NVR together, run enclave/test/reproduce.sh, and
# republish the new PCR0.
FROM amazonlinux:2023@sha256:694092ae18877ed4e3cb9b643759ba95df1f12af12528fefa18f60f79d4c1568
ARG RELEASEVER=2023.12.20260727
ARG NITRO_CLI_NVR=1.4.4-0.amzn2023
RUN dnf install -y --releasever="${RELEASEVER}" \
        "aws-nitro-enclaves-cli-${NITRO_CLI_NVR}" \
        "aws-nitro-enclaves-cli-devel-${NITRO_CLI_NVR}" \
        jq \
    && dnf clean all
ENTRYPOINT ["nitro-cli"]
