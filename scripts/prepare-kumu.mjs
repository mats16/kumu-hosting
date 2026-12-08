import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const lock = JSON.parse(readFileSync(new URL('../kumu.lock.json', import.meta.url), 'utf8'));
const root = new URL('../vendor/kumu/', import.meta.url);
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
if (!existsSync(root)) run('git', ['clone', '--no-checkout', '--depth=1', lock.repository, fileURLToPath(root)]);
const current = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (current !== lock.commit) {
  run('git', ['fetch', '--depth=1', 'origin', lock.commit], root);
}
run('git', ['checkout', '--detach', lock.commit], root);
const bun = execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim();
if (bun !== lock.bun) throw new Error(`kumu のビルドには Bun ${lock.bun} が必要です（現在 ${bun}）`);
run('bun', ['install', '--frozen-lockfile'], root);
run('bun', ['run', 'build:npm'], root);
