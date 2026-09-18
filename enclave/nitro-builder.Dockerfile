# nitro-cli for laptops: build-enclave (unlike run-enclave) needs no Nitro hardware, only the
# Docker daemon, so any box can assemble the EIF and measure PCR0 by mounting its docker socket
# into this image. Used by deploy/fleet-stage.sh.
FROM amazonlinux:2023@sha256:652764eb215db6207b28e552cdb5b76c2e9fc64829e428848bcfa6e784ecbf7a
RUN dnf install -y aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel jq && dnf clean all
ENTRYPOINT ["nitro-cli"]
