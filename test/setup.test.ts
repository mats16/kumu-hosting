import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('空白と日本語を含む新規 checkout でも upstream を同じパスに準備する', () => {
  const temp = mkdtempSync(join(tmpdir(), 'kumu-setup-'));
  try {
    const source = join(temp, 'source'), root = join(temp, 'hosting 日本語'), bin = join(temp, 'bin');
    for (const dir of [source, join(root, 'scripts'), bin]) mkdirSync(dir, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    writeFileSync(join(source, 'package.json'), '{}');
    git('add', 'package.json');
    git('-c', 'user.name=Setup Test', '-c', 'user.email=setup@example.com', 'commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    writeFileSync(join(root, 'kumu.lock.json'), JSON.stringify({ repository: source, commit, bun: '1.4.5' }));
    copyFileSync('scripts/prepare-kumu.mjs', join(root, 'scripts/prepare-kumu.mjs'));
    const calls = join(temp, 'bun-calls');
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.4.5; else printf "%s\\n" "$*" >> "$SETUP_TEST_CALLS"; fi\n', { mode: 0o755 });
    execFileSync(process.execPath, ['scripts/prepare-kumu.mjs'], { cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SETUP_TEST_CALLS: calls }, stdio: 'pipe' });
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(root, 'vendor/kumu'), encoding: 'utf8' }).trim()).toBe(commit);
    expect(readFileSync(calls, 'utf8')).toBe('install --frozen-lockfile\nrun build:npm\n');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
