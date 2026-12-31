"""Time the kazu.js benchmark formulas in NumPy, SciPy, NumExpr and Numba.

    pip install numpy scipy numexpr numba
    python bench/python/compare.py            # print results
    python bench/python/compare.py --save     # also write bench/results/python-<os>.txt

Same formulas, sizes and timing method as bench/*.bench.mjs (median of 9
batches after warmup). Inputs have the same ranges, drawn from NumPy's
generator. If kazu results for this OS are in bench/results/, the tables add
kazu's rows, plus two ratio columns: each time divided by kazu on one thread,
and by kazu with automatic threads on ordinary arrays (above 1 = slower than kazu).

NumPy and SciPy run on one core. NumExpr and Numba run on one thread and on all
threads. Numba is the strongest pure-Python option: it compiles a whole loop,
including the normal CDF, and spreads it across cores with prange. NumExpr and
Numba are optional; their rows are skipped if they aren't installed.

kazu's rows write into an output array that already exists, so NumExpr and
Numba get one too (out=). Allocating a fresh 10M-element result costs them up
to half their time. NumPy allocates anyway, for every intermediate result.
"""

import argparse
import io
import math
import platform
import re
import statistics
import sys
import time
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import scipy
from scipy import special

try:
    import numexpr as ne
except ImportError:
    ne = None

try:
    import numba
except ImportError:
    numba = None

SIZES = [1_000, 100_000, 10_000_000]
BATCHES = 9
TARGET_S = 0.04
RESULTS = Path(__file__).resolve().parents[1] / "results"
OS_NAME = "win32" if sys.platform.startswith("win") else sys.platform  # matches Node's process.platform


def make_inputs(n):
    rng = np.random.default_rng(42)
    return {
        "S": 50 + 100 * rng.random(n),
        "K": 50 + 100 * rng.random(n),
        "T": 0.05 + 2 * rng.random(n),
        "r": 0.03,
        "v": 0.2,
    }


def time_it(fn):
    for _ in range(5):
        fn()
    t0 = time.perf_counter()
    fn()
    one = time.perf_counter() - t0
    reps = max(1, round(TARGET_S / max(one, 1e-6)))
    per_call = []
    for _ in range(BATCHES):
        start = time.perf_counter()
        for _ in range(reps):
            fn()
        per_call.append((time.perf_counter() - start) / reps)
    return statistics.median(per_call)


KAZU_ROWS = {
    "kazu compiled + out": "kazu, 1 thread (from Node)",
    "kazu compiled, JS engine": "kazu, 1 thread, JS engine (from Node)",
    "kazu, auto threads": "kazu, auto threads (from Node)",
    "kazu, auto threads, shared": "kazu, auto threads, shared arrays",
    "kazu, max threads": "kazu, max threads (from Node)",
    "kazu, max threads, shared": "kazu, max threads, shared arrays",
}


def kazu_times(name):
    """kazu's times per row label and size, in seconds, from the saved Node results for this OS."""
    files = sorted(RESULTS.glob(f"{name}-{OS_NAME}-node*.txt"))
    if not files:
        return {}, None
    text = files[-1].read_text(encoding="utf-8")
    times, n = {}, None
    for line in text.splitlines():
        m = re.match(r"n = ([\d,]+)", line)
        if m:
            n = int(m.group(1).replace(",", ""))
            continue
        m = re.search(r"'(kazu[^']*)'\s*│\s*'([\d.]+) (µs|ms)'", line)
        if m and n and m.group(1) in KAZU_ROWS:
            times.setdefault(m.group(1), {})[n] = float(m.group(2)) * (1e-6 if m.group(3) == "µs" else 1e-3)
    return times, files[-1].name


def fmt(seconds):
    return f"{seconds * 1e6:.1f} µs" if seconds < 1e-3 else f"{seconds * 1e3:.2f} ms"


# --- formulas ----------------------------------------------------------------

D1_EXPR = "(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))"


def d1_numpy(S, K, T, r, v, out):  # NumPy allocates every intermediate, so out isn't used
    return (np.log(S / K) + (r + 0.5 * v * v) * T) / (v * np.sqrt(T))


def call_numpy(S, K, T, r, v, out):
    d1 = (np.log(S / K) + (r + 0.5 * v * v) * T) / (v * np.sqrt(T))
    d2 = d1 - v * np.sqrt(T)
    return S * special.ndtr(d1) - K * np.exp(-r * T) * special.ndtr(d2)


def d1_numexpr(S, K, T, r, v, out):
    return ne.evaluate(D1_EXPR, local_dict={"S": S, "K": K, "T": T, "r": r, "v": v}, out=out)


def call_numexpr(S, K, T, r, v, out):
    # NumExpr has no normal CDF, so the CDF calls go to SciPy, as a Python user would do it.
    d1 = ne.evaluate(D1_EXPR, local_dict={"S": S, "K": K, "T": T, "r": r, "v": v})
    d2 = ne.evaluate("d1 - v * sqrt(T)", local_dict={"d1": d1, "v": v, "T": T})
    n1, n2 = special.ndtr(d1), special.ndtr(d2)
    return ne.evaluate("S * n1 - K * exp(-r * T) * n2",
                       local_dict={"S": S, "K": K, "T": T, "r": r, "n1": n1, "n2": n2}, out=out)


# Numba compiles each loop to machine code on its first call (time_it's warmup
# calls absorb that) and splits the prange loop across threads. No fastmath, so
# the results keep IEEE semantics, like kazu. The normal CDF is written the way
# a Python user would write it: 0.5 * erfc(-x / sqrt(2)).
if numba:
    SQRT2 = math.sqrt(2.0)

    @numba.njit(inline="always")
    def _ncdf(x):
        return 0.5 * math.erfc(-x / SQRT2)

    @numba.njit(parallel=True)
    def d1_numba(S, K, T, r, v, out):
        for i in numba.prange(S.size):
            out[i] = (math.log(S[i] / K[i]) + (r + 0.5 * v * v) * T[i]) / (v * math.sqrt(T[i]))
        return out

    @numba.njit(parallel=True)
    def call_numba(S, K, T, r, v, out):
        for i in numba.prange(S.size):
            d1 = (math.log(S[i] / K[i]) + (r + 0.5 * v * v) * T[i]) / (v * math.sqrt(T[i]))
            d2 = d1 - v * math.sqrt(T[i])
            out[i] = S[i] * _ncdf(d1) - K[i] * math.exp(-r * T[i]) * _ncdf(d2)
        return out
else:
    d1_numba = call_numba = None


# (label, function, library whose thread count to set, threads: 1 or "all")
BENCHMARKS = [
    ("d1", "d1 = " + D1_EXPR, [
        ("numpy", d1_numpy, None, None),
        ("numexpr, 1 thread", d1_numexpr, "numexpr", 1),
        ("numexpr, all threads", d1_numexpr, "numexpr", "all"),
        ("numba, 1 thread", d1_numba, "numba", 1),
        ("numba, all threads", d1_numba, "numba", "all"),
    ]),
    ("call", "d1 = ...; d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)", [
        ("numpy + scipy", call_numpy, None, None),
        ("numexpr + scipy, 1 thread", call_numexpr, "numexpr", 1),
        ("numexpr + scipy, all threads", call_numexpr, "numexpr", "all"),
        ("numba, 1 thread", call_numba, "numba", 1),
        ("numba, all threads", call_numba, "numba", "all"),
    ]),
]


def max_threads(lib):
    return ne.detect_number_of_cores() if lib == "numexpr" else numba.config.NUMBA_NUM_THREADS


def set_threads(lib, threads):
    """Set the library's thread count; return False if the library isn't installed."""
    if lib is None:
        return True
    if (lib == "numexpr" and ne is None) or (lib == "numba" and numba is None):
        return False
    count = max_threads(lib) if threads == "all" else threads
    if lib == "numexpr":
        ne.set_num_threads(count)
    else:
        numba.set_num_threads(count)
    return True


def table(rows):
    cols = list(rows[0].keys())
    widths = [max(len(c), *(len(str(r[c])) for r in rows)) for c in cols]
    line = lambda cells: "  ".join(str(c).ljust(w) for c, w in zip(cells, widths))
    print(line(cols))
    print(line(["-" * w for w in widths]))
    for r in rows:
        print(line([r[c] for c in cols]))


def run():
    ne_info = f"{ne.__version__} ({max_threads('numexpr')} threads)" if ne else "not installed"
    nb_info = f"{numba.__version__} ({max_threads('numba')} threads)" if numba else "not installed"
    print(f"Python comparison | python {platform.python_version()} | numpy {np.__version__} | scipy {scipy.__version__} | "
          f"numexpr {ne_info} | numba {nb_info} | "
          f"{OS_NAME} | {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    for name, label, contenders in BENCHMARKS:
        kazu, kazu_file = kazu_times(name)
        print(f"\n=== {name}: {label}")
        print(f"kazu reference: {kazu_file or 'none for this OS (run npm run bench -- --save first)'}")
        for n in SIZES:
            inputs = make_inputs(n)
            inputs["out"] = np.empty(n)
            rows = []
            single = kazu.get("kazu compiled + out", {}).get(n)
            threaded = kazu.get("kazu, auto threads", {}).get(n)
            ratio = lambda t, ref: f"{t / ref:.2f}×" if ref else "-"
            for key, label in KAZU_ROWS.items():
                t = kazu.get(key, {}).get(n)
                if t:
                    rows.append({"contender": label, "time/call": fmt(t), "M elem/s": f"{n / t / 1e6:.0f}",
                                 "vs kazu 1 thread": ratio(t, single), "vs kazu threads": ratio(t, threaded)})
            for clabel, fn, lib, threads in contenders:
                if not set_threads(lib, threads):
                    continue
                t = time_it(lambda: fn(**inputs))
                rows.append({"contender": clabel, "time/call": fmt(t), "M elem/s": f"{n / t / 1e6:.0f}",
                             "vs kazu 1 thread": ratio(t, single), "vs kazu threads": ratio(t, threaded)})
            print(f"\nn = {n:,}")
            table(rows)
    for lib in ("numexpr", "numba"):
        set_threads(lib, "all")
    if numba:
        print(f"\nnumba threading layer: {numba.threading_layer()}")


def main():
    # The tables use µ, × and │; make sure a Windows console can print them.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--save", action="store_true", help="also write bench/results/python-<os>.txt")
    args = parser.parse_args()
    if not args.save:
        run()
        return
    buf = io.StringIO()
    with redirect_stdout(buf):
        run()
    out = buf.getvalue()
    print(out, end="")
    RESULTS.mkdir(parents=True, exist_ok=True)
    path = RESULTS / f"python-{OS_NAME}.txt"
    path.write_text(out, encoding="utf-8")
    print(f"\nSaved bench/results/{path.name}")


if __name__ == "__main__":
    main()
