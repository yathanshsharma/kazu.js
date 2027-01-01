import { BUILT_IN } from '../src/special/explog.js';

console.log(`::notice::${process.platform} ${process.arch}, Node ${process.version}: ${BUILT_IN ? 'built-in' : "kazu's own"} exp and log`);
