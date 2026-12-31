// How many threads a call uses.
//
// 'auto' (the default) estimates the call's single-threaded time W from the
// array length and the formula's cost per element, then:
//   - stays on one thread below minParallelNs, because handing out work costs time
//   - otherwise picks k threads to minimise  W / k + c * k,  where c is the
//     overhead each extra thread adds; that gives k = sqrt(W / c)
// The constants depend on whether the workers are still awake ("hot") from the
// previous call: then each thread adds about a microsecond or two; waking
// sleeping workers costs tens of microseconds each.
// Measured on Windows (i7-13650HX, 20 threads, workers awake): 2 threads +0.5-3 µs,
// 4 threads +0.7-5 µs, 8 threads +2-11 µs, 20 threads +34-81 µs.
// The native engine has threads of its own (native/src/threads.rs), which take
// less to hand work to, and it gets through the work faster; so it has its own
// constants, and estimates from its own costs.
// A number asks for that many threads. Every result is capped at run time to
// the CPU's hardware threads, and to the number of elements.

export const HOT = Object.freeze({ minParallelNs: 20_000, overheadPerThreadNs: 2_000 });    // 20 µs, 2 µs
export const COLD = Object.freeze({ minParallelNs: 200_000, overheadPerThreadNs: 20_000 }); // 200 µs, 20 µs

// The native engine's. The same trade-off, measured on Linux (i5-7200U, 2 threads).
export const NATIVE_HOT = Object.freeze({ minParallelNs: 25_000, overheadPerThreadNs: 1_500 });
export const NATIVE_COLD = Object.freeze({ minParallelNs: 200_000, overheadPerThreadNs: 20_000 });

export function normalizeThreads(value) {
	if (value === undefined || value === 'auto') return 'auto';
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(`kazu: threads must be 'auto' or a whole number of at least 1 (got ${String(value)})`);
	}
	return value;
}

/** Whether a call is big enough that its timing should count as activity (see pool.markActive). */
export function isSizeable(n, costPerElement, limits = HOT) {
	return n * costPerElement >= limits.minParallelNs;
}

export function chooseThreads(setting, n, costPerElement, max, { minParallelNs, overheadPerThreadNs } = COLD) {
	if (max <= 1 || n <= 1 || setting === 1) return 1;
	if (setting === 'auto') {
		const estimate = n * costPerElement;
		if (estimate < minParallelNs) return 1;
		const ideal = Math.round(Math.sqrt(estimate / overheadPerThreadNs));
		return Math.max(1, Math.min(max, n, ideal));
	}
	return Math.min(setting, max, n);
}
