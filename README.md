# kazu.js

**NumPy-style array formulas for JavaScript, at handwritten-loop speed.**

```js
import kazu from 'kazu.js'

const call = kazu.compile(`
  d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T));
  d2 = d1 - v * sqrt(T);
  S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)
`)

call({ S, K, T, r: 0.03, v: 0.25 }) // Black-Scholes call prices for the whole book, in one pass
```

JavaScript can't overload `*` or `+` for arrays, so most array libraries make you write `add(mul(a, b), c)` and create a new array at every step. kazu.js takes the whole formula as a string, compiles it into a single loop, and runs it in one pass:

- **As fast as a handwritten loop.** On large arrays, a compiled kazu formula runs at the same speed as the `for` loop you'd write by hand ([benchmarks](#benchmarks)).
- **No temporary arrays.** `a * b + c` never builds an `a * b` array, and named steps like `d1` live only inside the loop, so memory stays flat even for long formulas.
- **Accurate.** Checked against NumPy, SciPy and exact values on over 75,000 reference points. `erf`, `erfc` and the normal CDF are within about 2 units in the last place of the exact answer, including far into the tails ([accuracy](#accuracy)).
- **Safe by default.** Shapes are checked, NaN propagates, and the formula is parsed, never passed to `eval`.
- **Uses every core.** Large calls are split across worker threads automatically, with results identical to one thread ([multi-core](#multi-core)).
- **Runs where Node runs.** Pure JavaScript plus WebAssembly that kazu generates itself, and on Windows and Linux an optional prebuilt native engine that npm adds on its own. Nothing is compiled when you install it, and it needs no Python and no GPU.

> kazu (数) is Japanese for "number."
>
> **Status:** early (0.3.x). The API may change before 1.0. Feedback is very welcome.

## Install

```
npm install kazu.js
```

Node 18 or newer. ESM only. TypeScript types are included.

## Usage

```js
import kazu from 'kazu.js'

const a = Float64Array.from([1, 2, 3])
const b = Float64Array.from([4, 5, 6])
const c = Float64Array.from([7, 8, 9])

kazu.eval('a * b + c', { a, b, c }) // Float64Array [11, 18, 27]
```

Plain numbers broadcast against arrays:

```js
kazu.eval('price * (1 - fee)', { price, fee: 0.001 })
```

### Compile once, run many times

`kazu.eval` remembers formulas it has seen, so calling it again with the same formula string skips parsing and goes straight to the compiled loop. It keeps the 500 most recently used formulas. `kazu.cache.size` shows how many are stored, and `kazu.cache.clear()` empties it.

For the hottest paths, compile the formula yourself and pass an output buffer, so nothing is looked up or allocated per call:

```js
const d1 = kazu.compile('(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))')
const out = new Float64Array(S.length)

d1({ S, K, T, r: 0.03, v: 0.2 }, out)   // writes into out
d1({ S: S2, K, T, r: 0.03, v: 0.25 }, out)   // same formula, new inputs
```

### Formula language

| Kind | Supported now |
|---|---|
| Arithmetic | `+` `-` `*` `/`, `**` (power), parentheses, unary minus |
| Comparisons | `<` `>` `<=` `>=` `==` `!=`, giving 1 or 0 |
| Logic | `&&` `\|\|` `!`, giving 1 or 0 |
| Numbers | `2`, `0.5`, `1e-3` |
| Functions | `sqrt(x)`, `exp(x)`, `log(x)`, `abs(x)`, `pow(x, y)`, `min(a, b, …)`, `max(a, b, …)`, `where(cond, a, b)`, `erf(x)`, `erfc(x)`, `ncdf(x)` (standard normal CDF) |
| Reductions | `sum(x)`, `mean(x)`, `amin(x)`, `amax(x)` over the whole array; see [Reductions](#reductions) |
| Variables | `Float64Array` (all the same length) or a plain number |
| Steps | `name = expression;` names an intermediate value. Later steps and the result can use it. The last part of the formula is the result. |

```js
kazu.eval('where(x > 0, x, 0)', { x })              // ReLU
kazu.eval('(x >= lo && x < hi) * w', { x, lo, hi, w }) // a weight inside a range, 0 outside
kazu.eval('0 < x < 1', { x })                        // chains, as in Python
kazu.eval('max(abs(a - b), tol) ** 2', { a, b, tol })
```

- **Precedence**, lowest first: `||`, `&&`, comparisons, `+ -`, `* /`, unary `- + !`, `**`.
- **`**` works as in Python:** it binds tighter than a unary minus on its left (`-x**2` is `-(x**2)`) and groups from the right (`2**3**2` is `2**9`). `x**2` is computed as `x * x`.
- **Comparisons chain as in Python:** `a < b <= c` means `a < b && b <= c`.
- **`where` and logic treat any nonzero value as true**, NaN included, like NumPy. An engine may compute both of `where`'s branches, which is harmless: `where(x > 0, log(x), 0)` still gives 0 for negative `x`, since floating-point math never throws.
- **`min` and `max`** are element-wise, like `Math.min` and `Math.max`: NaN wins, and `-0` counts as less than `0`.

Edge cases follow NumPy: `sqrt(-1)` and `log(-1)` give `NaN`, `log(0)` gives `-Infinity`, NaN inputs propagate, and comparisons with NaN are false (except `!=`). Powers follow NumPy too, so `1 ** NaN` is 1 (JavaScript's `Math.pow` gives NaN there). Arrays of different lengths throw a `RangeError` rather than broadcasting silently.

### Steps

Real formulas have intermediate values. Name them with `name = expression;`, and each one is computed once per element and reused, without ever becoming an array:

```js
const call = kazu.compile(`
  d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T));
  d2 = d1 - v * sqrt(T);
  S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)
`)
```

- Every step ends with `;`. New lines are just spacing. The last part is the result, and a `;` after it is optional.
- A step can use inputs and earlier steps. Each name is defined once, and a step's name can't also be passed in as a variable.
- Steps that use only plain numbers, like `c = r + 0.5 * v * v;`, are computed once per call, not once per element.

### Reductions

`sum`, `mean`, `amin` and `amax` reduce an expression over the whole array to one number, and can be used anywhere in a formula:

```js
kazu.eval('sum(x * y)', { x, y })                  // a dot product: a number, no temporary array
kazu.eval('x - mean(x)', { x })                    // centred values: a Float64Array
kazu.eval('e = exp(x - amax(x)); e / sum(e)', { x }) // softmax
kazu.eval('m = mean(x); (x - m) / sqrt(mean((x - m) ** 2))', { x }) // z-scores
const total = kazu.eval<number>('sum(w)', { w })   // TypeScript: say the result is a number
```

- **A formula whose result is a reduction gives a plain number**, so it takes no `out` array. Otherwise the result is a `Float64Array` as usual.
- **Each level of reduction is one extra pass over the data.** Reductions at the same level share a pass: `mean(x) + amax(y)` reads the arrays once, then computes the result. A reduction whose argument uses another (`sum((x - mean(x)) ** 2)`) needs a second pass. Nothing becomes an array in between.
- **`amin` and `amax`** are separate names from the element-wise `min(a, b)` and `max(a, b)`, as in NumPy (`np.amin`, `np.minimum`). They follow `Math.min` and `Math.max`: NaN wins, and `-0` counts as less than `0`.
- **Sums are compensated** (Neumaier's method, in fixed blocks of 4,096 elements combined in order), so they are usually exact to the last digit: `sum` of `[1e16, 1, -1e16]` is 1, where a plain loop and NumPy give 0. On 100,000 copies of 0.1 kazu gives exactly 10000; NumPy gives 10000.000000000002. The result is the same for every engine and any number of threads.
- **Edge cases follow NumPy:** NaN propagates, `sum` of an empty array is 0, `mean` is NaN, and `amin`/`amax` throw a `RangeError` ("of an empty array has no value").
- The argument is computed for every element, so a plain number is counted once per element: with arrays of length `n`, `sum(2)` is `2 * n`.
- Reductions run on one thread for now (on several in the native engine); the element-wise part of the formula after them still uses several.

### Multi-core

Large calls run on several threads automatically. kazu estimates each call's work from the array length and the formula, and small or cheap calls stay on one thread. When calls arrive back to back, as in a loop, the threads stay awake between calls, so handing out work costs only a few microseconds and even calls of about 20 µs get split:

```js
const call = kazu.compile(formula)       // threads: 'auto' (the default)
call({ S, K, T, r, v })

kazu.eval(formula, scope, { threads: 8 }) // ask for 8 threads
kazu.eval(formula, scope, { threads: 1 }) // never use threads
kazu.threads.max                          // the cap: this CPU's hardware threads
kazu.threads.last                         // threads used by the last call
```

- **Any requested count is capped** at run time to the CPU's hardware threads and to the number of elements.
- **Results are identical** to one thread, bit for bit, because every thread runs the same compiled loop.
- **Fast and slow cores:** on Apple silicon, each thread takes small pieces of the work, one after another, so the fast cores do more of it instead of waiting for the slow ones.
- **Shared arrays avoid copying.** Threads work on shared memory. Ordinary arrays are copied in on each threaded call, and arrays made with `kazu.shared(n)` (or `kazu.shared(values)`) aren't, which matters most for light formulas:

  ```js
  const S = kazu.shared(n) // a Float64Array in shared memory
  ```
- **Startup:** the threads start on the first large call, which runs on one thread. Call `await kazu.threads.ready()` at startup to have them ready, and `kazu.threads.close()` to release them. They never keep your program from exiting.
- **Where threads aren't available** (browsers, Node 18, or inside your own worker threads), kazu uses one thread.

### Engines

kazu has three engines, and they give bit-identical results: a JavaScript loop; WebAssembly SIMD, which works on two values at a time; and a [native engine](#the-native-engine), a small add-on that works on four. The native one exists for Windows and Linux on Intel and AMD, and kazu uses it there wherever it expects it to be faster. Everywhere else, kazu chooses between the other two. For each formula, it estimates which engine is faster per element and how long the arrays must be to repay copying them into WebAssembly memory. WebAssembly wins on `exp`, `erf`, `erfc`, `ncdf`, comparisons, `where`, `min` and `max` (no unpredictable branches), from a few dozen elements for the Black-Scholes price to a few hundred for `exp` alone. JavaScript stays faster for plain arithmetic, for `pow`, and for `where` with expensive branches, since it computes only the branch it needs. kazu writes the WebAssembly itself, from the formula's syntax tree.

```js
kazu.eval(formula, scope, { engine: 'js' })   // force JavaScript
kazu.eval(formula, scope, { engine: 'wasm' }) // force WebAssembly (throws where SIMD isn't available)
kazu.eval(formula, scope, { engine: 'native' }) // force the native engine (throws where it isn't available, and says why)
kazu.engine.wasm                              // whether WebAssembly SIMD is available here
kazu.engine.native                            // whether the native engine is available here
kazu.engine.last                              // 'js', 'wasm' or 'native': what the last call used
```

- **Same answers.** The WebAssembly versions of `exp`, `log`, `erf`, `erfc` and `ncdf` perform the same floating-point operations in the same order as the JavaScript ones (and as V8's `Math.exp` and `Math.log` on Intel and AMD). On Apple silicon and on Linux for ARM, the built-in `Math.exp` and `Math.log` round some results differently, so kazu's JavaScript engine uses its own there. The tests check this bit for bit, around every branch point and on every reference case.
- **Faster where it matters.** The Black-Scholes price runs about 1.4–1.6× faster per core, and threads use the WebAssembly engine too.
- **Browsers:** some browsers, Chrome among them, refuse to compile larger WebAssembly modules synchronously on the main thread. There, kazu quietly uses JavaScript.

#### The native engine

`npm install kazu.js` also installs a small package with the native engine, if there is one for your system. There is nothing to set up, no install script runs, and kazu works the same without it, only slower.

- **How much faster:** on one thread with arrays of 100,000, compared with WebAssembly, `d1` is about 2.0×, the Black-Scholes price 1.9×, and `sum(x)` and softmax 2.4× as fast (Windows, i5-7200U, Node 26). Short arrays gain less or nothing, and kazu then uses the other engines.
- **Its own threads** read and write ordinary arrays directly, so it needs no `kazu.shared` arrays to avoid copying, and it runs reductions on several threads too.
- **Where it runs:** Windows and Linux on a 64-bit Intel or AMD CPU with AVX2 (most since about 2013), with Node 20.16 or newer (22.3 or newer for Node 22). It is built on Ubuntu 22.04; on older Linux systems, and on Alpine, kazu uses WebAssembly. So it does on Macs, where a native engine was hardly faster.
- **`pow` on arrays** has no native version yet, so formulas with it run on the other engines. `x ** 2` does have one.
- **Is it there?** `kazu.engine.native` tells you, and `{ engine: 'native' }` throws an error that says why not.
- **To do without it,** set the environment variable `KAZU_NATIVE=0`, or install with `npm install kazu.js --omit=optional`.

The source is in [`native/`](native/), written in Rust without any third-party code. See [CONTRIBUTING.md](CONTRIBUTING.md#the-native-engine).

Coming from NumPy, NumExpr or SciPy? See [NumPy → kazu.js](docs/numpy-to-kazu.md).

## Accuracy

Every function is checked against reference values generated with NumPy, SciPy and [mpmath](https://mpmath.org/) (exact to 60 digits). The tests read stored reference files, so running them needs only Node. Errors are in units of machine epsilon (ε ≈ 2.2e-16, one step in the last digit of a 64-bit float):

| Function | kazu vs exact | kazu vs NumPy / SciPy |
|---|---|---|
| `+ - * /` | — | bit-identical |
| `sqrt` | — | bit-identical |
| `exp`, `log` | — | within 1.0 ε |
| `pow`, `x ** y` | within 0.96 ε | within 0.96 ε |
| comparisons, logic, `where`, `min`, `max`, `abs`, `x ** 2` | — | bit-identical |
| `erf` | within 1 ε | within 1.5 ε |
| `erfc` | within 1.4 ε | SciPy itself is off by up to 256 ε in the far tail |
| `ncdf` | within 2.0 ε | SciPy itself is off by up to 1,054 ε in the far left tail |
| `sum` | bit-exact on both test cases (a 1,000-value dot product, and hard data) | NumPy's pairwise sum is less accurate: off in the 3rd digit on hard data (values from 1e-300 to 1e16 that cancel) |
| `mean`, `amin`, `amax` | — | bit-identical |

`erf` and `erfc` are ported from fdlibm, the C math library behind many language runtimes, with the tail rewritten to need one `exp` instead of two. `ncdf` follows SciPy's method, but computes its tail from the exact square of `x`, so the rounding of `x / √2` that SciPy doesn't correct for never reaches the exponent. That's why it stays accurate in the far left tail. Values too small for a normal float64 (below 2.2e-308) are kept as subnormals instead of being rounded to 0.

## Benchmarks

Times are per call, relative to a handwritten `for` loop that computes the same thing. S, K and T are arrays, and r and v are scalars. Intel i7-13650HX.

**Black-Scholes `d1`** (arithmetic, `log`, `sqrt`), single-threaded, Windows, Node 20:

| Elements | kazu compiled | `kazu.eval` | Step-by-step (new array per operation) |
|---|---|---|---|
| 1,000 | 1.06× | 1.31× | 5.75× |
| 100,000 | 1.02× | 1.09× | 2.14× |
| 10,000,000 | 0.94× | 1.02× | 1.83× |

**Black-Scholes call price** (the formula with steps above, two `ncdf` calls), single-threaded, Windows, Node 20:

| Elements | kazu compiled | Same formula without steps | `kazu.eval` | Step-by-step (new array per operation) |
|---|---|---|---|---|
| 1,000 | 1.13× | 1.47× | 1.05× | 2.32× |
| 100,000 | 0.98× | 1.14× | 1.01× | 2.28× |
| 10,000,000 | 1.01× | 1.17× | 1.03× | 2.26× |

- **Compiled formulas match the handwritten loop** within run-to-run noise at 100,000 elements and above. At 1,000 elements, about 1–2 µs of input checking per call shows up as a larger ratio.
- **Steps matter for speed.** Without them, `d1` has to be written out twice and is computed twice, which costs 9–47% depending on size and machine.
- **`kazu.eval`** caches each formula after the first call, so its remaining cost is allocating a fresh output array. Pass your own buffer as the third argument to avoid that.
- **The step-by-step approach** (the pattern most array libraries use) creates a full-size temporary array for every operation: 7 for `d1`, 14 for the call price. kazu creates none. Its timing varies a lot between runs on Windows (1.8–6× the loop for `d1`), depending on how quickly the system hands out large blocks of memory.
- In every case, all approaches produce **bit-identical** results.
- The tables above are single-threaded, and were measured before the WebAssembly and native engines.

### Against Python

Most Python code uses NumPy, with SciPy for the normal CDF. Numba compiles a hand-written Python loop to machine code. Every library gets the same inputs on the same computer. How they compare depends on the processor and on which kazu engine runs there, so here are two computers. Times per call; lower is better.

**With the native engine** (Windows, i5-7200U with 4 hardware threads, Node 26; Python 3.12 with NumPy 2.5, SciPy 1.18 and Numba 0.68):

| | kazu, auto threads | kazu, 1 thread | Numba, all threads | Numba, 1 thread | NumPy (+ SciPy) |
|---|---|---|---|---|---|
| Call price, 1,000 | **31.5 µs** | 54.2 µs | 54.6 µs | 119 µs | 80.0 µs |
| Call price, 100,000 | **1.95 ms** | 4.90 ms | 4.57 ms | 11.6 ms | 9.67 ms |
| Call price, 10,000,000 | **187 ms** | 482 ms | 449 ms | 1,179 ms | 1,107 ms |
| `d1`, 1,000 | **12.8 µs** | 13.8 µs | 16.7 µs | 13.9 µs | 19.9 µs |
| `d1`, 100,000 | **324 µs** | 702 µs | 470 µs | 1.13 ms | 1.26 ms |
| `d1`, 10,000,000 | **30.4 ms** | 71.4 ms | 54.3 ms | 116 ms | 289 ms |

- **Against Numba**, with threads on both sides, kazu was 1.7–2.4× as fast here on the call price and 1.3–1.8× as fast on `d1`. On one thread, it was 2.2–2.4× as fast on the call price; on `d1` it was level at 1,000 elements and 1.6× as fast from 100,000 up.
- **Against NumPy and SciPy**, which use one thread for this, kazu with threads was 2.5–5.9× as fast on the call price and 1.6–9.5× as fast on `d1`.
- **Ordinary arrays are enough.** The native engine doesn't copy them, so `kazu.shared` arrays made no real difference.
- This is one computer with 2 cores, measured with a build of the native engine from just before its release. Processors with more cores haven't been measured with it yet.

**Without the native engine** (Apple M4 with 10 cores, Node 24, kazu 0.1.0 on WebAssembly; Python 3.11 with NumPy 2.4, SciPy 1.17 and Numba 0.68):

| | kazu, auto threads | kazu, auto threads, `kazu.shared` arrays | Numba, 10 threads | Numba, 1 thread | NumPy (+ SciPy) |
|---|---|---|---|---|---|
| Call price, 1,000 | 17.8 µs | **15.6 µs** | 68.6 µs | 27.7 µs | 21.0 µs |
| Call price, 100,000 | 803 µs | 699 µs | **651 µs** | 2.88 ms | 3.18 ms |
| Call price, 10,000,000 | 64.5 ms | 54.6 ms | **51.0 ms** | 287 ms | 340 ms |
| `d1`, 1,000 | 3.8 µs | 4.3 µs | 52.3 µs | **2.6 µs** | 4.3 µs |
| `d1`, 100,000 | 346 µs | 182 µs | **167 µs** | 560 µs | 477 µs |
| `d1`, 10,000,000 | 19.0 ms | **9.1 ms** | 9.8 ms | 59.6 ms | 57.0 ms |

- **Numba was ahead on most large arrays here.** With `kazu.shared` arrays, kazu took 7–9% longer, except on `d1` at 10 million elements, where it took 7% less time. With ordinary arrays, it took 1.2–2.1× as long. Since then, version 0.2.0 made kazu's threads faster on Apple silicon ([changelog](CHANGELOG.md)); Numba hasn't been measured against it.
- **Light formulas need `kazu.shared` arrays in this engine.** With ordinary arrays, copying them into shared memory costs more than the math: 19.0 ms against 9.1 ms for `d1` at 10 million.
- **Against NumPy and SciPy**, kazu with ordinary arrays was 1.1–5.3× as fast.

<details>
<summary>Older results, from before the WebAssembly and native engines</summary>

Windows, i7-13650HX with 20 hardware threads; Python 3.12 with NumPy 2.5, SciPy, NumExpr 2.14 and Numba 0.68. kazu ran on its JavaScript engine, and Numba was ahead of it on both formulas from 100,000 elements up.

| | kazu, auto threads | kazu, auto threads, `kazu.shared` arrays | Numba, 20 threads | NumExpr (+ SciPy), 20 threads | NumPy (+ SciPy) |
|---|---|---|---|---|---|
| Call price, 1,000 | 69 µs | 41 µs | **13 µs** | 54 µs | 34 µs |
| Call price, 100,000 | 1.60 ms | 1.30 ms | **0.47 ms** | 4.05 ms | 4.51 ms |
| Call price, 10,000,000 | 126 ms | 94 ms | **45 ms** | 323 ms | 629 ms |
| `d1`, 1,000 | 9.3 µs | 9.3 µs | 16.3 µs | 16.3 µs | **8.3 µs** |
| `d1`, 100,000 | 512 µs | 196 µs | **171 µs** | 304 µs | 1.18 ms |
| `d1`, 10,000,000 | 45 ms | 13.0 ms | **11.5 ms** | 11.7 ms | 164 ms |

The call price in the Linux VM on that laptop, with the WebAssembly engine (4 hardware threads, Node 22, Python 3.10 with NumPy 2.2, NumExpr 2.14 and Numba 0.68):

| | 1,000 | 100,000 | 10,000,000 |
|---|---|---|---|
| kazu, 1 thread (WebAssembly engine) | 44.8 µs | 5.04 ms | 514 ms |
| kazu, 1 thread, JavaScript engine | 63.5 µs | 6.69 ms | 703 ms |
| Numba, 1 thread | **31.4 µs** | **4.55 ms** | **433 ms** |
| NumPy + SciPy | 34.6 µs | 5.24 ms | 558 ms |
| kazu, 4 threads, `kazu.shared` arrays | 15.8 µs | 1.44 ms | 150 ms |
| Numba, 4 threads | **11.6 µs** | **1.34 ms** | **129 ms** |

</details>

To compare them on your own computer, run `npm run bench -- --save`, then `python bench/python/compare.py` (needs `numpy`, `scipy`, `numexpr`, `numba`).

Run them yourself with `npm run bench` (add `-- --save` to keep a copy in `bench/results/`). The scripts are in [`bench/`](bench/).

## Roadmap

Next up: WebAssembly with no copying for `kazu.shared` arrays, more functions (`sin`, `cos`, `tan`, `log10`, `log2`, `floor`, `ceil`, `round`), and 2D arrays with NumPy-style broadcasting. See [ROADMAP.md](ROADMAP.md).

## Contributing

Contributions are welcome, especially new functions checked against NumPy. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). `src/special/erf.js` is ported from fdlibm and keeps its original Sun Microsystems notice, which allows use, copying and distribution as long as the notice is preserved.
