import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { trackingFs, type VirtualFS } from '@mats16/kumu/compile';
import { compileAlpha, compileBundle } from '../../../src/kumu/compile';
import { LIMITS, validateText, type Bundle, type CompileSettings } from '../../../src/shared/protocol';

export async function collect(entryPath: string, options: CompileSettings, rootPath = dirname(resolve(entryPath))): Promise<Bundle> {
  const root = resolve(rootPath), realRoot = realpathSync(rootPath);
  const texts = new Map<string, string>();
  let totalBytes = 0;
  const boundary = (path: string): string => {
    const absolute = resolve(path);
    const contained = (p: string, base: string) => { const r = relative(base, p); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
    if (!contained(absolute, root) || (existsSync(absolute) && !contained(realpathSync(absolute), realRoot))) throw new Error(`${path}: 収集範囲の外です。共通の親フォルダを --root で指定してください（シンボリックリンク先も範囲内にしてください）`);
    return absolute;
  };
  const readText = (path: string): string => {
    path = boundary(path);
    const cached = texts.get(path);
    if (cached !== undefined) return cached;
    if (statSync(path).size > LIMITS.fileBytes) throw new Error(`${path}: 1 ファイルは 512 KB 以下にしてください`);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(readFileSync(path));
    validateText(text, path);
    totalBytes += new TextEncoder().encode(text).byteLength;
    if (totalBytes > LIMITS.bundleBytes || texts.size >= LIMITS.files) throw new Error('デッキの合計は 4 MB、ファイル数は 500 以下にしてください');
    texts.set(path, text);
    return text;
  };
  const fs: VirtualFS = {
    cwd: () => root, resolve: (...p) => resolve(root, ...p), join, dirname, basename, isAbsolute,
    exists: p => { boundary(p); return existsSync(p) && statSync(p).isFile(); },
    readText, readBytes: p => { boundary(p); return readFileSync(p); },
    textSource: p => ({ file: p, read: () => readText(p) }),
    identity: p => ({ entry: boundary(p), target: realpathSync(p) }),
  };
  const attempted = new Set<string>();
  const entry = boundary(resolve(entryPath));
  const result = await compileAlpha(entry, trackingFs(fs, attempted), options);
  if (!result.scene || result.diagnostics.some(d => d.severity === 'error')) throw new Error(JSON.stringify(result.diagnostics, null, 2));
  const files: Record<string, string> = Object.create(null);
  for (const path of attempted) {
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    files[relative(root, boundary(path)).split(sep).join('/')] = readText(path);
  }
  const bundle: Bundle = { entry: relative(root, entry).split(sep).join('/'), files, dryRun: false, ...options };
  // 仮想 FS で再現できない絶対参照を、アップロードする前に検出する。
  const replay = await compileBundle(bundle);
  if (!replay.scene) throw new Error(`サーバーで解決できない参照があります。JSON 内は相対パスで指定してください。\n${JSON.stringify(replay.diagnostics, null, 2)}`);
  return bundle;
}
