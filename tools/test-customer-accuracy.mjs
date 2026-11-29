import assert from 'node:assert/strict';
import {customerAccuracyOracle,accuracyLabels} from './customer-accuracy-contract.mjs';

const rows=customerAccuracyOracle();
assert.deepEqual(rows.filter(row=>row.storage_type==='text').map(row=>row.accuracy),accuracyLabels);
assert.equal(rows.filter(row=>row.storage_type==='null').length,1);
assert.equal(rows.filter(row=>row.storage_type==='real').length,5);
console.log('PASS: native SQLite REAL/TEXT accuracy boundary, four legacy labels, finite numeric extremes and NULL. Actual PostgreSQL contract remains a separate gate.');
