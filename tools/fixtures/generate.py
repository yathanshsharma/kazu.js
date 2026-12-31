"""Generate NumPy/SciPy reference fixtures for kazu.js.

    python tools/fixtures/generate.py

Writes raw little-endian float64 files (.f64) and test/fixtures/manifest.json.
The test suite (test/fixtures.test.js) only reads these files, so running the
tests never needs Python. Re-run this script only when cases change.

Two kinds of reference:
  * "exact": the true value, computed with mpmath at 60 significant digits and
    rounded to float64. These cases carry kazu's accuracy claims.
  * NumPy / SciPy: what Python users get today. These cases check compatibility.

Each case states its tolerance. A value passes when
    |kazu - reference| <= atol + rtol * |reference|
or both are NaN, or both are the same infinity. rtol = atol = 0 means bit-exact.
Tolerances are set just above the error measured when the case was added.
"""

import json
import math
import platform
import struct
from datetime import date
from pathlib import Path

import mpmath as mp
import numpy as np
import scipy
from scipy import special, stats

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "test" / "fixtures"
SEED = 20261213
rng = np.random.default_rng(SEED)
EPS = 2.0**-52                      # machine epsilon, about 2.22e-16
TINY = 2.2250738585072014e-308      # smallest normal float64; below it (subnormals) compare absolutely
mp.mp.dps = 60


def exact(fn, xs, special_values):
    """True values from mpmath, correctly rounded to float64."""
    out = np.empty(len(xs))
    for i, x in enumerate(xs):
        if np.isnan(x):
            out[i] = np.nan
        elif np.isinf(x):
            out[i] = special_values[1.0 if x > 0 else -1.0]
        else:
            out[i] = float(fn(mp.mpf(float(x))))
    return out


def f64_from_bits(hi, lo=0):
    return struct.unpack("<d", struct.pack("<II", lo, hi))[0]


def around(x, k=2):
    """x and its k nearest float64 neighbours on each side."""
    pts = [x]
    up = down = x
    for _ in range(k):
        up = np.nextafter(up, np.inf)
        down = np.nextafter(down, -np.inf)
        pts += [up, down]
    return pts


def write(rel, arr):
    path = OUT / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    np.ascontiguousarray(arr, dtype="<f8").tofile(path)
    return rel


SPECIALS = [0.0, -0.0, np.inf, -np.inf, np.nan, 5e-324, -5e-324, 1e-310, 1e-300, -1e-300]

# Inputs for erf / erfc: a dense grid, random points, and both sides of every
# fdlibm branch boundary (|x| = 2**-56, 2**-28, 0.25, 0.84375, 1.25, 1/0.35, 6, 28).
erf_bounds = [2.0**-56, 2.0**-28, 0.25, 0.84375, 1.25,
              f64_from_bits(0x4006DB6D), f64_from_bits(0x4006DB6E), 6.0, 28.0]
erf_x = np.concatenate([
    np.linspace(-30, 30, 6001),
    rng.normal(0, 3, 2000),
    np.array([p * s for b in erf_bounds for p in around(b) for s in (1, -1)]),
    np.array(SPECIALS),
])

# Inputs for ncdf: grid to -40..40 (the left tail reaches subnormals near -38),
# random points, and both sides of the erf/erfc switch at |x| = 1.
ncdf_x = np.concatenate([
    np.linspace(-40, 40, 8001),
    rng.normal(0, 2, 2000),
    np.array([p * s for b in [1.0, *(v * np.sqrt(2) for v in erf_bounds)] for p in around(b) for s in (1, -1)]),
    np.array(SPECIALS),
])

# Elementary functions
pos_x = np.concatenate([
    np.logspace(-300, 300, 2001),
    rng.uniform(0, 100, 1000),
    np.array([0.0, -0.0, 1.0, -1.0, np.inf, -np.inf, np.nan, 5e-324, 2.0**-1074, 1e308]),
])
exp_x = np.concatenate([
    np.linspace(-745, 709, 3001),
    rng.normal(0, 5, 1000),
    np.array([0.0, -0.0, np.inf, -np.inf, np.nan, 709.78, -745.2, 1e-300]),
])

# Arithmetic: a * b + c - a / b, including zeros, infinities and NaN
n = 2000
a, b, c = (rng.normal(0, 100, n) for _ in range(3))
a[:6] = [0.0, -0.0, np.inf, np.nan, 1e308, 5e-324]
b[:6] = [0.0, 2.0, -np.inf, 1.0, 10.0, 0.5]

# Black-Scholes book: S, K, T arrays; r, v scalars. Includes deep in/out of the
# money and very short expiries.
m = 2000
S = rng.uniform(50, 150, m)
K = rng.uniform(50, 150, m)
T = rng.uniform(0.02, 3.0, m)
S[:4], K[:4], T[:4] = [100, 100, 20, 500], [100, 500, 100, 20], [1e-4, 0.5, 0.5, 2.0]
r, v = 0.03, 0.25
D1 = "((log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)))"
D2 = f"({D1} - v * sqrt(T))"
CALL = f"S * ncdf({D1}) - K * exp(-r * T) * ncdf({D2})"
CALL_STEPS = ("d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)); "
              "d2 = d1 - v * sqrt(T); "
              "S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)")
# Formula language v1: comparisons, logic, where, min/max/abs, powers. Drawn
# after everything above, so the earlier cases' inputs don't change.
SIGNED = [0.0, -0.0, np.inf, -np.inf, np.nan, 1.0, -1.0, 2.0, 5e-324, -1e-310]
pairs = [(p, q) for p in SIGNED for q in SIGNED]
la = np.concatenate([np.round(rng.normal(0, 2, 1500), 1), np.array([p for p, _ in pairs])])
lb = np.concatenate([np.round(rng.normal(0, 2, 1500), 1), np.array([q for _, q in pairs])])
lc = np.concatenate([np.where(rng.random(1500) < 0.3, 0.0, rng.normal(0, 1, 1500)), np.array([q for q, _ in pairs])])
# Powers: positive bases across the range, exponents around 0, integer and half-integer
# exponents (also with negative bases), and the special cases of IEEE pow.
pb = np.concatenate([np.exp(rng.uniform(-20, 20, 1500)), -np.exp(rng.uniform(-5, 5, 300)),
                     np.array([0.0, -0.0, 0.0, -0.0, 1.0, 1.0, -1.0, -1.0, np.inf, -np.inf, -np.inf, np.nan, 2.0, 0.5, 10.0, -8.0])])
pe = np.concatenate([rng.uniform(-30, 30, 1500), rng.integers(-12, 13, 300) / np.where(rng.random(300) < 0.3, 2, 1),
                     np.array([-1.0, -3.0, 3.0, 0.5, np.nan, np.inf, np.inf, 0.0, 3.0, -2.0, 0.5, 0.0, 1074.0, -1074.0, 308.0, 1.0 / 3.0])])
pos_pb, pos_pe = pb[:1500], pe[:1500]

# Reductions. rx, ry: ordinary data. hard: magnitudes from 1e-8 to 1e8 with
# cancelling pairs, where a running sum loses digits.
rx = rng.normal(1, 3, 1000)
ry = rng.normal(0, 2, 1000)
hard = rng.normal(0, 1, 1000) * 10.0 ** rng.uniform(-8, 8, 1000)
hard[::2] = -hard[1::2] * (1 + rng.normal(0, 1e-6, 500))
hard[:6] = [1e16, 1.0, -1e16, 3.0, -1e-300, 2.5e-301]
def exact_sum(xs):
    return math.fsum(xs)  # correctly rounded sum of the float64 values

d1 = (np.log(S / K) + (r + 0.5 * v * v) * T) / (v * np.sqrt(T))
d2 = d1 - v * np.sqrt(T)
call = S * special.ndtr(d1) - K * np.exp(-r * T) * special.ndtr(d2)

with np.errstate(all="ignore"):
    CASES = [
        # name, formula, arrays, scalars, expected, reference, rtol, atol, note
        dict(name="arithmetic", formula="a * b + c - a / b",
             arrays={"a": a, "b": b, "c": c}, expected=a * b + c - a / b,
             reference="numpy", rtol=0, atol=0,
             note="IEEE 754 arithmetic in the same order: must be bit-exact."),
        dict(name="sqrt", formula="sqrt(x)", arrays={"x": pos_x}, expected=np.sqrt(pos_x),
             reference="numpy.sqrt", rtol=0, atol=0,
             note="sqrt is correctly rounded everywhere: must be bit-exact."),
        dict(name="log", formula="log(x)", arrays={"x": pos_x}, expected=np.log(pos_x),
             reference="numpy.log", rtol=4 * EPS, atol=0,
             note="Math.log vs NumPy's log: measured max 1.0 eps."),
        dict(name="exp", formula="exp(x)", arrays={"x": exp_x}, expected=np.exp(exp_x),
             reference="numpy.exp", rtol=4 * EPS, atol=0,
             note="Math.exp vs NumPy's exp: measured max 1.0 eps."),
        dict(name="erf", formula="erf(x)", arrays={"x": erf_x}, expected=special.erf(erf_x),
             reference="scipy.special.erf", rtol=4 * EPS, atol=0,
             note="fdlibm port vs SciPy (Cephes): measured max 1.5 eps."),
        dict(name="erfc", formula="erfc(x)", arrays={"x": erf_x}, expected=special.erfc(erf_x),
             reference="scipy.special.erfc", rtol=1e-12, atol=TINY,
             note="SciPy's own error reaches about 256 eps (5.7e-14) in the tail, and it rounds "
                  "results below 1e-308 to 0 where kazu keeps the subnormal value."),
        dict(name="ncdf", formula="ncdf(x)", arrays={"x": ncdf_x}, expected=stats.norm.cdf(ncdf_x),
             reference="scipy.stats.norm.cdf", rtol=1e-12, atol=TINY,
             note="SciPy's own error reaches about 1,000 eps (2.3e-13) in the left tail, and it "
                  "rounds results below 1e-308 to 0 where kazu keeps the subnormal value."),
        dict(name="black_scholes_call", formula=CALL,
             arrays={"S": S, "K": K, "T": T}, scalars={"r": r, "v": v}, expected=call,
             reference="numpy + scipy.special.ndtr", rtol=1e-12, atol=1e-15,
             note="Full Black-Scholes call price on a 2,000-position book. Deep out-of-the-money "
                  "prices (around 1e-34) come from subtracting nearly equal terms, which magnifies "
                  "last-bit differences in log and exp, so prices are also compared to 1e-15 absolute."),
        dict(name="black_scholes_call_steps", formula=CALL_STEPS,
             arrays={"S": S, "K": K, "T": T}, scalars={"r": r, "v": v}, expected=call,
             reference="numpy + scipy.special.ndtr", rtol=1e-12, atol=1e-15,
             note="Same book and tolerance as black_scholes_call, written with named steps (d1, d2)."),
        dict(name="erf_exact", formula="erf(x)", arrays={"x": erf_x},
             expected=exact(mp.erf, erf_x, {1.0: 1.0, -1.0: -1.0}),
             reference="exact (mpmath, 60 digits)", rtol=2 * EPS, atol=TINY,
             note="Accuracy claim: measured max 0.95 eps against the exact value rounded to float64."),
        dict(name="erfc_exact", formula="erfc(x)", arrays={"x": erf_x},
             expected=exact(mp.erfc, erf_x, {1.0: 0.0, -1.0: 2.0}),
             reference="exact (mpmath, 60 digits)", rtol=3 * EPS, atol=TINY,
             note="Accuracy claim: measured max 1.37 eps against the exact value rounded to float64."),
        dict(name="ncdf_exact", formula="ncdf(x)", arrays={"x": ncdf_x},
             expected=exact(mp.ncdf, ncdf_x, {1.0: 1.0, -1.0: 0.0}),
             reference="exact (mpmath, 60 digits)", rtol=4 * EPS, atol=TINY,
             note="Accuracy claim: measured max 1.99 eps against the exact value rounded to float64, including the far left tail."),
        dict(name="compare", formula="(a < b) + 2 * (a <= b) + 4 * (a > b) + 8 * (a >= b) + 16 * (a == b) + 32 * (a != b)",
             arrays={"a": la, "b": lb},
             expected=(1.0 * (la < lb) + 2 * (la <= lb) + 4 * (la > lb) + 8 * (la >= lb) + 16 * (la == lb) + 32 * (la != lb)),
             reference="numpy comparisons", rtol=0, atol=0,
             note="Every comparison as 1/0, packed into one number, over every pairing of 0, -0, +-inf, NaN, "
                  "subnormals and ordinary values: must be bit-exact. NaN compares false except !=."),
        dict(name="logic_where", formula="where(a > 0 && b > 0 || !c, a - b, a * b) + (a < b < c)",
             arrays={"a": la, "b": lb, "c": lc},
             expected=np.where(np.logical_or(np.logical_and(la > 0, lb > 0), np.logical_not(lc)), la - lb, la * lb)
                      + 1.0 * np.logical_and(la < lb, lb < lc),
             reference="numpy.where, logical_and/or/not", rtol=0, atol=0,
             note="Logic treats any nonzero value, NaN included, as true, like NumPy; a < b < c chains as in Python. Must be bit-exact."),
        dict(name="min_max_abs", formula="min(a, b) + 2 * max(a, c) - abs(b) + min(a, b, c) * max(b, c, a)",
             arrays={"a": la, "b": lb, "c": lc},
             expected=np.minimum(la, lb) + 2 * np.maximum(la, lc) - np.abs(lb) + np.minimum(np.minimum(la, lb), lc) * np.maximum(np.maximum(lb, lc), la),
             reference="numpy.minimum, maximum, abs", rtol=0, atol=0,
             note="NaN wins, as in NumPy. (On 0 against -0 NumPy may return either sign; kazu follows Math.min "
                  "and Math.max, where -0 is below 0. The sum still matches, since the signs cancel.)"),
        dict(name="square", formula="x ** 2 + -x**2 * 0.5", arrays={"x": la}, expected=np.square(la) + -np.square(la) * 0.5,
             reference="numpy.square", rtol=0, atol=0,
             note="x ** 2 is computed as x * x, which is exactly Math.pow(x, 2); -x**2 is -(x**2) as in Python. Must be bit-exact."),
        dict(name="pow", formula="x ** y", arrays={"x": pb, "y": pe}, expected=np.power(pb, pe),
             reference="numpy.power", rtol=2 * EPS, atol=TINY,
             note="Math.pow (V8's fdlibm port) against NumPy's power: measured max 0.96 eps. Includes negative "
                  "bases with integer exponents (NaN otherwise), zeros, infinities, NaN, overflow and underflow, "
                  "and 1 ** NaN, 1 ** inf, (-1) ** inf, which are 1 as in NumPy (Math.pow gives NaN)."),
        dict(name="pow_exact", formula="pow(x, y)", arrays={"x": pos_pb, "y": pos_pe},
             expected=np.array([float(mp.power(mp.mpf(float(b)), mp.mpf(float(e)))) for b, e in zip(pos_pb, pos_pe)]),
             reference="exact (mpmath, 60 digits)", rtol=2 * EPS, atol=TINY,
             note="Accuracy claim for pow on positive bases: measured max 0.96 eps against the exact value rounded to float64."),
        dict(name="sum_exact", formula="sum(x)", arrays={"x": hard}, expected=np.array([exact_sum(hard)]),
             reference="exact (math.fsum)", rtol=0, atol=0,
             note="Compensated summation on data spanning 1e-300 to 1e16 with cancelling pairs: kazu's sum is "
                  "correctly rounded here (-190.596...). A running sum gives -191.596... and NumPy's sum -192.603..."),
        dict(name="dot_exact", formula="sum(x * y)", arrays={"x": rx, "y": ry},
             expected=np.array([exact_sum(rx * ry)]), reference="exact (math.fsum of the products)", rtol=0, atol=0,
             note="A dot product without a temporary array: bit-exact against the correctly rounded sum of the products."),
        dict(name="mean_min_max", formula="mean(x) + 1000 * amin(x) + 1e6 * amax(y)", arrays={"x": rx, "y": ry},
             expected=np.array([np.mean(rx) + 1000 * np.min(rx) + 1e6 * np.max(ry)]), reference="numpy.mean, min, max",
             rtol=2 * EPS, atol=0, note="Reductions mixed with arithmetic give one number: measured bit-exact against NumPy."),
        dict(name="softmax", formula="e = exp(x - amax(x)); e / sum(e)", arrays={"x": rx},
             expected=special.softmax(rx), reference="scipy.special.softmax", rtol=4 * EPS, atol=0,
             note="Three passes: the max, the sum, then the result. Measured max 2.01 eps."),
        dict(name="zscore", formula="m = mean(x); v = mean((x - m) ** 2); (x - m) / sqrt(v)", arrays={"x": rx},
             expected=(rx - rx.mean()) / rx.std(), reference="numpy (x - x.mean()) / x.std()", rtol=0, atol=8 * EPS,
             note="Standardized values; NumPy's pairwise sums differ from kazu's in the last bits, so compared absolutely."),
    ]

# Inputs shared between cases are written once.
shared = {}
manifest_cases = []
for case in CASES:
    inputs = {}
    for var, arr in case["arrays"].items():
        key = arr.tobytes()
        if key not in shared:
            shared[key] = write(f"{case['name']}/{var}.f64", arr)
        inputs[var] = shared[key]
    manifest_cases.append({
        "name": case["name"],
        "formula": case["formula"],
        "inputs": inputs,
        "scalars": case.get("scalars", {}),
        "expected": write(f"{case['name']}/expected.f64", case["expected"]),
        "count": int(len(case["expected"])),
        "reference": case["reference"],
        "rtol": case["rtol"],
        "atol": case["atol"],
        "note": case["note"],
    })

manifest = {
    "description": "Reference values for kazu.js, generated by tools/fixtures/generate.py",
    "format": "raw little-endian float64 (.f64)",
    "generated": date.today().isoformat(),
    "seed": SEED,
    "numpy": np.__version__,
    "scipy": scipy.__version__,
    "mpmath": mp.__version__,
    "python": platform.python_version(),
    "platform": f"{platform.system()} {platform.machine()}",
    "cases": manifest_cases,
}
(OUT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

total = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
print(f"Wrote {len(manifest_cases)} cases to {OUT.relative_to(ROOT)} ({total / 1024:.0f} KB)")
