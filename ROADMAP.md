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
- [x] WebAssembly SIMD engine, stage 1: formulas with `exp`, `erf`, `erfc` or `ncdf`, bit-identical to JavaScript, about 1.4–1.6× faster
- [ ] WebAssembly stage 2: `kazu.shared` arrays live in WebAssembly memory, so calls need no copies
- [ ] WebAssembly stage 3, if keeping two versions of each function gets costly: write each math function once and generate both engines from it
- [x] Formula language v1: comparisons, `&&` `||` `!`, `**`, `abs`, `pow`, `min`, `max`, `where`, with NumPy's NaN rules, in both engines
- [ ] More functions: `sin`, `cos`, `tan`, `log10`, `log2`, `floor`, `ceil`, `round` (good first issues: each needs a WebAssembly version and reference cases)

## Next: shapes

- [ ] 2D arrays with NumPy-style broadcasting (`(k, 1)` against `(1, n)`)
- [x] Reductions inside formulas: `sum`, `mean`, `amin`, `amax` (compensated sums, bit-identical across engines and threads)
- [ ] Faster reductions: more lanes per pass, passes on several threads, no copy into WebAssembly memory (stage 2). The native engine already does all three; the other engines don't yet
- [ ] Reductions along an axis (`sum(x, axis=0)`), once 2D arrays exist

## Later: speed beyond one core

- [x] Multi-core execution with worker threads and shared memory (automatic, with a capped override)
- [x] Optional native engine for Windows and Linux on Intel and AMD (`@kazujs/native-*` packages, written in Rust): about 2× as fast per core as WebAssembly on the Black-Scholes price, `sum` and softmax, with its own threads that need no copies, for reductions too. Macs stay on WebAssembly, because an ARM version was hardly faster there
- [ ] A native version of `pow`
- [ ] Optional GPU backend, for very large arrays

## Much later: tables

A pandas-style table layer, only once the array core handles a real workflow cleanly: typed-array columns with no copying, one rule for missing data, correct date handling, and explicit joins.
