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
- **Accurate.** Checked against NumPy, SciPy and exact values on over 70,000 reference points. `erf`, `erfc` and the normal CDF are within about 2 units in the last place of the exact answer, including far into the tails ([accuracy](#accuracy)).
- **Safe by default.** Shapes are checked, NaN propagates, and the formula is parsed, never passed to `eval`.
- **Uses every core.** Large calls are split across worker threads automatically, with results identical to one thread ([multi-core](#multi-core)).
- **Runs where Node runs.** Pure JavaScript, no native build step, no Python, no GPU required.

> kazu (数) is Japanese for "number."
>
> **Status:** early (0.0.x). The API may change before 0.1. Feedback is very welcome.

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
| Operators | `+` `-` `*` `/`, parentheses, unary minus |
| Numbers | `2`, `0.5`, `1e-3` |
| Functions | `sqrt(x)`, `exp(x)`, `log(x)`, `erf(x)`, `erfc(x)`, `ncdf(x)` (standard normal CDF) |
| Variables | `Float64Array` (all the same length) or a plain number |
| Steps | `name = expression;` names an intermediate value. Later steps and the result can use it. The last part of the formula is the result. |

Edge cases follow NumPy: `sqrt(-1)` and `log(-1)` give `NaN`, `log(0)` gives `-Infinity`, and NaN inputs propagate. Arrays of different lengths throw a `RangeError` rather than broadcasting silently.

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
- **Shared arrays avoid copying.** Threads work on shared memory. Ordinary arrays are copied in on each threaded call, and arrays made with `kazu.shared(n)` (or `kazu.shared(values)`) aren't, which matters most for light formulas:

  ```js
  const S = kazu.shared(n) // a Float64Array in shared memory
  ```
- **Startup:** the threads start on the first large call, which runs on one thread. Call `await kazu.threads.ready()` at startup to have them ready, and `kazu.threads.close()` to release them. They never keep your program from exiting.
- **Where threads aren't available** (browsers, Node 18, or inside your own worker threads), kazu uses one thread.

Coming from NumPy, NumExpr or SciPy? See [NumPy → kazu.js](docs/numpy-to-kazu.md).

## Accuracy

Every function is checked against reference values generated with NumPy, SciPy and [mpmath](https://mpmath.org/) (exact to 60 digits). The tests read stored reference files, so running them needs only Node. Errors are in units of machine epsilon (ε ≈ 2.2e-16, one step in the last digit of a 64-bit float):

| Function | kazu vs exact | kazu vs NumPy / SciPy |
|---|---|---|
| `+ - * /` | — | bit-identical |
| `sqrt` | — | bit-identical |
| `exp`, `log` | — | within 1.0 ε |
| `erf` | within 1 ε | within 1.5 ε |
| `erfc` | within 1.4 ε | SciPy itself is off by up to 256 ε in the far tail |
| `ncdf` | within 2.0 ε | SciPy itself is off by up to 1,054 ε in the far left tail |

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
- The tables above are single-threaded.

**Multi-core, against Python on the same machine** (Windows, 20 hardware threads; Python 3.12 with NumPy 2.5, SciPy, NumExpr 2.14 and Numba 0.68). NumExpr and Numba run on all 20 threads and write into an existing output array, as kazu does here. Times per call; lower is better:

| | kazu, auto threads | kazu, auto threads, `kazu.shared` arrays | Numba, 20 threads | NumExpr (+ SciPy), 20 threads | NumPy (+ SciPy) |
|---|---|---|---|---|---|
| Call price, 1,000 | 69 µs | 41 µs | **13 µs** | 54 µs | 34 µs |
| Call price, 100,000 | 1.60 ms | 1.30 ms | **0.47 ms** | 4.05 ms | 4.51 ms |
| Call price, 10,000,000 | 126 ms | 94 ms | **45 ms** | 323 ms | 629 ms |
| `d1`, 1,000 | 9.3 µs | 9.3 µs | 16.3 µs | 16.3 µs | **8.3 µs** |
| `d1`, 100,000 | 512 µs | 196 µs | **171 µs** | 304 µs | 1.18 ms |
| `d1`, 10,000,000 | 45 ms | 13.0 ms | **11.5 ms** | 11.7 ms | 164 ms |

- **Against NumPy, SciPy and NumExpr**, the tools most Python code uses, kazu with threads is 2.5–3.4× faster on the call price from 100,000 elements up. NumExpr can't fuse SciPy's normal CDF, so that part runs on one core.
- **Numba is faster than kazu.** It compiles a hand-written Python loop to machine code that calls C's math library, and on one core it computes the call price 1.8–2.3× faster than kazu. With threads, it's 2.1–3.3× faster on the call price. On `d1` at 10 million elements, kazu, Numba and NumExpr are within 15% of each other, because memory speed is the limit there. Making kazu's `log`, `exp` and `erf` faster per core is next on the roadmap.
- **Light formulas need `kazu.shared` arrays.** With ordinary arrays, copying them into shared memory costs more than the math (45 ms against 13 ms for `d1` at 10 million).
- **`'auto'` adapts the thread count to the work.** On `d1` at 1,000 elements it stays on one thread (9.3 µs), while Numba and NumExpr on 20 threads take 16 µs. Numba on one thread is fastest there, at 5.5 µs.
- Reproduce with `npm run bench -- --save`, then `python bench/python/compare.py` (needs `numpy`, `scipy`, `numexpr`, `numba`).

Run them yourself with `npm run bench` (add `-- --save` to keep a copy in `bench/results/`). The scripts are in [`bench/`](bench/).

## Roadmap

Next up: faster `log`, `exp`, `erf` and `ncdf` per core, comparisons and `where`, more functions (`**`, `abs`, `min`, `max`), and 2D shapes with NumPy-style broadcasting. See [ROADMAP.md](ROADMAP.md).

## Contributing

Contributions are welcome, especially new functions checked against NumPy. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). `src/special/erf.js` is ported from fdlibm and keeps its original Sun Microsystems notice, which allows use, copying and distribution as long as the notice is preserved.
