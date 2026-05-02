import * as vscode from 'vscode';
import { execSync } from 'child_process';
import { SessionConfig } from './session';

const INTERVAL_MS = 15 * 1000;

export class DiffAgent {
  private timer?: NodeJS.Timeout;
  private lastDiff = '';

  constructor(
    private cfg: SessionConfig,
    private backendUrl: string,
    private log: vscode.OutputChannel
  ) {}

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), INTERVAL_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  private cwd(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private captureDiff(): string {
    const cwd = this.cwd();
    if (!cwd) return '';
    try {
      return execSync('git diff HEAD', { cwd, maxBuffer: 10 * 1024 * 1024 }).toString();
    } catch {
      try {
        return execSync('git diff', { cwd, maxBuffer: 10 * 1024 * 1024 }).toString();
      } catch {
        return '';
      }
    }
  }

  private async tick() {
    const diff = this.captureDiff();
    if (diff === this.lastDiff) return;
    this.lastDiff = diff;
    try {
      const res = await fetch(`${this.backendUrl}/api/diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: this.cfg.user_id,
          session_id: this.cfg.session_id,
          name: this.cfg.name,
          diff,
          timestamp: Date.now(),
        }),
      });
      if (!res.ok) this.log.appendLine(`diff push failed: ${res.status}`);
    } catch (e: any) {
      this.log.appendLine(`diff push error: ${e?.message ?? e}`);
    }
  }
}
