"""Write the LMS test vectors that test/core/LmsSignatureLib.t.sol reads.

The parameter set is LMS_SHA256_M24_H20 with LMOTS_SHA256_N24_W4 (RFC 9858).

- rfc9858_a4: the known-answer test from RFC 9858 Appendix A.4, parsed from the RFC text.
- random: signatures from the independent hsslms library. A full h=20 tree takes too long in
  Python, so each vector signs with a real LM-OTS key at a random leaf q, takes a random
  authentication path, and sets the public root to the root that this path gives. hsslms then
  checks each vector and rejects a tampered copy.

Usage: python gen_vectors.py <rfc9858.txt> <out.json>
"""

import json
import os
import re
import sys
from hashlib import sha256

from hsslms.lmots import LM_OTS_Priv
from hsslms.lms import LMS_Pub
from hsslms.utils import LMOTS_ALGORITHM_TYPE as OT
from hsslms.utils import LMS_ALGORITHM_TYPE as LT

LMS_TYPE = LT.LMS_SHA256_M24_H20
OTS_TYPE = OT.LMOTS_SHA256_N24_W4
D_LEAF = b"\x82\x82"
D_INTR = b"\x83\x83"
RANDOM_VECTORS = 16


def h(data):
    return sha256(data).digest()[:24]


def parse_a4(rfc_text):
    start = rfc_text.index("A.4.  Test Vector for SHA-256/192, W=4", rfc_text.index("Appendix A.  Test Cases\n\n"))
    section = rfc_text[start : rfc_text.index("Acknowledgements", start)]
    fields = []
    for line in section.splitlines():
        m = re.match(r"^\s{3}(\S.*?)?\s+([0-9a-f]{8,32})(\s+[#|].*)?$", line)
        if m and not line.strip().startswith("("):
            fields.append(((m.group(1) or "").strip(), m.group(2)))

    def take(name):
        idx = next(i for i, (k, _) in enumerate(fields) if k == name)
        value = fields[idx][1]
        for k, v in fields[idx + 1 :]:
            if k:
                break
            value += v
        del fields[idx]
        return bytes.fromhex(value)

    take("SEED")
    take("I")
    take("levels")
    pub = take("LMS type") + take("LM-OTS type") + take("I") + take("K")
    message = take("Message")
    take("Nspk")
    sig = take("q") + take("LM-OTS type") + take("C")
    sig += b"".join(take(f"y[{i}]") for i in range(51))
    sig += take("LMS type")
    sig += b"".join(take(f"path[{i}]") for i in range(20))
    LMS_Pub(pub).verify(message, sig)
    return {"pub": "0x" + pub.hex(), "sig": "0x" + sig.hex(), "msg": "0x" + message.hex()}


def random_vector(msg_len):
    height, n = LMS_TYPE.h, OTS_TYPE.n
    ident = os.urandom(16)
    q = int.from_bytes(os.urandom(4), "big") % (2**height)
    msg = os.urandom(msg_len)
    ots = LM_OTS_Priv(OTS_TYPE, ident, q, os.urandom(n))
    ots_sig = ots.sign(msg)
    path = [os.urandom(n) for _ in range(height)]
    node = 2**height + q
    tmp = h(ident + node.to_bytes(4, "big") + D_LEAF + ots.gen_pub_K())
    for sibling in path:
        parent = (node // 2).to_bytes(4, "big")
        tmp = h(ident + parent + D_INTR + (sibling + tmp if node % 2 else tmp + sibling))
        node //= 2
    pub = LMS_TYPE.value.to_bytes(4, "big") + OTS_TYPE.value.to_bytes(4, "big") + ident + tmp
    sig = q.to_bytes(4, "big") + ots_sig + LMS_TYPE.value.to_bytes(4, "big") + b"".join(path)
    LMS_Pub(pub).verify(msg, sig)
    tampered = bytearray(sig)
    tampered[-1] ^= 1
    try:
        LMS_Pub(pub).verify(msg, bytes(tampered))
    except Exception:
        pass
    else:
        raise SystemExit("hsslms accepted a tampered signature")
    return {"pub": "0x" + pub.hex(), "sig": "0x" + sig.hex(), "msg": "0x" + msg.hex()}


def main():
    with open(sys.argv[1]) as f:
        a4 = parse_a4(f.read())
    lengths = [0, 1, 31, 32, 33, 64, 200, 1024] + [32 * (i + 1) for i in range(RANDOM_VECTORS - 8)]
    out = {"rfc9858_a4": a4, "random": [random_vector(n) for n in lengths]}
    with open(sys.argv[2], "w") as f:
        json.dump(out, f, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
