/**
 * Converts VS Code chat request messages into OpenAI Chat Completions messages.
 * Uses structural checks instead of `instanceof` so it can be unit-tested without VS Code.
 */
import type { ChatContentPart, ChatMessage, ChatToolCall } from './client';

/** VS Code's LanguageModelChatMessageRole values: User = 1, Assistant = 2; System (3) is sent by some callers but not in the stable enum. */
const ROLE_ASSISTANT = 2;
const ROLE_SYSTEM = 3;

export interface InputMessage {
  role: number;
  content: ReadonlyArray<unknown>;
  name?: string | undefined;
}

export interface InputTool {
  name: string;
  description: string;
  inputSchema?: object | undefined;
}

const isText = (p: any): p is { value: string } => p && typeof p.value === 'string' && !('callId' in p);
const isToolCall = (p: any): p is { callId: string; name: string; input: object } =>
  p && typeof p.callId === 'string' && typeof p.name === 'string' && 'input' in p;
const isToolResult = (p: any): p is { callId: string; content: unknown[] } =>
  p && typeof p.callId === 'string' && Array.isArray(p.content);
const isData = (p: any): p is { mimeType: string; data: Uint8Array } =>
  p && typeof p.mimeType === 'string' && p.data instanceof Uint8Array;

function partToText(p: unknown): string {
  if (isText(p)) {
    return p.value;
  }
  if (isData(p)) {
    if (p.mimeType.startsWith('text/') || p.mimeType.includes('json')) {
      return Buffer.from(p.data).toString('utf8');
    }
    return `[${p.mimeType} data omitted]`;
  }
  if (p && typeof (p as any).value !== 'undefined') {
    // e.g. LanguageModelPromptTsxPart: best effort.
    try {
      return JSON.stringify((p as any).value);
    } catch {
      return '';
    }
  }
  return '';
}

export function toChatMessages(messages: readonly InputMessage[], allowImages: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];

  for (const m of messages) {
    const texts: ChatContentPart[] = [];
    const toolCalls: ChatToolCall[] = [];
    const toolResults: ChatMessage[] = [];

    for (const part of m.content) {
      if (isToolCall(part)) {
        toolCalls.push({
          id: part.callId,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
      } else if (isToolResult(part)) {
        toolResults.push({
          role: 'tool',
          tool_call_id: part.callId,
          content: part.content.map(partToText).join('') || '(no output)',
        });
      } else if (isData(part) && part.mimeType.startsWith('image/')) {
        if (allowImages) {
          const b64 = Buffer.from(part.data).toString('base64');
          texts.push({ type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${b64}` } });
        }
      } else {
        const t = partToText(part);
        if (t) {
          texts.push({ type: 'text', text: t });
        }
      }
    }

    // Tool results must directly follow the assistant message that requested them.
    out.push(...toolResults);

    const onlyText = texts.every((t) => t.type === 'text');
    const content: string | ChatContentPart[] | null = texts.length === 0
      ? null
      : onlyText
        ? texts.map((t) => (t as { text: string }).text).join('')
        : texts;

    if (m.role === ROLE_ASSISTANT) {
      if (content !== null || toolCalls.length) {
        out.push({ role: 'assistant', content: content ?? '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      }
    } else if (m.role === ROLE_SYSTEM) {
      if (content !== null) {
        out.push({ role: 'system', content: typeof content === 'string' ? content : texts.map(partToText).join('') });
      }
    } else if (content !== null) {
      // ROLE_USER, or any role VS Code adds later: treat as user input.
      out.push({ role: 'user', content, ...(m.name ? { name: m.name } : {}) });
    }
  }

  return out;
}

export function toChatTools(tools: readonly InputTool[] | undefined): any[] {
  return (tools ?? []).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema && Object.keys(t.inputSchema).length ? t.inputSchema : { type: 'object', properties: {} },
    },
  }));
}

/** Rough token estimate (~4 characters per token) used for VS Code's context budgeting. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
