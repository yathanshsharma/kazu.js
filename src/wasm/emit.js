// A small WebAssembly binary writer, so kazu can build kernels at run time
// without a compiler toolchain. Only what kazu's kernels need: functions,
// locals, an imported memory, imported Math functions, and the f64, i32 and
// 128-bit SIMD (f64x2 / i64x2) instructions listed below.
//
// Expressions are plain arrays of bytes. Each helper takes its operands as
// byte arrays and returns the bytes that compute them followed by the
// instruction, so nesting in the JavaScript mirrors the WebAssembly stack.
// A vector constant is the one exception: a Constant object stands in for its
// bytes until Func.encode() turns it into a read of a local.

export const I32 = 0x7f;
export const I64 = 0x7e;
export const F64 = 0x7c;
export const V128 = 0x7b;

// Unsigned and signed LEB128.
function u32(n) {
	const out = [];
	do {
		let byte = n & 0x7f;
		n >>>= 7;
		if (n !== 0) byte |= 0x80;
		out.push(byte);
	} while (n !== 0);
	return out;
}
function s32(n) {
	const out = [];
	for (;;) {
		const byte = n & 0x7f;
		n >>= 7;
		if ((n === 0 && (byte & 0x40) === 0) || (n === -1 && (byte & 0x40) !== 0)) {
			out.push(byte);
			return out;
		}
		out.push(byte | 0x80);
	}
}
const scratch = new DataView(new ArrayBuffer(16));
function f64Bytes(v) {
	scratch.setFloat64(0, v, true);
	return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => scratch.getUint8(i));
}
function name(s) {
	const bytes = [...new TextEncoder().encode(s)];
	return [...u32(bytes.length), ...bytes];
}
const vec = (items) => [...u32(items.length), ...items.flat()];
const section = (id, bytes) => [id, ...u32(bytes.length), ...bytes];

// ---- instructions --------------------------------------------------------

const cat = (...parts) => parts.flat();
const simd = (op) => [0xfd, ...u32(op)];
// A 128-bit constant, given as the bytes that build it. V8 rebuilds a constant
// everywhere it appears, on every pass of a loop, so each function builds its
// constants once at the start and keeps them in locals (see Func.encode).
class Constant {
	constructor(bytes) {
		this.bytes = bytes;
		this.key = bytes.join();
	}
}
const memarg = (align, offset) => [...u32(align), ...u32(offset)];

export const i32 = {
	const: (v) => [0x41, ...s32(v)],
	eqz: (a) => cat(a, 0x45),
	geU: (a, b) => cat(a, b, 0x4f),
	ltU: (a, b) => cat(a, b, 0x49),
	mul: (a, b) => cat(a, b, 0x6c),
	// select(a, b, cond): a if cond is nonzero, else b
	select: (a, b, cond) => cat(a, b, cond, 0x1b),
	add: (a, b) => cat(a, b, 0x6a),
	sub: (a, b) => cat(a, b, 0x6b),
	shl: (a, b) => cat(a, b, 0x74),
};

export const f64 = {
	const: (v) => [0x44, ...f64Bytes(v)],
	load: (addr, offset = 0) => cat(addr, 0x2b, memarg(3, offset)),
	store: (addr, value, offset = 0) => cat(addr, value, 0x39, memarg(3, offset)),
};

// 128-bit vectors, viewed as two f64 lanes or two i64 lanes.
export const v128 = {
	load: (addr, offset = 0) => cat(addr, simd(0x00), memarg(3, offset)),
	store: (addr, value, offset = 0) => cat(addr, value, simd(0x0b), memarg(3, offset)),
	i64x2: (a, b) => { // constant from two 64-bit integers given as BigInt
		scratch.setBigUint64(0, BigInt.asUintN(64, a), true);
		scratch.setBigUint64(8, BigInt.asUintN(64, b), true);
		return [new Constant(cat(simd(0x0c), [...Array(16).keys()].map((i) => scratch.getUint8(i))))];
	},
	not: (a) => cat(a, simd(0x4d)),
	and: (a, b) => cat(a, b, simd(0x4e)),
	or: (a, b) => cat(a, b, simd(0x50)),
	xor: (a, b) => cat(a, b, simd(0x51)),
	// bitselect(a, b, mask): bits of a where mask is 1, else bits of b
	select: (a, b, mask) => cat(a, b, mask, simd(0x52)),
	anyTrue: (a) => cat(a, simd(0x53)),
};

export const f64x2 = {
	splat: (a) => cat(a, simd(0x14)),
	const: (v) => [new Constant(cat(f64.const(v), simd(0x14)))], // splat of a constant
	extract: (a, lane) => cat(a, simd(0x21), [lane]),
	replace: (a, lane, b) => cat(a, b, simd(0x22), [lane]),
	eq: (a, b) => cat(a, b, simd(0x47)),
	ne: (a, b) => cat(a, b, simd(0x48)),
	lt: (a, b) => cat(a, b, simd(0x49)),
	gt: (a, b) => cat(a, b, simd(0x4a)),
	le: (a, b) => cat(a, b, simd(0x4b)),
	ge: (a, b) => cat(a, b, simd(0x4c)),
	trunc: (a) => cat(a, simd(0x7a)),
	abs: (a) => cat(a, simd(0xec)),
	neg: (a) => cat(a, simd(0xed)),
	sqrt: (a) => cat(a, simd(0xef)),
	add: (a, b) => cat(a, b, simd(0xf0)),
	sub: (a, b) => cat(a, b, simd(0xf1)),
	mul: (a, b) => cat(a, b, simd(0xf2)),
	div: (a, b) => cat(a, b, simd(0xf3)),
	min: (a, b) => cat(a, b, simd(0xf4)),
	max: (a, b) => cat(a, b, simd(0xf5)),
};

export const i64x2 = {
	allTrue: (a) => cat(a, simd(0xc3)),
	shl: (a, b) => cat(a, b, simd(0xcb)),
	shrS: (a, b) => cat(a, b, simd(0xcc)),
	shrU: (a, b) => cat(a, b, simd(0xcd)),
	add: (a, b) => cat(a, b, simd(0xce)),
	sub: (a, b) => cat(a, b, simd(0xd1)),
	ltS: (a, b) => cat(a, b, simd(0xd8)),
	gtS: (a, b) => cat(a, b, simd(0xd9)),
};

// Structured control flow; blocks have no result.
export const ctl = {
	block: (...body) => cat(0x02, 0x40, ...body, 0x0b),
	loop: (...body) => cat(0x03, 0x40, ...body, 0x0b),
	if: (cond, then, otherwise) => cat(cond, 0x04, 0x40, then, otherwise ? cat(0x05, otherwise) : [], 0x0b),
	br: (depth) => [0x0c, ...u32(depth)],
	brIf: (depth, cond) => cat(cond, 0x0d, ...u32(depth)),
};

// ---- functions and modules -------------------------------------------------

// A function under construction. Parameters and locals are referred to by name.
export class Func {
	constructor(module, fname, params, results, exported = false) {
		this.module = module;
		this.name = fname;
		this.params = params; // [[name, type], ...]
		this.results = results;
		this.exported = exported;
		this.locals = [];
		this.slots = new Map(params.map(([n], i) => [n, i]));
		this.body = [];
	}
	local(lname, type) {
		if (this.slots.has(lname)) throw new Error(`kazu: internal error, local ${lname} declared twice`);
		this.slots.set(lname, this.params.length + this.locals.length);
		this.locals.push(type);
		return lname;
	}
	slot(lname) {
		const i = this.slots.get(lname);
		if (i === undefined) throw new Error(`kazu: internal error, unknown local ${lname}`);
		return i;
	}
	get(lname) { return [0x20, ...u32(this.slot(lname))]; }
	set(lname, value) { return cat(value, 0x21, ...u32(this.slot(lname))); }
	// Call another function of the module (or an import) by name.
	call(fname, ...args) { return cat(...args, 0x10, ...u32(this.module.index(fname))); }
	emit(...code) { this.body.push(...code.flat()); }
	encode() {
		// Each distinct constant gets a local after the declared ones, set before the body.
		const constants = new Map(); // key -> local index
		const setup = [];
		const first = this.params.length + this.locals.length;
		const body = this.body.flatMap((item) => {
			if (!(item instanceof Constant)) return item;
			let i = constants.get(item.key);
			if (i === undefined) {
				i = first + constants.size;
				constants.set(item.key, i);
				setup.push(...item.bytes, 0x21, ...u32(i));
			}
			return [0x20, ...u32(i)];
		});
		const groups = [];
		for (const t of [...this.locals, ...Array(constants.size).fill(V128)]) {
			if (groups.length && groups[groups.length - 1][1] === t) groups[groups.length - 1][0]++;
			else groups.push([1, t]);
		}
		const code = [...vec(groups.map(([count, t]) => [...u32(count), t])), ...setup, ...body, 0x0b];
		return [...u32(code.length), ...code];
	}
}

export class Module {
	constructor() {
		this.imports = []; // [{ module, field, params, results }]
		this.funcs = [];
		this.names = new Map();
	}
	importFunc(fname, moduleName, field, params, results) {
		if (this.funcs.length) throw new Error('kazu: internal error, imports must come before functions');
		this.names.set(fname, this.imports.length);
		this.imports.push({ moduleName, field, params, results });
	}
	has(fname) { return this.names.has(fname); }
	func(fname, params, results, exported = false) {
		const f = new Func(this, fname, params, results, exported);
		this.names.set(fname, this.imports.length + this.funcs.length);
		this.funcs.push(f);
		return f;
	}
	index(fname) {
		const i = this.names.get(fname);
		if (i === undefined) throw new Error(`kazu: internal error, unknown function ${fname}`);
		return i;
	}
	// The module's bytes. The memory is imported as m.mem.
	bytes() {
		const types = [];
		const typeIndex = (params, results) => {
			const key = `${params.join(',')}>${results.join(',')}`;
			let i = types.findIndex((t) => t.key === key);
			if (i === -1) { types.push({ key, bytes: [0x60, ...vec(params.map((p) => [p])), ...vec(results.map((r) => [r]))] }); i = types.length - 1; }
			return i;
		};
		const importEntries = this.imports.map((im) => [...name(im.moduleName), ...name(im.field), 0x00, ...u32(typeIndex(im.params, im.results))]);
		importEntries.push([...name('m'), ...name('mem'), 0x02, 0x00, ...u32(1)]);
		const funcTypes = this.funcs.map((f) => u32(typeIndex(f.params.map(([, t]) => t), f.results)));
		const exportsList = this.funcs.filter((f) => f.exported).map((f) => [...name(f.name), 0x00, ...u32(this.index(f.name))]);
		const code = this.funcs.map((f) => f.encode());
		return new Uint8Array([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
			...section(1, vec(types.map((t) => t.bytes))),
			...section(2, vec(importEntries)),
			...section(3, vec(funcTypes)),
			...section(7, vec(exportsList)),
			...section(10, vec(code)),
		]);
	}
}
