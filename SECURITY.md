# Security policy

kazu.js turns formula strings into JavaScript loops, so its main security promise is this: **a formula can only compute numbers.** It is parsed into a syntax tree, and the generated code contains only fixed variable names (`v0`, `v1`, … for inputs and `s0`, `s1`, … for steps), number literals, the four operators, and functions from a fixed table (JavaScript's `Math`, or kazu's own implementations bound in by name). The formula text itself never reaches `new Function` or `eval`.

The WebAssembly engine follows the same rule: its kernels are written as bytes from the syntax tree and a fixed set of math functions, never from the formula text, and WebAssembly code can only read and write its own memory, into which kazu copies the input arrays.

The optional native add-on never sees the formula text either. It receives a list of numbers that name operations from a fixed set, and it checks every one of them, and the length of every array, before it runs.

Worker threads run the same generated code on slices of the same data; they receive only buffers, numbers and the formula text, which each worker parses with the same parser.

If you find a formula, a variable name or an input that breaks this promise, for example one that runs other code, reads globals, or hangs the process, please report it privately rather than in a public issue. Use GitHub's private vulnerability reporting on the repository.

Please include the formula, the inputs, and the kazu.js version. You'll get a reply within a few days.

## Supported versions

Until 1.0, only the latest published version receives fixes.
