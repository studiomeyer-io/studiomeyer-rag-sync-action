export const DEFAULT_BASE_URL = 'https://rag.studiomeyer.io';
const MAX_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PROTOCOL_VERSION = '2025-03-26';

type JsonObject = Record<string, unknown>;
type Sleep = (milliseconds: number) => Promise<void>;

export function object(value: unknown, context: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid MCP ${context}.`);
  }
  return value as JsonObject;
}

export function endpoint(baseUrl: string, apiKey: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('Invalid base-url. Supply an HTTPS origin.');
  }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || baseUrl.includes(apiKey) || url.href.toLowerCase().includes(apiKey.toLowerCase())) {
    throw new Error('Invalid base-url. Supply an HTTPS origin (HTTP is allowed for loopback testing only).');
  }
  return new URL('/mcp', url);
}

export function retryDelay(retryAfter: string | null, attempt: number, now = Date.now()): number {
  const fallback = Math.min(1_000 * 2 ** attempt, MAX_RETRY_WAIT_MS);
  if (!retryAfter) return fallback;
  const text = retryAfter.trim();
  const milliseconds = /^\d+$/.test(text) ? Number(text) * 1_000 : Date.parse(text) - now;
  if (Number.isNaN(milliseconds)) return fallback;
  if (milliseconds > MAX_RETRY_WAIT_MS) throw new Error('Retry-After exceeds the 60-second retry limit.');
  return Math.max(fallback, milliseconds);
}

function httpError(status: number): Error {
  switch (status) {
    case 401: return new Error('MCP HTTP 401: invalid or missing archive service key.');
    case 403: return new Error('MCP HTTP 403: access denied. Check the service key write scope.');
    case 404: return new Error('MCP HTTP 404: endpoint /mcp not found. Check base-url.');
    default: return new Error(`MCP HTTP ${status}.`);
  }
}

function parseResponse(body: string, contentType: string, id: number, allowNullError = false): JsonObject {
  try {
    const messages: unknown[] = [];
    if (contentType.includes('text/event-stream')) {
      for (const event of body.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) messages.push(JSON.parse(data));
      }
    } else {
      messages.push(JSON.parse(body));
    }
    for (const message of messages.flat()) {
      const candidate = object(message, 'response');
      if (candidate.jsonrpc === '2.0' && (candidate.id === id || (allowNullError && candidate.id === null && candidate.error))) return candidate;
    }
  } catch {
    throw new Error('Invalid MCP JSON-RPC response.');
  }
  throw new Error('MCP response did not contain the matching JSON-RPC id.');
}

class RpcError extends Error {
  readonly requiresInitialization: boolean;
  constructor(error: JsonObject) {
    const code = typeof error.code === 'number' && Number.isInteger(error.code) ? error.code : 'unknown';
    super(`MCP JSON-RPC error ${code}.`);
    this.requiresInitialization = typeof error.message === 'string' && /not initialized|not been initialized|initializ(?:e|ation).*(?:required|first)|(?:must|please).*initializ/i.test(error.message);
  }
}

export class McpClient {
  private readonly url: URL;
  private nextId = 1;
  private initialized = false;
  private sessionId?: string;
  private protocolVersion?: string;

  constructor(baseUrl: string, private readonly apiKey: string,
    private readonly sleep: Sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))) {
    this.url = endpoint(baseUrl, apiKey);
  }

  async call(name: string, args: JsonObject): Promise<unknown> {
    let response: JsonObject;
    try {
      response = object(await this.rpc('tools/call', { name, arguments: args }), 'tool result');
    } catch (error) {
      if (!(error instanceof RpcError) || !error.requiresInitialization || this.initialized) throw error;
      await this.initialize();
      response = object(await this.rpc('tools/call', { name, arguments: args }), 'tool result');
    }
    if (response.isError === true) {
      const structured = response.structuredContent;
      const code = structured && typeof structured === 'object' && 'error' in structured ? structured.error : undefined;
      // Only a short error code is exposed. Never print remote messages or content.
      const safeCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) && !code.includes(this.apiKey) ? code : 'UNKNOWN_ERROR';
      throw new Error(`MCP ${name} failed: ${safeCode}.`);
    }
    const structured = object(response.structuredContent, 'structuredContent');
    if (!Object.hasOwn(structured, 'data')) throw new Error(`MCP ${name} response is missing structuredContent.data.`);
    return structured.data;
  }

  private async initialize(): Promise<void> {
    const result = object(await this.rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'studiomeyer-rag-sync-action', version: '1.0.1' },
    }), 'initialize result');
    if (typeof result.protocolVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(result.protocolVersion)) {
      throw new Error('Invalid MCP initialize protocol version.');
    }
    this.protocolVersion = result.protocolVersion;
    await this.rpc('notifications/initialized', undefined, true);
    this.initialized = true;
  }

  private async rpc(method: string, params?: JsonObject, notification = false): Promise<unknown> {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, ...(params ? { params } : {}) });
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
      if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion;
      let response: Response;
      let responseBody: string;
      try {
        response = await fetch(this.url, {
          method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        // HTTP 400 may carry a JSON-RPC initialization error.
        if ((!response.ok && response.status !== 400) || notification) {
          await response.body?.cancel();
          responseBody = '';
        } else {
          responseBody = await response.text();
        }
      } catch {
        if (attempt === MAX_ATTEMPTS - 1) throw new Error('MCP network request failed after 4 attempts.');
        await this.sleep(retryDelay(null, attempt));
        continue;
      }
      if (!response.ok) {
        if (response.status === 400 && !notification) {
          let rpcError: RpcError | undefined;
          try {
            const message = parseResponse(responseBody, response.headers.get('content-type') ?? '', id, true);
            rpcError = new RpcError(object(message.error, 'JSON-RPC error'));
          } catch {
            // A plain HTTP 400 is reported below.
          }
          if (rpcError?.requiresInitialization) throw rpcError;
        }
        if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
          await this.sleep(retryDelay(response.headers.get('retry-after'), attempt));
          continue;
        }
        throw httpError(response.status);
      }
      if (method === 'initialize') this.sessionId = response.headers.get('mcp-session-id') ?? undefined;
      if (notification) return undefined;
      const message = parseResponse(responseBody, response.headers.get('content-type') ?? '', id);
      if (message.error !== undefined) throw new RpcError(object(message.error, 'JSON-RPC error'));
      if (!Object.hasOwn(message, 'result')) throw new Error('MCP JSON-RPC response is missing result.');
      return message.result;
    }
    throw new Error('MCP request exhausted its retries.');
  }
}
