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
             note="Accuracy claim: measured max 1.69 eps against the exact value rounded to float64."),
        dict(name="ncdf_exact", formula="ncdf(x)", arrays={"x": ncdf_x},
             expected=exact(mp.ncdf, ncdf_x, {1.0: 1.0, -1.0: 0.0}),
             reference="exact (mpmath, 60 digits)", rtol=4 * EPS, atol=TINY,
             note="Accuracy claim: measured max 2.30 eps against the exact value rounded to float64, including the far left tail."),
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
