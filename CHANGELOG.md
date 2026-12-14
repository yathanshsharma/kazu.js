# Changelog

All notable changes to kazu.js. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Until 0.1.0, any release may change the API.

## [Unreleased]

### Added

- Multi-core: large calls run on worker threads automatically (`threads: 'auto'`, chosen from the array length and the formula's cost). `{ threads: N }` overrides it at `compile` or per call, capped at run time to the CPU's hardware threads. Results are bit-identical to one thread. `kazu.shared(n)` makes shared-memory arrays that threads use without copying, and `kazu.threads` reports `supported`, `max` and `last` and offers `ready()` and `close()`. Threads need Node 20.16+, and elsewhere kazu uses one thread. On 4 cores, the Black-Scholes price at 10M elements runs 3.0–3.4× faster than one thread.
- Fast thread dispatch: the job is described in shared memory, and a worker gets a message only when the formula or its buffers change. Only the workers a call needs are woken, and they spin for 0.1 ms before sleeping. A nearly empty threaded call fell from about 90 µs to about 5 µs on 4 cores. The automatic policy weighs the estimated work against the cost of each extra thread, which is lower when the workers are awake or calls arrive back to back. Results up to 131,072 elements are computed in reused shared memory and copied out. On 20 threads, the 1,000-element Black-Scholes price with ordinary arrays fell from 164 µs to 69 µs.
- Named steps in formulas: `d1 = ...; d2 = d1 - ...; result`. Each step is computed once per element and never becomes an array. Steps that use only plain numbers are computed once per call. Clear errors for a missing `;`, names defined twice or used before they're defined, a formula that ends with a step, and step names that are also passed in. On the Black-Scholes call price, steps bring kazu from about 1.2× to 1.0× of a handwritten loop.
- Functions `erf`, `erfc` and `ncdf` (standard normal CDF) in formulas. `erf` and `erfc` are ported from fdlibm. `ncdf` follows SciPy's `ndtr`, with its tail computed from the exact square of `x`, which keeps it within 2.0 ε of the exact value even in the far left tail.
- Faster `erf`, `erfc` and `ncdf`: 1.3–1.8× on one core (`ncdf` from about 38 to 24 ns per value). The tail needs one `exp` instead of two, branch tests compare numbers instead of reading bits through a typed array, the tail polynomials use Estrin's scheme, and the pieces are small enough for V8 to inline. Near zero (|x| < 1.25), results are bit-identical to fdlibm. In the tail, accuracy against exact values improved: `erfc` within 1.4 ε (was 1.7 ε) and `ncdf` within 2.0 ε (was 2.3 ε). The Black-Scholes call price runs 11–20% faster on one core.
- Reference test suite: `tools/fixtures/generate.py` writes NumPy, SciPy and exact (mpmath) reference values to `test/fixtures/`, and `test/fixtures.test.js` checks every case against its stated tolerance. Running the tests doesn't need Python.
- Python comparison (`bench/python/compare.py`): the same formulas in NumPy, SciPy, NumExpr and Numba, on one thread and on all threads, with kazu's saved times alongside.
- Black-Scholes call-price benchmark (`bench/call.bench.mjs`). `npm run bench -- <name>` runs one benchmark, and `--save` writes to `bench/results/`.
- `kazu.eval` caches compiled formulas by formula string, so repeated calls skip parsing. It keeps the 500 most recently used formulas. `kazu.cache.size` and `kazu.cache.clear()` inspect and empty it.
- TypeScript type definitions (`index.d.ts`).
- Benchmark results can be saved to a UTF-8 file with `npm run bench -- --save`.
- Documentation: NumPy → kazu.js guide, contributing guide, roadmap.

### Changed

- Source moved to `src/` (`index.js`, `parse.js`, `codegen.js`, `functions.js`, `special/`), and types to `types/index.d.ts`. The public API is unchanged.

## [0.0.2]

### Added

- Functions `sqrt`, `exp` and `log` in formulas, fused into the same loop.
- Unknown functions throw a `SyntaxError` that lists the available functions.
- Benchmark script (`npm run bench`) comparing kazu against a handwritten loop and a step-by-step chain.

## [0.0.1] - 2026-12-13

### Added

- First release: `kazu.eval(formula, scope, out?)` and `kazu.compile(formula)`.
- Operators `+ - * /`, parentheses, unary minus and numbers.
- `Float64Array` and scalar variables, with scalar broadcasting.
- Shape checks: arrays of different lengths throw `RangeError`.
