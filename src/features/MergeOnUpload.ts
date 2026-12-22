import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { basename, extname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ConflictInfo } from '../core/Deployer';
import type { MergeBaseStore } from '../core/MergeBaseStore';
import type { ServerManager } from '../core/ServerManager';
import { log } from '../util/log';

const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0);

/**
 * Three-way merge with `git merge-file`: changes from both sides applied, overlapping ones as conflict markers — the
 * starting result the merge editor expects (as for a git merge). Undefined when git is not available.
 */
const mergeFile = (local: string, base: string, deployed: string, deployedLabel: string): Promise<Buffer | undefined> =>
  new Promise((resolve) =>
    execFile('git', ['merge-file', '-p', '-L', 'Local', '-L', 'Base', '-L', deployedLabel, local, base, deployed], { encoding: 'buffer', windowsHide: true, timeout: 10_000 }, (err, stdout) => {
      // The exit code is the number of conflicts; only a negative one (or no git) is a failure.
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? -1 : 0;
      resolve(code >= 0 && code < 128 ? stdout : undefined);
    }),
  );

/**
 * PhpStorm's "Merge and Upload": the local file and the newer server copy are merged in VS Code's merge editor, into
 * the local file itself; once the merge is completed (saved), the merged file is uploaded. The common ancestor is the
 * stored base revision when "Keep base copies for merging" is on; without one the local file is the base, so the
 * server's differences show as changes to take or leave (a two-way merge).
 *
 * Resolves true when the merge was completed (upload the local file), false when it was abandoned (skip the file),
 * undefined when the files cannot be merged (binary, or the merge editor is unavailable).
 */
export const mergeBeforeUpload = async (
  info: ConflictInfo,
  deps: { servers: ServerManager; bases: MergeBaseStore; tmpRoot: string; markOwnWrite: (localPath: string) => void },
): Promise<boolean | undefined> => {
  const { target, localPath, remotePath } = info;
  const name = basename(localPath);
  const dir = join(deps.tmpRoot, randomBytes(6).toString('hex'));
  await fs.mkdir(dir, { recursive: true });
  try {
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    const remoteCopy = join(dir, `${stem}.deployed${ext}`);
    const localCopy = join(dir, `${stem}.local${ext}`);
    const baseCopy = join(dir, `${stem}.base${ext}`);
    await deps.servers.pool(target.server).use((c) => c.download(remotePath, remoteCopy));
    const [remoteData, localData, base] = await Promise.all([fs.readFile(remoteCopy), fs.readFile(localPath), deps.bases.get(target.server.id, remotePath)]);
    if (isBinary(remoteData) || isBinary(localData)) {
      void vscode.window.showWarningMessage(`"${name}" is a binary file and cannot be merged.`);
      return undefined;
    }
    await fs.writeFile(localCopy, localData);
    await fs.writeFile(baseCopy, base ?? localData);
    const local = vscode.Uri.file(localPath);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
    if (open?.isDirty) await open.save();
    const original = await fs.readFile(localPath);
    // With a base, the result starts as git's three-way merge; without one it starts as the local file.
    const start = base ? await mergeFile(localCopy, baseCopy, remoteCopy, `Deployed on ${target.server.name}`) : undefined;
    if (start) {
      deps.markOwnWrite(localPath);
      await fs.writeFile(localPath, start);
    }

    const mergeTabs = () =>
      vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => (t.input as { result?: vscode.Uri } | undefined)?.result?.fsPath === localPath);
    let saved = false;
    let settle: (merged: boolean) => void = () => undefined;
    const done = new Promise<boolean>((resolve) => (settle = resolve));
    const subs = [
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.fsPath === localPath) saved = true;
      }),
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        // Merge editor tabs (TabInputTextMerge, not in the stable typings) carry the result file.
        if (e.closed.some((t) => (t.input as { result?: vscode.Uri } | undefined)?.result?.fsPath === localPath)) settle(saved);
      }),
    ];
    try {
      // VS Code's own merge editor (the command the Git extension uses to open it).
      await vscode.commands.executeCommand('_open.mergeEditor', {
        base: vscode.Uri.file(baseCopy),
        input1: { uri: vscode.Uri.file(localCopy), title: 'Local', description: vscode.workspace.asRelativePath(local) },
        input2: { uri: vscode.Uri.file(remoteCopy), title: `Deployed on ${target.server.name}`, description: remotePath },
        output: local,
      });
    } catch (e) {
      subs.forEach((d) => d.dispose());
      if (start) {
        deps.markOwnWrite(localPath);
        await fs.writeFile(localPath, original);
      }
      log.error('Opening the merge editor failed', e);
      void vscode.window.showErrorMessage(`The merge editor could not be opened: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
    // The merge editor's "Complete Merge" belongs to Git (conflicted files only): these buttons finish the merge.
    void vscode.window
      .showInformationMessage(
        base
          ? `Merging "${name}" with the version on ${target.server.name}.`
          : `Merging "${name}" with the version on ${target.server.name}. Without a base revision the server's differences are shown as changes to take or leave.`,
        'Save and Upload',
        'Skip File',
      )
      .then(async (choice) => {
        if (choice === 'Save and Upload') {
          const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
          if (doc && /^(<{7}|>{7}) /m.test(doc.getText())) {
            const ok = await vscode.window.showWarningMessage(`"${name}" still has conflict markers. Upload it anyway?`, { modal: true }, 'Upload');
            if (!ok) return;
          }
          deps.markOwnWrite(localPath);
          if (doc?.isDirty) await doc.save();
          saved = true;
          settle(true);
        } else if (choice === 'Skip File') settle(false);
      });
    const merged = await done;
    subs.forEach((d) => d.dispose());
    const tabsLeft = mergeTabs();
    deps.markOwnWrite(localPath); // the merged or restored file is uploaded (or skipped) here, not by automatic upload
    if (!merged) {
      // Abandoned: the local file goes back to how it was (no conflict markers left behind).
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === localPath);
      if (doc?.isDirty) {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), original.toString());
        await vscode.workspace.applyEdit(edit);
        await doc.save();
      }
      await fs.writeFile(localPath, original);
    }
    if (tabsLeft.length) await vscode.window.tabGroups.close(tabsLeft);
    log.info(merged ? `Merged ${remotePath} from ${target.server.name}` : `Merge of ${remotePath} abandoned; the file is skipped`);
    return merged;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
};
