# Roadmap

kazu.js aims to give JavaScript the core of what NumPy gives Python: fast, correct array math with a syntax that reads like the formula. It grows one well-tested piece at a time.

## Guiding rules

- **`npm install` must just work, everywhere.** The core stays pure JavaScript. Faster engines are optional add-ons that kazu picks up on its own, never requirements.
- **Checked against NumPy.** Every function is tested against NumPy or SciPy output before it ships.
- **Measured, not assumed.** Each speed claim comes with a benchmark anyone can run.
- **No silent surprises.** Shape mismatches throw. NaN propagates. Formulas are parsed, never run as code.

## Now: the formula core

- [x] Operators `+ - * /`, numbers, scalar broadcasting
- [x] `sqrt`, `exp`, `log`
- [x] Benchmark against a handwritten loop
- [x] Cache compiled formulas in `kazu.eval`
- [x] Normal CDF `ncdf(x)`, plus `erf` and `erfc`
- [x] Test suite generated from NumPy, SciPy and exact (mpmath) values
- [x] Named steps (`d1 = ...; result`), computed once per element; the Black-Scholes price now matches a handwritten loop
- [ ] Per-core speed: `log`, `exp`, `erf`, `erfc` and `ncdf` as fast as compiled C. Done so far: `erf`/`erfc`/`ncdf` 1.3–1.8× faster in plain JavaScript; a table-based `exp` in JavaScript was tried and was slower in kazu's loops than `Math.exp`. Numba was about 2× faster per core on the Black-Scholes price before this work, about 1.6–1.7× after
- [ ] More functions: `abs`, `pow` / `**`, `sin`, `cos`, `log10`, `min`, `max`
- [ ] Comparisons and `where(cond, a, b)`

## Next: shapes

- [ ] 2D arrays with NumPy-style broadcasting (`(k, 1)` against `(1, n)`)
- [ ] Reductions: `sum`, `mean`, `min`, `max`

## Later: speed beyond one core

- [x] Multi-core execution with worker threads and shared memory (automatic, with a capped override)
- [ ] Optional native engine (`@kazujs/*` packages)
- [ ] Optional GPU backend, for very large arrays

## Much later: tables

A pandas-style table layer, only once the array core handles a real workflow cleanly: typed-array columns with no copying, one rule for missing data, correct date handling, and explicit joins.
