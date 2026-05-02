import * as vscode from 'vscode';
import { DiffAgent } from './agent';
import { SidebarProvider } from './sidebar/SidebarProvider';
import { clearSession, loadSession, onboard, SessionConfig } from './session';

const DEFAULT_BACKEND = 'https://literacy-interstate-stated-reproduction.trycloudflare.com';

function backendUrl(): string {
  return process.env.FLOWSTATE_BACKEND_URL || DEFAULT_BACKEND;
}

let agent: DiffAgent | undefined;

export async function activate(ctx: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('FlowState');
  ctx.subscriptions.push(log);

  ctx.subscriptions.push(
    vscode.commands.registerCommand('flowstate.reset', async () => {
      clearSession();
      agent?.stop();
      agent = undefined;
      vscode.window.showInformationMessage('FlowState session cleared. Reload window to re-onboard.');
    })
  );

  let cfg: SessionConfig | undefined = loadSession();
  if (!cfg) cfg = await onboard();
  if (!cfg) {
    log.appendLine('No session — FlowState idle.');
    return;
  }

  const url = backendUrl();
  log.appendLine(`FlowState active. Backend: ${url}, session: ${cfg.session_id}, user: ${cfg.name}`);

  agent = new DiffAgent(cfg, url, log);
  agent.start();
  ctx.subscriptions.push({ dispose: () => agent?.stop() });

  const provider = new SidebarProvider(ctx.extensionUri, cfg, url, log);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider('flowstate.sidebar', provider)
  );
}

export function deactivate() {
  agent?.stop();
}
