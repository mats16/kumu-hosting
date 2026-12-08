import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js';
import { z } from 'zod';
import type { AppBindings } from '../env';
import { deleteDeck, getDeck, listDecks, prepareDeploy, updateDeck } from '../db/decks';
import { prepareInput, updateInput, visibility, slug } from '../shared/protocol';
import { HTTPException } from 'hono/http-exception';

export async function handleMcp(env: AppBindings, request: Request, owner: string): Promise<Response> {
  if (request.method === 'GET') return new Response('このサーバーは stateless MCP です。POST を使用してください', { status: 405, headers: { allow: 'POST, DELETE' } });
  const server = new McpServer({ name: 'kumu-hosting', version: '0.1.0' }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator(), maxToolInputElements: 32, instructions: 'kumu CLI でローカル制作・lint・html/serve の確認後、kumu_prepare_deploy のコマンドでデプロイしてください。ファイル本文は MCP に送らず、プッシュ CLI が収集します。アルファ版はローカル画像非対応です。' });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      const result = await fn();
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: error instanceof HTTPException || error instanceof z.ZodError ? error.message : '処理できませんでした。slug の重複やクォータを確認して再実行してください' }] };
    }
  };
  server.registerTool('kumu_prepare_deploy', {
    description: '短期デプロイトークンと実行コマンドを発行します。deckId 省略は新規作成。新規の既定公開範囲は private。更新時の slug と公開範囲は update_deck で変更します。トークンは 10 分・本番 1 回、dry-run では消費しません。',
    inputSchema: { deckId: z.string().uuid().optional(), slug: slug.optional(), visibility: visibility.optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, input => run(() => prepareDeploy(env, owner, prepareInput.parse(input))));
  server.registerTool('kumu_list_decks', {
    description: '自分のデッキを新しい順に最大 50 件返します。nextOffset があれば続きがあります。',
    inputSchema: { offset: z.number().int().min(0).max(10000).default(0) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => run(() => listDecks(env, owner, input.offset)));
  server.registerTool('kumu_get_deck', {
    description: '自分のデッキのメタデータ、URL、現在の版、最新の診断結果を返します。', inputSchema: { deckId: z.string().uuid() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => run(() => getDeck(env, owner, input.deckId)));
  server.registerTool('kumu_update_deck', {
    description: '自分のデッキの slug または公開範囲を変更します。unlisted は URL を知る全員が閲覧できます。private に戻した後も、閲覧者が保存した内容までは回収できません。',
    inputSchema: { deckId: z.string().uuid(), slug: slug.optional(), visibility: visibility.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ deckId, ...input }) => run(() => updateDeck(env, owner, deckId, updateInput.parse(input))));
  server.registerTool('kumu_delete_deck', {
    description: '自分のデッキと全リビジョンのメタデータを削除して配信を停止します。元に戻せません。R2 オブジェクトは GC 対象になります。', inputSchema: { deckId: z.string().uuid() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, input => run(() => deleteDeck(env, owner, input.deckId)));
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try { return await transport.handleRequest(request); }
  finally { await server.close(); }
}
