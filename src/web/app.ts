import { createAuthClient } from 'better-auth/client';
import { oauthProviderClient } from '@better-auth/oauth-provider/client';

const auth = createAuthClient({ plugins: [oauthProviderClient()] });
const root = document.querySelector<HTMLElement>('#app')!;
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}
const notice = element('p', '', 'notice');
notice.setAttribute('role', 'status');
function showError(error: unknown) { notice.textContent = error instanceof Error ? error.message : '処理できませんでした'; notice.setAttribute('role', 'alert'); }
async function request<T = Record<string, unknown>>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, credentials: 'same-origin', headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json() as T & { error?: string; message?: string };
  if (!response.ok) throw new Error(data.error ?? data.message ?? `HTTP ${response.status}`);
  return data;
}
function button(text: string, action: () => Promise<void>, kind = ''): HTMLButtonElement {
  const b = element('button', text, kind);
  b.type = 'button';
  b.addEventListener('click', async () => {
    b.disabled = true; notice.textContent = '';
    try { await action(); } catch (error) { showError(error); }
    finally { b.disabled = false; }
  });
  return b;
}
function field(label: string, type: string, name: string): { label: HTMLLabelElement; input: HTMLInputElement } {
  const wrapper = element('label', label);
  const input = element('input'); input.type = type; input.name = name; input.required = true;
  if (type === 'password') { input.minLength = 8; input.autocomplete = 'current-password'; }
  if (type === 'email') input.autocomplete = 'email';
  wrapper.append(input); return { label: wrapper, input };
}

async function login(): Promise<void> {
  const box = element('section', '', 'auth-panel');
  box.append(element('p', 'YOUR NEXT DECK', 'eyebrow'), element('h1', '伝わるスライドを、\nひとつの URL に。'), element('p', 'kumu でつくったスライドを公開・管理できます。', 'muted'));
  if (root.dataset.github === 'true') box.append(button('GitHub でログイン', async () => {
    const r = await auth.signIn.social({ provider: 'github', callbackURL: '/app' });
    if (r.error) throw new Error(r.error.message);
  }, 'primary'));
  const form = element('form');
  const email = field('メールアドレス', 'email', 'email');
  const password = field('パスワード', 'password', 'password');
  const submit = element('button', 'ログイン', 'primary'); submit.type = 'submit';
  form.append(email.label, password.label, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault(); submit.disabled = true;
    try {
      const result = await auth.signIn.email({ email: email.input.value, password: password.input.value });
      if (result.error) throw new Error(result.error.message);
      location.assign(result.data?.url ?? '/app');
    } catch (error) { showError(error); } finally { submit.disabled = false; }
  });
  box.append(form);
  if (root.dataset.signup === 'true') box.append(button('ローカル検証用アカウントを作成', async () => {
    if (!form.reportValidity()) return;
    const result = await auth.signUp.email({ email: email.input.value, password: password.input.value, name: email.input.value.split('@')[0] });
    if (result.error) throw new Error(result.error.message);
    const redirect = result.data && 'url' in result.data ? result.data.url : null;
    location.assign(typeof redirect === 'string' ? redirect : '/app');
  }));
  box.append(notice); root.replaceChildren(box);
}

async function consent(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const clientId = params.get('client_id') ?? '';
  const client = await request<{ client_name?: string }>('/api/auth/oauth2/public-client?client_id=' + encodeURIComponent(clientId));
  const box = element('section', '', 'auth-panel');
  box.append(element('p', 'CONNECT VIA MCP', 'eyebrow'), element('h1', 'デッキへのアクセスを許可'), element('h2', client.client_name ?? clientId), element('p', `クライアント ID: ${clientId}`, 'muted'), element('p', 'このアプリは、あなたのすべてのデッキを作成・閲覧・変更・削除できます。'));
  if ((params.get('scope') ?? '').includes('offline_access')) box.append(element('p', '継続的な接続も要求されています。', 'muted'));
  box.append(element('p', `戻り先: ${params.get('redirect_uri') ?? ''}`, 'muted'));
  const choose = async (accept: boolean) => {
    const result = await auth.oauth2.consent({ accept });
    if (result.error) throw new Error(result.error.message);
    if (result.data?.url) location.assign(result.data.url);
  };
  box.append(button('接続を許可', () => choose(true), 'primary'), button('キャンセル', () => choose(false)), notice);
  root.replaceChildren(box);
}

type Deck = { deckId: string; slug: string; title: string; visibility: string; pageCount: number; url: string; updatedAt: number };
async function dashboard(): Promise<void> {
  const intro = element('div', '', 'intro');
  const heading = element('div'); heading.append(element('p', 'YOUR WORKSPACE', 'eyebrow'), element('h1', 'デッキ'));
  intro.append(heading, button('ログアウト', async () => { await auth.signOut(); location.assign('/login'); }));
  const guide = element('section', '', 'guide');
  guide.append(element('h2', 'MCP から公開する'), element('p', 'エージェントに MCP サーバーを接続し、ローカルで作成した deck.json をデプロイします。'));
  const endpoint = element('code', `${location.origin}/mcp`);
  guide.append(endpoint, element('p', 'OAuth でログイン、または下で発行する API Key を Bearer 認証に使えます。', 'muted'));
  const list = element('div', '', 'deck-list');
  const keysPanel = element('section', '', 'keys-panel');
  keysPanel.append(element('h2', 'API Key'), element('p', 'キーは 30 日で期限切れになります。発行時に一度だけ表示します。', 'muted'));
  const keyName = field('キーの名前', 'text', 'key-name'); keyName.input.placeholder = 'My agent'; keyName.input.maxLength = 100;
  const secret = element('textarea'); secret.readOnly = true; secret.hidden = true; secret.setAttribute('aria-label', '新しい API Key');
  keysPanel.append(keyName.label, button('キーを発行', async () => {
    if (!keyName.input.reportValidity()) return;
    const result = await request<{ key: string }>('/api/keys', 'POST', { name: keyName.input.value });
    secret.value = result.key; secret.hidden = false; secret.focus(); secret.select();
    await loadKeys();
  }), secret);
  const keysList = element('div'); keysPanel.append(keysList);
  const loadKeys = async () => {
    const result = await request<{ apiKeys: { id: string; name: string; start: string; expiresAt: string | null }[] }>('/api/keys');
    keysList.replaceChildren();
    for (const key of result.apiKeys) {
      const row = element('div', '', 'key-row');
      row.append(element('span', `${key.name ?? 'API Key'} · ${key.start ?? ''}…`), button('失効', async () => {
        if (!confirm(`「${key.name}」を失効させますか？`)) return;
        await request(`/api/keys/${key.id}`, 'DELETE'); await loadKeys();
      }, 'danger'));
      keysList.append(row);
    }
  };
  root.replaceChildren(intro, notice, guide, list, keysPanel);
  const loadDecks = async (offset = 0) => {
    const result = await request<{ decks: Deck[]; nextOffset: number | null }>(`/api/decks?offset=${offset}`);
    if (!offset) list.replaceChildren();
    if (!offset && !result.decks.length) list.append(element('p', 'まだデッキがありません。MCP の kumu_prepare_deploy から始めましょう。', 'empty'));
    for (const deck of result.decks) {
      const card = element('article', '', 'deck-card');
      const link = element('a', deck.title || '無題のデッキ'); link.href = deck.url;
      const title = element('h2'); title.append(link);
      card.append(title, element('p', `${deck.pageCount} ページ · ${new Date(deck.updatedAt).toLocaleString('ja-JP')}`, 'muted'));
      const slugField = field('公開 URL の末尾', 'text', `slug-${deck.deckId}`); slugField.input.value = deck.slug;
      const scopeLabel = element('label', '公開範囲');
      const scope = element('select');
      for (const [value, label] of [['private', '自分のみ'], ['unlisted', 'URL を知る全員'], ['public', '公開']]) { const option = element('option', label); option.value = value; scope.append(option); }
      scope.value = deck.visibility; scopeLabel.append(scope);
      const controls = element('div', '', 'controls');
      controls.append(slugField.label, scopeLabel, button('保存', async () => {
        if (!slugField.input.reportValidity()) return;
        await request(`/api/decks/${deck.deckId}`, 'PATCH', { slug: slugField.input.value, visibility: scope.value }); await loadDecks(); notice.textContent = '共有設定を保存しました';
      }), button('削除', async () => {
        if (!confirm(`「${deck.title}」と全リビジョンを削除しますか？元に戻せません。`)) return;
        await request(`/api/decks/${deck.deckId}`, 'DELETE'); await loadDecks(); notice.textContent = 'デッキを削除しました';
      }, 'danger'));
      card.append(controls); list.append(card);
    }
    if (result.nextOffset !== null) {
      const next = button('さらに読み込む', async () => { next.remove(); await loadDecks(result.nextOffset!); }); list.append(next);
    }
  };
  await Promise.all([loadDecks(), loadKeys()]);
}

try {
  if (root.dataset.screen === 'login') await login();
  else if (root.dataset.screen === 'consent') await consent();
  else await dashboard();
} catch (error) { root.append(notice); showError(error); }
