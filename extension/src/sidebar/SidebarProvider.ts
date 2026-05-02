import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { SessionConfig } from '../session';

interface Member {
  user_id: string;
  name: string;
  last_seen: number;
}

export class SidebarProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private refreshTimer?: NodeJS.Timeout;

  constructor(
    private extensionUri: vscode.Uri,
    private cfg: SessionConfig,
    private backendUrl: string,
    private log: vscode.OutputChannel
  ) {}

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    view.webview.html = this.html();

    view.webview.onDidReceiveMessage(async msg => {
      if (msg.type === 'ready') {
        this.postSession();
        this.refreshMembers();
      } else if (msg.type === 'ask') {
        await this.ask(msg.target_user_id, msg.target_name, msg.question, msg.include_own_diff);
      } else if (msg.type === 'refresh') {
        this.refreshMembers();
      }
    });

    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => this.refreshMembers(), 15000);
    view.onDidDispose(() => {
      if (this.refreshTimer) clearInterval(this.refreshTimer);
    });
  }

  private postSession() {
    this.view?.webview.postMessage({
      type: 'session',
      session_id: this.cfg.session_id,
      user_id: this.cfg.user_id,
      name: this.cfg.name,
    });
  }

  private async refreshMembers() {
    try {
      const res = await fetch(`${this.backendUrl}/api/session/${this.cfg.session_id}`);
      if (!res.ok) return;
      const members = (await res.json()) as Member[];
      this.view?.webview.postMessage({ type: 'members', members });
    } catch (e: any) {
      this.log.appendLine(`members refresh error: ${e?.message ?? e}`);
    }
  }

  private async ask(target_user_id: string, target_name: string, question: string, include_own_diff: boolean) {
    this.view?.webview.postMessage({ type: 'thinking', target_name, question });
    try {
      const res = await fetch(`${this.backendUrl}/api/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: this.cfg.session_id,
          asking_user_id: this.cfg.user_id,
          target_user_id,
          question,
          include_own_diff,
        }),
      });
      const data = (await res.json()) as { answer?: string; error?: string };
      this.view?.webview.postMessage({
        type: 'answer',
        answer: data.answer ?? `Error: ${data.error ?? 'unknown'}`,
      });
    } catch (e: any) {
      this.view?.webview.postMessage({ type: 'answer', answer: `Error: ${e?.message ?? e}` });
    }
  }

  private html(): string {
    const file = path.join(this.extensionUri.fsPath, 'src', 'sidebar', 'panel.html');
    return fs.readFileSync(file, 'utf8');
  }
}
