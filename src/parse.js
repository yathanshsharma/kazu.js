// Formula text -> syntax tree. Anything unexpected is a SyntaxError.
//
// formula := (step ';')* expr ';'?
// step    := name '=' expr
// expr    := term (('+' | '-') term)*
// term    := unary (('*' | '/') unary)*
// unary   := ('-' | '+') unary | primary
// primary := number | name | name '(' expr ')' | '(' expr ')'
//
// A step names an intermediate value. It's computed once per element and can
// be used by later steps and by the result. New lines are ordinary
// whitespace, so every step ends with ';'.
//
// Returns { steps: [{ name, expr }], result: expr }, where expr is one of
//   { kind: 'num', value }
//   { kind: 'var', name }            an input variable
//   { kind: 'step', index }          an earlier step
//   { kind: 'neg', a } | { kind: 'call', fn, a } | { kind: 'bin', op, a, b }

import { FUNCTIONS } from './functions.js';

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
		if ('+-*/()=;'.includes(ch)) { tokens.push({ type: ch, pos: i }); i++; continue; }
		throw new SyntaxError(`kazu: unexpected character '${ch}' at position ${i}`);
	}
	tokens.push({ type: 'end', pos: src.length });
	return tokens;
}

const describe = (t) => (t.type === 'end' ? 'end of formula' : t.type === 'id' ? `'${t.value}'` : t.type === 'num' ? `number ${t.value}` : `'${t.type}'`);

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
		return primary();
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
			const arg = expr();
			take(')');
			return { kind: 'call', fn: t.value, a: arg };
		}
		if (t.type === '(') { k++; const node = expr(); take(')'); return node; }
		throw new SyntaxError(`kazu: unexpected ${describe(t)} at position ${t.pos}`);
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
			throw new SyntaxError(`kazu: the formula ends with the step '${name}'; add the result after it, e.g. '...; ${name}'`);
		}
		if (end.type !== ';') {
			throw new SyntaxError(`kazu: missing ';' after the step '${name}' (found ${describe(end)} at position ${end.pos})`);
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
		throw new SyntaxError(`kazu: unexpected ${describe(t)} at position ${t.pos}${t.type === 'id' || t.type === 'num' || t.type === '(' ? " (missing an operator or ';'?)" : ''}`);
	}
	return { steps, result };
}
