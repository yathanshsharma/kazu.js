import { BUILT_IN_EXP, BUILT_IN_LOG } from '../src/special/explog.js';

const uses = (builtIn) => (builtIn ? 'built-in' : "kazu's own");
console.log(`::notice::${process.platform} ${process.arch}, Node ${process.version}: exp ${uses(BUILT_IN_EXP)}, log ${uses(BUILT_IN_LOG)}`);
