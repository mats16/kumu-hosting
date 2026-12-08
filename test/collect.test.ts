import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from '../packages/cli/src/collect';
import { LIMITS } from '../src/shared/protocol';

const options = { composer: 'default' as const, copyright: '', company: '' };
let dir: string;
const json = (path: string, value: unknown) => writeFileSync(join(dir, path), JSON.stringify(value));
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kumu-collect-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('必要ファイルの収集', () => {
  it('入れ子・任意拡張子の code.src・フォルダ外テーマを root 内で収集する', async () => {
    mkdirSync(join(dir, 'slides')); mkdirSync(join(dir, 'code'));
    copyFileSync('vendor/kumu/packages/slides-core/themes/white.json', join(dir, 'theme.json'));
    json('slides/deck.json', { apiVersion: 'slides/v1', kind: 'deck', name: '収集', theme_file: '../theme.json', pages: ['nested.json'] });
    json('slides/nested.json', { apiVersion: 'slides/v1', kind: 'deck', name: '入れ子', theme_file: '../missing.json', pages: ['page.json'] });
    json('slides/page.json', { apiVersion: 'slides/v1', kind: 'page', kicker: 'CODE', title: 'コード', body: [{ type: 'code', src: '../code/example.custom' }] });
    writeFileSync(join(dir, 'code/example.custom'), 'SELECT 1;\n');
    writeFileSync(join(dir, 'unrelated.txt'), '送信しない');
    const result = await collect(join(dir, 'slides/deck.json'), options, dir);
    expect(result.entry).toBe('slides/deck.json');
    expect(Object.keys(result.files).sort()).toEqual(['code/example.custom', 'slides/deck.json', 'slides/nested.json', 'slides/page.json', 'theme.json']);
    expect(result.files['code/example.custom']).toBe('SELECT 1;\n');
  });

  it('root 外の参照とシンボリックリンクの脱出を拒否する', async () => {
    mkdirSync(join(dir, 'slides'));
    json('outside.json', { apiVersion: 'slides/v1', kind: 'page', type: 'cover', title: '外' });
    json('slides/deck.json', { apiVersion: 'slides/v1', kind: 'deck', name: '境界', theme_name: 'white', pages: ['../outside.json'] });
    await expect(collect(join(dir, 'slides/deck.json'), options)).rejects.toThrow('収集範囲の外');
    symlinkSync(join(dir, 'outside.json'), join(dir, 'slides/link.json'));
    json('slides/deck.json', { apiVersion: 'slides/v1', kind: 'deck', name: '境界', theme_name: 'white', pages: ['link.json'] });
    await expect(collect(join(dir, 'slides/deck.json'), options)).rejects.toThrow('収集範囲の外');
  });

  it('実在しないローカル画像も送信前に明示エラーにする', async () => {
    json('deck.json', { apiVersion: 'slides/v1', kind: 'deck', theme_name: 'white', pages: [{ apiVersion: 'slides/v1', kind: 'page', title: '画像', body: [{ type: 'image', src: 'missing.png', h: 2 }] }] });
    await expect(collect(join(dir, 'deck.json'), options)).rejects.toThrow('ローカル画像埋め込みはサポート外');
  });

  it('不正 UTF-8 の code.src を置換せず拒否する', async () => {
    json('deck.json', { apiVersion: 'slides/v1', kind: 'deck', theme_name: 'white', pages: [{ apiVersion: 'slides/v1', kind: 'page', title: 'コード', body: [{ type: 'code', src: 'bad.txt' }] }] });
    writeFileSync(join(dir, 'bad.txt'), Buffer.from([0xff, 0xfe, 0xff]));
    await expect(collect(join(dir, 'deck.json'), options)).rejects.toThrow();
  });

  it('code.json の画像サンプルはデータとして扱い、複雑さの制限は保つ', async () => {
    const sample = { type: 'image', src: 'sample.png', nested: { kind: 'image', src: 'other.png', background: { src: 'background.png' } } };
    json('deck.json', { apiVersion: 'slides/v1', kind: 'deck', name: 'JSON example', theme_name: 'white', pages: ['page.json'] });
    const page = (value: unknown) => ({ apiVersion: 'slides/v1', kind: 'page', title: 'JSON example', body: [{ type: 'code', json: value }] });
    json('page.json', page(sample));
    const result = await collect(join(dir, 'deck.json'), options);
    expect(Object.keys(result.files).sort()).toEqual(['deck.json', 'page.json']);
    let deep: unknown = sample;
    for (let i = 0; i <= LIMITS.jsonDepth; i++) deep = { value: deep };
    json('page.json', page(deep));
    await expect(collect(join(dir, 'deck.json'), options)).rejects.toThrow('JSON が複雑すぎます');
  });

  it('ファイル参照の 32 段は spotlight も許可し、33 段と循環は拒否する', async () => {
    const page = { apiVersion: 'slides/v1', kind: 'page', title: 'Depth', body: [{ type: 'text', id: 'target', text: 'Hello' }] };
    const deck = (child: unknown) => ({ apiVersion: 'slides/v1', kind: 'deck', name: 'Depth', theme_name: 'white', pages: [child] });
    json('page.json', page);
    json('spotlight.json', { apiVersion: 'slides/v1', kind: 'page', type: 'spotlight', base: 'page.json', focus: ['target'] });
    for (let i = 0; i < 32; i++) json(`deck-${i}.json`, deck(i === 31 ? 'spotlight.json' : `deck-${i + 1}.json`));
    expect(Object.keys((await collect(join(dir, 'deck-0.json'), options)).files)).toHaveLength(34);
    json('deck-31.json', deck('extra.json')); json('extra.json', deck('page.json'));
    await expect(collect(join(dir, 'deck-0.json'), options)).rejects.toThrow('32 段');

    json('deck-0.json', deck('deck-1.json')); json('deck-1.json', deck('deck-0.json'));
    await expect(collect(join(dir, 'deck-0.json'), options)).rejects.toThrow('循環参照');
  });
});
