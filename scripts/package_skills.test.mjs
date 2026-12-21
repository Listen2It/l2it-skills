import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { buildZip, descriptionOf } from './package_skills.mjs';

const body = 'hello '.repeat(500);
const entries = () => [
  { name: 'my-skill/SKILL.md', data: Buffer.from(body) },
  { name: 'my-skill/scripts/run.mjs', data: Buffer.from('x') },
];

// Reads the zip back through its central directory, the way an unzip tool does
function readZip(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    const size = zip.readUInt32LE(pos + 20);
    const nameLen = zip.readUInt16LE(pos + 28);
    const local = zip.readUInt32LE(pos + 42);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLen);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files[name] = inflateRawSync(zip.subarray(start, start + size)).toString();
    pos += 46 + nameLen;
  }
  return files;
}

test('descriptionOf reads the front matter and ignores the body', () => {
  const md = '---\nname: x\ndescription: Does a thing.\n---\n\ndescription: not this\n';
  assert.equal(descriptionOf(md), 'Does a thing.');
  assert.equal(descriptionOf('no front matter'), '');
});

test('buildZip is repeatable', () => {
  assert.deepEqual(buildZip(entries()), buildZip(entries()));
});

test('buildZip keeps the skill folder at the top and the contents intact', () => {
  assert.deepEqual(readZip(buildZip(entries())), {
    'my-skill/SKILL.md': body,
    'my-skill/scripts/run.mjs': 'x',
  });
});
