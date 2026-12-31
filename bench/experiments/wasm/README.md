# WebAssembly SIMD experiment (Dec 14, 2026)

A prototype, not part of the library. It led to the WebAssembly engine in `src/wasm/`, which generates the same kind of kernel without `wabt`. It tests whether 2-lane WebAssembly SIMD (`f64x2`) can make kazu's math faster while keeping results bit-identical to the JavaScript path.

| File | What it does |
|---|---|
| `vmath.mjs` | 2-lane ports of fdlibm's `exp` and `log` (the algorithms behind V8's `Math.exp` and `Math.log`), as WebAssembly text |
| `genml.mjs`, `mlrun.mjs` | Builds array `exp`/`log` kernels; checks them bit for bit against `Math.exp`/`Math.log` on 2 million values each, then times them |
| `gencall.mjs`, `callrun.mjs` | Builds the whole Black-Scholes call price as one kernel (SIMD `ncdf` that computes only the approximation regions present in each pair of values); checks it bit for bit against kazu's JavaScript path on 800,000 prices, then times it |

## Run

The scripts assemble WebAssembly text with `wabt`, which isn't a kazu dependency:

```
npm install --no-save wabt
node bench/experiments/wasm/genml.mjs && node bench/experiments/wasm/mlrun.mjs
node bench/experiments/wasm/gencall.mjs && node bench/experiments/wasm/callrun.mjs
```

The `.wat` files they write are generated; don't edit them.

## Results (Linux VM, 4 threads, Node 22; one thread)

| | ns per value |
|---|---|
| Polynomial + 2 divisions: JS / wasm scalar / wasm f64x2 / f64x2 with copies | 4.65 / 5.11 / 3.58 / 4.26 |
| `exp`: `Math.exp` / wasm f64x2 fdlibm port (bit-identical) | 6.5 / 3.9–4.1 |
| `log`: `Math.log` / wasm f64x2 fdlibm port (bit-identical) | 5.6 / 5.7 |
| Call price: kazu JS / wasm kernel with copies (bit-identical) | 68–73 / 51–55 |

Numba computed the same call price in about 44 ns per value in the same VM.

Conclusions: plain arithmetic gains little (V8 already compiles it about as well as scalar WebAssembly). The gains come from `exp` and from running `ncdf` on two values at once. A table-based `exp` was faster still (2.8 ns) but differs from `Math.exp` in the last bit now and then, so it would break bit-identical results.
