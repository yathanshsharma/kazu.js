// Syntax tree -> one JavaScript loop.
//
// Input variables become v0, v1, ..., steps become s0, s1, ..., numbers are
// written from parsed values, and functions come only from the FUNCTIONS
// table. The formula text itself never reaches new Function.
//
// For   d = a - b; d * d   with a and b arrays, the loop is
//     for (let i = 0; i < n; i++) {
//         const s0 = (v0[i] - v1[i]);
//         out[i] = (s0 * s0);
//     }
// Steps that use no arrays (only plain numbers) are computed once, before the loop.

import { FUNCTIONS } from './functions.js';
import { REDUCERS, BLOCK, SLOTS, planReductions, neededSteps } from './plan.js';

export function children(node) {
	return node.args ?? (node.b ? [node.a, node.b] : node.a ? [node.a] : []);
}

// Rough time per element in nanoseconds: a base cost for the loop, plus each
// operator and function call. Used only to choose a thread count.
const BASE_COST = 0.5;
const OPERATOR_COST = 0.4;
export function estimateCost(program) {
	let cost = BASE_COST;
	const visit = (node) => {
		if (node.kind === 'bin' && node.op === '**') cost += isSquare(node) ? OPERATOR_COST : FUNCTIONS.pow.cost;
		else if (node.kind === 'bin' || node.kind === 'neg' || node.kind === 'not') cost += OPERATOR_COST;
		else if (node.kind === 'call') {
			if (node.fn in REDUCERS) return; // computed in its own pass; a plain number here
			cost += FUNCTIONS[node.fn].cost;
		}
		children(node).forEach(visit);
	};
	program.steps.forEach((step) => visit(step.expr));
	visit(program.result);
	return cost;
}

// Input variable names, in order of first appearance.
export function collectNames(program) {
	const names = [];
	const visit = (node) => {
		if (node.kind === 'var' && !names.includes(node.name)) names.push(node.name);
		children(node).forEach(visit);
	};
	program.steps.forEach((step) => visit(step.expr));
	visit(program.result);
	return names;
}

// x ** 2 with a literal 2: computed as x * x, which is exactly pow(x, 2) for
// every x (checked on millions of values), and much faster.
export const isSquare = (node) => node.op === '**' && node.b.kind === 'num' && node.b.value === 2;

// Comparisons give 1 or 0; with NaN they're false, except != (IEEE 754, like NumPy).
const COMPARE = { '<': '<', '>': '>', '<=': '<=', '>=': '>=', '==': '===', '!=': '!==' };

// JavaScript for one element. Arrays are indexed with ctx.idx (normally i);
// scalars and reduction results (r0, r1, ...) are used as they are. Steps that
// vary per element are named s<k> plus ctx.lane (two lanes in reduction passes).
function emit(node, ctx) {
	switch (node.kind) {
		case 'num': return `(${String(node.value)})`;
		case 'var': { const j = ctx.names.indexOf(node.name); return ctx.isArray[j] ? `v${j}[${ctx.idx}]` : `v${j}`; }
		case 'step': return ctx.varies[node.index] ? `s${node.index}${ctx.lane}` : `s${node.index}`;
		case 'neg': return `(-${emit(node.a, ctx)})`;
		// Logic treats any nonzero value, NaN included, as true.
		case 'not': return `(${emit(node.a, ctx)} === 0 ? 1 : 0)`;
		case 'call': {
			const fn = FUNCTIONS[node.fn];
			if (fn.reduce) return `r${node.red}`;
			const args = node.args.map((a) => emit(a, ctx));
			if (fn.special === 'where') return `(${args[0]} !== 0 ? ${args[1]} : ${args[2]})`;
			if (fn.js) return `${fn.js}(${args.join(', ')})`;
			ctx.used.add(node.fn);
			return `f_${node.fn}(${args.join(', ')})`;
		}
		case 'bin': {
			const a = emit(node.a, ctx);
			if (isSquare(node)) { ctx.square = true; return `f_square(${a})`; } // a is computed once
			const b = emit(node.b, ctx);
			if (node.op === '**') { ctx.used.add('pow'); return `f_pow(${a}, ${b})`; }
			if (node.op === '&&' || node.op === '||') return `(${a} !== 0 ${node.op} ${b} !== 0 ? 1 : 0)`;
			if (node.op in COMPARE) return `(${a} ${COMPARE[node.op]} ${b} ? 1 : 0)`;
			return `(${a} ${node.op} ${b})`;
		}
	}
	throw new Error('kazu: internal error, unknown node');
}

// Which steps vary per element: those that read an array, directly or through
// another step. Reduction results don't vary; they're one number per call.
export function stepVaries(program, names, isArray) {
	const varies = [];
	const readsArray = (node) =>
		node.kind === 'var' ? isArray[names.indexOf(node.name)]
			: node.kind === 'step' ? varies[node.index]
				: node.kind === 'call' && node.fn in REDUCERS ? false
					: children(node).some(readsArray);
	program.steps.forEach((step, k) => { varies[k] = readsArray(step.expr); });
	return { varies, readsArray };
}

function context(program, names, isArray) {
	const { varies, readsArray } = stepVaries(program, names, isArray);
	return { names, isArray, varies, readsArray, used: new Set(), square: false, idx: 'i', lane: '' };
}

function compileSource(ctx, body) {
	const bind = [...ctx.used].map((name) => `const f_${name} = lib.${name};\n`).join('') +
		(ctx.square ? 'const f_square = (x) => x * x;\n' : '');
	const lib = {};
	for (const name of ctx.used) lib[name] = FUNCTIONS[name].impl;
	return new Function('lib', `${bind}return ${body};`)(lib);
}

// Parameter names: inputs v0.., then reduction results r0..
const inputParams = (names, plan) => [...names.map((_, j) => `v${j}`), ...plan.reductions.map((_, i) => `r${i}`)];

// The element-wise loop for one pattern of array and scalar inputs:
// kernel(...inputs, ...reductionResults, out, n).
export function buildKernel(program, names, isArray) {
	const plan = planReductions(program);
	const ctx = context(program, names, isArray);
	const needed = neededSteps(program, [program.result]);
	const before = [];
	const inside = [];
	program.steps.forEach((step, k) => {
		if (!needed.has(k)) return;
		(ctx.varies[k] ? inside : before).push(`const s${k} = ${emit(step.expr, ctx)};`);
	});
	const result = emit(program.result, ctx);
	const loopBody = inside.length
		? `{\n${inside.map((line) => `\t\t${line}\n`).join('')}\t\tout[i] = ${result};\n\t}`
		: `out[i] = ${result};`;
	const params = [...inputParams(names, plan), 'out', 'n'].join(', ');
	return compileSource(ctx, `function kernel(${params}) {\n${before.map((line) => `\t${line}\n`).join('')}\tfor (let i = 0; i < n; i++) ${loopBody}\n}`);
}

// One reduction pass: pass(...inputs, ...reductionResults, acc, n) computes the
// reductions listed in ids, writing SLOTS numbers per block and reduction into
// acc (see plan.js). Elements go to two lanes, even and odd indexes, like the
// WebAssembly engine's SIMD lanes; an odd element at a block's end leaves the
// odd lane an identity value (-0 for sums, which changes nothing).
export function buildReducePass(program, names, isArray, ids) {
	const plan = planReductions(program);
	const ctx = context(program, names, isArray);
	const args = ids.map((id) => plan.reductions[id].arg);
	const needed = neededSteps(program, args);
	const before = [];
	const varying = [];
	program.steps.forEach((step, k) => {
		if (!needed.has(k)) return;
		if (ctx.varies[k]) varying.push(k);
		else before.push(`const s${k} = ${emit(step.expr, ctx)};`);
	});
	const lane = (suffix, idx, present) => {
		const lctx = { ...ctx, idx, lane: suffix };
		const lines = present ? varying.map((k) => `const s${k}${suffix} = ${emit(program.steps[k].expr, lctx)};`) : [];
		ids.forEach((id, q) => {
			const { fn } = plan.reductions[id];
			if (REDUCERS[fn] === 'sum') {
				const x = present ? emit(plan.reductions[id].arg, lctx) : '-0';
				const S = `a${q}S${suffix}`, C = `a${q}C${suffix}`;
				lines.push(`{ const x = ${x}; const t = ${S} + x; ${C} += Math.abs(${S}) >= Math.abs(x) ? (${S} - t) + x : (x - t) + ${S}; ${S} = t; }`);
			} else if (present) {
				const M = `a${q}M${suffix}`;
				lines.push(`${M} = ${fn === 'amin' ? 'Math.min' : 'Math.max'}(${M}, ${emit(plan.reductions[id].arg, lctx)});`);
			}
		});
		ctx.used = lctx.used; ctx.square ||= lctx.square;
		return lines.map((line) => `\t\t\t${line}\n`).join('');
	};
	const init = ids.map((id, q) => (REDUCERS[plan.reductions[id].fn] === 'sum'
		? `let a${q}S_e = -0, a${q}S_o = -0, a${q}C_e = -0, a${q}C_o = -0;`
		: `let a${q}M_e = ${plan.reductions[id].fn === 'amin' ? 'Infinity' : '-Infinity'}, a${q}M_o = a${q}M_e;`)).join(' ');
	const store = ids.map((id, q) => {
		const o = `(b * ${ids.length} + ${q}) * ${SLOTS}`;
		return REDUCERS[plan.reductions[id].fn] === 'sum'
			? `acc[${o}] = a${q}S_e; acc[${o} + 1] = a${q}S_o; acc[${o} + 2] = a${q}C_e; acc[${o} + 3] = a${q}C_o;`
			: `acc[${o}] = a${q}M_e; acc[${o} + 1] = a${q}M_o;`;
	}).join(' ');
	const even = lane('_e', 'i', true);
	const odd = lane('_o', '(i + 1)', true);
	const tailEven = lane('_e', 'i', true);
	const tailOdd = lane('_o', 'i', false);
	const params = [...inputParams(names, plan), 'acc', 'n'].join(', ');
	return compileSource(ctx, `function pass(${params}) {
${before.map((line) => `\t${line}\n`).join('')}	for (let b = 0, bs = 0; bs < n; b++, bs += ${BLOCK}) {
		const be = bs + ${BLOCK} < n ? bs + ${BLOCK} : n;
		${init}
		let i = bs;
		for (; i + 1 < be; i += 2) {
${even}${odd}		}
		if (i < be) {
${tailEven}${tailOdd}		}
		${store}
	}
}`);
}
