import { randomUUID } from "node:crypto";
import { basename, isAbsolute, relative, resolve } from "node:path";
import * as vscode from "vscode";
import type {
  ActiveEditorContext,
  DiagnosticItem,
  IdeContextState,
  IdeDiagnosticsSummary,
  SnippetAttachment,
} from "../shared/protocol";
import { MAX_PROMPT_DIAGNOSTICS, sortAndCapDiagnostics } from "../shared/ide-helpers";

const MAX_SNIPPET_CHARS = 12_000;
const DIAGNOSTICS_DEBOUNCE_MS = 150;

function formatDiagnosticCode(code: vscode.Diagnostic["code"]): string | undefined {
  if (typeof code === "string" || typeof code === "number") {
    return String(code);
  }
  if (code && typeof code === "object" && "value" in code) {
    return String(code.value);
  }
  return undefined;
}

function toDiagnosticItem(
  uri: vscode.Uri,
  diagnostic: vscode.Diagnostic,
  workspaceRoot?: string,
): DiagnosticItem | undefined {
  if (uri.scheme !== "file") return undefined;
  const severity = diagnostic.severity === vscode.DiagnosticSeverity.Error
    ? "error"
    : diagnostic.severity === vscode.DiagnosticSeverity.Warning
      ? "warning"
      : undefined;
  if (!severity) return undefined;
  const fsPath = uri.fsPath;
  const message = diagnostic.message.trim();
  if (!message) return undefined;
  return {
    fsPath,
    relativePath: toRelativePath(fsPath, workspaceRoot),
    fileName: basename(fsPath),
    line: diagnostic.range.start.line + 1,
    column: diagnostic.range.start.character + 1,
    severity,
    message: message.length > 500 ? `${message.slice(0, 500)}…` : message,
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(formatDiagnosticCode(diagnostic.code) ? { code: formatDiagnosticCode(diagnostic.code) } : {}),
  };
}

function collectDiagnosticsSummary(
  activeUri: vscode.Uri | undefined,
  workspaceRoot?: string,
): IdeDiagnosticsSummary | undefined {
  let workspaceErrorCount = 0;
  let workspaceWarningCount = 0;
  for (const [uri, list] of vscode.languages.getDiagnostics()) {
    if (uri.scheme !== "file") continue;
    for (const diag of list) {
      if (diag.severity === vscode.DiagnosticSeverity.Error) workspaceErrorCount++;
      else if (diag.severity === vscode.DiagnosticSeverity.Warning) workspaceWarningCount++;
    }
  }

  let totalActiveErrors = 0;
  let totalActiveWarnings = 0;
  const activeItems: DiagnosticItem[] = [];
  if (activeUri && activeUri.scheme === "file") {
    for (const diag of vscode.languages.getDiagnostics(activeUri)) {
      if (diag.severity === vscode.DiagnosticSeverity.Error) totalActiveErrors++;
      else if (diag.severity === vscode.DiagnosticSeverity.Warning) totalActiveWarnings++;
      const item = toDiagnosticItem(activeUri, diag, workspaceRoot);
      if (item) activeItems.push(item);
    }
  }

  if (
    activeItems.length === 0
    && workspaceErrorCount === 0
    && workspaceWarningCount === 0
  ) {
    return undefined;
  }

  return {
    activeFile: sortAndCapDiagnostics(activeItems, MAX_PROMPT_DIAGNOSTICS),
    totalActiveErrors,
    totalActiveWarnings,
    workspaceErrorCount,
    workspaceWarningCount,
  };
}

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
  private diagnosticsTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    this.state = this.computeState();
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeTextEditorSelection(() => this.refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
      vscode.languages.onDidChangeDiagnostics(() => this.scheduleRefresh()),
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

  createRangeSnippet(document: vscode.TextDocument, range: vscode.Range): SnippetAttachment | undefined {
    if (document.uri.scheme !== "file") return undefined;
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const fsPath = document.uri.fsPath;
    const startLine = Math.max(0, range.start.line - 3);
    const endLine = Math.min(Math.max(0, document.lineCount - 1), range.end.line + 3);
    const expanded = new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length);
    const text = document.getText(expanded).slice(0, MAX_SNIPPET_CHARS);
    return {
      id: randomUUID(),
      fsPath,
      relativePath: toRelativePath(fsPath, workspaceRoot),
      fileName: basename(fsPath),
      languageId: document.languageId,
      startLine: startLine + 1,
      endLine: endLine + 1,
      text,
    };
  }

  collectDocumentDiagnostics(
    uri?: vscode.Uri,
    diagnostics?: readonly vscode.Diagnostic[],
  ): readonly DiagnosticItem[] {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!targetUri || targetUri.scheme !== "file") return [];
    const workspaceRoot = getPrimaryWorkspaceFolder()?.uri.fsPath;
    const sourceList = diagnostics ?? vscode.languages.getDiagnostics(targetUri);
    const items: DiagnosticItem[] = [];
    for (const diag of sourceList) {
      const item = toDiagnosticItem(targetUri, diag, workspaceRoot);
      if (item) items.push(item);
    }
    return sortAndCapDiagnostics(items, MAX_PROMPT_DIAGNOSTICS);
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
    const activeEditor = vscode.window.activeTextEditor;
    return {
      workspaceRoot,
      workspaceName: folder?.name,
      activeEditor: extractActiveEditor(activeEditor, workspaceRoot),
      diagnostics: collectDiagnosticsSummary(activeEditor?.document.uri, workspaceRoot),
    };
  }

  private scheduleRefresh(): void {
    if (this.diagnosticsTimer) clearTimeout(this.diagnosticsTimer);
    this.diagnosticsTimer = setTimeout(() => {
      this.diagnosticsTimer = undefined;
      this.refresh();
    }, DIAGNOSTICS_DEBOUNCE_MS);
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
    if (this.diagnosticsTimer) {
      clearTimeout(this.diagnosticsTimer);
      this.diagnosticsTimer = undefined;
    }
    this.listeners.clear();
    for (const item of this.disposables) item.dispose();
  }
}
