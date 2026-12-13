/**
 * Minimal client for the You.com Inference Router (OpenAI-compatible routes).
 * No dependency on the VS Code API, so it can be unit-tested with plain Node.
 *
 * Docs: https://you.com/docs/guides/inference-router
 */

export interface RouterModel {
  id: string;
  display_name?: string;
  company?: string | null;
  capabilities?: { input?: string[]; output?: string[] } | null;
  max_input_tokens?: number | null;
  max_tokens?: number | null;
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  name?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface WebResultItem {
  citation: number;
  title?: string;
  url: string;
  snippet?: string;
  published_at?: string;
}

export interface WebResults {
  searches?: { query?: string; results?: WebResultItem[] }[];
  extracts?: { urls?: string[]; pages?: { citation: number; title?: string; url: string }[] }[];
}

/** One parsed server-sent event. `event` is undefined for plain `data:` chunks. */
export interface SseEvent {
  event?: string;
  data: string;
}

export class YouComError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'YouComError';
  }
}

const FRIENDLY_STATUS: Record<number, string> = {
  400: 'The router rejected the request (invalid body or tool definition).',
  401: 'Your You.com API key is missing or invalid. Run "You.com: Set API Key".',
  403: 'Your You.com key has no access to this model or service.',
  429: 'You.com rate limit reached. Wait a moment and try again.',
  503: 'The You.com router or this model is temporarily unavailable.',
};

async function toError(res: Response): Promise<YouComError> {
  let detail = '';
  let code: string | undefined;
  try {
    const body: any = await res.json();
    detail = body?.error?.message ?? '';
    code = body?.error?.code ?? undefined;
  } catch {
    /* body was not JSON */
  }
  const friendly = FRIENDLY_STATUS[res.status] ?? `You.com request failed (HTTP ${res.status}).`;
  return new YouComError(detail ? `${friendly} ${detail}` : friendly, res.status, code);
}

function headers(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': 'youdotcom-vscode',
  };
}

function join(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path;
}

export async function listModels(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<RouterModel[]> {
  const res = await fetch(join(baseUrl, '/v1/models'), { headers: headers(apiKey), signal });
  if (!res.ok) {
    throw await toError(res);
  }
  const body: any = await res.json();
  return Array.isArray(body?.data) ? (body.data as RouterModel[]) : [];
}

/**
 * Incremental SSE parser. Feed it text as it arrives; it returns complete events.
 * Handles `event:` names, multi-line `data:`, CRLF, and comments.
 */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const out: SseEvent[] = [];
    // Events are separated by a blank line.
    let sep: RegExpExecArray | null;
    const re = /\r?\n\r?\n/;
    while ((sep = re.exec(this.buffer))) {
      const raw = this.buffer.slice(0, sep.index);
      this.buffer = this.buffer.slice(sep.index + sep[0].length);
      const ev = SseParser.parseBlock(raw);
      if (ev) {
        out.push(ev);
      }
    }
    return out;
  }

  /** Flush whatever is left when the stream ends. */
  end(): SseEvent[] {
    const rest = this.buffer;
    this.buffer = '';
    const ev = SseParser.parseBlock(rest);
    return ev ? [ev] : [];
  }

  private static parseBlock(raw: string): SseEvent | undefined {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) {
        continue;
      }
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        event = value;
      } else if (field === 'data') {
        data.push(value);
      }
    }
    if (data.length === 0) {
      return undefined;
    }
    return { event, data: data.join('\n') };
  }
}

/** Merges streamed tool-call deltas (keyed by index) into complete calls. */
export class ToolCallAccumulator {
  private calls = new Map<number, { id: string; name: string; args: string }>();

  add(deltas: any[] | undefined): void {
    for (const d of deltas ?? []) {
      const index: number = typeof d.index === 'number' ? d.index : this.calls.size;
      const cur = this.calls.get(index) ?? { id: '', name: '', args: '' };
      if (d.id) {
        cur.id = d.id;
      }
      if (d.function?.name) {
        cur.name += d.function.name;
      }
      if (d.function?.arguments) {
        cur.args += d.function.arguments;
      }
      this.calls.set(index, cur);
    }
  }

  /** Completed calls, in index order. Arguments that are not valid JSON become `{}` plus a parse error. */
  finish(): { id: string; name: string; input: object; parseError?: string }[] {
    return [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, c]) => c.name)
      .map(([i, c]) => {
        const id = c.id || `call_${i}`;
        if (!c.args.trim()) {
          return { id, name: c.name, input: {} };
        }
        try {
          const parsed = JSON.parse(c.args);
          return { id, name: c.name, input: parsed && typeof parsed === 'object' ? parsed : { value: parsed } };
        } catch (e) {
          return { id, name: c.name, input: {}, parseError: String(e) };
        }
      });
  }
}

export interface StreamHandlers {
  onText(text: string): void;
  onToolCalls(calls: { id: string; name: string; input: object; parseError?: string }[]): void;
  onWebResults?(results: WebResults): void;
  /** Named progress events such as `web_search` / `web_extract`. */
  onNamedEvent?(event: string, data: any): void;
  onUsage?(usage: any): void;
}

/** POST /v1/chat/completions with stream=true and dispatch parsed events. */
export async function streamChat(
  baseUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
  handlers: StreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(join(baseUrl, '/v1/chat/completions'), {
    method: 'POST',
    headers: { ...headers(apiKey), Accept: 'text/event-stream' },
    body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    signal,
  });
  if (!res.ok) {
    throw await toError(res);
  }
  if (!res.body) {
    throw new YouComError('You.com returned an empty response.');
  }

  const parser = new SseParser();
  const tools = new ToolCallAccumulator();
  const decoder = new TextDecoder();
  let done = false;

  const handle = (ev: SseEvent) => {
    if (ev.data === '[DONE]') {
      done = true;
      return;
    }
    let json: any;
    try {
      json = JSON.parse(ev.data);
    } catch {
      return; // ignore keep-alives or malformed lines
    }
    if (ev.event && ev.event !== 'message') {
      handlers.onNamedEvent?.(ev.event, json);
      return;
    }
    if (json?.error) {
      throw new YouComError(json.error.message ?? 'You.com stream error', undefined, json.error.code);
    }
    for (const choice of json?.choices ?? []) {
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        handlers.onText(delta.content);
      }
      tools.add(delta.tool_calls);
    }
    if (json?.web_results) {
      handlers.onWebResults?.(json.web_results as WebResults);
    }
    if (json?.usage) {
      handlers.onUsage?.(json.usage);
    }
  };

  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    for (const ev of parser.push(decoder.decode(chunk, { stream: true }))) {
      handle(ev);
    }
    if (done) {
      break;
    }
  }
  for (const ev of parser.end()) {
    handle(ev);
  }

  const calls = tools.finish();
  if (calls.length) {
    handlers.onToolCalls(calls);
  }
}

/** Turn router web_results into a de-duplicated, citation-ordered Markdown list. */
export function formatSources(results: WebResults): string {
  const byCitation = new Map<number, { title?: string; url: string }>();
  for (const s of results.searches ?? []) {
    for (const r of s.results ?? []) {
      if (!byCitation.has(r.citation)) {
        byCitation.set(r.citation, { title: r.title, url: r.url });
      }
    }
  }
  for (const e of results.extracts ?? []) {
    for (const p of e.pages ?? []) {
      if (!byCitation.has(p.citation)) {
        byCitation.set(p.citation, { title: p.title, url: p.url });
      }
    }
  }
  if (byCitation.size === 0) {
    return '';
  }
  const escape = (t: string) => t.replace(/[[\]]/g, '\\$&');
  const lines = [...byCitation.entries()]
    .sort(([a], [b]) => a - b)
    .map(([n, s]) => `${n}. [${escape(s.title || s.url)}](${s.url})`);
  return `\n\n**Sources**\n\n${lines.join('\n')}\n`;
}
