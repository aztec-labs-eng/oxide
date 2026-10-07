"""Compare labeled gasUsed between two raw record trees for the same code point and rule set.

Usage: python3 -I control_compare.py <abi-map> <raw-dir-a> <raw-dir-b>
Pairs records by suite file prefix, then labeled txs by (label, occurrence).
"""
import glob
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from label import names  # noqa: E402
from rows import row  # noqa: E402


def load(abi, d):
    out = {}
    for p in glob.glob(os.path.join(d, "*.jsonl")):
        if p.endswith(".calls.jsonl"):
            continue
        suite = os.path.basename(p).rsplit(".", 2)[0]
        seen = {}
        for r, top, inner, _ in names(abi, p):
            lab = row(top, inner)
            if lab.startswith("other:"):
                continue
            k = seen.get(lab, 0)
            seen[lab] = k + 1
            out[(suite, lab, k)] = r["gasUsed"]
    return out


a, b = load(sys.argv[1], sys.argv[2]), load(sys.argv[1], sys.argv[3])
common = sorted(set(a) & set(b))
diff = [(k, a[k], b[k]) for k in common if a[k] != b[k]]
print(f"{len(common)} common labeled txs, {len(diff)} differ")
for k, x, y in diff:
    print(k, x, y, y - x)
