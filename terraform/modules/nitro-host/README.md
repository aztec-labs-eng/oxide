# nitro-host

Single-instance, Nitro-Enclaves-capable EC2 host for the oxide-tee enclave. The enclave itself is staged onto the host over SSM by `enclave/aws/host_stage.sh` (driven by cd-dev's register-enclave job and the local `enclave/aws/deploy.sh`).
