/** Values a formula can use: arrays of equal length, or plain numbers that broadcast. */
export type Scope = Record<string, Float64Array | number>;

export interface Options {
	/**
	 * How many threads to use. 'auto' (the default) picks a count from the array
	 * length and the formula's cost, and uses one thread for small or cheap calls.
	 * A number asks for that many threads; it is capped at run time to the CPU's
	 * hardware threads (`kazu.threads.max`) and to the number of elements.
	 * `1` turns threading off. Threads need Node 20.16+; elsewhere kazu uses one thread.
	 */
	threads?: 'auto' | number;
	/**
	 * Which engine computes the formula. All give bit-identical results.
	 * 'auto' (the default) picks the one expected to be fastest for the formula
	 * and the array length. 'js', 'wasm' and 'native' force one engine. 'wasm'
	 * throws where WebAssembly SIMD isn't available (see `kazu.engine.wasm`), and
	 * 'native' where the optional native add-on isn't (see `kazu.engine.native`)
	 * or when the formula uses `pow` on an array.
	 */
	engine?: 'auto' | 'js' | 'wasm' | 'native';
}

/**
 * What a formula gives: a Float64Array, or a plain number when its result is a
 * reduction such as `sum(x)` or `mean(x * y)`. Choose `number` with the type
 * parameter: `kazu.eval<number>('sum(x)', { x })`.
 */
export type Result = Float64Array | number;

/**
 * A formula compiled once and reusable with new inputs.
 * Pass `out` (a Float64Array of the result length) to write into it instead of allocating.
 * A formula whose result is a single number takes no `out`.
 */
export type CompiledFormula<R extends Result = Float64Array> = (scope: Scope, out?: Float64Array, options?: Options) => R;

/**
 * Compile a formula such as `'a * b + c'` into a reusable function.
 * A formula can name steps, each ending with `;`; the last part is the result:
 * `'d = a - b; d * d'`.
 * @throws {SyntaxError} if the formula can't be parsed or uses an unknown function.
 * @throws {RangeError} if `options.threads` isn't 'auto' or a whole number of at least 1, or `options.engine` isn't 'auto', 'js', 'wasm' or 'native'.
 * @throws {Error} if `options.engine` is 'wasm' or 'native' and that engine isn't available.
 */
export function compile<R extends Result = Float64Array>(formula: string, options?: Options): CompiledFormula<R>;

/**
 * Evaluate a formula element by element. Reductions (`sum`, `mean`, `amin`,
 * `amax`) each take one extra pass over the data first.
 * @example evaluate('a * b + c', { a, b, c })
 * @example evaluate('a * b + c', { a, b, c }, { threads: 4 })
 * @example evaluate('x - mean(x)', { x })
 * @example evaluate<number>('sum(x * y)', { x, y })
 * @throws {SyntaxError} if the formula can't be parsed or uses an unknown function.
 * @throws {ReferenceError} if a variable in the formula is missing from `scope`.
 * @throws {TypeError} if a variable isn't a Float64Array or a number, or no variable is an array.
 * @throws {TypeError} if `out` is given for a formula whose result is a single number.
 * @throws {RangeError} if arrays have different lengths, `out` has the wrong length, `threads` or `engine` is invalid, or `amin`/`amax` gets an empty array.
 */
export function evaluate<R extends Result = Float64Array>(formula: string, scope: Scope, out?: Float64Array, options?: Options): R;
export function evaluate<R extends Result = Float64Array>(formula: string, scope: Scope, options: Options): R;

/**
 * A Float64Array in shared memory, so threaded calls can use it without copying.
 * `shared(n)` makes a zeroed array; `shared(values)` copies the values in.
 * Where shared memory isn't available, returns an ordinary Float64Array.
 */
export function shared(lengthOrValues: number | ArrayLike<number>): Float64Array;

/**
 * The cache behind {@link evaluate}. The same formula string is compiled only once.
 * The least recently used formulas are dropped past `limit`.
 */
export const cache: {
	/** Number of formulas currently cached. */
	readonly size: number;
	/** Maximum number of formulas kept (500). */
	readonly limit: number;
	/** Drop every cached formula. */
	clear(): void;
};

/** Thread information and control. */
export const threads: {
	/** Whether this environment can run kazu on several threads. */
	readonly supported: boolean;
	/** The cap for every thread count: the CPU's hardware threads (1 if unsupported). */
	readonly max: number;
	/** How many threads the most recent call used. */
	readonly last: number;
	/** Start the worker threads now; resolves once they're ready. Until then, calls use one thread. The native engine doesn't need this: its threads start within the first call that wants them. */
	ready(): Promise<void>;
	/** Stop the worker threads and the native engine's threads, and free their memory. They restart on the next large call. */
	close(): Promise<void>;
};

/** Engine information. */
export const engine: {
	/** Whether WebAssembly with SIMD is available, so the 'wasm' engine can run. */
	readonly wasm: boolean;
	/** Whether the optional native add-on is installed and works on this CPU, so the 'native' engine can run. */
	readonly native: boolean;
	/** The engine the most recent call used on this thread. */
	readonly last: 'js' | 'wasm' | 'native';
};

declare const kazu: {
	/** Same as {@link evaluate}: `kazu.eval('a * b + c', { a, b, c })`. */
	eval: typeof evaluate;
	evaluate: typeof evaluate;
	compile: typeof compile;
	shared: typeof shared;
	cache: typeof cache;
	threads: typeof threads;
	engine: typeof engine;
};

export default kazu;
