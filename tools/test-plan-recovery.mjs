import assert from 'node:assert/strict';
import {resolvePlanDraft} from '../lib/plan-recovery.ts';

const date = '2026-10-19';
const other = {'2026-10-20': ['another']};
const draft = Object.freeze({...other, [date]: ['old']});
const accepted = resolvePlanDraft(draft, date, 'remote', ['server']);
assert.deepEqual(accepted, other);
assert.deepEqual(accepted[date] ?? ['later'], ['later']);
assert.deepEqual(resolvePlanDraft({[date]: []}, date, 'remote', []), {});
assert.deepEqual(resolvePlanDraft(other, date, 'remote', []), other);
assert.deepEqual(resolvePlanDraft(draft, date, 'local', []), {...other, [date]: []});
assert.deepEqual(draft[date], ['old']);
console.log('PASS: weekly plan recovery preserves only unresolved edits');
