import * as vscode from 'vscode';
import { formatSources, listModels, RouterModel, streamChat, WebResults, YouComError } from './client';
import { estimateTokens, toChatMessages, toChatTools } from './convert';

export const SECRET_KEY = 'youdotcom.apiKey';

interface YouComModelInfo extends vscode.LanguageModelChatInformation {
  /** Router model id, sent as `model` in requests. */
  readonly routerId: string;
}

export class YouComChatProvider implements vscode.LanguageModelChatProvider<YouComModelInfo> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.changed.event;

  private cache: YouComModelInfo[] | undefined;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  /** Clear the cached model list and tell VS Code to ask again. */
  refresh(): void {
    this.cache = undefined;
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }

  private config() {
    return vscode.workspace.getConfiguration('youdotcom');
  }

  private baseUrl(): string {
    return this.config().get<string>('baseUrl', 'https://api.you.com');
  }

  async getApiKey(promptIfMissing: boolean): Promise<string | undefined> {
    const existing = await this.secrets.get(SECRET_KEY);
    if (existing || !promptIfMissing) {
      return existing;
    }
    return promptForApiKey(this.secrets);
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<YouComModelInfo[]> {
    const apiKey = await this.getApiKey(!options.silent);
    if (!apiKey) {
      return [];
    }
    if (this.cache) {
      return this.cache;
    }

    const abort = new AbortController();
    const sub = token.onCancellationRequested(() => abort.abort());
    try {
      const models = await listModels(this.baseUrl(), apiKey, abort.signal);
      this.cache = models.map((m) => this.toInfo(m));
      this.log.info(`Loaded ${this.cache.length} You.com models: ${this.cache.map((m) => m.routerId).join(', ')}`);
      return this.cache;
    } catch (err) {
      this.log.error('Could not load You.com models', err);
      if (!options.silent) {
        void vscode.window.showErrorMessage(`You.com: ${errorMessage(err)}`);
      }
      return [];
    } finally {
      sub.dispose();
    }
  }

  private toInfo(m: RouterModel): YouComModelInfo {
    const cfg = this.config();
    const input = m.capabilities?.input ?? [];
    const maxIn = m.max_input_tokens ?? cfg.get<number>('defaultMaxInputTokens', 128000);
    const maxOut = m.max_tokens ?? cfg.get<number>('defaultMaxOutputTokens', 8192);
    return {
      id: `youdotcom/${m.id}`,
      routerId: m.id,
      name: m.display_name || m.id,
      family: m.id,
      version: '1',
      detail: m.company ? `You.com · ${m.company}` : 'You.com',
      tooltip: `${m.display_name || m.id} via You.com Inference Router`,
      maxInputTokens: maxIn,
      maxOutputTokens: maxOut,
      capabilities: {
        imageInput: input.some((i) => i.toLowerCase().includes('image')),
        toolCalling: true,
      },
    };
  }

  async provideLanguageModelChatResponse(
    model: YouComModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const apiKey = await this.getApiKey(true);
    if (!apiKey) {
      throw new Error('You.com: no API key set. Run "You.com: Set API Key".');
    }

    const cfg = this.config();
    const tools: any[] = toChatTools(options.tools);
    const webSearch = cfg.get<boolean>('webSearch.enabled', false);
    if (webSearch) {
      const search: Record<string, unknown> = { type: 'web_search', count: cfg.get<number>('webSearch.count', 5) };
      const freshness = cfg.get<string>('webSearch.freshness', '');
      if (freshness) {
        search.freshness = freshness;
      }
      const domains = cfg.get<string[]>('webSearch.includeDomains', []);
      if (domains.length) {
        search.include_domains = domains;
      }
      tools.push(search);
      if (cfg.get<boolean>('webSearch.extractPages', true)) {
        tools.push({ type: 'web_extract', formats: ['markdown'] });
      }
    }

    const body: Record<string, unknown> = {
      model: model.routerId,
      messages: toChatMessages(messages, model.capabilities.imageInput === true),
      max_tokens: model.maxOutputTokens,
    };
    if (tools.length) {
      body.tools = tools;
      // "Required" only makes sense for the editor's own function tools.
      if (options.toolMode === vscode.LanguageModelChatToolMode.Required && options.tools?.length) {
        body.tool_choice = 'required';
      }
    }
    const effort = cfg.get<string>('reasoningEffort', '');
    if (effort) {
      body.reasoning_effort = effort;
    }
    const temperature = cfg.get<number | null>('temperature', null);
    if (typeof temperature === 'number') {
      body.temperature = temperature;
    }

    const abort = new AbortController();
    const sub = token.onCancellationRequested(() => abort.abort());
    let webResults: WebResults | undefined;
    const started = Date.now();
    this.log.debug(`→ ${model.routerId}: ${messages.length} messages, ${options.tools?.length ?? 0} editor tools, web search ${webSearch ? 'on' : 'off'}`);

    try {
      await streamChat(
        this.baseUrl(),
        apiKey,
        body,
        {
          onText: (t) => progress.report(new vscode.LanguageModelTextPart(t)),
          onToolCalls: (calls) => {
            for (const c of calls) {
              if (c.parseError) {
                this.log.warn(`Tool call ${c.name} had invalid JSON arguments: ${c.parseError}`);
              }
              progress.report(new vscode.LanguageModelToolCallPart(c.id, c.name, c.input));
            }
          },
          onWebResults: (r) => {
            webResults = r;
          },
          onNamedEvent: (name, data) => this.log.info(`[${name}] ${JSON.stringify(data)}`),
          onUsage: (u) => this.log.debug(`usage: ${JSON.stringify(u)}`),
        },
        abort.signal,
      );

      if (webResults && cfg.get<boolean>('webSearch.showSources', true)) {
        const sources = formatSources(webResults);
        if (sources) {
          progress.report(new vscode.LanguageModelTextPart(sources));
        }
      }
      this.log.debug(`← ${model.routerId} done in ${Date.now() - started} ms`);
    } catch (err) {
      if (token.isCancellationRequested) {
        return;
      }
      this.log.error(`Request to ${model.routerId} failed`, err);
      if (err instanceof YouComError && err.status === 401) {
        void vscode.window
          .showErrorMessage('You.com rejected your API key.', 'Set API Key')
          .then((choice) => choice && vscode.commands.executeCommand('youdotcom.setApiKey'));
      }
      throw new Error(errorMessage(err));
    } finally {
      sub.dispose();
    }
  }

  async provideTokenCount(
    _model: YouComModelInfo,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    if (typeof text === 'string') {
      return estimateTokens(text);
    }
    let total = 0;
    for (const part of text.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        total += estimateTokens(part.value);
      } else if (isDataPart(part)) {
        // LanguageModelDataPart (not in the 1.104 stable API, so detected by shape).
        total += part.mimeType.startsWith('image/') ? 1000 : estimateTokens(Buffer.from(part.data).toString('utf8'));
      } else {
        total += estimateTokens(JSON.stringify(part) ?? '');
      }
    }
    return total + 4;
  }
}

export async function promptForApiKey(secrets: vscode.SecretStorage): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    title: 'You.com API Key',
    prompt: 'Paste your You.com API key. Create one in your You.com API account (see https://you.com/docs). It is stored in VS Code\'s secret storage.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim().length < 10 ? 'That doesn\'t look like a complete key.' : undefined),
  });
  if (!key) {
    return undefined;
  }
  await secrets.store(SECRET_KEY, key.trim());
  return key.trim();
}

function isDataPart(p: unknown): p is { mimeType: string; data: Uint8Array } {
  return !!p && typeof (p as any).mimeType === 'string' && (p as any).data instanceof Uint8Array;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return 'Request cancelled.';
    }
    const cause = (err as any).cause;
    if (cause?.code === 'ENOTFOUND' || cause?.code === 'ECONNREFUSED' || cause?.code === 'ETIMEDOUT') {
      return `Can't reach You.com (${cause.code}). Check your network or the youdotcom.baseUrl setting.`;
    }
    return err.message;
  }
  return String(err);
}
