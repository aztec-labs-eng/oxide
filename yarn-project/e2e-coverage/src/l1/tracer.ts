/**
 * The JS tracer for anvil's `debug_traceTransaction`. It returns, for each code the transaction ran, the set of
 * program counters that executed, and nothing per step.
 *
 * A code is identified when its frame starts. A runtime frame is keyed by the CBOR metadata at the end of the code at
 * its code address, so code set with `anvil_setCode` is identified correctly. A create frame is keyed by its
 * initcode, because its code is empty while the constructor runs. The root frame has no `enter`, so a root create
 * gets its key from `ctx` in `result`; a root create that fails has no `ctx.to`. Only the root frame can be a create
 * with empty code: anvil's `db.getCode` returns nothing for a clone that the same transaction created, and such a
 * frame is unknown code.
 *
 * Frames whose metadata is not in `known` record no program counters. Anvil calls `step` for every opcode, so the hot
 * path is one flag check and one `log.getPC()` call. The frame work runs only on the first step after `enter` or
 * `exit`.
 *
 * The result has `codes` (key, kind and program counters), `seen` (the metadata found at each runtime code address,
 * empty when the code has none), `created` (the address and code index of each create) and `bad` (depth mismatches
 * and frames left open).
 */
export const PC_TRACER = `{
  known: {},
  frames: [],
  keys: {},
  codes: [],
  hits: [],
  seen: {},
  created: [],
  cur: null,
  moved: true,
  bad: 0,
  setup: function (cfg) {
    var c = typeof cfg === 'string' ? JSON.parse(cfg) : cfg;
    this.known = c.known || {};
  },
  tailOf: function (c) {
    var n = c.length;
    var m = n >= 2 ? c[n - 2] * 256 + c[n - 1] : n;
    return m + 2 <= n ? toHex(c.slice(n - 2 - m, n)) : '';
  },
  key: function (k, kind) {
    var i = this.keys[k];
    if (i === undefined) {
      i = this.codes.length;
      this.keys[k] = i;
      this.codes.push({ key: k, kind: kind });
      this.hits.push({});
    }
    return i;
  },
  enter: function (f) {
    var t = f.getType();
    if (t === 'CREATE' || t === 'CREATE2') {
      var k = this.key(toHex(f.getInput()), 'create');
      var to = f.getTo();
      if (to) {
        this.created.push([toHex(to), k]);
      }
      this.frames.push({ k: k });
    } else {
      this.frames.push({ k: -1, to: f.getTo() });
    }
    this.moved = true;
  },
  exit: function () {
    this.frames.pop();
    this.moved = true;
  },
  move: function (log, db) {
    var fs = this.frames;
    if (fs.length === 0) {
      fs.push({ k: -1, to: log.contract.getAddress() });
    }
    var f = fs[fs.length - 1];
    if (log.getDepth() !== fs.length) {
      this.bad++;
    }
    if (f.k === -1) {
      var c = db.getCode(f.to);
      if (c.length === 0 && fs.length === 1) {
        f.k = this.key('', 'root-create');
      } else {
        var a = toHex(f.to);
        var tail = this.tailOf(c);
        if (this.seen[a] === undefined) {
          this.seen[a] = tail;
        }
        f.k = tail !== '' && this.known[tail] === 1 ? this.key(tail, 'runtime') : -2;
      }
    }
    this.cur = f.k >= 0 ? this.hits[f.k] : null;
    this.moved = false;
  },
  step: function (log, db) {
    if (this.moved) {
      this.move(log, db);
    }
    if (this.cur !== null) {
      this.cur[log.getPC()] = 1;
    }
  },
  fault: function () {},
  result: function (ctx) {
    var out = [];
    for (var i = 0; i < this.codes.length; i++) {
      var k = this.codes[i].key;
      var kind = this.codes[i].kind;
      if (kind === 'root-create') {
        k = toHex(ctx.input);
        kind = 'create';
        if (ctx.to) {
          this.created.push([toHex(ctx.to), i]);
        }
      }
      out.push({ key: k, kind: kind, pcs: Object.keys(this.hits[i]).map(Number) });
    }
    var open = this.frames.length > 1 ? this.frames.length - 1 : 0;
    return { codes: out, seen: this.seen, created: this.created, bad: this.bad + open };
  }
}`;

/** One code in a {@link PC_TRACER} result. */
export interface TracedCode {
  /** Runtime metadata, or the full initcode for a create. */
  key: string;
  kind: 'runtime' | 'create';
  pcs: number[];
}

/** The {@link PC_TRACER} result of one transaction. */
export interface TraceResult {
  codes: TracedCode[];
  seen: Record<string, string>;
  created: [string, number][];
  bad: number;
}
