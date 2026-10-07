"""Turn raw records into labeled rows: results/<code-point>.jsonl, one line per labeled tx.

Usage: python3 -I extract.py <code-point>...
Reads results/raw/<cp>/<rule-set>/run<k>/*.jsonl and the ABI map results/abi/<cp>.json.
"fresh" means the first tx with that label on that chain (one chain per record file). Later ones are "repeat".
"""
import glob
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from label import names  # noqa: E402
from rows import row  # noqa: E402

FRAMES = ("validateUserOp", "addAuthKey", "deployAndSweepForSubsidy", "sweepForSubsidy", "paySubsidy", "submitEpochRootProof", "withdraw", "refundFrozenNotes", "refundFrozenDeposit", "refundUnprocessedDeposit", "claimProverTips", "deploySIPA", "sweep", "register")
VIEW = {"0x9061b923": "names.resolve(view)", "0xf4d4d2f8": "names.resolveWithProof(view)"}


def checkpoints(r):
    """Checkpoints proven by an epoch proof: end - start + 1, from the first two words of the args struct."""
    for f in [r] + r.get("frames", []):
        data = f.get("input") or ""
        if len(data) >= 10 + 64 * 3:
            words = [int(data[10 + 64 * i: 10 + 64 * (i + 1)], 16) for i in range(3)]
            if words[0] == 0x20 and words[2] >= words[1] and words[2] - words[1] < 1000:
                return words[2] - words[1] + 1
    return None


def extract(cp):
    abi = os.path.join(HERE, "results", "abi", f"{cp}.json")
    out = []
    for path in sorted(glob.glob(os.path.join(HERE, "results", "raw", cp, "*", "run*", "*.jsonl"))):
        if path.endswith(".calls.jsonl"):
            continue
        meta = json.loads(open(path).readline())
        rule_set = path.split(os.sep)[-3]
        run = int(path.split(os.sep)[-2][3:])
        base = {
            "code_point": cp,
            "sha": meta.get("sha"),
            "rule_set": rule_set,
            "anvil": meta.get("anvil", "").strip(),
            "suite": meta.get("suite"),
            "run": run,
            "chain": os.path.basename(path),
        }
        seen = {}
        for r, top, inner, inner_gas in names(abi, path):
            label = row(top, inner)
            if label.startswith("other:"):
                continue
            k = seen.get(label, 0)
            seen[label] = k + 1
            line = dict(base)
            line.update(
                label=label,
                occurrence=k,
                fresh="fresh" if k == 0 else "repeat",
                gasUsed=r["gasUsed"],
                status=r["status"],
                new_slots=r.get("new_slots"),
                warm_writes=r.get("reset_slots"),
                cleared_slots=r.get("cleared_slots"),
                new_accounts=r.get("new_accounts"),
                creates=r.get("creates"),
                code_bytes=r.get("code_bytes"),
                calldata_bytes=r["calldata_bytes"],
                calldata_nonzero=r.get("calldata_nonzero"),
                checkpoints=checkpoints(r) if label.startswith("proof.submitEpochRootProof") else None,
                tx=r["tx"],
                top=top,
                frames=[{"label": lab, "gas": g, **({"error": e} if e else {})} for lab, g, e in inner_gas if lab.rsplit(".", 1)[-1] in FRAMES],
            )
            out.append(line)
        calls = path[: -len(".jsonl")] + ".calls.jsonl"
        if os.path.exists(calls):
            seen = {}
            for c in map(json.loads, open(calls)):
                if "estimate" not in c:
                    continue
                label = VIEW.get(c["sel"], "view:" + c["sel"])
                k = seen.get(label, 0)
                seen[label] = k + 1
                line = dict(base)
                line.update(label=label, occurrence=k, fresh="fresh" if k == 0 else "repeat", gasUsed=c["estimate"], status=1, view=True, calldata_bytes=c["calldata_bytes"], tx=None)
                out.append(line)
    with open(os.path.join(HERE, "results", f"{cp}.jsonl"), "w") as f:
        for line in out:
            f.write(json.dumps(line) + "\n")
    return out


if __name__ == "__main__":
    for cp in sys.argv[1:]:
        print(cp, len(extract(cp)), "labeled lines")
