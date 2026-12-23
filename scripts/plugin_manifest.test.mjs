import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (file) => JSON.parse(readFileSync(path.join(repo, file), 'utf8'));
const plugin = json('.claude-plugin/plugin.json');
const marketplace = json('.claude-plugin/marketplace.json');

// Claude Code only offers an update when the plugin's version changes, so a release that forgets
// to bump it never reaches people who installed from the marketplace
test('the plugin version is the package version, so one bump covers both', () => {
  assert.equal(plugin.version, json('package.json').version);
});

test('the marketplace lists this repo as the plugin, under the plugin name', () => {
  assert.deepEqual(
    marketplace.plugins.map((p) => [p.name, p.source]),
    [[plugin.name, './']]
  );
});

test('every skill folder is a skill the plugin will pick up', () => {
  const skills = readdirSync(path.join(repo, 'skills'));
  for (const skill of skills) {
    const head = readFileSync(path.join(repo, 'skills', skill, 'SKILL.md'), 'utf8').split('\n', 3);
    assert.equal(head[1], `name: ${skill}`, `${skill}/SKILL.md names itself`);
  }
});
