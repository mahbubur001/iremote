import * as vscode from 'vscode';
import type { TaskInfo, TransferQueue } from '../core/TransferQueue';
import { webviewHtml } from '../webviews/html';
import type { TransfersToHost, TransfersToWebview, UiTransfer } from '../../webview/shared/protocol';

/** Rows sent to the view (the queue keeps up to 500 finished tasks). */
const MAX_ROWS = 300;

/**
 * PhpStorm "File Transfer" tool window: every operation with direction, status, progress and error. A webview view
 * (webview/transfers) for the progress bars, filters and summary a tree view cannot show.
 */
export class TransferView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private readonly disposables: vscode.Disposable[] = [];
  private refreshTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly queue: TransferQueue,
  ) {
    this.disposables.push(vscode.window.registerWebviewViewProvider('iremote.transfers', this, { webviewOptions: { retainContextWhenHidden: true } }));
    const schedule = () => {
      if (this.refreshTimer) return;
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = undefined;
        this.update();
      }, 150);
    };
    queue.on('changed', schedule);
    queue.on('idle', schedule);
    this.disposables.push(
      new vscode.Disposable(() => {
        queue.off('changed', schedule);
        queue.off('idle', schedule);
      }),
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview')] };
    view.webview.html = webviewHtml(view.webview, this.context.extensionUri, 'transfers', 'File Transfer');
    const sub = view.webview.onDidReceiveMessage((m: TransfersToHost) => void this.onMessage(m));
    view.onDidDispose(() => {
      sub.dispose();
      this.view = undefined;
    });
    this.update();
  }

  private openUri(t: TaskInfo): vscode.Uri | undefined {
    if (t.kind === 'upload' && t.status !== 'failed') return vscode.Uri.file(t.source);
    if (t.kind === 'download' && t.status === 'done') return vscode.Uri.file(t.target);
    return undefined;
  }

  private update(): void {
    const pending = this.queue.pendingCount;
    if (!this.view) return;
    this.view.badge = pending ? { value: pending, tooltip: `${pending} transfer(s) in progress` } : undefined;
    const tasks: UiTransfer[] = this.queue.tasks
      .slice(-MAX_ROWS)
      .reverse()
      .map((t) => ({ ...t, openable: !!this.openUri(t) }));
    const msg: TransfersToWebview = { type: 'tasks', tasks, isMac: process.platform === 'darwin' };
    void this.view.webview.postMessage(msg);
  }

  private async onMessage(m: TransfersToHost): Promise<void> {
    switch (m.type) {
      case 'ready':
        return this.update();
      case 'open': {
        const t = this.queue.tasks.find((x) => x.id === m.id);
        const uri = t && this.openUri(t);
        if (uri) await vscode.commands.executeCommand('vscode.open', uri);
        return;
      }
      case 'cancel':
        return this.queue.cancel(m.serverId);
      case 'clear':
        return this.queue.clearFinished();
      case 'copy':
        return vscode.env.clipboard.writeText(m.text);
    }
  }

  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}
