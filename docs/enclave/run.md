# Host and fleet

## The host

An enclave runs on a Nitro-capable EC2 instance with Nitro Enclaves turned on. The host needs `nitro-cli`, Node.js and `socat`. The host gives the enclave its CPUs and memory through the Nitro allocator. The enclave needs at least 2 vCPUs. The Aztec Labs mainnet fleet uses `c5.4xlarge` hosts and gives each enclave 14 vCPUs and 27 GiB.

The enclave makes no outbound connections. Clients reach the proxy over HTTP. Put TLS in front of it.

## Boot sequence

`tee-host/` holds the host side: one supervisor script, `boot-tee`, and four systemd units.

| Unit | Runs | Role |
| --- | --- | --- |
| `oxide-tee-host` | `boot-tee prepare` | Reads the release descriptor, downloads the EIF and the proxy bundle, checks their SHA-256 hashes, and checks that `nitro-cli describe-eif` gives the PCR0, PCR1 and PCR2 of the release. It then writes the allocator settings and starts the other three units. |
| `oxide-tee-enclave` | `boot-tee enclave` | Starts the EIF with `nitro-cli run-enclave` and stops if the enclave stops or changes identity |
| `oxide-tee-vsock-bridge` | `boot-tee bridge` | `socat` from `127.0.0.1:5001` to the enclave's VSOCK port 5000 |
| `oxide-tee-proxy` | `node proxy.js` | `tee-proxy` on the host proxy port |

No unit restarts by itself. An enclave that stops has lost its keys, so the fleet replaces the host.

When the enclave boots, `start.sh` checks that the kernel's random number source is the Nitro Security Module (`nsm-hwrng`), that the clock source is `kvm-clock`, and that PCRs 0 to 2 are locked. If a check fails, the enclave stops before it makes keys.

## The fleet

Aztec Labs runs each enclave fleet in three parts:

| Part | Role |
| --- | --- |
| Host pool | EC2 instances that boot the release |
| Registrar | Checks each new host and registers its enclave on the fleet's `TeeRegistry`. It checks the attestation's certificate chain, and that the host can open a request sealed to the attested key. See [Register](./register). |
| Router | The fleet's public URL. It sends each sealed request to the enclave that the request names, and each new client to the next ready enclave. Its routing errors carry an `x-oxide-router-error` header (`tee-unknown`, `no-tee-routable` or `tee-unreachable`), and `FleetSigner` acts on it. |

The deployer and the `tee-release.yml`, `tee-infra.yml` and `tee-services.yml` workflows deploy these parts from the Aztec Labs AWS accounts. They read each release from a private catalog. The protocol does not depend on this tooling: an enclave on any host that runs the registry's PCR0 can register with any funded L1 key.
