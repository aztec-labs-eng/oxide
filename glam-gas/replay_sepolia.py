"""Replay one real Sepolia tx on a local anvil fork under a chosen rule set. Read-only for Sepolia.

Usage: python3 -I replay_sepolia.py <foundry-bin> <rpc-url> <tx-hash> <osaka|amsterdam> [port] [gas-limit]
With gas-limit, the replay uses that limit instead of the original one (to see the cost when the original
limit is too low under the other rule set).
Forks Sepolia state from just before the tx (after the previous tx in the same block), impersonates the sender,
and sends the same call with the same gas limit, fees, block timestamp and base fee. Prints one JSON line with the
real receipt gas and the replayed gas. Nothing is sent to Sepolia.
"""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from rpc import Rpc

fbin, url, h, hf = sys.argv[1:5]
port = int(sys.argv[5]) if len(sys.argv) > 5 else 18800
gas_override = int(sys.argv[6]) if len(sys.argv) > 6 else None
up = Rpc(url)
tx = up("eth_getTransactionByHash", h)
rc = up("eth_getTransactionReceipt", h)
bn = int(tx["blockNumber"], 16)
idx = int(tx["transactionIndex"], 16)
block = up("eth_getBlockByNumber", hex(bn), False)
fork = ["--fork-block-number", str(bn - 1)] if idx == 0 else ["--fork-transaction-hash", block["transactions"][idx - 1]]
env = dict(os.environ, FOUNDRY_DISABLE_NIGHTLY_WARNING="1")
p = subprocess.Popen([os.path.join(fbin, "anvil"), "--fork-url", url, *fork, "--hardfork", hf, "--port", str(port), "--no-mining", "--silent", "--disable-code-size-limit", "--gas-limit", "200000000"], env=env)
try:
    a = Rpc(f"http://127.0.0.1:{port}")
    for _ in range(600):
        try:
            a("eth_chainId")
            break
        except Exception:
            time.sleep(0.2)
    a("anvil_impersonateAccount", tx["from"])
    a("anvil_setBalance", tx["from"], hex(10**24))
    a("evm_setNextBlockTimestamp", int(block["timestamp"], 16))
    a("anvil_setNextBlockBaseFeePerGas", block["baseFeePerGas"])
    send = {"from": tx["from"], "to": tx.get("to"), "data": tx["input"], "value": tx["value"], "gas": hex(gas_override) if gas_override else tx["gas"]}
    if tx.get("maxFeePerGas"):
        send["maxFeePerGas"] = tx["maxFeePerGas"]
        send["maxPriorityFeePerGas"] = tx["maxPriorityFeePerGas"]
    else:
        send["gasPrice"] = tx["gasPrice"]
    if tx.get("accessList"):
        send["accessList"] = tx["accessList"]
    rh = a("eth_sendTransaction", send)
    a("evm_mine")
    rr = a("eth_getTransactionReceipt", rh)
    print(json.dumps({
        "tx": h,
        "block": bn,
        "index": idx,
        "rule_set": hf,
        "real_gasUsed": int(rc["gasUsed"], 16),
        "real_status": int(rc["status"], 16),
        "replay_gasUsed": int(rr["gasUsed"], 16),
        "replay_status": int(rr["status"], 16),
        "type": int(tx.get("type", "0x0"), 16),
        "gas_limit": gas_override or int(tx["gas"], 16),
        "gas_override": gas_override is not None,
    }))
finally:
    p.terminate()
    p.wait()
