"""JSON-RPC proxy in front of the suite's anvil.

Usage: python3 -I call_proxy.py <listen-port> <upstream-url> <out.jsonl> [<selector>,...]
1. Measures view calls: for each eth_call whose data starts with a listed selector, it also sends eth_estimateGas
   with the same call and block, and appends one JSON line with the result.
2. Fixes an anvil 1.8.5 estimator bug: on Amsterdam, anvil returns 21,000 for a plain value transfer to a new
   account, but the transfer needs about 204,600 (EIP-8037 new-account gas), so the tx reverts. Geth on Sepolia
   estimates it right. When anvil returns 21,000 for a call without data, the proxy finds the exact minimum gas
   limit by bisection with eth_call and returns that. This changes gas limits only, never gasUsed. Each fix is
   logged as a JSON line.
3. Lifts Aztec's estimate cap: Aztec L1TxUtils always sends eth_estimateGas with gas = 2^24 (the EIP-7825 cap).
   On Amsterdam, state gas above the cap comes from a reservoir, so large deploys need more. The proxy drops
   exactly that cap from eth_estimateGas and logs it. Gas limits only, never gasUsed.
Every other request is forwarded unchanged.
"""
import json
import re
import sys
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port, upstream, out_path = int(sys.argv[1]), sys.argv[2], sys.argv[3]
sels = set(sys.argv[4].lower().split(",")) if len(sys.argv) > 4 and sys.argv[4] else set()
lock = threading.Lock()


def post(body):
    req = urllib.request.Request(upstream, data=body, headers={"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        return r.read()


def measure(call):
    params = call.get("params") or []
    if call.get("method") != "eth_call" or not params:
        return
    tx = params[0]
    data = (tx.get("data") or tx.get("input") or "0x").lower()
    if data[:10] not in sels:
        return
    est = {k: v for k, v in tx.items() if k != "gas"}
    tag = params[1] if len(params) > 1 else "latest"
    res = json.loads(post(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_estimateGas", "params": [est, tag]}).encode()))
    line = {"sel": data[:10], "to": tx.get("to"), "block": tag, "calldata_bytes": (len(data) - 2) // 2}
    if "result" in res:
        line["estimate"] = int(res["result"], 16)
    else:
        line["error"] = str(res.get("error"))[:300]
    with lock, open(out_path, "a") as f:
        f.write(json.dumps(line) + "\n")


def rpc1(method, params):
    return json.loads(post(json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()))


def fix_estimate(call):
    """Return a replacement response for a wrong 21,000 transfer estimate, or None."""
    if call.get("method") != "eth_estimateGas" or not call.get("params"):
        return None
    tx = call["params"][0]
    if (tx.get("data") or tx.get("input") or "0x") not in ("0x", ""):
        return None
    res = json.loads(post(json.dumps(call).encode()))
    if res.get("result") != "0x5208":
        return res
    rest = call["params"][1:]
    def ok(g):
        r = rpc1("eth_call", [{**tx, "gas": hex(g)}] + rest)
        return "result" in r
    lo, hi = 20_999, 1_000_000
    if not ok(hi):
        return res
    if ok(21_000):
        return res
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if ok(mid):
            hi = mid
        else:
            lo = mid
    with lock, open(out_path, "a") as f:
        f.write(json.dumps({"estimate_fix": {"to": tx.get("to"), "anvil": 21000, "fixed": hi}}) + "\n")
    return {**res, "result": hex(hi)}


def log_failed_op(req, resp):
    """Record the decoded reason of each EntryPoint FailedOp(uint256,string) revert."""
    try:
        for m in re.findall(rb"0x220266b6[0-9a-fA-F]+", resp)[:1]:
            data = bytes.fromhex(m[10:].decode())
            n = int.from_bytes(data[64:96], "big")
            reason = data[96:96 + n].decode(errors="replace")
            calls = req if isinstance(req, list) else [req]
            with lock, open(out_path, "a") as f:
                f.write(json.dumps({"failed_op": reason, "methods": [c.get("method") for c in calls if isinstance(c, dict)], "to": [((c.get("params") or [{}])[0] or {}).get("to") for c in calls if isinstance(c, dict)]}) + "\n")
    except Exception as e:
        with lock, open(out_path, "a") as f:
            f.write(json.dumps({"proxy_error": "failed_op decode: " + str(e)[:200]}) + "\n")


CAP = hex(2**24)


def lift_cap(call):
    if call.get("method") == "eth_estimateGas" and call.get("params"):
        tx = call["params"][0]
        if isinstance(tx, dict) and str(tx.get("gas", "")).lower() in (CAP, "0x1000000", str(2**24)):
            call["params"][0] = {k: v for k, v in tx.items() if k != "gas"}
            with lock, open(out_path, "a") as f:
                f.write(json.dumps({"cap_lift": {"to": tx.get("to"), "data_bytes": (len(tx.get("data") or tx.get("input") or "0x") - 2) // 2}}) + "\n")
            return True
    return False


def handle(call):
    lifted = lift_cap(call)
    try:
        measure(call)
    except Exception as e:
        with lock, open(out_path, "a") as f:
            f.write(json.dumps({"proxy_error": str(e)[:300]}) + "\n")
    fixed = fix_estimate(call)
    if fixed is None and lifted:
        fixed = json.loads(post(json.dumps(call).encode()))
    if fixed is not None:
        fixed["id"] = call.get("id")
        return fixed
    return None


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        try:
            req = json.loads(body)
        except Exception:
            req = None
        if isinstance(req, list) and any(isinstance(c, dict) and c.get("method") in ("eth_estimateGas", "eth_call") for c in req):
            parts = []
            for c in req:
                parts.append(handle(c) or json.loads(post(json.dumps(c).encode())))
            resp = json.dumps(parts).encode()
        elif isinstance(req, dict):
            fixed = handle(req)
            resp = json.dumps(fixed).encode() if fixed is not None else post(body)
        else:
            resp = post(body)
        if b"220266b6" in resp:
            log_failed_op(req, resp)
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def log_message(self, *a):
        pass


ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
