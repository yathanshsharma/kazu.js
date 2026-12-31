// Reductions inside formulas: sum(x), mean(x), amin(x), amax(x).
//
// A reduction turns its argument (any element-wise expression) into one number,
// which the rest of the formula then uses like a plain number. A formula with
// reductions runs in passes over the data:
//   pass 1   reductions whose argument contains no other reduction
//   pass 2   reductions that use pass-1 results, and so on
//   last     the element-wise result, if it still depends on an array
// For softmax, 'e = exp(x - amax(x)); e / sum(e)', that's amax, then sum, then
// the result. Reductions at the same depth share a pass.
//
// Determinism: each pass works in fixed blocks of BLOCK elements and, inside a
// block, on two interleaved lanes (even and odd indexes), exactly as the
// WebAssembly engine's two SIMD lanes do. Per block and lane it records partial
// results; finish() then combines them in one fixed order. So a sum is the same
// bit for bit on either engine and, later, on any number of threads.
// Sums use Neumaier's compensated summation, so they're accurate to about one
// rounding of the true sum for ordinary data (much better than a running sum).

export const BLOCK = 4096; // elements per block; even, and divides the WebAssembly chunk
export const REDUCERS = Object.freeze({ sum: 'sum', mean: 'sum', amin: 'amin', amax: 'amax' });
// Per block and reduction, the pass writes 4 numbers: for sums [S even, S odd,
// C even, C odd] (running sum and compensation per lane); for amin/amax [even, odd, -, -].
export const SLOTS = 4;
// Option key a worker uses to hand a compiled formula reduction results computed elsewhere.
export const GIVEN_REDUCTIONS = Symbol('kazu: reductions already computed');

function children(node) {
	return node.args ?? (node.b ? [node.a, node.b] : node.a ? [node.a] : []);
}

// Numbers each reduction (node.red), finds its pass (1 + the deepest reduction
// in its argument, through steps), and groups them into passes.
// Returns { reductions: [{ fn, arg, level }], passes: [[reduction index, ...], ...] }.
export function planReductions(program) {
	if (program.plan) return program.plan;
	const reductions = [];
	const stepLevel = [];
	const level = (node) => {
		if (node.kind === 'step') return stepLevel[node.index];
		if (node.kind === 'call' && node.fn in REDUCERS) {
			if (node.red === undefined) {
				const depth = 1 + level(node.args[0]);
				node.red = reductions.length;
				reductions.push({ fn: node.fn, arg: node.args[0], level: depth });
			}
			return reductions[node.red].level;
		}
		return children(node).reduce((deepest, child) => Math.max(deepest, level(child)), 0);
	};
	program.steps.forEach((step, k) => { stepLevel[k] = level(step.expr); });
	level(program.result);
	const depth = reductions.reduce((deepest, r) => Math.max(deepest, r.level), 0);
	const passes = Array.from({ length: depth }, (_, p) => reductions.flatMap((r, i) => (r.level === p + 1 ? [i] : [])));
	program.plan = { reductions, passes };
	return program.plan;
}

// The steps an expression needs, directly or through other steps. Arguments of
// reductions aren't included: those are computed in their own pass.
export function neededSteps(program, roots) {
	const needed = new Set();
	const visit = (node) => {
		if (node.kind === 'step') {
			if (!needed.has(node.index)) { needed.add(node.index); visit(program.steps[node.index].expr); }
			return;
		}
		if (node.kind === 'call' && node.fn in REDUCERS) return;
		children(node).forEach(visit);
	};
	roots.forEach(visit);
	return needed;
}

// Combines one reduction's per-block lane results, in block order.
// acc holds blocks * width * SLOTS numbers; q is the reduction's slot in its pass.
export function finish(fn, acc, q, width, n) {
	const blocks = Math.ceil(n / BLOCK);
	if (fn === 'sum' || fn === 'mean') {
		if (n === 0) return fn === 'sum' ? 0 : NaN;
		let S = -0;
		let C = -0;
		for (let b = 0; b < blocks; b++) {
			const o = (b * width + q) * SLOTS;
			// the block: odd lane added into the even lane, compensations summed
			let s = acc[o];
			let c = acc[o + 2];
			const x = acc[o + 1];
			const t = s + x;
			c += Math.abs(s) >= Math.abs(x) ? (s - t) + x : (x - t) + s;
			s = t;
			c += acc[o + 3];
			// into the total
			const u = S + s;
			C += Math.abs(S) >= Math.abs(s) ? (S - u) + s : (s - u) + S;
			S = u;
			C += c;
		}
		const total = C === 0 || !Number.isFinite(S) ? S : S + C;
		return fn === 'mean' ? total / n : total;
	}
	if (n === 0) throw new RangeError(`kazu: ${fn}() of an empty array has no value`);
	const pick = fn === 'amin' ? Math.min : Math.max;
	let m = fn === 'amin' ? Infinity : -Infinity;
	for (let b = 0; b < blocks; b++) {
		const o = (b * width + q) * SLOTS;
		m = pick(m, acc[o], acc[o + 1]);
	}
	return m;
}
