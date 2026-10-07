"""Print the calibration tables: Sepolia exact minimum gas vs anvil, Osaka and Amsterdam.

v1 = first GasProbe version (13 probes). v2 = extended GasProbe (adds clear, pay, calldata probes).
"""
import json
import os

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results", "calibration")


def load(name, key="gas"):
    p = os.path.join(BASE, name + ".jsonl")
    if not os.path.exists(p):
        return {}
    out = {}
    for line in open(p):
        r = json.loads(line)
        if "hardfork" in r and "fork_mode" in r and r["fork_mode"] != 1:
            continue
        out[(r.get("hardfork"), r["label"])] = r.get(key)
    return out


def table(ver):
    sfx = "" if ver == "v1" else "_v2"
    cols = [
        ("Sepolia pre-fork", load("bisect_sepolia_pre" + sfx), None),
        ("anvil Osaka", load("bisect_anvil_osaka" + sfx), None),
        ("anvil Osaka receipt", load("receipts_anvil" + sfx, "gasUsed"), "osaka"),
        ("Sepolia post-fork", load("bisect_sepolia_post" + sfx), None),
        ("anvil Amsterdam", load("bisect_anvil_amsterdam" + sfx), None),
        ("anvil Amsterdam receipt", load("receipts_anvil" + sfx, "gasUsed"), "amsterdam"),
    ]
    labels = []
    for _, d, _ in cols:
        for (_, lab) in d:
            if lab not in labels and not lab.startswith(("code_bytes", "seed")):
                labels.append(lab)
    print(f"| probe ({ver}) | " + " | ".join(c[0] for c in cols) + " |")
    print("|---|" + "---:|" * len(cols))
    for lab in labels:
        vals = [d.get((hf, lab)) for _, d, hf in cols]
        print(f"| {lab} | " + " | ".join(f"{v:,}" if isinstance(v, int) else "-" for v in vals) + " |")
    print()


table("v1")
table("v2")
