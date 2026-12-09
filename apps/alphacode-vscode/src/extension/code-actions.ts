import * as vscode from "vscode";

export const FIX_DIAGNOSTIC_COMMAND = "alphacode.fixDiagnosticAtRange";

export class AlphaCodeQuickFixProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] | undefined {
    if (document.uri.scheme !== "file") return undefined;

    const relevant = context.diagnostics.filter(
      diag => diag.severity === vscode.DiagnosticSeverity.Error || diag.severity === vscode.DiagnosticSeverity.Warning,
    );
    if (relevant.length === 0) return undefined;

    const action = new vscode.CodeAction(
      relevant.length === 1 ? "Fix with AlphaCode" : `Fix ${relevant.length} issues with AlphaCode`,
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = relevant;
    action.isPreferred = false;
    action.command = {
      command: FIX_DIAGNOSTIC_COMMAND,
      title: action.title,
      arguments: [document.uri, range, relevant],
    };
    return [action];
  }
}
