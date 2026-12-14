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
| `src/codegen.js` | Syntax tree → one JavaScript loop |
| `src/functions.js` | The table of functions a formula may call |
| `src/special/` | kazu's own math functions (`erf.js`, `ncdf.js`) |
| `src/threads/` | Worker-thread pool (`pool.js`, `worker.js`), their shared-memory protocol (`protocol.js`), and the thread-count policy (`policy.js`) |
| `types/index.d.ts` | TypeScript types |
| `test/` | Tests, run with Node's built-in test runner (`npm test`) |
| `test/fixtures/` | Stored NumPy, SciPy and exact reference values, plus `manifest.json` |
| `tools/fixtures/generate.py` | Writes `test/fixtures/` (needs Python) |
| `bench/` | Benchmarks (`npm run bench`), saved results, the Python comparison (`bench/python/compare.py`), and the original threads prototype (`bench/experiments/`) |
| `docs/` | User guides, including the NumPy comparison |

## How a formula runs

1. **Parse** the string into a syntax tree (`src/parse.js`). Anything unexpected is a `SyntaxError`.
2. **Generate** a JavaScript loop from the tree (`src/codegen.js`). Input variables become `v0`, `v1`, …, steps become `s0`, `s1`, …, and functions come only from the `FUNCTIONS` table. Steps that read no arrays are placed before the loop. The formula string itself never reaches `new Function`.
3. **Run** the loop once per call, after checking every input (`src/index.js`).

Keep the second rule intact in any change: generated code must come only from the syntax tree and the function table.

## Adding a function

1. **Implement it.** If JavaScript's `Math` already has it, add one line to `src/functions.js`, such as `abs: Object.freeze({ js: 'Math.abs' })`. Otherwise, put the implementation in `src/special/` and add it as `{ impl: yourFunction }`. For anything that isn't a direct `Math` wrapper, open an issue first to agree on the method and the accuracy it should meet.
2. **Add reference cases** to `tools/fixtures/generate.py`: one against NumPy or SciPy, and, where it applies, one against the exact value from mpmath. Cover normal values, branch boundaries, and edge cases (0, −0, negatives, NaN, ±Infinity, tiny and huge inputs). Then regenerate:
   ```
   pip install numpy scipy mpmath
   python tools/fixtures/generate.py
   ```
   Set each tolerance just above the error the test reports, and record that error in the case's note.
3. **Add unit tests** in `test/` for identities and behavior inside larger formulas.
4. **Document it** in the tables in `README.md` and `docs/numpy-to-kazu.md`, and in `CHANGELOG.md` under "Unreleased".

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
