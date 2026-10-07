"""Read-only gas probe: eth_estimateGas for the GasProbe operations, with state overrides.

Usage: python3 -I estimate_probe.py <rpc-url> <block-tag> <label> <cast-bin> [estimate|bisect]
estimate: the node's eth_estimateGas (geth allows 1.5% error).
bisect: the exact minimum gas limit, found by bisection with eth_call.
Prints one JSON line per probe. Sends no transactions and uses no keys.
"""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from rpc import Rpc

url, tag, label, cast = sys.argv[1:5]
mode = sys.argv[5] if len(sys.argv) > 5 else "estimate"
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "probe", "out", "GasProbe.sol")
probe = json.load(open(os.path.join(out, "GasProbe.json")))
blob = json.load(open(os.path.join(out, "Blob.json")))
r = Rpc(url)
FROM = "0x00000000000000000000000000000000000c0ffe"
P = "0x00000000000000000000000000000000000d00d0"
RUNTIME = probe["deployedBytecode"]["object"]


def sh(*a):
    return subprocess.check_output([cast, *a], text=True).strip()


def slot(k):
    return sh("index", "uint256", str(k), "0")


seeded = {slot(500 + i): "0x" + "00" * 31 + "01" for i in range(50)}
override = {P: {"code": RUNTIME, "stateDiff": seeded}, FROM: {"balance": hex(10**18)}}


def ok(tx, ov, gas):
    res = r.raw("eth_call", [{**tx, "gas": hex(gas)}, tag] + ([ov] if ov else []))
    if "result" in res:
        return True
    msg = res["error"].get("message", "").lower()
    if "gas" in msg or "oog" in msg or "out of" in msg or "intrinsic" in msg:
        return False
    raise RuntimeError(msg)


def est(name, tx, ov=None):
    tx = {"from": FROM, **tx}
    params = [tx, tag] + ([ov] if ov else [])
    res = r.raw("eth_estimateGas", params)
    gas = int(res["result"], 16) if "result" in res else None
    if mode == "bisect" and gas is not None:
        lo, hi = 0, gas
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if ok(tx, ov, mid):
                hi = mid
            else:
                lo = mid
        gas = hi
    print(json.dumps({"source": label, "block": tag, "mode": mode, "label": name, "gas": gas, "error": res.get("error")}), flush=True)


est("deploy_GasProbe", {"data": probe["bytecode"]["object"]})
for sz in (0, 1024, 8192):
    est(f"blob_{sz}", {"data": blob["bytecode"]["object"] + sh("abi-encode", "f(uint256)", str(sz))[2:]})
est("noop", {"to": P, "data": sh("calldata", "noop()")}, override)
for n in (0, 1, 10, 50):
    est(f"grow_{n}", {"to": P, "data": sh("calldata", "grow(uint256,uint256)", str(1000000 * (n + 1)), str(n))}, override)
for m in (0, 1, 10, 50):
    est(f"reset_{m}", {"to": P, "data": sh("calldata", "reset(uint256,uint256)", "500", str(m))}, override)
est("clear_10", {"to": P, "data": sh("calldata", "clear(uint256,uint256)", "510", "10")}, override)
est("pay_new", {"to": P, "value": "0x1", "data": sh("calldata", "pay(address)", "0x00000000000000000000000000000000000bEEF1")}, override)
noop = sh("calldata", "noop()")
est("noop_4096_nonzero", {"to": P, "data": noop + "ff" * 4096}, override)
est("noop_4096_zero", {"to": P, "data": noop + "00" * 4096}, override)
est("grow_50_cd4096_nonzero", {"to": P, "data": sh("calldata", "grow(uint256,uint256)", "7000000", "50") + "ff" * 4096}, override)
est("grow_50_cd4096_zero", {"to": P, "data": sh("calldata", "grow(uint256,uint256)", "8000000", "50") + "00" * 4096}, override)
