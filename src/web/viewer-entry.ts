import { createRenderer, mountViewer, type SceneDeck } from '@mats16/kumu/viewer';
const root = document.querySelector<HTMLElement>('#viewer')!;
try {
  const response = await fetch(root.dataset.scene!, { cache: 'no-store' });
  if (!response.ok) throw new Error('スライドを取得できません。ログイン状態と公開範囲を確認してください。');
  mountViewer(root, await response.json() as SceneDeck, { renderer: createRenderer({ resolveImage: ref => /^https:\/\//i.test(ref) ? ref : null, resolveIcon: (name, color) => `https://api.iconify.design/${encodeURIComponent(name.replace(':', '/')).replace('%2F', '/')}.svg?color=${encodeURIComponent(color)}` }) });
} catch (error) {
  root.textContent = error instanceof Error ? error.message : 'スライドを表示できません';
  root.setAttribute('role', 'alert');
}
