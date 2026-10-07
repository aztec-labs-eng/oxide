"""Map a labeled tx to a grid row. One rule list for every code point.

Row names: <group>.<operation>[+flavor]. Groups: tee, names, 4337, sipa, refund, proof, withdrawal, deposit.
Txs that match no rule get the row other:<label> and stay out of the grid.
"""

TEE = ("verifyTeeCACert", "verifyTeeClientCert", "verifyTeeAttestationHash", "verifyTeeAttestationSig", "registerTee")
REFUNDS = ("refundFrozenNotes", "refundFrozenDeposit", "refundUnprocessedDeposit")


def fn(label):
    return label.rsplit(".", 1)[-1]


def contract(label):
    c = label.split(".", 1)[0].lstrip("?")
    return c


def has(inner, *needles):
    return any(any(n in i for n in needles) for i in inner)


def flavor(inner):
    f = []
    if has(inner, "SIPAFactory.deploySIPA", "create:clone("):
        f.append("deploy")
    if has(inner, "RegistrationController.register", "NameRegistry.claimName"):
        f.append("registration")
    if has(inner, "setUserRecord", "updateUserResolverOperator") and not has(inner, "RegistrationController.register"):
        f.append("metadata")
    if has(inner, "OxideAccountFactory.deploy"):
        f.append("account")
    if has(inner, "addAuthKey"):
        f.append("r1")
    if has(inner, "Swap", "UniversalRouter", "exactInput"):
        f.append("swap")
    if has(inner, "OxidePortal.deposit") and not f:
        f.append("deposit")
    return "+" + "+".join(f) if f else ""


OPS = TEE + REFUNDS + ("submitEpochRootProof", "claimProverTips", "deployAndSweepForSubsidy", "sweepForSubsidy", "deploySIPA", "withdraw", "register")


def row(top, inner):
    if fn(top) == "execute" and "OperationExecutor" in top:
        for i, label in enumerate(inner):
            if fn(label) in OPS:
                r = row(label, inner[i + 1:])
                return r if r.startswith("other:") else r + "@executor"
        return "other:" + top
    name = fn(top)
    if name in TEE:
        return f"tee.{name}"
    if name == "submitEpochRootProof":
        return f"proof.submitEpochRootProof[{contract(top)}]"
    if name == "claimProverTips":
        return "proof.claimProverTips"
    if name in REFUNDS:
        return f"refund.{name}"
    if name == "handleOps":
        f = []
        if has(inner, "createSender", "OxideAccountFactory.deploy"):
            f.append("accountDeploy")
        if has(inner, "addAuthKey"):
            f.append("addAuthKey")
        if has(inner, "RegistrationController"):
            f.append("registration")
        if has(inner, "setData", "setUserRecord"):
            f.append("setData")
        return "4337.handleOps" + ("+" + "+".join(f) if f else "")
    if top == "OxideAccountFactory.deploy" or (name == "deploy" and "AccountFactory" in top):
        return "4337.factoryDeploy"
    if name in ("deployAndSweepForSubsidy", "sweepForSubsidy"):
        return f"sipa.{name}" + flavor(inner)
    if name == "deploySIPA":
        return "sipa.deploySIPA"
    if name == "sweep" and "SIPA" in top:
        return "sipa.sweep" + flavor(inner)
    if name == "register" and "RegistrationController" in top:
        return "names.register"
    if name == "withdraw" and "OxidePortal" in top:
        ex = "plain" if has(inner, "PlainWithdrawalExecutor") else "other"
        return f"withdrawal.withdraw[{ex}]"
    if name == "deposit" and "OxidePortal" in top:
        return "deposit.portalDeposit"
    return "other:" + top
