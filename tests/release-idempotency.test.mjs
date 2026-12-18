import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const yaml = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
const step = yaml.split('      - name: 发布有更新日志的新版本')[1];
const body = step?.split('        run: |\n')[1]?.match(/^(?:          [^\n]*\n|\n)+/)?.[0];
assert.ok(body?.includes('gh release create'));
const script = body.replace(/^          /gm, '');

// 执行工作流的完整 shell 步骤。git / gh 全部替身化，目录只保留本次测试的输入和调用记录。
const mock = String.raw`
sleep() { :; }
git() {
  case "$1" in
    show)
      if [ "$SCENARIO" = unchanged ]; then cat package.json; else echo '{"version":"4.2.3"}'; fi
      return 0 ;;
    show-ref) [[ "$SCENARIO" = local-* ]]; return ;;
    rev-parse)
      [ "$3" = 'refs/tags/v4.2.4^{commit}' ] || return 1
      if [ "$SCENARIO" = local-conflict ]; then echo wrong; else echo expected; fi
      return 0 ;;
    -c) [[ "$*" = *"ls-remote --exit-code origin refs/tags/v4.2.4 refs/tags/v4.2.4^{}" ]] || return 128 ;;
    *) return 128 ;;
  esac
  echo read >> tag-reads
  case "$SCENARIO" in
    conflict) printf 'wrong\trefs/tags/v4.2.4\n'; return 0 ;;
    tag-error) return 128 ;;
    annotated) printf 'object\trefs/tags/v4.2.4\nexpected\trefs/tags/v4.2.4^{}\n'; return 0 ;;
    vanishing-tag) if [ -f queried ]; then return 2; fi ;;
    moved-before) if [ -f queried ]; then printf 'wrong\trefs/tags/v4.2.4\n'; return 0; fi ;;
    moved-after) if [ ! -f created ]; then return 2; else printf 'wrong\trefs/tags/v4.2.4\n'; return 0; fi ;;
    existing|pretagged) ;;
    *) if [ ! -f created ]; then return 2; fi ;;
  esac
  printf 'expected\trefs/tags/v4.2.4\n'
}
gh() {
  if [ "$1 $2" = 'api --paginate' ]; then
    [ "$3" = 'repos/mock/repo/releases?per_page=100' ] || return 1
    case "$SCENARIO" in
      hidden-draft) echo '[]'; echo '[{"tag_name":"v4.2.4","draft":true}]' ;;
      list-error) echo '[]'; return 1 ;;
      list-empty) return 0 ;;
      *) echo '[{"tag_name":"v4.2.3"}]' ;;
    esac
    return 0
  fi
  if [ "$1 $2" = 'api --include' ]; then
    [ "$3" = 'repos/mock/repo/releases/tags/v4.2.4' ] || return 1
    touch queried
    local valid='{"tag_name":"v4.2.4","draft":false,"prerelease":false,"published_at":"2026-12-17T16:04:46Z"}'
    case "$SCENARIO" in
      query-error) echo 'HTTP 500' >&2; return 1 ;;
      forbidden) printf 'HTTP/2.0 403 Forbidden\n\r\n{"message":"HTTP 404"}\n'; return 1 ;;
      missing-body) printf 'HTTP/2.0 404 Not Found\n\r\n'; return 1 ;;
      malformed) printf 'HTTP/2.0 200 OK\n\r\n<html>\n'; return 0 ;;
      empty) return 0 ;;
      draft) printf 'HTTP/2.0 200 OK\n\r\n{"tag_name":"v4.2.4","draft":true,"prerelease":false,"published_at":null}\n'; return 0 ;;
      prerelease) printf 'HTTP/2.0 200 OK\n\r\n%s\n' "$valid" | sed 's/prerelease":false/prerelease":true/'; return 0 ;;
      bad-date) printf 'HTTP/2.0 200 OK\n\r\n%s\n' "$valid" | sed 's/2026-12-17T16:04:46Z//'; return 0 ;;
      wrong-tag) printf 'HTTP/2.0 200 OK\n\r\n%s\n' "$valid" | sed 's/v4.2.4/v4.2.3/'; return 0 ;;
      delayed) if [ -f created ] && [ ! -f retry ]; then touch retry; printf 'HTTP/2.0 502 Bad Gateway\n\r\n'; return 1; fi ;;
    esac
    if [[ "$SCENARIO" = existing || "$SCENARIO" = annotated || "$SCENARIO" = orphan || -f created ]]; then
      printf 'HTTP/2.0 200 OK\nContent-Type: application/json\r\n\r\n%s\n' "$valid"; return 0
    fi
    printf 'HTTP/2.0 404 Not Found\nContent-Type: application/json\r\n\r\n{"message":"Not Found","status":"404"}\n'
    echo 'gh: Not Found (HTTP 404)' >&2; return 1
  fi
  [ "$1 $2" = 'release create' ] || return 99
  echo "$*" >> calls
  if [[ "$SCENARIO" != 500-missing && "$SCENARIO" != success-missing ]]; then touch created; fi
  if [[ "$SCENARIO" = 500-* ]]; then echo 'HTTP 500' >&2; return 1; fi
  return 0
}
`;

for (const [scenario, status, calls] of [
  ['normal', 0, 1], ['500-created', 0, 1], ['500-missing', 1, 1],
  ['success-missing', 1, 1], ['delayed', 0, 1], ['pretagged', 0, 1],
  ['existing', 0, 0], ['unchanged', 0, 0], ['annotated', 0, 0],
  ['moved-after', 1, 1],
  ...['conflict', 'query-error', 'draft', 'tag-error', 'prerelease', 'hidden-draft',
    'list-error', 'list-empty', 'local-conflict', 'local-removed', 'orphan',
    'vanishing-tag', 'moved-before', 'forbidden', 'empty', 'malformed', 'missing-body',
    'bad-date', 'wrong-tag'].map(scenario => [scenario, 1, 0]),
]) {
  test('release: ' + scenario, () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-test-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"version":"4.2.4"}');
      writeFileSync(join(dir, 'CHANGELOG.md'), '## v4.2.4\n\nTest release\n');
      writeFileSync(join(dir, 'test.sh'), mock + '\n' + script);
      const env = { PATH: process.env.PATH, SCENARIO: scenario, RUNNER_TEMP: dir,
        PREVIOUS_SHA: 'before', GITHUB_SHA: 'expected', GITHUB_REPOSITORY: 'mock/repo' };
      const run = () => spawnSync('bash', ['test.sh'], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
      const read = path => {
        try { return readFileSync(join(dir, path), 'utf8').trim().split('\n'); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      };
      const result = run();
      assert.equal(result.status, status, result.stdout + result.stderr);
      assert.equal(read('calls').length, calls);
      if (calls) {
        const [call] = read('calls');
        assert.match(call, /^release create v4\.2\.4 (?:--verify-tag )?--repo mock\/repo --target expected /);
        assert.equal(call.includes('--verify-tag'), scenario === 'pretagged');
      }
      if (scenario === 'unchanged') assert.deepEqual(read('tag-reads'), []);
      if (scenario === '500-created') {
        assert.match(result.stdout, /::warning::创建响应异常/);
        const rerun = run();
        assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
        assert.equal(read('calls').length, 1);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
