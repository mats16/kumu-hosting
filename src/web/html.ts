import assets from '../generated/assets.json';

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
export function page(title: string, body: string, script = assets.app, indexable = false): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · kumu</title>${indexable ? '' : '<meta name="robots" content="noindex,nofollow">'}<link rel="stylesheet" href="${assets.css}"><script type="module" src="${script}"></script></head><body>${body}</body></html>`;
}

export function appPage(screen: 'login' | 'app' | 'consent', github: boolean, signup: boolean): string {
  return page(screen === 'login' ? 'ログイン' : screen === 'consent' ? '接続を許可' : 'デッキ', `<header><a class="brand" href="/">kumu<span>hosting</span></a><span class="badge">alpha</span></header><main id="app" data-screen="${screen}" data-github="${github}" data-signup="${signup}"><p role="status">読み込んでいます…</p></main><noscript>JavaScript を有効にしてください。</noscript><footer>JSON でつくり、URL で届ける。</footer>`);
}
