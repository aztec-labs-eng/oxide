"""Name every recorded tx with Contract.function labels from the code point's own ABIs.

Usage: python3 -I label.py <abi-map.json> <record.jsonl>...   (prints a summary of distinct labels)
Library: names(abi_map_path, record_path) yields (tx, top_label, inner_labels).
"""
import json
import sys

CLONE_PREFIX = "3d602d80600a3d3981f3363d3d373d3d3d363d73"
NOISE = ("Mock", "Test", "Harness", "Fake", "Stub")


class Namer:
    def __init__(self, abi_path):
        m = json.load(open(abi_path))
        self.selectors = m["selectors"]
        self.creations = m["creations"]
        self.prefix = m["prefix"]
        self.addr = {}

    def creation_name(self, initcode):
        code = initcode[2:].lower()
        if code.startswith(CLONE_PREFIX):
            impl = "0x" + code[len(CLONE_PREFIX):len(CLONE_PREFIX) + 40]
            return "clone(" + self.addr.get(impl, impl) + ")"
        names = self.creations.get(code[: self.prefix])
        if names:
            return pick(names)
        return "unknown"

    def call_name(self, to, sel):
        cname = self.addr.get(to.lower()) if to else None
        cands = self.selectors.get(sel, [])
        base = cname[6:-1] if cname and cname.startswith("clone(") else cname
        if base:
            for c in cands:
                if c.split(".")[0] == base:
                    return f"{cname}.{c.split('.', 1)[1]}"
            if cands:
                return f"{cname}.{pick(cands).split('.', 1)[1]}"
            return f"{cname}.{sel}"
        if cands:
            return "?" + pick(cands)
        return f"{to}.{sel}"


def pick(names):
    def rank(n):
        c = n.split(".")[0].split("!")[0].replace("aztec:", "")
        iface = len(c) > 1 and c[0] == "I" and c[1].isupper()
        return (any(x in n for x in NOISE), iface, len(n))

    return sorted(names, key=rank)[0]


def names(abi_path, record_path):
    nm = Namer(abi_path)
    for line in open(record_path):
        r = json.loads(line)
        if r.get("event"):
            continue
        inner = []
        inner_gas = []
        for f in r.get("frames", []):
            if f["type"] in ("CREATE", "CREATE2"):
                if f.get("to") and "error" not in f:
                    nm.addr[f["to"].lower()] = nm.creation_name(f["input"])
        if r["to"] is None:
            top = "create:" + nm.addr.get((r.get("contractAddress") or "").lower(), nm.creation_name(r["input"]))
            if r.get("contractAddress"):
                nm.addr[r["contractAddress"].lower()] = top[7:]
        else:
            top = nm.call_name(r["to"], r["sel"]) if r["sel"] != "0x" else "transfer"
        for f in r.get("frames", [])[1:]:
            if f["type"] in ("CREATE", "CREATE2"):
                inner.append("create:" + nm.addr.get((f.get("to") or "").lower(), "unknown"))
            elif f["type"] in ("CALL", "DELEGATECALL") and f["sel"] != "0x" and len(f["sel"]) == 10:
                inner.append(nm.call_name(f["to"], f["sel"]))
            else:
                continue
            inner_gas.append((inner[-1], f["gasUsed"], f.get("error")))
        yield r, top, inner, inner_gas


if __name__ == "__main__":
    from collections import Counter

    c = Counter()
    for path in sys.argv[2:]:
        for r, top, inner, _ in names(sys.argv[1], path):
            c[top] += 1
    for k, v in c.most_common():
        print(v, k)
