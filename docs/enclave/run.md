# Run on AWS Nitro

## The host

Use an EC2 instance type that supports Nitro Enclaves, with Nitro Enclaves turned on at launch. Install `aws-nitro-enclaves-cli`, Docker, Node.js 24 and `socat`.

The enclave needs at least 2 vCPUs and 512 MiB. Give it CPUs and memory in `/etc/nitro_enclaves/allocator.yaml`, then restart the allocator:

```yaml
---
memory_mib: 4096
cpu_count: 2
```

```bash
sudo systemctl restart nitro-enclaves-allocator
```

The host must keep at least 2 vCPUs for itself, so pick an instance with 4 or more.

## Start the enclave

```bash
sudo nitro-cli run-enclave --eif-path ~/oxide-eif/oxide.eif --cpu-count 2 --memory 4096
sudo nitro-cli describe-enclaves    # note EnclaveCID, State must be RUNNING
```

When the enclave boots, `start.sh` checks that the kernel's random number source is the Nitro Security Module (`nsm-hwrng`), that the clock source is `kvm-clock`, and that PCRs 0 to 2 are locked. If a check fails, the enclave stops before it makes keys.

Do not add `--debug-mode`. A debug enclave reports an all-zero PCR0, and no `TeeRegistry` accepts it.

## Start the bridge and the proxy

The enclave listens on VSOCK port 5000. Bridge it to a local TCP port, with the CID from `describe-enclaves`:

```bash
socat TCP-LISTEN:5001,bind=127.0.0.1,reuseaddr,fork VSOCK-CONNECT:<cid>:5000
```

Build `tee-proxy` from the repository and start it:

```bash
cd yarn-project && yarn workspace @oxide/tee-proxy run build
OXIDE_PROXY_HTTP_PORT=8080 OXIDE_PROXY_TCP_PORT=5001 node tee-proxy/dest/proxy.js
```

| Variable | Default |
| --- | --- |
| `OXIDE_PROXY_HTTP_PORT` | `8080` |
| `OXIDE_PROXY_TCP_HOST` | `127.0.0.1` |
| `OXIDE_PROXY_TCP_PORT` | `5001` |
| `OXIDE_PROXY_TIMEOUT_MS` | `180000` |

Run the enclave, the bridge and the proxy as services, for example with systemd. `tee-host/systemd/` has unit files that you can use as a model.

## Expose it

Put TLS in front of the proxy, with a load balancer or a reverse proxy, and give clients the `https://<your-host>/rpc` URL. Requests are sealed to the enclave, so the TLS layer does not need to be trusted with request content.

## Check it

```bash
curl -s http://127.0.0.1:8080/health    # OK
```

Next: [register the enclave](./register).
