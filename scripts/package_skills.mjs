// Zips each folder in skills/ for upload to Claude (Settings > Capabilities > Skills).
// The skill folder is the top level inside the zip. Test files are left out.
import { crc32, deflateRawSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_DESCRIPTION = 200; // the web app rejects longer skill descriptions
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // fixed so the same input gives the same zip
const DOS_TIME = 0;

export function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, packed);

    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt16LE(DOS_TIME, 12);
    head.writeUInt16LE(DOS_DATE, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, nameBuf);

    offset += local.length + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

export function descriptionOf(skillMd) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd);
  const line = front?.[1].split(/\r?\n/).find((l) => l.startsWith('description:'));
  return line ? line.slice('description:'.length).trim() : '';
}

function filesIn(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...filesIn(full));
    else if (!name.endsWith('.test.mjs')) out.push(full);
  }
  return out;
}

function packageSkills(skillsDir, outDir) {
  mkdirSync(outDir, { recursive: true });
  const skills = readdirSync(skillsDir).filter((n) => statSync(join(skillsDir, n)).isDirectory());
  for (const skill of skills) {
    const root = join(skillsDir, skill);
    const description = descriptionOf(readFileSync(join(root, 'SKILL.md'), 'utf8'));
    if (!description || description.length > MAX_DESCRIPTION) {
      throw new Error(
        `${skill}: description must be 1 to ${MAX_DESCRIPTION} characters, is ${description.length}`
      );
    }
    const entries = filesIn(root).map((file) => ({
      name: `${skill}/${relative(root, file).split(sep).join('/')}`,
      data: readFileSync(file),
    }));
    const target = join(outDir, `${skill}.zip`);
    writeFileSync(target, buildZip(entries));
    console.log(`${target} (${entries.length} files)`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  packageSkills(join(repo, 'skills'), join(repo, 'dist', 'skills'));
}
