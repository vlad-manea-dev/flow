import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

export interface SessionConfig {
  user_id: string;
  session_id: string;
  name: string;
}

const CONFIG_DIR = '.vscode';
const CONFIG_FILE = 'flowstate.json';

function configPath(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return undefined;
  return path.join(folder.uri.fsPath, CONFIG_DIR, CONFIG_FILE);
}

export function loadSession(): SessionConfig | undefined {
  const p = configPath();
  if (!p || !fs.existsSync(p)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as SessionConfig;
  } catch {
    return undefined;
  }
}

export function saveSession(cfg: SessionConfig): void {
  const p = configPath();
  if (!p) throw new Error('No workspace folder open');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
}

export function clearSession(): void {
  const p = configPath();
  if (p && fs.existsSync(p)) fs.unlinkSync(p);
}

function randomId(len = 8): string {
  return Math.random().toString(36).slice(2, 2 + len);
}

export async function onboard(): Promise<SessionConfig | undefined> {
  const name = await vscode.window.showInputBox({
    prompt: 'Your name (shown to teammates)',
    ignoreFocusOut: true,
    validateInput: v => (v.trim() ? null : 'Name is required'),
  });
  if (!name) return undefined;

  const sessionInput = await vscode.window.showInputBox({
    prompt: 'Session code (leave blank to create a new one)',
    ignoreFocusOut: true,
  });
  if (sessionInput === undefined) return undefined;

  const session_id = sessionInput.trim() || randomId(6);
  const user_id = randomId(10);
  const cfg: SessionConfig = { user_id, session_id, name: name.trim() };
  saveSession(cfg);

  if (!sessionInput.trim()) {
    vscode.window.showInformationMessage(
      `FlowState session created: ${session_id} — share this code with your team`
    );
  } else {
    vscode.window.showInformationMessage(`FlowState joined session ${session_id}`);
  }
  return cfg;
}
