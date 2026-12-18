import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const yaml = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
const start = yaml.indexOf('          release_state() {');
assert.ok(start >= 0);
const script = yaml.slice(start).trimEnd().split('\n').map(line => line.slice(10)).join('\n');
for (const [scenario, status, calls] of [
  ['normal', 0, 1], ['500-created', 0, 1], ['500-missing', 1, 1],
  ['existing', 0, 0], ['conflict', 1, 0], ['query-error', 1, 0],
  ['draft', 1, 0], ['tag-error', 1, 0], ['annotated', 0, 0],
]) {
  test('release: ' + scenario, () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
    try {
      const mock = `set -euo pipefail
tag=v4.2.4
notes=/dev/null
sleep() { :; }
git() {
  case "$SCENARIO" in
    conflict) printf 'wrong\\trefs/tags/v4.2.4\\n'; return 0 ;;
    tag-error) return 128 ;;
    annotated) printf 'object\\trefs/tags/v4.2.4\\nexpected\\trefs/tags/v4.2.4^{}\\n'; return 0 ;;
    existing|draft) printf 'expected\\trefs/tags/v4.2.4\\n'; return 0 ;;
  esac
  if [ -f "$RUNNER_TEMP/created" ]; then printf 'expected\\trefs/tags/v4.2.4\\n'; return 0; fi
  return 2
}
gh() {
  if [ "$1" = api ]; then
    case "$SCENARIO" in
      query-error) echo 'HTTP 500' >&2; return 1 ;;
      draft) echo '{"tag_name":"v4.2.4","draft":true,"prerelease":false,"published_at":null}'; return 0 ;;
    esac
    if [ "$SCENARIO" = existing ] || [ "$SCENARIO" = annotated ] || [ -f "$RUNNER_TEMP/created" ]; then
      echo '{"tag_name":"v4.2.4","draft":false,"prerelease":false,"published_at":"2026-12-17"}'; return 0
    fi
    echo 'HTTP 404' >&2; return 1
  fi
  if [ "$1 $2" != 'release create' ]; then return 99; fi
  echo create >> "$RUNNER_TEMP/calls"
  if [ "$SCENARIO" != 500-missing ]; then touch "$RUNNER_TEMP/created"; fi
  if [ "$SCENARIO" != normal ]; then echo 'HTTP 500' >&2; return 1; fi
}
`;
      writeFileSync(join(dir, 'test.sh'), mock + '\n' + script);
      const env = { ...process.env, SCENARIO: scenario, RUNNER_TEMP: dir, GITHUB_SHA: 'expected', GITHUB_REPOSITORY: 'mock/repo' };
      const result = spawnSync('bash', [join(dir, 'test.sh')], { env, encoding: 'utf8' });
      assert.equal(result.status, status, result.stdout + result.stderr);
      const count = () => { try { return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length; } catch { return 0; } };
      assert.equal(count(), calls);
      if (scenario === '500-created') {
        const rerun = spawnSync('bash', [join(dir, 'test.sh')], { env, encoding: 'utf8' });
        assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
        assert.equal(count(), 1);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
