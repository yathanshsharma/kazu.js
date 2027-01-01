# Changelog

All notable changes to kazu.js. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). Until 1.0.0, any release may change the API.

## [Unreleased]

## [0.3.1] - 2027-01-01

### Changed

- The README compares kazu with NumPy and Numba on newer measurements: with the native engine on a Windows laptop, and with WebAssembly on an Apple M4. The older tables are still there, folded away.

## [0.3.0] - 2027-01-01

### Added

- The native engine is now part of the install on Windows and Linux with an Intel or AMD CPU (AVX2), with Node 20.16 or newer. `npm install kazu.js` adds the package that fits, `@kazujs/native-win32-x64` or `@kazujs/native-linux-x64`, as an optional dependency. They have no install scripts. `engine: 'auto'` uses it wherever it is expected to be faster; results don't change. On one thread with arrays of 100,000 (Windows, i5-7200U, Node 26), compared with WebAssembly: `d1` is about 2.0×, the Black-Scholes call price 1.9×, and `sum(x)` and softmax 2.4× as fast. On other systems nothing changes. `KAZU_NATIVE=0` turns it off.
- `npm run pack:native` makes those packages from the add-ons that the workflow below builds.
- A GitHub workflow (`native.yml`) builds the native add-on for Windows and Linux and runs all tests with it. It only runs when started by hand.

### Changed

- The tests on GitHub run once for a pull request and once on `main`, and try older Node versions on Linux only: 7 jobs instead of up to 30.

## [0.2.1] - 2027-01-01

### Changed

- Native engine (not included in the npm package): `threads: 'auto'` uses fewer threads for short jobs, for example 3 instead of 4 for `sum(x)` on 100,000 elements. On a CPU with 2 cores and 4 hardware threads, the 4th cost more than it brought there. In a loop on Windows (i5-7200U, Node 26), `sum(x)` on 100,000 elements went from about 45 to 40 µs, and from about 54 to 46 µs while another program kept one thread busy. `exp(x)` on 20,000 elements got slower, from 41 to 44 µs. Longer jobs use as many threads as before on this CPU. On CPUs with more cores, medium-sized jobs also get fewer threads than before; that wasn't timed. Results don't change.

### Fixed

- `npm run bench:auto` warms up for longer before each measurement. It measured right after a series of pauses, while the CPU was still running slowly, so its results varied a lot: for `sum(x)` on 100,000 elements, threads looked anywhere from 22% slower to 27% faster than one thread. With the longer warm-up they were 32–45% faster in three runs.

## [0.2.0] - 2027-01-01

### Changed

- Faster threads on Apple silicon, for the JavaScript and WebAssembly engines. These chips mix fast and slow cores, and kazu gave every thread an equal share, so the fast cores finished early and waited. Now each share is cut into up to 8 pieces, and each thread takes another piece when it finishes one. `threads: 'auto'` also uses fewer threads there for light work. Results are still bit-identical at every thread count, and `{ threads: N }` still uses N threads. With `'auto'` in a loop on an M4 (4 fast and 6 slow cores, Node 24), compared with 0.1.0:

  | | 0.1.0 | 0.2.0 |
  |---|---|---|
  | `d1`, 100,000, ordinary arrays | 342 µs | 247 µs |
  | `d1`, 100,000, `kazu.shared` arrays | 179 µs | 113 µs |
  | Call price, 30,000, ordinary arrays | 335 µs | 200 µs |
  | Call price, 100,000, ordinary arrays | 802 µs | 687 µs |
  | Call price, 10,000,000, ordinary arrays | 65.3 ms | 61.0 ms |

  A few small, light calls got slower: `S * K + T` on `kazu.shared` arrays of 30,000 elements went from 9 to 15 µs, and `d1` on ordinary arrays of 3,000 from 10 to 12 µs.
- On other machines, the thread count is chosen as before and each thread's share is the same size. The one difference is that threads take the shares in whatever order they wake up. On Windows (i5-7200U, Node 26), 0.2.0 is on average within 2% of 0.1.0 in both engines, which is within the noise. `x * y + x` on 30,000 elements may be about 5% (2 µs) slower.

## [0.1.0] - 2027-01-01

### Added

- Native engine, in development and not included in the npm package. A small add-on written in Rust (`native/`) runs formulas four values at a time (AVX2) on the arrays themselves, without copying them, and gives bit-identical results to the other engines. It covers every function except `pow` on arrays, and all four reductions. New option value `engine: 'native'` and new property `kazu.engine.native`. `'auto'` uses the add-on where it's present and expected to be faster; without it, nothing changes. `npm run build:native` builds it (needs Rust), and `KAZU_NATIVE=0` turns it off. On one core at 100,000 elements (Linux VM on an i5-7200U, Node 22), compared with WebAssembly: `d1` 2.1×, the Black-Scholes call price 2.2×, `sum(x)` 2.3× and softmax 2.6× faster. Short reductions (below about 8,000 elements) stay on the other engines, which are faster there.
- The native engine has its own threads (`native/src/threads.rs`). They stay alive between calls, read ordinary arrays directly, so nothing is copied and `kazu.shared` isn't needed, and start within the first call that wants them. They also run the passes of `sum`, `mean`, `amin` and `amax`. Results are bit-identical at every thread count. `threads: 'auto'` weighs the native engine's own speed against the cost of waking its threads, for each pass and for the result, and `kazu.threads.close()` stops them. With 2 threads, at 100,000 elements in a loop (Linux VM on an i5-7200U, Node 22), compared with one: `d1` 1.6–1.9×, the call price 1.9×, `sum(x)` 1.6× and softmax 1.8× faster. `npm run bench:auto` measures this.
- `npm run bench:engines` compares the engines on each function and on whole formulas.
- Reductions inside formulas: `sum(x)`, `mean(x)`, `amin(x)` and `amax(x)` over the whole array, usable anywhere in a formula and in steps (`'x - mean(x)'`, `'e = exp(x - amax(x)); e / sum(e)'`). A formula whose result is a reduction returns a plain number (TypeScript: `kazu.eval<number>(...)`, `kazu.compile<number>(...)`), and passing `out` to it throws a `TypeError`. Each level of nesting is one pass over the data, and reductions at the same level share it. Sums are compensated (Neumaier, per 4,096-element block, in two interleaved lanes, combined in a fixed order), so results are bit-identical across the JavaScript and WebAssembly engines and any number of threads, and usually correctly rounded: 100,000 copies of 0.1 sum to exactly 10000 (a plain loop gives 10000.0000000188). NumPy semantics for NaN and empty arrays (`sum` 0, `mean` NaN, `amin`/`amax` throw a `RangeError`); `amin`/`amax` follow `Math.min`/`Math.max` for signed zeros. New reference cases: `sum` against exact sums (`math.fsum`), `mean`/`amin`/`amax` against NumPy (bit-exact), softmax and z-scores against SciPy and NumPy. Speed on one core (Linux VM): `sum(x)` about 1.0–1.6× the time of a plain JavaScript loop; NumPy's uncompensated `sum` is still 2–6× faster. Reduction passes run on one thread for now.
- Formula language v1. Comparisons `<` `>` `<=` `>=` `==` `!=` and logic `&&` `||` `!`, giving 1 or 0; comparisons chain as in Python (`a < b <= c`). Power `**` with Python's precedence (`-x**2` is `-(x**2)`, `2**3**2` is `2**9`), and functions `abs(x)`, `pow(x, y)`, `min(a, b, …)`, `max(a, b, …)` and `where(cond, a, b)`; calls take several arguments, with argument counts checked. NaN behaves as in NumPy: comparisons with NaN are false except `!=`, and logic and `where` count NaN as true. `1 ** NaN`, `1 ** ±Infinity` and `(-1) ** ±Infinity` are 1, as in NumPy and C (JavaScript's `Math.pow` gives NaN). `x ** 2` is computed as `x * x`, which is exactly `Math.pow(x, 2)`. Errors suggest `==` for a stray `=`, `&&`/`||` for `&`/`|`, and `**` for `^`. New reference cases against NumPy (all bit-exact except `pow`, within 0.96 ε) and exact values.
- WebAssembly SIMD engine. Formulas that call `exp`, `erf`, `erfc` or `ncdf` run as WebAssembly, two values at a time, with bit-identical results to the JavaScript engine: the WebAssembly versions of `exp` and `log` follow fdlibm, as V8's `Math.exp` and `Math.log` do (including V8's special case `exp(1) = Math.E`), and `erf`, `erfc` and `ncdf` follow kazu's JavaScript code operation by operation. kazu writes the WebAssembly bytes itself from the syntax tree (`src/wasm/`), so there's no toolchain and no prebuilt binary. Inputs are copied in 16,384-element chunks, so WebAssembly memory stays small. The Black-Scholes call price runs about 1.4–1.6× faster on one core and on four (Linux VM). New option `engine: 'auto' | 'js' | 'wasm'` (at `compile` or per call, passed on to worker threads) and `kazu.engine` (`wasm`, `last`). `'auto'` estimates each engine's cost per element for the formula (including copies into WebAssembly memory) and uses WebAssembly from the length where it pays: about 26 elements for the call price, 300 for `exp` alone, never for plain arithmetic or `pow`. Benchmarks show an `engine` column, and the call-price benchmark has a JavaScript-engine row.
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

### Fixed

- On Apple silicon and on Linux for ARM, the JavaScript engine's `exp`, `log`, `erf`, `erfc` and `ncdf` could differ from the WebAssembly engine's in the last digit, because `Math.exp` and `Math.log` are compiled to round differently there. Where they do, the JavaScript engine now uses its own `exp` and `log` (`src/special/explog.js`), so the engines are bit-identical there too. Nothing changes on Intel and AMD.
- When `out` overlaps an input at another position in the same buffer, the result is now the same as without the overlap, as in NumPy. Before, a formula could read values it had just written, and the engines gave different results.

### Changed

- Source moved to `src/` (`index.js`, `parse.js`, `codegen.js`, `functions.js`, `special/`), and types to `types/index.d.ts`. The public API is unchanged.
- WebAssembly loops set their constants once, before the loop, because V8 otherwise rebuilds each one on every pass. Results are bit-identical. On one core at 100,000 elements (Windows, i5-7200U, Node 26), `d1` runs about 10% faster, the Black-Scholes call price 13%, softmax 19% and `exp` 24%; `sum(x * y)` is unchanged.

## [0.0.2] - never published to npm

These changes reached npm with 0.1.0.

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
