import * as vscode from 'vscode';
import { posix } from 'node:path';
import type { Services } from '../services';
import { parseRemoteUri, SCHEME } from '../fs/uri';
import { guarded } from './helpers';

/** Read-only documents with the last uploaded version of a remote file (left side of the Compare diff). */
const LAST_SCHEME = 'iremote-last';

const remoteDoc = (uri?: vscode.Uri): vscode.TextDocument | undefined => {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (target?.scheme !== SCHEME) return undefined;
  return vscode.workspace.textDocuments.find((d) => d.uri.toString() === target.toString());
};

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * PhpStorm's remote-edit actions for files opened with "Edit Remote File" (iremote:// editors): Upload / Refresh
 * Current Remote File and Compare with / Revert to Last Uploaded Version. Saving such an editor writes to the server,
 * so "upload" is a save and "last uploaded" is what the server had when the file was opened or last saved.
 */
export const registerRemoteEditCommands = (s: Services): vscode.Disposable[] => {
  const { fsProvider, config } = s;

  const notUploaded = vscode.window.createStatusBarItem('iremote.notUploaded', vscode.StatusBarAlignment.Left, 50);
  notUploaded.name = 'iRemote: Remote File Not Uploaded';
  notUploaded.command = 'iremote.uploadCurrentRemoteFile';
  const updateStatus = () => {
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.uri.scheme !== SCHEME || !doc.isDirty) return notUploaded.hide();
    const server = config.findServer(parseRemoteUri(doc.uri).serverId);
    notUploaded.text = `$(cloud-upload) Not uploaded to ${server?.name ?? 'the server'}`;
    notUploaded.tooltip = `Unsaved changes in ${posix.basename(doc.uri.path)}. Upload Current Remote File (${process.platform === 'darwin' ? '⇧⌥Q' : 'Shift+Alt+Q'}) saves them to the server.`;
    notUploaded.show();
  };

  const lastProvider: vscode.TextDocumentContentProvider = {
    provideTextDocumentContent: (uri) => {
      const kept = fsProvider.lastUploaded(uri.with({ scheme: SCHEME, query: '' }));
      return kept ? new TextDecoder().decode(kept.data) : '';
    },
  };

  const requireDoc = (uri?: vscode.Uri): vscode.TextDocument | undefined => {
    const doc = remoteDoc(uri);
    if (!doc) void vscode.window.showInformationMessage('Open a remote file first (Remote Host ▸ Edit Remote File).');
    return doc;
  };

  return [
    notUploaded,
    vscode.window.onDidChangeActiveTextEditor(updateStatus),
    vscode.workspace.onDidChangeTextDocument((e) => e.document === vscode.window.activeTextEditor?.document && updateStatus()),
    vscode.workspace.onDidSaveTextDocument(updateStatus),
    vscode.workspace.registerTextDocumentContentProvider(LAST_SCHEME, lastProvider),

    vscode.commands.registerCommand(
      'iremote.uploadCurrentRemoteFile',
      guarded('Upload current remote file', async (uri?: vscode.Uri) => {
        const doc = requireDoc(uri);
        if (!doc) return;
        const server = config.findServer(parseRemoteUri(doc.uri).serverId);
        if (!doc.isDirty) {
          vscode.window.setStatusBarMessage(`$(check) ${posix.basename(doc.uri.path)} is up to date on ${server?.name ?? 'the server'}`, 4000);
          return;
        }
        if (await doc.save()) vscode.window.setStatusBarMessage(`$(check) Uploaded ${posix.basename(doc.uri.path)} to ${server?.name ?? 'the server'}`, 4000);
        updateStatus();
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.refreshCurrentRemoteFile',
      guarded('Refresh current remote file', async (uri?: vscode.Uri) => {
        const doc = requireDoc(uri);
        if (!doc) return;
        if (doc.isDirty) {
          const ok = await vscode.window.showWarningMessage(
            `Discard your changes to "${posix.basename(doc.uri.path)}" and load the server version?`,
            { modal: true },
            'Discard and Refresh',
          );
          if (!ok) return;
        }
        fsProvider.notifyChanged([doc.uri]);
        fsProvider.forgetVersion(doc.uri);
        await vscode.window.showTextDocument(doc);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        updateStatus();
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.compareWithLastUploaded',
      guarded('Compare with last uploaded version', async (uri?: vscode.Uri) => {
        const doc = requireDoc(uri);
        if (!doc) return;
        const kept = fsProvider.lastUploaded(doc.uri);
        if (!kept) return void vscode.window.showInformationMessage(`No uploaded version of "${posix.basename(doc.uri.path)}" is known in this session.`);
        const left = doc.uri.with({ scheme: LAST_SCHEME, query: String(kept.at) });
        const name = posix.basename(doc.uri.path);
        await vscode.commands.executeCommand('vscode.diff', left, doc.uri, `${name} (last uploaded ${time(kept.at)}) ↔ ${name}`);
      }),
    ),

    vscode.commands.registerCommand(
      'iremote.revertToLastUploaded',
      guarded('Revert to last uploaded version', async (uri?: vscode.Uri) => {
        const doc = requireDoc(uri);
        if (!doc) return;
        const kept = fsProvider.lastUploaded(doc.uri);
        const name = posix.basename(doc.uri.path);
        if (!kept) return void vscode.window.showInformationMessage(`No uploaded version of "${name}" is known in this session.`);
        const text = new TextDecoder().decode(kept.data);
        if (text === doc.getText()) return void vscode.window.showInformationMessage(`"${name}" is the same as the last uploaded version.`);
        const ok = await vscode.window.showWarningMessage(
          `Revert "${name}" to the version last uploaded (${time(kept.at)})?`,
          { modal: true, detail: 'Your edits since then are replaced in the editor. Save (or Upload Current Remote File) to write it to the server.' },
          'Revert',
        );
        if (!ok) return;
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
        await vscode.workspace.applyEdit(edit);
        updateStatus();
      }),
    ),
  ];
};
