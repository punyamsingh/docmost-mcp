import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackHost, type HttpConfig } from './config.js';

const MAX_REQUEST_BODY_BYTES = 72 * 1024 * 1024;

const digest = (value: string) => createHash('sha256').update(value).digest();

const isAuthorized = (request: IncomingMessage, token: string) =>
  timingSafeEqual(digest(request.headers.authorization ?? ''), digest(`Bearer ${token}`));

// A browser names the page that sent a request in Origin. Only a page served from this server's own address may call.
const isForeignOrigin = (request: IncomingMessage) => {
  const origin = request.headers.origin;
  return origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== request.headers.host);
};

export const startHttpServer = async (createServer: () => McpServer, config: HttpConfig) => {
  let allowedHosts: string[] = [];

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    // The caller picks the request target, and parsing it as a URL can throw, so the path is compared as text.
    if ((request.url ?? '').split('?', 1)[0] !== '/mcp') {
      response.writeHead(404).end();
      return;
    }
    if (isForeignOrigin(request)) {
      response.writeHead(403).end();
      return;
    }
    if (!isAuthorized(request, config.token)) {
      response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end();
      return;
    }

    const server = createServer();
    const transport = new StreamableHTTPServerTransport({
      enableDnsRebindingProtection: allowedHosts.length > 0,
      allowedHosts,
      // upload_attachment carries a file of up to 50 MB as base64, which grows it by a third.
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response);
  };

  const httpServer = createHttpServer((request, response) => {
    // No request may end the process: whatever goes wrong while answering one is logged and answered with 500.
    handle(request, response).catch((error: unknown) => {
      console.error(error);
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, resolve);
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The HTTP server has no TCP address.');
  }
  if (isLoopbackHost(config.host)) {
    allowedHosts = ['127.0.0.1', 'localhost', '[::1]'].map((name) => `${name}:${address.port}`);
  }
  const urlHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  console.error(`Docmost MCP server listening on http://${urlHost}:${address.port}/mcp`);
};
