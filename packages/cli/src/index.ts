#!/usr/bin/env node
import { parseArgs } from 'node:util';
import lock from '../../../kumu.lock.json';
import { collect } from './collect';
import { LIMITS } from '../../../src/shared/protocol';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    url: { type: 'string' }, root: { type: 'string' }, 'dry-run': { type: 'boolean' },
    composer: { type: 'string' }, copyright: { type: 'string' }, company: { type: 'string' },
    'server-commit': { type: 'string' }, 'expected-rev': { type: 'string' },
    help: { type: 'boolean' }, version: { type: 'boolean' },
  } });
  if (values.version) {
    console.log(`kumu-host 0.1.0 (kumu ${lock.commit})`);
  } else if (values.help) {
    console.log('kumu-host push <deck.json> --url <deployUrl> [--root <folder>] [--dry-run] [--composer default|sharp] [--copyright <text>] [--company <text>] [--expected-rev <revision>]\n認証: KUMU_DEPLOY_TOKEN または KUMU_API_KEY。各オプションは KUMU_DEPLOY_URL, KUMU_ROOT, KUMU_COMPOSER, KUMU_COPYRIGHT, KUMU_COMPANY, KUMU_EXPECTED_REV でも指定できます。');
  } else {
    if (positionals.length !== 2 || positionals[0] !== 'push') throw new Error('使い方: kumu-host push <deck.json> --url <deployUrl>（--help で詳細）');
    const url = values.url ?? process.env.KUMU_DEPLOY_URL;
    if (!url) throw new Error('--url または KUMU_DEPLOY_URL に prepare_deploy の deployUrl を指定してください');
    let deployUrl: URL;
    try { deployUrl = new URL(url); } catch { throw new Error('--url は prepare_deploy が返す完全な deployUrl を指定してください'); }
    if (deployUrl.protocol !== 'https:' && !(deployUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(deployUrl.hostname))) throw new Error('--url は HTTPS を指定してください（localhost のみ HTTP 可）');
    if (deployUrl.username || deployUrl.password || deployUrl.search || deployUrl.hash || !/^\/api\/decks\/[a-f0-9-]+\/deploy$/.test(deployUrl.pathname)) throw new Error('--url は prepare_deploy が返す deployUrl を指定してください');
    const token = process.env.KUMU_DEPLOY_TOKEN || process.env.KUMU_API_KEY;
    if (!token) throw new Error('KUMU_DEPLOY_TOKEN または KUMU_API_KEY を設定してください');
    const info = await fetch(new URL('/api/info', deployUrl), { redirect: 'error' });
    if (!info.ok) throw new Error(`サーバー情報を取得できません（HTTP ${info.status}）`);
    const { serverKumuCommit } = await info.json() as { serverKumuCommit: string };
    if (serverKumuCommit !== lock.commit || (values['server-commit'] && values['server-commit'] !== lock.commit)) throw new Error('kumu の commit がサーバーと異なります。prepare_deploy から最新の CLI コマンドを取得してください');
    const composer = values.composer ?? process.env.KUMU_COMPOSER ?? 'default';
    if (composer !== 'default' && composer !== 'sharp') throw new Error('composer は default または sharp を指定してください');
    const bundle = await collect(positionals[1], { composer, copyright: values.copyright ?? process.env.KUMU_COPYRIGHT ?? '', company: values.company ?? process.env.KUMU_COMPANY ?? '' }, values.root ?? process.env.KUMU_ROOT);
    const body = JSON.stringify({ ...bundle, dryRun: values['dry-run'] ?? false, cliKumuCommit: lock.commit, expectedRevId: values['expected-rev'] ?? process.env.KUMU_EXPECTED_REV });
    if (new TextEncoder().encode(body).byteLength > LIMITS.bundleBytes) throw new Error('JSON エンコード後の送信サイズは 4 MB 以下にしてください');
    const response = await fetch(deployUrl, { method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body });
    console.log(JSON.stringify(await response.json(), null, 2));
    if (!response.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
