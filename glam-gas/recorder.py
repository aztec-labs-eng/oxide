"""Chain follower: records every mined tx on one anvil, with receipt and traces.

Usage: python3 -I recorder.py <rpc-url> <out.jsonl>
The anvil shim (bin/anvil) starts it. On SIGTERM it records the blocks up to the current head, then exits.

Each line holds the raw facts for one tx. label.py turns them into grid rows. Storage counts come from the
prestate tracer in diff mode:
  new_slots    slots that were zero before the tx and are non-zero after it (EIP-8037 state growth).
  reset_slots  slots that were non-zero before the tx and hold a different non-zero value after it.
  cleared_slots slots that were non-zero before the tx and are zero after it.
Code bytes and new contracts come from the CREATE frames of the call tracer.
"""
import json
import os
import signal
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from rpc import Rpc

INPUT_KEEP = 4096
FRAME_INPUT_KEEP = 1024

stop = False


def on_term(*_):
    global stop
    stop = True


signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)


def zero(v):
    return v is None or int(v, 16) == 0


def flatten(frame, depth, out):
    t = frame.get("type")
    entry = {
        "depth": depth,
        "type": t,
        "from": frame.get("from"),
        "to": frame.get("to"),
        "sel": (frame.get("input") or "0x")[:10],
        "input": (frame.get("input") or "0x")[: 2 + 2 * FRAME_INPUT_KEEP],
        "gasUsed": int(frame.get("gasUsed", "0x0"), 16),
        "value": frame.get("value"),
    }
    if frame.get("error"):
        entry["error"] = frame["error"]
    if t in ("CREATE", "CREATE2") and not frame.get("error"):
        entry["code_bytes"] = (len(frame.get("output") or "0x") - 2) // 2
    out.append(entry)
    for c in frame.get("calls") or []:
        flatten(c, depth + 1, out)


def storage_stats(diff):
    pre, post = diff.get("pre", {}), diff.get("post", {})
    stats = {"new_slots": 0, "reset_slots": 0, "cleared_slots": 0, "new_accounts": 0, "by_address": {}}
    for addr in set(pre) | set(post):
        if addr in post and addr not in pre:
            stats["new_accounts"] += 1
        s_pre = pre.get(addr, {}).get("storage", {})
        s_post = post.get(addr, {}).get("storage", {})
        n = r = c = 0
        for k in set(s_pre) | set(s_post):
            before, after = s_pre.get(k), s_post.get(k)
            if zero(before) and not zero(after):
                n += 1
            elif not zero(before) and zero(after):
                c += 1
            elif not zero(before) and int(before, 16) != int(after, 16):
                r += 1
        if n or r or c:
            stats["by_address"][addr] = {"new": n, "reset": r, "cleared": c}
        stats["new_slots"] += n
        stats["reset_slots"] += r
        stats["cleared_slots"] += c
    return stats


def nonzero_bytes(data):
    b = bytes.fromhex(data[2:])
    return len(b), sum(1 for x in b if x)


def record_tx(r, tx, block, out):
    h = tx["hash"]
    rcpt = r("eth_getTransactionReceipt", h)
    line = {
        "block": int(block["number"], 16),
        "block_hash": block["hash"],
        "timestamp": int(block["timestamp"], 16),
        "tx": h,
        "type": int(tx.get("type", "0x0"), 16),
        "from": tx["from"],
        "to": tx.get("to"),
        "sel": (tx.get("input") or "0x")[:10],
        "input": (tx.get("input") or "0x")[: 2 + 2 * INPUT_KEEP],
        "gas_limit": int(tx["gas"], 16),
        "gasUsed": int(rcpt["gasUsed"], 16),
        "status": int(rcpt["status"], 16),
        "contractAddress": rcpt.get("contractAddress"),
        "blobs": len(tx.get("blobVersionedHashes") or []),
        "logs": [{"address": lg["address"], "topics": lg["topics"][:4]} for lg in rcpt.get("logs", [])],
    }
    line["calldata_bytes"], line["calldata_nonzero"] = nonzero_bytes(tx.get("input") or "0x")
    try:
        frames = []
        flatten(r("debug_traceTransaction", h, {"tracer": "callTracer"}), 0, frames)
        line["frames"] = frames
        line["code_bytes"] = sum(f.get("code_bytes", 0) for f in frames)
        line["creates"] = sum(1 for f in frames if "code_bytes" in f)
    except Exception as e:
        line["trace_error"] = str(e)
    try:
        diff = r("debug_traceTransaction", h, {"tracer": "prestateTracer", "tracerConfig": {"diffMode": True, "disableCode": True}})
        line.update(storage_stats(diff))
    except Exception as e:
        line["prestate_error"] = str(e)
    out.write(json.dumps(line) + "\n")
    out.flush()


def main():
    url, path = sys.argv[1], sys.argv[2]
    r = Rpc(url)
    last = -1
    hashes = {}
    with open(path, "a") as out:
        while True:
            draining = stop
            try:
                head = int(r("eth_blockNumber"), 16)
            except Exception:
                if draining:
                    return
                time.sleep(0.2)
                continue
            if last > head:
                out.write(json.dumps({"event": "rewind", "from": last, "to": head}) + "\n")
                last = head
            while last >= 0 and last in hashes:
                b = r("eth_getBlockByNumber", hex(last), False)
                if b and b["hash"] == hashes[last]:
                    break
                out.write(json.dumps({"event": "reorg", "block": last}) + "\n")
                del hashes[last]
                last -= 1
            for n in range(last + 1, head + 1):
                block = r("eth_getBlockByNumber", hex(n), True)
                for tx in block["transactions"]:
                    record_tx(r, tx, block, out)
                hashes[n] = block["hash"]
                last = n
            if draining:
                return
            time.sleep(0.2)


if __name__ == "__main__":
    main()
