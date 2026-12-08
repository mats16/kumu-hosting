import { compileDeck, memoryFs, type VirtualFS } from '@mats16/kumu/compile';
import { checkJsonImages, LIMITS, LOCAL_IMAGE_ERROR, validateBundle, validateText, type Bundle, type CompileSettings } from '../shared/protocol';

export function alphaFs(base: VirtualFS): VirtualFS {
  const inspect = (text: string): string => {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return text; }
    checkJsonImages(value);
    return text;
  };
  return {
    ...base,
    readText: p => inspect(base.readText(p)),
    textSource: p => { const src = base.textSource(p); return { file: src.file, read: () => inspect(src.read()) }; },
    readBytes: p => { const text = base.readText(p); validateText(text, p); return new TextEncoder().encode(text); },
  };
}

export async function compileAlpha(entry: string, fs: VirtualFS, options: CompileSettings) {
  const checked = alphaFs(fs);
  let pages = 0;
  const opening = new Set<string>();
  const preflight = (input: unknown, base: string, depth = 0, count = true): void => {
    if (depth > LIMITS.deckDepth) throw new Error('デッキの入れ子は 32 段以内にしてください');
    if (typeof input === 'string') {
      const path = checked.resolve(base, input);
      const identity = checked.identity(path).target;
      if (opening.has(identity)) throw new Error(`デッキが循環参照しています: ${input}`);
      opening.add(identity);
      try {
        let value: unknown;
        try { value = JSON.parse(checked.readText(path)); } catch (error) {
          if (error instanceof SyntaxError) return;
          throw error;
        }
        preflight(value, checked.dirname(path), depth, count);
      } finally { opening.delete(identity); }
      return;
    }
    if (Array.isArray(input)) { for (const child of input) preflight(child, base, depth, count); return; }
    if (!input || typeof input !== 'object') return;
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj.pages) && (obj.kind === 'deck' || !obj.kind)) {
      for (const child of obj.pages) preflight(child, base, depth + 1, count);
    } else {
      if (count && ++pages > LIMITS.pages) throw new Error('ページ数は 1〜100 にしてください');
      if (obj.type === 'spotlight') preflight(obj.base, base, depth, false);
    }
  };
  preflight(entry, checked.cwd());
  const result = await compileDeck(entry, { ...options, fs: checked, logWarnings: false });
  if (result.scene) {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!value || typeof value !== 'object') return;
      const obj = value as Record<string, unknown>;
      if (obj.kind === 'image' && typeof obj.ref === 'string' && !/^https:\/\//i.test(obj.ref)) throw new Error(LOCAL_IMAGE_ERROR);
      Object.values(obj).forEach(visit);
    };
    visit(result.scene);
    if (result.scene.pages.length === 0 || result.scene.pages.length > LIMITS.pages) throw new Error('ページ数は 1〜100 にしてください');
  }
  return result;
}

export async function compileBundle(bundle: Bundle) {
  validateBundle(bundle);
  return compileAlpha(bundle.entry, memoryFs(bundle.files), bundle);
}
