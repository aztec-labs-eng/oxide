# nitro-cli for laptops: build-enclave (unlike run-enclave) needs no Nitro hardware, only the
# Docker daemon, so any box can assemble the EIF and measure PCR0 by mounting its docker socket
# into this image. Used by deploy/build/enclave-fleet.sh.
FROM amazonlinux:2023
RUN dnf install -y aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel jq && dnf clean all
ENTRYPOINT ["nitro-cli"]
