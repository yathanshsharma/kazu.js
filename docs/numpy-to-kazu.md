# NumPy → kazu.js

A guide for people who know NumPy or NumExpr. kazu.js covers one part of NumPy today: element-wise formulas on 1D `float64` arrays. This page shows what maps directly and what's still to come.

## The core idea

NumPy evaluates `a * b + c` one operation at a time and creates a temporary array for `a * b`. NumExpr avoids that by taking the formula as a string. kazu.js works like NumExpr:

| Python | kazu.js |
|---|---|
| `a * b + c` (NumPy) | `kazu.eval('a * b + c', { a, b, c })` |
| `numexpr.evaluate('a * b + c')` | `kazu.eval('a * b + c', { a, b, c })` |
| `np.multiply(a, b, out=buf)` | `kazu.eval('a * b', { a, b }, buf)` |
| `numexpr.set_num_threads(8)` | `kazu.eval(formula, scope, { threads: 8 })`, or leave it on `'auto'` |
| (no equivalent) | `{ engine: 'js' }` or `{ engine: 'wasm' }`: pick the engine; both give identical results |

NumExpr picks up variables from the calling scope. JavaScript can't do that, so kazu takes them as an object. `{ a, b, c }` is shorthand for `{ a: a, b: b, c: c }`.

## Multi-step formulas

In NumPy you write intermediate values on separate lines, and each one becomes a full array. NumExpr can only evaluate a single expression. In kazu, steps go inside the formula, each ending with `;`, and they never become arrays:

```python
# NumPy: d1, d2 and every sub-expression are full arrays
d1 = (np.log(S / K) + (r + 0.5 * v**2) * T) / (v * np.sqrt(T))
d2 = d1 - v * np.sqrt(T)
call = S * norm.cdf(d1) - K * np.exp(-r * T) * norm.cdf(d2)
```

```js
// kazu: one pass, d1 and d2 exist only inside the loop
const call = kazu.eval(`
  d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T));
  d2 = d1 - v * sqrt(T);
  S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)
`, { S, K, T, r, v })
```

## Arrays

| NumPy | kazu.js | Status |
|---|---|---|
| `np.array([1, 2, 3], dtype=np.float64)` | `Float64Array.from([1, 2, 3])` | ✅ |
| `np.empty(n)` | `new Float64Array(n)` | ✅ |
| `np.zeros(n)` | `new Float64Array(n)` (starts at 0) | ✅ |
| Other dtypes (`int32`, `float32`, …) | — | Planned |
| 2D arrays, `reshape`, `.T` | — | Planned |

## Operators and functions

| NumPy | kazu.js formula | Status |
|---|---|---|
| `a + b`, `a - b`, `a * b`, `a / b` | `a + b`, `a - b`, `a * b`, `a / b` | ✅ |
| `-a` | `-a` | ✅ |
| `np.sqrt(x)` | `sqrt(x)` | ✅ |
| `np.exp(x)` | `exp(x)` | ✅ |
| `np.log(x)` | `log(x)` | ✅ |
| `scipy.special.erf(x)` | `erf(x)` | ✅ |
| `scipy.special.erfc(x)` | `erfc(x)` | ✅ |
| `scipy.stats.norm.cdf(x)`, `scipy.special.ndtr(x)` | `ncdf(x)` | ✅ |
| `x ** y`, `np.power(x, y)` | `x ** y`, `pow(x, y)` | ✅ |
| `np.abs(x)` | `abs(x)` | ✅ |
| `a > b`, `a == b`, … (bool arrays) | `a > b`, `a == b`, … (1 or 0) | ✅ |
| `0 < x < 1` (Python scalars) | `0 < x < 1` (element-wise) | ✅ |
| `np.logical_and(p, q)`, `p & q` | `p && q` | ✅ |
| `np.logical_or(p, q)`, `p \| q` | `p \|\| q` | ✅ |
| `np.logical_not(p)`, `~p` | `!p` | ✅ |
| `np.where(c, x, y)` | `where(c, x, y)` | ✅ |
| `np.minimum(a, b)`, `np.maximum(a, b)` | `min(a, b)`, `max(a, b)` (also with more arguments) | ✅ |
| `np.sin`, `np.cos`, `np.log10`, … | — | Planned |
| `np.sum(x)`, `x.sum()` | `sum(x)` (a number) | ✅ more accurate: compensated |
| `np.mean(x)` | `mean(x)` | ✅ |
| `np.amin(x)`, `np.min(x)`, `np.amax(x)`, `np.max(x)` | `amin(x)`, `amax(x)` | ✅ |
| `np.dot(x, y)` (1D) | `sum(x * y)` | ✅ no temporary array |
| `x - x.mean()`, `(x - x.mean()) / x.std()` | `x - mean(x)`, `m = mean(x); (x - m) / sqrt(mean((x - m) ** 2))` | ✅ |
| `np.sum(x, axis=0)` | — | Planned, with 2D arrays |

## Broadcasting

| NumPy | kazu.js | Status |
|---|---|---|
| Array with scalar, `a * 0.5` | `kazu.eval('a * 0.5', { a })` or pass the scalar as a variable | ✅ |
| Same-length 1D arrays | Works as in NumPy | ✅ |
| `(k, 1)` against `(1, n)` | — | Planned |

## Edge cases

| Case | NumPy | kazu.js |
|---|---|---|
| `sqrt(-1)` | `nan`, with a `RuntimeWarning` | `NaN`, no warning |
| `log(0)` | `-inf`, with a `RuntimeWarning` | `-Infinity`, no warning |
| `1 / 0` | `inf`, with a `RuntimeWarning` | `Infinity`, no warning |
| NaN input | NaN propagates | NaN propagates |
| `x > nan`, `x == nan` | `False` | 0 |
| `x != nan` | `True` | 1 |
| `np.where(nan, a, b)`, `np.logical_and(nan, 1)` | NaN counts as true | NaN counts as true |
| `np.minimum(nan, 1)` | `nan` | `NaN` |
| `1 ** nan`, `1 ** inf`, `(-1) ** inf` | `1.0` | 1 (JavaScript's `Math.pow` gives NaN) |
| `-x**2` | `-(x**2)` | `-(x**2)` |
| `np.sum([])`, `np.mean([])` | `0.0`; `nan` with a `RuntimeWarning` | 0; `NaN`, no warning |
| `np.amin([])`, `np.amax([])` | `ValueError` | `RangeError` |
| `np.amin([0.0, -0.0])` | `0.0` or `-0.0`, depending on order | `-0` (as `Math.min`) |
| `np.sum(2)` (a scalar) | `2` | `sum(2)` counts the number once per element: `2 * n` |
| Arrays of different lengths | `ValueError` | `RangeError` |
| Missing variable | `NameError` | `ReferenceError` |

The values are the same as NumPy's. kazu doesn't emit warnings.

## Precision

kazu.js uses 64-bit floats throughout, like NumPy's default `float64`. The test suite checks it against NumPy, SciPy and exact values (mpmath, 60 digits):

- **Arithmetic and `sqrt`** are bit-identical to NumPy.
- **Comparisons, logic, `where`, `min`, `max`, `abs` and `x ** 2`** are bit-identical to NumPy.
- **`exp`, `log` and `pow`** follow JavaScript's `Math` and can differ from NumPy's in the last bit (up to 1 ε). `pow` is within 0.96 ε of the exact value on positive bases.
- **`erf`, `erfc` and `ncdf`** are within 1–2.3 ε of the exact value. In the far tails, they're more accurate than SciPy: `scipy.special.erfc` is off by up to 256 ε near x = 26, and `scipy.stats.norm.cdf` by up to about 1,000 ε near x = −37.
- **`sum`** is compensated, so it's usually correctly rounded and at least as accurate as NumPy's pairwise sum, often more: on 100,000 copies of 0.1, kazu gives exactly 10000. Its last bits can therefore differ from NumPy's. **`mean`, `amin` and `amax`** matched NumPy bit for bit in the tests.
- **Tiny results:** where SciPy rounds results below 2.2e-308 to 0, kazu keeps the subnormal value. For example, SciPy gives `erfc(26.7) = 0`, while kazu gives about 2.6e-311.

See `test/fixtures/manifest.json` for every case and its tolerance.
