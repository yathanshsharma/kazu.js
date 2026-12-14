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

function children(node) {
	return node.b ? [node.a, node.b] : node.a ? [node.a] : [];
}

// Rough time per element in nanoseconds: a base cost for the loop, plus each
// operator and function call. Used only to choose a thread count.
const BASE_COST = 0.5;
const OPERATOR_COST = 0.4;
export function estimateCost(program) {
	let cost = BASE_COST;
	const visit = (node) => {
		if (node.kind === 'bin' || node.kind === 'neg') cost += OPERATOR_COST;
		else if (node.kind === 'call') cost += FUNCTIONS[node.fn].cost;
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

// JavaScript for one element. Arrays are indexed with [i]; scalars are used as they are.
function emit(node, ctx) {
	switch (node.kind) {
		case 'num': return `(${String(node.value)})`;
		case 'var': { const j = ctx.names.indexOf(node.name); return ctx.isArray[j] ? `v${j}[i]` : `v${j}`; }
		case 'step': return `s${node.index}`;
		case 'neg': return `(-${emit(node.a, ctx)})`;
		case 'call': {
			const fn = FUNCTIONS[node.fn];
			const arg = emit(node.a, ctx);
			if (fn.js) return `${fn.js}(${arg})`;
			ctx.used.add(node.fn);
			return `f_${node.fn}(${arg})`;
		}
		case 'bin': return `(${emit(node.a, ctx)} ${node.op} ${emit(node.b, ctx)})`;
	}
	throw new Error('kazu: internal error, unknown node');
}

// Build the loop for one pattern of array and scalar inputs.
export function buildKernel(program, names, isArray) {
	const ctx = { names, isArray, used: new Set() };

	// A step varies per element if it reads an array, directly or through another step.
	const varies = [];
	const readsArray = (node) =>
		node.kind === 'var' ? isArray[names.indexOf(node.name)]
			: node.kind === 'step' ? varies[node.index]
				: children(node).some(readsArray);

	const before = [];
	const inside = [];
	program.steps.forEach((step, k) => {
		varies[k] = readsArray(step.expr);
		(varies[k] ? inside : before).push(`const s${k} = ${emit(step.expr, ctx)};`);
	});
	const result = emit(program.result, ctx);

	const loopBody = inside.length
		? `{\n${inside.map((line) => `\t\t${line}\n`).join('')}\t\tout[i] = ${result};\n\t}`
		: `out[i] = ${result};`;
	const params = [...names.map((_, j) => `v${j}`), 'out', 'n'].join(', ');
	const bind = [...ctx.used].map((name) => `const f_${name} = lib.${name};\n`).join('');
	const source = `${bind}return function kernel(${params}) {\n${before.map((line) => `\t${line}\n`).join('')}\tfor (let i = 0; i < n; i++) ${loopBody}\n};`;

	const lib = {};
	for (const name of ctx.used) lib[name] = FUNCTIONS[name].impl;
	return new Function('lib', source)(lib);
}
