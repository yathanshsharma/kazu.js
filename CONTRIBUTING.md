# Contributing to kazu.js

Thanks for helping. kazu.js is young, so small, focused contributions are the most useful: a new function, a test case NumPy gets right and kazu doesn't, a benchmark on your machine, or a clearer sentence in the docs.

## Setup

```
npm install
npm test
npm run bench
```

You need Node 18 or newer. There are no runtime dependencies.

## Project layout

| Path | What it is |
|---|---|
| `src/index.js` | Public API: `compile`, `evaluate` (`kazu.eval`), `cache` |
| `src/parse.js` | Formula text → syntax tree (grammar at the top of the file) |
| `src/codegen.js` | Syntax tree → one JavaScript loop, plus the reduction passes |
| `src/plan.js` | Reductions: which pass each `sum`/`mean`/`amin`/`amax` runs in, and `finish`, which combines block results in a fixed order |
| `src/functions.js` | The table of functions a formula may call |
| `src/special/` | kazu's own math functions (`erf.js`, `ncdf.js`, `pow.js`) |
| `src/wasm/` | The WebAssembly SIMD engine: a binary writer (`emit.js`), the math functions (`math.js`), and the kernel generator (`kernel.js`) |
| `src/native/` | Finds the optional native add-on (`load.js`), turns a syntax tree into its list of steps (`program.js`), and wraps its calls (`kernel.js`) |
| `native/` | The add-on's source, in Rust. Start reading at `native/src/lib.rs` |
| `src/threads/` | Worker-thread pool (`pool.js`, `worker.js`), their shared-memory protocol (`protocol.js`), and the thread-count policy (`policy.js`) |
| `types/index.d.ts` | TypeScript types |
| `test/` | Tests, run with Node's built-in test runner (`npm test`) |
| `test/fixtures/` | Stored NumPy, SciPy and exact reference values, plus `manifest.json` |
| `tools/fixtures/generate.py` | Writes `test/fixtures/` (needs Python) |
| `bench/` | Benchmarks (`npm run bench`), saved results, the Python comparison (`bench/python/compare.py`), and the original threads prototype (`bench/experiments/`) |
| `docs/` | User guides, including the NumPy comparison |

## How a formula runs

1. **Parse** the string into a syntax tree (`src/parse.js`). Anything unexpected is a `SyntaxError`.
2. **Generate** a JavaScript loop from the tree (`src/codegen.js`). Input variables become `v0`, `v1`, …, steps become `s0`, `s1`, …, and functions come only from the `FUNCTIONS` table. Steps that read no arrays are placed before the loop. The formula string itself never reaches `new Function`. For formulas with `exp`, `erf`, `erfc` or `ncdf`, `src/wasm/kernel.js` also writes the same loop as WebAssembly SIMD bytes from the tree, and `'auto'` picks it for long enough arrays.
3. **Run** the loop once per call, after checking every input (`src/index.js`). A formula with reductions first runs one pass per level of nesting (`src/plan.js`): each pass sums 4,096-element blocks in two lanes with compensation, and `finish` combines the blocks in order, so every engine and thread count gives the same bits. Keep that layout if you change a pass.

Keep the second rule intact in any change: generated code must come only from the syntax tree and the function table.

## Adding a function

1. **Implement it.** If JavaScript's `Math` already has it, add one line to `src/functions.js`, such as `log10: Object.freeze({ js: 'Math.log10', cost: 8 })`; set `args` for functions with more than one argument. Otherwise, put the implementation in `src/special/` and add it as `{ impl: yourFunction }`. For anything that isn't a direct `Math` wrapper, open an issue first to agree on the method and the accuracy it should meet.
2. **Add reference cases** to `tools/fixtures/generate.py`: one against NumPy or SciPy, and, where it applies, one against the exact value from mpmath. Cover normal values, branch boundaries, and edge cases (0, −0, negatives, NaN, ±Infinity, tiny and huge inputs). Then regenerate:
   ```
   pip install numpy scipy mpmath
   python tools/fixtures/generate.py
   ```
   Set each tolerance just above the error the test reports, and record that error in the case's note.
3. **Add the WebAssembly version** in `src/wasm/math.js` (`VECTOR_FUNCTIONS`). It must perform the same floating-point operations in the same order as the JavaScript version, two lanes at a time, so results are bit-identical; per-lane branches become masks. `test/wasm.test.js` fails until every function has one, and its checks around branch points and on every fixture must pass. A function with a single WebAssembly instruction, such as `abs` or `min`, is one line. Add its cost per element in both engines to `JS_NS` and `WASM_NS` in `src/wasm/kernel.js`, so `'auto'` can pick the faster engine.
4. **Add the native version**, or leave it out. Without one, formulas with your function simply run on the other engines: add its name to `missing` in `test/native.test.js`. With one, add it to `native/src/math.rs`, and to the lists of operations in `native/src/program.rs` and `src/native/program.js`, in the same place in each.
5. **Add unit tests** in `test/` for identities and behavior inside larger formulas.
6. **Document it** in the tables in `README.md` and `docs/numpy-to-kazu.md`, and in `CHANGELOG.md` under "Unreleased".

## The native engine

You don't need it to work on kazu: without the add-on, its tests are skipped. To build it, install [Rust](https://rustup.rs), then:

```
npm run build:native
npm test
npm run bench:engines   # against the other engines, on one thread
npm run bench:auto      # one thread against threads: 'auto'
```

`cargo test` in `native/` tests the threads on their own.

This writes `native/build/kazu-native-<platform>-<arch>.node`, which kazu then finds by itself. Built files stay out of git. Set `KAZU_NATIVE=0` to run without the add-on.

- **Same bits.** The Rust code performs the same floating-point operations in the same order as `src/wasm/math.js`. Fused multiply-add is never used, because it rounds differently.
- **Check, then run.** A mistake in native code can crash Node, so `native/src/lib.rs` and `Program::new` check every argument first. `test/native.test.js` passes bad ones on purpose.
- **Shared constants.** `native/src/constants.rs` is written by `node native/tools/constants.mjs`; run it after changing a constant in `src/special/`.
- **Its own threads.** `native/src/threads.rs` keeps helper threads that wait for work between calls. They read and write JavaScript's arrays directly, so native calls use neither the workers in `src/threads/` nor `kazu.shared`. Work is divided at multiples of 256 elements, and in reductions at every fourth block, so each element and each block is computed exactly as on one thread.
- **How many threads.** `src/native/kernel.js` estimates each part of a call, and `NATIVE_HOT` and `NATIVE_COLD` in `src/threads/policy.js` say what handing out work costs (`HOT`, `COLD` and `pieceSize` do so for the other engines). After changing any of them, `npm run bench:auto` must not show `'auto'` slower than one thread. Run it on a machine that is doing nothing else.
- **Builds on GitHub.** `.github/workflows/native.yml` builds the add-on for Windows and Linux and runs all tests with it. It runs only when started by hand (Actions > Native > Run workflow), to keep GitHub Actions use low. Please test on your own computer first.
- It needs an Intel or AMD CPU with AVX2. On others, kazu uses WebAssembly. An ARM version was tried on an Apple M4: with one thread and 100,000 elements, `d1` was only 1.05× as fast as WebAssembly and the Black-Scholes call price 1.1×, because both work on two numbers per instruction there. That is below the 1.5× a platform needs to get a native engine.

### Its npm packages

Each platform has its own package, `@kazujs/native-<platform>-<arch>`, which kazu lists under `optionalDependencies`; npm installs only the one that fits. Their version is the one in that list. Raise it only when something in `native/` has changed, and then build and publish the packages again. Otherwise a new kazu.js keeps using the published ones.

1. Start the Native workflow on `main` and wait until it passes. At the bottom of the run's page, download `kazu-native-win32-x64` and `kazu-native-linux-x64`, and put the `.node` file from each in `native/build/`.
2. `npm run pack:native` checks them and writes the packages to `native/packages/`.
3. Publish both packages (`npm publish ./native/packages/native-win32-x64`, and the same for `native-linux-x64`), and only then kazu.js, so nobody installs a kazu.js whose packages don't exist yet.

## Reference tests

`test/fixtures.test.js` reads `test/fixtures/manifest.json` and checks every case. Each test prints its maximum measured error, so `npm test` shows how close kazu is, not just whether it passed. The fixture files are raw little-endian float64 and are committed, so contributors only need Node to run the tests. Only regenerate them when you add or change cases.

## Pull requests

- One change per pull request.
- `npm test` must pass.
- Changes to the hot loop need before-and-after numbers from `npm run bench`.
- Code style: tabs for indentation in `.js`, `.mjs` and `.ts`. The `.editorconfig` file sets this up in most editors.

## Reporting bugs

Open an issue with the formula, the inputs (a small example is best), what you expected, and what you got. If NumPy gives a different answer, include the NumPy code too.

## Code of conduct

Please read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). In short: be kind, assume good intent, and keep discussions about the work.
