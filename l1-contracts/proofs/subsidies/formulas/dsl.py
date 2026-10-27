"""A small language for subsidy formulas, with a Solidity back end and a z3 back end.

Each formula is written once. `solidity()` emits a pure function that uses the same OpenZeppelin `Math` calls, in the
same order, as the contract, so Halmos can prove the contract's bytecode equal to it. `model()` builds the same formula
as z3 integer terms, with the exact condition under which the Solidity code reverts.

The operator table below is the trusted link between the two back ends:

    op       Solidity               z3 value                    reverts when
    add      a + b                  a + b                       a + b >= 2**256
    sub      a - b                  a - b                       a < b
    mul      a * b                  a * b                       a * b >= 2**256
    div      a / b                  a / b (floor)               b == 0
    muldiv   Math.mulDiv(x, y, d)   x * y / d (floor)           d == 0 or x * y / d >= 2**256
    min      Math.min(a, b)         If(a < b, a, b)             never
    ite      c ? a : b              If(c, a, b)                 c reverts, or the branch taken reverts
    lt/le/eq a < b, a <= b, a == b  a < b, a <= b, a == b       never
    not/or   !a, a || b             Not(a), Or(a, b)            a reverts, or b reverts when a is false

Two rows rest on OpenZeppelin facts that Halmos proves on the bytecode (test/Link.halmos.t.sol): `Math.min(a, b)` is
`a < b ? a : b`, and `Math.mulDiv(x, y, d)` is `x * y / d` when `x` and `y` are below 2**128. A model term therefore
also carries `outside`: the inputs where a `mulDiv` operand reaches 2**128, where the second fact is not proved. Every
theorem assumes `outside` is false.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import z3

U256 = 2**256
HALF = 2**128


class Expr:
    def __add__(self, other):
        return Op("add", (self, lift(other)))

    def __radd__(self, other):
        return Op("add", (lift(other), self))

    def __sub__(self, other):
        return Op("sub", (self, lift(other)))

    def __rsub__(self, other):
        return Op("sub", (lift(other), self))

    def __mul__(self, other):
        return Op("mul", (self, lift(other)))

    def __rmul__(self, other):
        return Op("mul", (lift(other), self))

    def __floordiv__(self, other):
        return Op("div", (self, lift(other)))

    def __lt__(self, other):
        return Op("lt", (self, lift(other)))

    def __le__(self, other):
        return Op("le", (self, lift(other)))

    def eq(self, other):
        return Op("eq", (self, lift(other)))


@dataclass(frozen=True, eq=False)
class Var(Expr):
    name: str
    kind: str = "uint256"


@dataclass(frozen=True, eq=False)
class Const(Expr):
    value: int | bool


@dataclass(frozen=True, eq=False)
class Op(Expr):
    op: str
    args: tuple


def lift(value) -> Expr:
    return value if isinstance(value, Expr) else Const(value)


def muldiv(x, y, d) -> Expr:
    return Op("muldiv", (lift(x), lift(y), lift(d)))


def omin(a, b) -> Expr:
    return Op("min", (lift(a), lift(b)))


def ite(c, a, b) -> Expr:
    return Op("ite", (lift(c), lift(a), lift(b)))


def lnot(a) -> Expr:
    return Op("not", (lift(a),))


def lor(a, b) -> Expr:
    return Op("or", (lift(a), lift(b)))


@dataclass
class Formula:
    """Straight-line steps, as the contract writes them: `let` bindings, early returns, and one final return."""

    name: str
    params: list[Var]
    steps: list[tuple] = field(default_factory=list)
    impossible: tuple[str, ...] = ()
    """Outcomes ("pays", "zero", "reverts") that no input reaches, so the test vectors do not require them."""

    def let(self, name: str, expr) -> Var:
        var = Var(name)
        self.steps.append(("let", var, lift(expr)))
        return var

    def return_if(self, cond, value) -> None:
        self.steps.append(("return_if", lift(cond), lift(value)))

    def ret(self, value) -> None:
        self.steps.append(("return", lift(value)))

    @property
    def inputs_struct(self) -> str:
        return self.name[0].upper() + self.name[1:] + "Inputs"

    def solidity(self) -> str:
        """A struct of the inputs, so that no formula runs out of stack slots, and the function itself."""
        params = {p.name for p in self.params}
        fields = "\n".join(f"    {p.kind} {p.name};" for p in self.params)
        lines = [f"  struct {self.inputs_struct} {{", fields, "  }", ""]
        lines.append(f"  function {self.name}({self.inputs_struct} memory i) internal pure returns (uint256) {{")
        for step in self.steps:
            if step[0] == "let":
                lines.append(f"    uint256 {step[1].name} = {_sol(step[2], params)};")
            elif step[0] == "return_if":
                lines.append(f"    if ({_sol(step[1], params)}) {{")
                lines.append(f"      return {_sol(step[2], params)};")
                lines.append("    }")
            else:
                lines.append(f"    return {_sol(step[1], params)};")
        lines.append("  }")
        return "\n".join(lines)

    def comparisons(self, inputs: dict) -> list[tuple]:
        """The two sides of each comparison and each `min` in the formula, as z3 terms over `inputs`."""
        _, _, _, lets = self.model(inputs)
        env = {**inputs, **lets}
        pairs = []

        def walk(e):
            if isinstance(e, Op):
                if e.op in ("lt", "le", "eq", "min"):
                    pairs.append((_z3(e.args[0], env)[0], _z3(e.args[1], env)[0]))
                for arg in e.args:
                    walk(arg)

        for step in self.steps:
            for e in step[1:]:
                walk(e)
        return pairs

    def model(self, inputs: dict):
        """Returns (value, reverts, outside, lets) as z3 terms over `inputs`, a map from parameter name to a z3 term."""
        env = dict(inputs)
        lets = {}
        reached = z3.BoolVal(True)
        reverts = z3.BoolVal(False)
        outside = z3.BoolVal(False)
        returns = []
        for step in self.steps:
            if step[0] == "let":
                v, r, o = _z3(step[2], env)
                env[step[1].name] = v
                lets[step[1].name] = v
                reverts = z3.Or(reverts, z3.And(reached, r))
                outside = z3.Or(outside, z3.And(reached, o))
            elif step[0] == "return_if":
                c, rc, oc = _z3(step[1], env)
                v, rv, ov = _z3(step[2], env)
                reverts = z3.Or(reverts, z3.And(reached, z3.Or(rc, z3.And(c, rv))))
                outside = z3.Or(outside, z3.And(reached, z3.Or(oc, z3.And(c, ov))))
                returns.append((z3.And(reached, c), v))
                reached = z3.And(reached, z3.Not(c))
            else:
                v, r, o = _z3(step[1], env)
                reverts = z3.Or(reverts, z3.And(reached, r))
                outside = z3.Or(outside, z3.And(reached, o))
                returns.append((reached, v))
        value = returns[-1][1]
        for cond, v in reversed(returns[:-1]):
            value = z3.If(cond, v, value)
        return value, reverts, outside, lets


_SOL_BINARY = {"add": "+", "sub": "-", "mul": "*", "div": "/", "lt": "<", "le": "<=", "eq": "=="}


def _sol(e: Expr, params: set) -> str:
    if isinstance(e, Var):
        return f"i.{e.name}" if e.name in params else e.name
    if isinstance(e, Const):
        return ("true" if e.value else "false") if isinstance(e.value, bool) else str(e.value)
    a = e.args
    if e.op in _SOL_BINARY:
        return f"({_sol(a[0], params)} {_SOL_BINARY[e.op]} {_sol(a[1], params)})"
    if e.op == "muldiv":
        return f"Math.mulDiv({_sol(a[0], params)}, {_sol(a[1], params)}, {_sol(a[2], params)})"
    if e.op == "min":
        return f"Math.min({_sol(a[0], params)}, {_sol(a[1], params)})"
    if e.op == "ite":
        return f"({_sol(a[0], params)} ? {_sol(a[1], params)} : {_sol(a[2], params)})"
    if e.op == "not":
        return f"(!{_sol(a[0], params)})"
    if e.op == "or":
        return f"({_sol(a[0], params)} || {_sol(a[1], params)})"
    raise ValueError(e.op)


def _z3(e: Expr, env: dict):
    """Returns (value, reverts, outside) for one expression."""
    false = z3.BoolVal(False)
    if isinstance(e, Var):
        return env[e.name], false, false
    if isinstance(e, Const):
        return (z3.BoolVal(e.value) if isinstance(e.value, bool) else z3.IntVal(e.value)), false, false
    parts = [_z3(arg, env) for arg in e.args] if e.op not in ("ite", "or") else None
    if parts is not None:
        values = [p[0] for p in parts]
        reverts = z3.Or(*[p[1] for p in parts]) if len(parts) > 1 else parts[0][1]
        outside = z3.Or(*[p[2] for p in parts]) if len(parts) > 1 else parts[0][2]
    if e.op == "add":
        a, b = values
        return a + b, z3.Or(reverts, a + b >= U256), outside
    if e.op == "sub":
        a, b = values
        return a - b, z3.Or(reverts, a < b), outside
    if e.op == "mul":
        a, b = values
        return a * b, z3.Or(reverts, a * b >= U256), outside
    if e.op == "div":
        a, b = values
        return a / b, z3.Or(reverts, b == 0), outside
    if e.op == "muldiv":
        x, y, d = values
        q = (x * y) / d
        return q, z3.Or(reverts, d == 0, q >= U256), z3.Or(outside, x >= HALF, y >= HALF)
    if e.op == "min":
        a, b = values
        return z3.If(a < b, a, b), reverts, outside
    if e.op in ("lt", "le", "eq"):
        a, b = values
        cmp = {"lt": a < b, "le": a <= b, "eq": a == b}[e.op]
        return cmp, reverts, outside
    if e.op == "not":
        return z3.Not(values[0]), reverts, outside
    if e.op == "ite":
        c, rc, oc = _z3(e.args[0], env)
        a, ra, oa = _z3(e.args[1], env)
        b, rb, ob = _z3(e.args[2], env)
        return z3.If(c, a, b), z3.Or(rc, z3.If(c, ra, rb)), z3.Or(oc, z3.If(c, oa, ob))
    if e.op == "or":
        a, ra, oa = _z3(e.args[0], env)
        b, rb, ob = _z3(e.args[1], env)
        return z3.Or(a, b), z3.Or(ra, z3.And(z3.Not(a), rb)), z3.Or(oa, z3.And(z3.Not(a), ob))
    raise ValueError(e.op)
