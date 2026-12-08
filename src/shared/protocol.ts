import { z } from 'zod';

export const LIMITS = { fileBytes: 512 * 1024, bundleBytes: 4 * 1024 * 1024, files: 500, pages: 100, deckDepth: 32, jsonDepth: 64 } as const;
export const visibility = z.enum(['private', 'unlisted', 'public']);
export const slug = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, 'slug は小文字英数字とハイフン、64 文字以内にしてください');
export const prepareInput = z.object({ deckId: z.string().uuid().optional(), slug: slug.optional(), visibility: visibility.optional() }).strict();
export const updateInput = z.object({ slug: slug.optional(), visibility: visibility.optional() }).strict().refine(v => Object.keys(v).length > 0, '変更内容を指定してください');
export const compileOptions = z.object({
  composer: z.enum(['default', 'sharp']).default('default'),
  copyright: z.string().max(1000).default(''),
  company: z.string().max(1000).default(''),
});
export const bundleInput = compileOptions.extend({
  entry: z.string().min(1).max(512),
  files: z.record(z.string(), z.string()),
  assets: z.object({}).strict().optional(),
  dryRun: z.boolean().default(false),
  expectedRevId: z.string().uuid().optional(),
  cliKumuCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(),
}).strict();
export type Bundle = z.infer<typeof bundleInput>;
export type CompileSettings = z.infer<typeof compileOptions>;

export function safePath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !/^[A-Za-z]:/.test(path) && !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

export function validateText(text: string, path: string): void {
  if (new TextEncoder().encode(text).byteLength > LIMITS.fileBytes) throw new Error(`${path}: 1 ファイルは 512 KB 以下にしてください`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)) {
    throw new Error(`${path}: UTF-8 テキストファイルだけ送信できます`);
  }
}

export function validateBundle(bundle: Bundle): void {
  const entries = Object.entries(bundle.files);
  if (!safePath(bundle.entry) || !Object.hasOwn(bundle.files, bundle.entry)) throw new Error('entry は files 内の正規化された相対パスを指定してください');
  if (entries.length === 0 || entries.length > LIMITS.files) throw new Error('ファイル数は 1〜500 にしてください');
  let bytes = 0;
  for (const [path, text] of entries) {
    if (!safePath(path)) throw new Error(`${path}: 絶対パス・..・バックスラッシュ・制御文字は使用できません`);
    validateText(text, path);
    bytes += new TextEncoder().encode(text).byteLength;
  }
  if (bytes > LIMITS.bundleBytes) throw new Error('デッキの合計は 4 MB 以下にしてください');
}

export const LOCAL_IMAGE_ERROR = 'アルファリリースではローカル画像埋め込みはサポート外です。画像を https:// URL で指定してください';

// JSON の拡張子では判別しない。code.src は任意のテキスト拡張子を持てる。
export function checkJsonImages(value: unknown): void {
  const pending = [{ value, depth: 0, inspectImages: true }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth, inspectImages } = pending.pop()!;
    if (++nodes > 50000 || depth > LIMITS.jsonDepth) throw new Error('JSON が複雑すぎます。要素数または入れ子を減らしてください');
    if (!value || typeof value !== 'object') continue;
    const obj = value as Record<string, unknown>;
    if (inspectImages && (obj.type === 'image' || obj.kind === 'image') && typeof obj.src === 'string' && !/^https:\/\//i.test(obj.src)) throw new Error(LOCAL_IMAGE_ERROR);
    if (inspectImages && obj.background && typeof obj.background === 'object' && 'src' in obj.background && typeof obj.background.src === 'string' && !/^https:\/\//i.test(obj.background.src)) throw new Error(LOCAL_IMAGE_ERROR);
    // code.json は表示するデータ。複雑さは検査し、画像参照とは解釈しない。
    for (const [key, item] of Object.entries(obj)) pending.push({ value: item, depth: depth + 1, inspectImages: inspectImages && !(obj.type === 'code' && key === 'json') });
  }
}
