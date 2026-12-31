import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Api } from '@scope/cli/dist/api.js';
import { createTools } from './tools.js';

/** Each HTTP request owns its transport and its authenticated API adapter. */
export async function handleMcp(request: Request, body: unknown, send: typeof fetch) {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, enableJsonResponse: true,
  });
  const server = createTools(async () => new Api(new URL(request.url).origin, undefined, send));
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody: body });
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
  } finally {
    await server.close();
  }
}
