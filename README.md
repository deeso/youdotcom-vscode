# You.com Inference Router for VS Code

An open-source VS Code extension that adds the models served by the [You.com Inference Router](https://you.com/docs/guides/inference-router) to VS Code's chat model picker. You can then use them in **Ask**, **Edit** and **Agent** mode, with VS Code's own tools, and optionally with You.com's server-side **web search**.

- **Every router model**, listed live from `GET /v1/models` (Kimi, GLM, DeepSeek, Qwen, GPT-OSS and others).
- **Streaming** responses, with cancellation.
- **Tool calling**, so agent mode can read files, run terminal commands, use MCP tools and so on.
- **Optional web search and page fetching** run by the router, with a numbered **Sources** list under the answer.
- **Image input** for models whose capabilities include images.
- Your API key is kept in VS Code's **secret storage**, never in settings files.

## Requirements

- VS Code **1.104** or newer.
- A **You.com API key** that has Inference Router access.
- VS Code's chat view. If your organization uses Copilot Business or Enterprise, an admin can turn off "Bring your own language model key" models, which hides this provider.

## Getting started

1. Install the extension (see *Build from source* below, or from the Marketplace once it's published).
2. Run **You.com: Set API Key** from the Command Palette (`Ctrl+Shift+P`).
3. Open the Chat view, click the model picker, choose **Manage Models…**, pick **You.com** and enable the models you want.
4. Select a You.com model and start chatting.

To turn on web search, run **Manage You.com Inference Router → Turn web search on**, or set `youdotcom.webSearch.enabled` to `true`.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `youdotcom.baseUrl` | `https://api.you.com` | API base URL (change it only for a proxy). |
| `youdotcom.webSearch.enabled` | `false` | Declare the router's `web_search` tool on every request. |
| `youdotcom.webSearch.count` | `5` | Results per search (1–20). |
| `youdotcom.webSearch.freshness` | `""` | Limit results to the past `day`, `week`, `month` or `year`. |
| `youdotcom.webSearch.includeDomains` | `[]` | Search only these domains. |
| `youdotcom.webSearch.extractPages` | `true` | Also declare `web_extract` so the model can read full pages. |
| `youdotcom.webSearch.showSources` | `true` | Add a Sources list to answers that used the web. |
| `youdotcom.reasoningEffort` | `""` | `low` / `medium` / `high` for reasoning models. |
| `youdotcom.temperature` | `null` | Sampling temperature (empty uses the model's default). |
| `youdotcom.defaultMaxInputTokens` | `128000` | Context size assumed when the router doesn't publish one. |
| `youdotcom.defaultMaxOutputTokens` | `8192` | Output limit assumed when the router doesn't publish one. |

## Commands

- **You.com: Manage You.com Inference Router**: key, web search, refresh, settings, log
- **You.com: Set API Key** / **Remove API Key**
- **You.com: Refresh Model List**
- **You.com: Show Log**: requests, web-search steps and token usage

## How it works

```
VS Code Chat ──► LanguageModelChatProvider (src/provider.ts)
                    │  converts messages and tools  (src/convert.ts)
                    ▼
              You.com client (src/client.ts)
                    │  POST /v1/chat/completions, stream=true (SSE)
                    ▼
           https://api.you.com  ──►  Inference Direct / failover partners
                                  └► web_search / web_extract (optional)
```

The extension uses the OpenAI-compatible route with `Authorization: Bearer <key>`. Streamed `delta.content` becomes chat text, and streamed `delta.tool_calls` are put back together into VS Code tool calls. Named `web_search` and `web_extract` progress events go to the log. `web_results`, which arrives on the final chunk, becomes the Sources list.

## Build from source

```bash
git clone https://github.com/deeso/youdotcom-vscode
cd youdotcom-vscode
npm install
npm test          # unit tests plus a mock-router streaming test
npm run package   # produces youdotcom-inference-router-0.1.0.vsix
code --install-extension youdotcom-inference-router-0.1.0.vsix
```

For development, open the folder in VS Code and press **F5** to start an Extension Development Host.

## Known limitations

- Token counts are estimated at about 4 characters per token. VS Code uses them only to budget the context window.
- Reasoning text (`reasoning_content`) isn't shown. VS Code's stable API has no "thinking" part yet.
- Web searches may be billed separately from tokens. Check You.com's pricing.

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck && npm test` before opening a PR.

## License

[MIT](LICENSE). This is a community project and isn't affiliated with or endorsed by You.com.
