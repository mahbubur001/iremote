import * as vscode from 'vscode';
import { posix } from 'node:path';
import { errorMessage } from '../protocol/types';
import { log } from '../util/log';
import { webviewHtml } from './html';
import type { PermissionsInit, PermissionsToHost, PermissionsToWebview } from '../../webview/shared/protocol';

const VIEW_TYPE = 'iremote.permissions';
const SCHEME = 'iremote-permissions';
/** VS Code's internal MODAL_EDITOR_GROUP and AUX_WINDOW_GROUP (see SettingsPanel). */
const MODAL_GROUP = -4;
const AUX_WINDOW_GROUP = -3;

export interface PermissionsResult {
  mode: number;
  recursive: boolean;
}

interface Request {
  init: PermissionsInit;
  resolve: (r: PermissionsResult | undefined) => void;
}

/**
 * PhpStorm's "File '…' Permissions" dialog: an R/W/X × Owner/Group/Others grid kept in step with an Octal field.
 * Opens like Deployment Settings (`iremote.settings.openIn`): a popup over the window when VS Code's modal editor is
 * available, else a floating window, or an editor tab.
 */
export class PermissionsPanel {
  private static pending?: Request;
  private static current?: { panel: vscode.WebviewPanel; resolve: Request['resolve'] };
  private static seq = 0;

  static register(context: vscode.ExtensionContext): vscode.Disposable {
    return vscode.window.registerCustomEditorProvider(
      VIEW_TYPE,
      {
        openCustomDocument: (uri) => ({ uri, dispose: () => undefined }),
        resolveCustomEditor: (doc, panel) => {
          const req = PermissionsPanel.pending;
          PermissionsPanel.pending = undefined;
          if (doc.uri.scheme !== SCHEME || !req) {
            panel.dispose();
            return;
          }
          PermissionsPanel.attach(context, panel, req);
        },
      } satisfies vscode.CustomReadonlyEditorProvider,
    );
  }

  /** Shows the dialog; resolves with the chosen mode, or undefined when cancelled or closed. */
  static ask(context: vscode.ExtensionContext, init: PermissionsInit): Promise<PermissionsResult | undefined> {
    // One dialog at a time, like a modal: a new request cancels the open one.
    PermissionsPanel.current?.panel.dispose();
    return new Promise((resolve) => {
      const req: Request = { init, resolve };
      const openIn = vscode.workspace.getConfiguration('iremote').get<string>('settings.openIn', 'popup');
      if (openIn === 'editor') return PermissionsPanel.openTab(context, req);
      const modal = openIn === 'popup' && vscode.workspace.getConfiguration('workbench.editor').get<string>('useModal', 'off') !== 'off';
      PermissionsPanel.pending = req;
      const fallback = (why: string) => {
        if (PermissionsPanel.pending !== req) return;
        log.info(`Permissions ${modal ? 'popup' : 'window'} unavailable (${why}), using an editor tab`);
        PermissionsPanel.pending = undefined;
        PermissionsPanel.openTab(context, req);
      };
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.path ?? '/';
      // A fresh resource each time, so VS Code opens a new dialog instead of revealing a closed one's editor.
      const uri = vscode.Uri.from({ scheme: SCHEME, path: posix.join(root, 'Permissions.iremote-permissions'), query: String(++PermissionsPanel.seq) });
      void Promise.resolve(
        vscode.commands.executeCommand('_workbench.openWith', uri, VIEW_TYPE, [modal ? MODAL_GROUP : AUX_WINDOW_GROUP, { pinned: true }]),
      ).then(
        () => fallback('no editor opened'),
        (e) => fallback(errorMessage(e)),
      );
    });
  }

  private static webviewOptions(context: vscode.ExtensionContext): vscode.WebviewOptions {
    return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview')] };
  }

  private static openTab(context: vscode.ExtensionContext, req: Request): void {
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, req.init.title, vscode.ViewColumn.Active, PermissionsPanel.webviewOptions(context));
    PermissionsPanel.attach(context, panel, req);
  }

  private static attach(context: vscode.ExtensionContext, panel: vscode.WebviewPanel, req: Request): void {
    let done = false;
    const finish = (r: PermissionsResult | undefined) => {
      if (done) return;
      done = true;
      if (PermissionsPanel.current?.panel === panel) PermissionsPanel.current = undefined;
      req.resolve(r);
    };
    PermissionsPanel.current = { panel, resolve: req.resolve };
    panel.title = req.init.title;
    panel.webview.options = PermissionsPanel.webviewOptions(context);
    panel.webview.html = webviewHtml(panel.webview, context.extensionUri, 'permissions', req.init.title);
    const subs: vscode.Disposable[] = [
      panel.webview.onDidReceiveMessage((m: PermissionsToHost) => {
        if (m.type === 'ready') {
          void panel.webview.postMessage({ type: 'init', ...req.init } satisfies PermissionsToWebview);
        } else if (m.type === 'cancel') {
          finish(undefined);
          panel.dispose();
        } else if (m.type === 'ok') {
          finish({ mode: m.mode & 0o7777, recursive: m.recursive });
          panel.dispose();
        }
      }),
      panel.onDidDispose(() => {
        finish(undefined);
        subs.forEach((d) => d.dispose());
      }),
    ];
  }
}
