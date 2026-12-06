# Run on AWS Nitro

## Host

| | |
| --- | --- |
| Instance | Nitro Enclaves enabled. `c5.xlarge` (4 vCPU, 8 GiB) is the minimum: the enclave takes 2 vCPU and 4 GiB. `m5.xlarge` or `m6i.xlarge` give more headroom. |
| OS packages | `aws-nitro-enclaves-cli`, Docker, Node 24, `socat`, `jq` |
| Allocator | `/etc/nitro_enclaves/allocator.yaml` with at least 2 CPUs and 4096 MiB for enclaves |
| Network | Inbound TCP 8080 for clients (put TLS in front of it). No outbound access is needed by the enclave. |

## 1. Build the EIF on the host

Follow [Build the image](./build) on the host, then move the artifacts where the systemd unit expects them:

```bash
sudo mkdir -p /var/lib/oxide-tee
sudo cp enclave/oxide-tee.eif enclave/measurements.json /var/lib/oxide-tee/
```

`nitro-cli build-enclave` needs contiguous memory. If it fails with an allocation error, stop `nitro-enclaves-allocator`, release hugepages, build, then start the allocator again.

## 2. Install the proxy

```bash
cd yarn-project && yarn workspace @oxide/tee-proxy build
sudo mkdir -p /opt/oxide-tee-proxy
sudo cp -r tee-proxy/dest tee-proxy/package.json /opt/oxide-tee-proxy/
```

The proxy has no runtime dependencies. It reads:

| Variable | Default |
| --- | --- |
| `OXIDE_PROXY_HTTP_PORT` | `8080` |
| `OXIDE_PROXY_TCP_HOST` | `127.0.0.1` |
| `OXIDE_PROXY_TCP_PORT` | `5001` |
| `OXIDE_PROXY_TIMEOUT_MS` | `60000` |

Set overrides in `/etc/default/oxide-tee-proxy`.

## 3. Install the units and start

```bash
sudo install -m 0644 enclave/systemd/oxide-tee-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable oxide-tee-enclave oxide-tee-vsock-bridge oxide-tee-proxy

sudo systemctl start oxide-tee-enclave          # enclave first, so the bridge has a peer
sleep 5
sudo systemctl start oxide-tee-vsock-bridge oxide-tee-proxy
```

## 4. Check it

```bash
curl -s http://127.0.0.1:8080/health    # OK
sudo nitro-cli describe-enclaves         # State: RUNNING
```

On boot the enclave refuses to start unless the kernel's RNG is the Nitro Security Module's (`nsm-hwrng`), the clock source is `kvm-clock`, and PCRs 0 to 2 are locked. Check `journalctl -u oxide-tee-enclave` if it exits straight away.

::: warning Debug mode
Never run a production enclave with `--debug-mode`. Debug enclaves report an all-zero PCR0, which the portal refuses to approve.
:::

## Aztec Labs deployments

The Aztec Labs pipeline automates the same steps: it launches a host from a launch template, stages the EIF over SSM, installs the units, waits on `/health` and publishes the PCR0 and enclave URL to the version's config. See `enclave/aws/README.md` in the repo.
