// Formula text -> syntax tree. Anything unexpected is a SyntaxError.
//
// formula := (step ';')* expr ';'?
// step    := name '=' expr
// expr    := and ('||' and)*
// and     := cmp ('&&' cmp)*
// cmp     := sum (('<' | '>' | '<=' | '>=' | '==' | '!=') sum)*
// sum     := term (('+' | '-') term)*
// term    := unary (('*' | '/') unary)*
// unary   := ('-' | '+' | '!') unary | power
// power   := primary ('**' unary)?
// primary := number | name | name '(' expr (',' expr)* ')' | '(' expr ')'
//
// Comparisons give 1 or 0, and chain as in Python: a < b <= c means
// (a < b) && (b <= c). '**' binds tighter than a unary minus on its left and
// groups right to left, as in Python: -x**2 is -(x**2), 2**3**2 is 2**9.
// &&, || and ! treat any nonzero value, including NaN, as true (like NumPy).
//
// A step names an intermediate value. It's computed once per element and can
// be used by later steps and by the result. New lines are ordinary
// whitespace, so every step ends with ';'.
//
// Returns { steps: [{ name, expr }], result: expr }, where expr is one of
//   { kind: 'num', value }
//   { kind: 'var', name }            an input variable
//   { kind: 'step', index }          an earlier step
//   { kind: 'neg', a }               -a
//   { kind: 'not', a }               !a
//   { kind: 'call', fn, args }       fn(args...)
//   { kind: 'bin', op, a, b }        op: + - * / ** < > <= >= == != && ||

import { FUNCTIONS, arity } from './functions.js';

// Longest first, so '**' isn't read as two '*', or '==' as two '='.
const SYMBOLS = ['**', '<=', '>=', '==', '!=', '&&', '||', '+', '-', '*', '/', '(', ')', '=', ';', '<', '>', '!', ','];
const COMPARISONS = new Set(['<', '>', '<=', '>=', '==', '!=']);

function tokenize(src) {
	const tokens = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		if (/\s/.test(ch)) { i++; continue; }
		const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
		if (num) { tokens.push({ type: 'num', value: Number(num[0]), pos: i }); i += num[0].length; continue; }
		const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
		if (id) { tokens.push({ type: 'id', value: id[0], pos: i }); i += id[0].length; continue; }
		const sym = SYMBOLS.find((s) => src.startsWith(s, i));
		if (sym) { tokens.push({ type: sym, pos: i }); i += sym.length; continue; }
		const hint = ch === '&' ? " (use '&&')" : ch === '|' ? " (use '||')" : ch === '^' ? " (use '**' for powers)" : '';
		throw new SyntaxError(`kazu: unexpected character '${ch}' at position ${i}${hint}`);
	}
	tokens.push({ type: 'end', pos: src.length });
	return tokens;
}

const describe = (t) => (t.type === 'end' ? 'end of formula' : t.type === 'id' ? `'${t.value}'` : t.type === 'num' ? `number ${t.value}` : `'${t.type}'`);
const equalsHint = (t) => (t.type === '=' ? " (to compare, use '==')" : '');

export function parse(src) {
	const tokens = tokenize(src);
	let k = 0;
	const peek = () => tokens[k];
	const take = (type) => {
		const t = tokens[k];
		if (t.type !== type) throw new SyntaxError(`kazu: expected '${type}' but found ${describe(t)} at position ${t.pos}`);
		k++;
		return t;
	};

	const steps = [];
	const stepIndex = new Map(); // step name -> index
	const inputUse = new Map();  // input name -> position of first use

	function expr() {
		let node = and();
		while (peek().type === '||') { k++; node = { kind: 'bin', op: '||', a: node, b: and() }; }
		return node;
	}
	function and() {
		let node = cmp();
		while (peek().type === '&&') { k++; node = { kind: 'bin', op: '&&', a: node, b: cmp() }; }
		return node;
	}
	// a < b <= c becomes (a < b) && (b <= c); b is computed in both comparisons.
	function cmp() {
		let left = sum();
		let node = null;
		while (COMPARISONS.has(peek().type)) {
			const op = tokens[k++].type;
			const right = sum();
			const test = { kind: 'bin', op, a: left, b: right };
			node = node === null ? test : { kind: 'bin', op: '&&', a: node, b: test };
			left = right;
		}
		return node ?? left;
	}
	function sum() {
		let node = term();
		while (peek().type === '+' || peek().type === '-') {
			const op = tokens[k++].type;
			node = { kind: 'bin', op, a: node, b: term() };
		}
		return node;
	}
	function term() {
		let node = unary();
		while (peek().type === '*' || peek().type === '/') {
			const op = tokens[k++].type;
			node = { kind: 'bin', op, a: node, b: unary() };
		}
		return node;
	}
	function unary() {
		if (peek().type === '-') { k++; return { kind: 'neg', a: unary() }; }
		if (peek().type === '+') { k++; return unary(); }
		if (peek().type === '!') { k++; return { kind: 'not', a: unary() }; }
		return power();
	}
	function power() {
		const base = primary();
		if (peek().type !== '**') return base;
		k++;
		return { kind: 'bin', op: '**', a: base, b: unary() };
	}
	function primary() {
		const t = peek();
		if (t.type === 'num') { k++; return { kind: 'num', value: t.value }; }
		if (t.type === 'id') {
			k++;
			if (peek().type !== '(') {
				if (stepIndex.has(t.value)) return { kind: 'step', index: stepIndex.get(t.value) };
				if (!inputUse.has(t.value)) inputUse.set(t.value, t.pos);
				return { kind: 'var', name: t.value };
			}
			if (!Object.hasOwn(FUNCTIONS, t.value)) {
				throw new SyntaxError(`kazu: unknown function '${t.value}' at position ${t.pos} (available: ${Object.keys(FUNCTIONS).join(', ')})`);
			}
			k++;
			const args = [expr()];
			while (peek().type === ',') { k++; args.push(expr()); }
			take(')');
			const [min, max] = arity(t.value);
			if (args.length < min || args.length > max) {
				const wanted = min === max ? String(min) : max === Infinity ? `at least ${min}` : `${min} to ${max}`;
				throw new SyntaxError(`kazu: ${t.value}() at position ${t.pos} takes ${wanted} argument${wanted === '1' ? '' : 's'}, got ${args.length}`);
			}
			return { kind: 'call', fn: t.value, args };
		}
		if (t.type === '(') { k++; const node = expr(); take(')'); return node; }
		throw new SyntaxError(`kazu: unexpected ${describe(t)} at position ${t.pos}${equalsHint(t)}`);
	}

	// Steps: name '=' expr ';'
	while (peek().type === 'id' && tokens[k + 1].type === '=') {
		const nameTok = tokens[k];
		const name = nameTok.value;
		k += 2;
		if (stepIndex.has(name)) {
			throw new SyntaxError(`kazu: '${name}' is defined twice (again at position ${nameTok.pos}); give each step its own name`);
		}
		if (inputUse.has(name)) {
			throw new SyntaxError(`kazu: '${name}' is used at position ${inputUse.get(name)} before it is defined at position ${nameTok.pos}`);
		}
		const value = expr();
		if (inputUse.has(name)) {
			throw new SyntaxError(`kazu: the step '${name}' uses itself (position ${inputUse.get(name)}); a step can only use earlier steps and inputs`);
		}
		const end = peek();
		if (end.type === 'end') {
			throw new SyntaxError(`kazu: the formula ends with the step '${name}'; add the result after it, e.g. '...; ${name}' (or, to compare, use '==')`);
		}
		if (end.type !== ';') {
			throw new SyntaxError(`kazu: missing ';' after the step '${name}' (found ${describe(end)} at position ${end.pos})${equalsHint(end)}`);
		}
		k++;
		stepIndex.set(name, steps.length);
		steps.push({ name, expr: value });
	}

	if (peek().type === 'end') {
		throw new SyntaxError(steps.length ? 'kazu: the formula ends after a step; add the result after the last \';\'' : 'kazu: the formula is empty');
	}
	const result = expr();
	if (peek().type === ';') k++;
	const t = peek();
	if (t.type !== 'end') {
		if (t.type === 'id' && tokens[k + 1].type === '=') {
			throw new SyntaxError(`kazu: the step '${t.value}' at position ${t.pos} comes after the result; the result must be the last part of the formula`);
		}
		throw new SyntaxError(`kazu: unexpected ${describe(t)} at position ${t.pos}${t.type === 'id' || t.type === 'num' || t.type === '(' ? " (missing an operator or ';'?)" : equalsHint(t)}`);
	}
	return { steps, result };
}
