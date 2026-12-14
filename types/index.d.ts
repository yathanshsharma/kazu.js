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
}

/**
 * A formula compiled once and reusable with new inputs.
 * Pass `out` (a Float64Array of the result length) to write into it instead of allocating.
 */
export type CompiledFormula = (scope: Scope, out?: Float64Array, options?: Options) => Float64Array;

/**
 * Compile a formula such as `'a * b + c'` into a reusable function.
 * A formula can name steps, each ending with `;`; the last part is the result:
 * `'d = a - b; d * d'`.
 * @throws {SyntaxError} if the formula can't be parsed or uses an unknown function.
 * @throws {RangeError} if `options.threads` isn't 'auto' or a whole number of at least 1.
 */
export function compile(formula: string, options?: Options): CompiledFormula;

/**
 * Evaluate a formula element by element in one pass.
 * @example evaluate('a * b + c', { a, b, c })
 * @example evaluate('a * b + c', { a, b, c }, { threads: 4 })
 * @throws {SyntaxError} if the formula can't be parsed or uses an unknown function.
 * @throws {ReferenceError} if a variable in the formula is missing from `scope`.
 * @throws {TypeError} if a variable isn't a Float64Array or a number, or no variable is an array.
 * @throws {RangeError} if arrays have different lengths, `out` has the wrong length, or `threads` is invalid.
 */
export function evaluate(formula: string, scope: Scope, out?: Float64Array, options?: Options): Float64Array;
export function evaluate(formula: string, scope: Scope, options: Options): Float64Array;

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
	/** Start the worker threads now; resolves once they're ready. Until then, calls use one thread. */
	ready(): Promise<void>;
	/** Stop the worker threads and free their memory. They restart on the next large call. */
	close(): Promise<void>;
};

declare const kazu: {
	/** Same as {@link evaluate}: `kazu.eval('a * b + c', { a, b, c })`. */
	eval: typeof evaluate;
	evaluate: typeof evaluate;
	compile: typeof compile;
	shared: typeof shared;
	cache: typeof cache;
	threads: typeof threads;
};

export default kazu;
