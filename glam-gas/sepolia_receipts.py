"""Pull public Sepolia txs of one address from Blockscout, with method and gasUsed, around the fork.

Usage: python3 -I sepolia_receipts.py <address> <label> [pages]
Prints one JSON line per tx. Reads public chain data only.
"""
import json
import sys
import urllib.parse
import urllib.request

FORK_BLOCK = 11856337
addr, label = sys.argv[1], sys.argv[2]
pages = int(sys.argv[3]) if len(sys.argv) > 3 else 5
url = f"https://eth-sepolia.blockscout.com/api/v2/addresses/{addr}/transactions?filter=from"
params = None
for _ in range(pages):
    u = url + ("&" + urllib.parse.urlencode(params) if params else "")
    req = urllib.request.Request(u, headers={"user-agent": "glam-gas/1", "accept": "application/json"})
    d = json.load(urllib.request.urlopen(req, timeout=60))
    for t in d.get("items", []):
        print(json.dumps({
            "source": label,
            "from": addr,
            "block": t["block_number"],
            "post_fork": t["block_number"] >= FORK_BLOCK,
            "tx": t["hash"],
            "to": (t.get("to") or {}).get("hash"),
            "to_name": (t.get("to") or {}).get("name"),
            "method": t.get("method"),
            "selector": (t.get("raw_input") or "")[:10],
            "status": t.get("status"),
            "gasUsed": int(t["gas_used"]) if t.get("gas_used") else None,
            "gasLimit": int(t["gas_limit"]) if t.get("gas_limit") else None,
            "calldata_bytes": (len(t.get("raw_input") or "0x") - 2) // 2,
        }))
    params = d.get("next_page_params")
    if not params:
        break
