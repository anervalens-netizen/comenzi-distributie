import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { parameter, pgCell, validatePgFields, events, canonicalJson, identifier } from './business_pg_wire.mjs';

await test('explicit int8/real/text/bytea encodings retain all bits and do not change pg parsers', () => {
  const integer = { name: 'counter', affinity: 'integer', nullable: true };
  for (const value of ['0', '-9223372036854775808', '9223372036854775807']) {
    assert.equal(parameter(['i', value], integer), value);
    assert.deepEqual(pgCell(value, integer, 20), ['i', value]);
  }
  const real = { name: 'ratio', affinity: 'real', nullable: false };
  assert.equal(parameter(['r', '8000000000000000'], real), '-0');
  assert.deepEqual(pgCell(-0, real, 701), ['r', '8000000000000000']);
  const text = { name: 'name', affinity: 'text', nullable: false };
  const original = '001\né😀\ufffd';
  assert.equal(parameter(['t', Buffer.from(original).toString('base64')], text), original);
  assert.deepEqual(pgCell(original, text, 25), ['t', Buffer.from(original).toString('base64')]);
  const blob = { name: 'raw', affinity: 'blob', nullable: false };
  assert.deepEqual(parameter(['b', 'AP8='], blob), Buffer.from([0, 255]));
  assert.deepEqual(pgCell(Buffer.from([0, 255]), blob, 17), ['b', 'AP8=']);
});

await test('wrong storage types, noncanonical payloads and unsafe parser values refuse', () => {
  const integer = { name: 'n', affinity: 'integer', nullable: false };
  for (const value of ['01', '+1', '-0', '9223372036854775808', '1.0']) assert.throws(() => parameter(['i', value], integer));
  assert.throws(() => pgCell(9007199254740992, integer, 20));
  assert.throws(() => parameter(['n'], integer));
  assert.throws(() => parameter(['t', 'YQ=='], integer));
  assert.throws(() => parameter(['t', '/w=='], { affinity: 'text' }));
  assert.throws(() => parameter(['t', 'AA=='], { affinity: 'text' }));
  assert.throws(() => parameter(['b', 'YQ==\n'], { affinity: 'blob' }));
  assert.throws(() => parameter(['r', '7ff8000000000000'], { affinity: 'real' }));
  validatePgFields([{ name: 'n', dataTypeID: 20 }], [integer]);
  assert.throws(() => validatePgFields([{ name: 'n', dataTypeID: 1700 }], [integer]));
  assert.throws(() => validatePgFields([{ name: 'foreign', dataTypeID: 20 }], [integer]));
  assert.throws(() => identifier('table; DROP SCHEMA application'));
});

await test('chunk framing is exact and rejects incomplete UTF8/JSON payloads', async () => {
  const raw = Buffer.from('{"kind":"begin"}\n{"kind":"end"}\n');
  const result = [];
  for await (const event of events(Readable.from([raw.subarray(0, 5), raw.subarray(5, 19), raw.subarray(19)]))) result.push(event);
  assert.deepEqual(result, [{ kind: 'begin' }, { kind: 'end' }]);
  await assert.rejects(async () => { for await (const event of events(Readable.from([Buffer.from('{}')]))) void event; });
  await assert.rejects(async () => { for await (const event of events(Readable.from([Buffer.from([123, 34, 255, 34, 58, 49, 125, 10])]))) void event; });
  assert.equal(canonicalJson({ z: ['é', 4], a: false }), '{"a":false,"z":["é",4]}');
});
