import * as vscode from 'vscode';
import { promptForApiKey, SECRET_KEY, YouComChatProvider } from './provider';

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('You.com Inference Router', { log: true });
  const provider = new YouComChatProvider(context.secrets, log);

  context.subscriptions.push(
    log,
    provider,
    vscode.lm.registerLanguageModelChatProvider('youdotcom', provider),

    vscode.commands.registerCommand('youdotcom.setApiKey', async () => {
      if (await promptForApiKey(context.secrets)) {
        provider.refresh();
        void vscode.window.showInformationMessage('You.com API key saved. Pick a You.com model from the chat model picker.');
      }
    }),

    vscode.commands.registerCommand('youdotcom.clearApiKey', async () => {
      await context.secrets.delete(SECRET_KEY);
      provider.refresh();
      void vscode.window.showInformationMessage('You.com API key removed.');
    }),

    vscode.commands.registerCommand('youdotcom.refreshModels', () => provider.refresh()),

    vscode.commands.registerCommand('youdotcom.showLog', () => log.show()),

    // Opened from the "Manage Models" UI in the chat view.
    vscode.commands.registerCommand('youdotcom.manage', async () => {
      const hasKey = !!(await context.secrets.get(SECRET_KEY));
      const webOn = vscode.workspace.getConfiguration('youdotcom').get<boolean>('webSearch.enabled', false);
      const items: (vscode.QuickPickItem & { run: () => unknown })[] = [
        { label: hasKey ? '$(key) Change API key' : '$(key) Set API key', run: () => vscode.commands.executeCommand('youdotcom.setApiKey') },
        {
          label: webOn ? '$(globe) Turn web search off' : '$(globe) Turn web search on',
          detail: 'Let the router search the web and cite sources while answering.',
          run: () => vscode.workspace.getConfiguration('youdotcom').update('webSearch.enabled', !webOn, vscode.ConfigurationTarget.Global),
        },
        { label: '$(refresh) Refresh model list', run: () => provider.refresh() },
        { label: '$(gear) Open settings', run: () => vscode.commands.executeCommand('workbench.action.openSettings', 'youdotcom') },
        { label: '$(output) Show log', run: () => log.show() },
      ];
      if (hasKey) {
        items.push({ label: '$(trash) Remove API key', run: () => vscode.commands.executeCommand('youdotcom.clearApiKey') });
      }
      const pick = await vscode.window.showQuickPick(items, { title: 'You.com Inference Router' });
      await pick?.run();
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('youdotcom.baseUrl') || e.affectsConfiguration('youdotcom.defaultMaxInputTokens') || e.affectsConfiguration('youdotcom.defaultMaxOutputTokens')) {
        provider.refresh();
      }
    }),
  );
}

export function deactivate(): void {
  /* disposables are cleaned up via context.subscriptions */
}
