// x ** y and pow(x, y). Math.pow, except for three cases where JavaScript
// differs from IEEE 754, C and NumPy: 1 ** NaN, 1 ** +-Infinity and
// (-1) ** +-Infinity are 1 here (Math.pow gives NaN).

export function pow(x, y) {
	if (x === 1 || (x === -1 && (y === Infinity || y === -Infinity))) return 1;
	return Math.pow(x, y);
}
