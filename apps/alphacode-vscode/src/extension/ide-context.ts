import { randomUUID } from "node:crypto";
import { basename, isAbsolute, relative, resolve } from "node:path";
import * as vscode from "vscode";
import type { ActiveEditorContext, IdeContextState, SnippetAttachment } from "../shared/protocol";

const MAX_SNIPPET_CHARS = 12_000;

function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function getPrimaryWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.workspaceFolders?.[0];
}

function toRelativePath(fsPath: string, workspaceRoot?: string): string {
  if (!workspaceRoot) return basename(fsPath);
  const rel = relative(workspaceRoot, fsPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return toPosix(fsPath);
  return toPosix(rel);
}

function extractActiveEditor(editor: vscode.TextEditor | undefined, workspaceRoot?: string): ActiveEditorContext | undefined {
  if (!editor || editor.document.uri.scheme !== "file") return undefined;
  const fsPath = editor.document.uri.fsPath;
  const relativePath = toRelativePath(fsPath, workspaceRoot);
  const selection = editor.selection;
  const hasSelection = !selection.isEmpty;
  const rawSelected = hasSelection ? editor.document.getText(selection) : undefined;
  const selectedText = rawSelected && rawSelected.length > MAX_SNIPPET_CHARS
    ? `${rawSelected.slice(0, MAX_SNIPPET_CHARS)}\n…(truncated)`
    : rawSelected;

  return {
    fsPath,
    relativePath,
    fileName: basename(fsPath),
    languageId: editor.document.languageId,
    ...(hasSelection
      ? {
          selectionStartLine: selection.start.line + 1,
          selectionEndLine: selection.end.line + 1,
          selectedText,
        }
      : {}),
  };
}

export class IdeContextTracker implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly listeners = new Set<(state: IdeContextState) => void>();
  private state: IdeContextState;

  constructor() {
    this.state = this.computeState();
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeTextEditorSelection(() => this.refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
    );
  }

  getState(): IdeContextState {
    return this.state;
  }

  onDidChange(listener: (state: IdeContextState) => void): vscode.Disposable {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  createSelectionSnippet(): SnippetAttachment | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") return undefined;
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const fsPath = editor.document.uri.fsPath;
    const selection = editor.selection;
    const hasSelection = !selection.isEmpty;
    const text = hasSelection ? editor.document.getText(selection).slice(0, MAX_SNIPPET_CHARS) : undefined;
    return {
      id: randomUUID(),
      fsPath,
      relativePath: toRelativePath(fsPath, workspaceRoot),
      fileName: basename(fsPath),
      languageId: editor.document.languageId,
      ...(hasSelection
        ? {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
            text,
          }
        : {}),
    };
  }

  createFileSnippet(uri?: vscode.Uri): SnippetAttachment | undefined {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!targetUri || targetUri.scheme !== "file") return undefined;
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const fsPath = targetUri.fsPath;
    return {
      id: randomUUID(),
      fsPath,
      relativePath: toRelativePath(fsPath, workspaceRoot),
      fileName: basename(fsPath),
    };
  }

  async openFile(filePath: string, line?: number): Promise<void> {
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const resolved = isAbsolute(filePath)
      ? filePath
      : workspaceRoot
        ? resolve(workspaceRoot, filePath)
        : resolve(filePath);
    const uri = vscode.Uri.file(resolved);
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    if (typeof line === "number" && Number.isFinite(line) && line >= 1) {
      const zeroLine = Math.min(Math.max(0, Math.floor(line) - 1), Math.max(0, document.lineCount - 1));
      const position = new vscode.Position(zeroLine, 0);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }
  }

  async openDiff(filePath: string): Promise<void> {
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const resolved = isAbsolute(filePath)
      ? filePath
      : workspaceRoot
        ? resolve(workspaceRoot, filePath)
        : resolve(filePath);
    const uri = vscode.Uri.file(resolved);
    try {
      await vscode.commands.executeCommand("git.openChange", uri);
    } catch {
      await this.openFile(resolved);
    }
  }

  private computeState(): IdeContextState {
    const folder = getPrimaryWorkspaceFolder();
    const workspaceRoot = folder?.uri.fsPath;
    return {
      workspaceRoot,
      workspaceName: folder?.name,
      activeEditor: extractActiveEditor(vscode.window.activeTextEditor, workspaceRoot),
    };
  }

  private refresh(): void {
    const next = this.computeState();
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  dispose(): void {
    this.listeners.clear();
    for (const item of this.disposables) item.dispose();
  }
}
