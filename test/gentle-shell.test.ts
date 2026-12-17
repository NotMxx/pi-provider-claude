// Where gentle-pi keeps its config, as the extension finds it (a mirror of gentle-pi's resolveGentlePiConfigHome).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { gentleConfigHome } from '../src/gentle-shell.ts';

const HOME = '/home/owner';
// Joined with this system's separator, as the code joins it (Windows writes `\`).
const DEFAULT = join(HOME, '.pi', 'gentle-ai');

test('the config home is the bundled prefix\'s, then GENTLE_PI_CONFIG_HOME, then the launcher\'s marker, then ~/.pi/gentle-ai', () => {
  const all = { GENTLE_SHELL_PREFIX: '/opt/gs', GENTLE_PI_CONFIG_HOME: '/cfg', GENTLE_SHELL_CONFIG_HOME: '/marker' };
  assert.equal(gentleConfigHome(all, HOME), join('/opt/gs', 'config', 'gentle-ai'));
  assert.equal(gentleConfigHome({ GENTLE_PI_CONFIG_HOME: '/cfg', GENTLE_SHELL_CONFIG_HOME: '/marker' }, HOME), '/cfg');
  assert.equal(gentleConfigHome({ GENTLE_SHELL_CONFIG_HOME: '/marker' }, HOME), '/marker');
  assert.equal(gentleConfigHome({}, HOME), DEFAULT);
});

test('empty values count as unset, and a prefix or marker that is not absolute is ignored', () => {
  assert.equal(gentleConfigHome({ GENTLE_SHELL_PREFIX: '', GENTLE_PI_CONFIG_HOME: '', GENTLE_SHELL_CONFIG_HOME: '' }, HOME), DEFAULT);
  assert.equal(gentleConfigHome({ GENTLE_SHELL_PREFIX: 'rel/gs', GENTLE_SHELL_CONFIG_HOME: 'rel' }, HOME), DEFAULT);
});
