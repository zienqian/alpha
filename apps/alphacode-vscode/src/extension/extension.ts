import * as vscode from "vscode";
import { formatDiagnosticsPromptBlock } from "../shared/ide-helpers";
import { AlphaCodeQuickFixProvider, FIX_DIAGNOSTIC_COMMAND } from "./code-actions";
import { IdeContextTracker } from "./ide-context";
import { AlphaCodeServerBridge } from "./server-bridge";
import { AlphaCodeSidebarProvider } from "./sidebar-provider";
import {
  SECONDARY_SIDEBAR_UNSUPPORTED_CONTEXT,
  supportsSecondarySidebar,
  VIEW_CONTAINERS,
} from "./webview-html";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const secondarySupported = supportsSecondarySidebar(vscode.version, vscode.env.appName);
  await vscode.commands.executeCommand(
    "setContext",
    SECONDARY_SIDEBAR_UNSUPPORTED_CONTEXT,
    !secondarySupported,
  );

  const serverBridge = new AlphaCodeServerBridge({
    extensionPath: context.extensionPath,
    getConfig: () => {
      const cfg = vscode.workspace.getConfiguration("alphacode");
      return {
        bunPath: cfg.get<string>("bunPath"),
        repositoryPath: cfg.get<string>("repositoryPath"),
        databasePath: cfg.get<string>("databasePath"),
      };
    },
    getWorkspaceRoots: () => (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath),
  });

  const ideContext = new IdeContextTracker();
  const provider = new AlphaCodeSidebarProvider(context.extensionUri, serverBridge, ideContext);

  context.subscriptions.push(
    ideContext,
    provider,
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new AlphaCodeQuickFixProvider(),
      { providedCodeActionKinds: AlphaCodeQuickFixProvider.providedCodeActionKinds },
    ),
    vscode.window.registerWebviewViewProvider(VIEW_CONTAINERS.primary.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  if (secondarySupported) {
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(VIEW_CONTAINERS.secondary.viewId, provider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("alphacode.openSidebar", () => provider.focusSidebar()),
    vscode.commands.registerCommand("alphacode.newChat", () => provider.triggerNewChat()),
    vscode.commands.registerCommand("alphacode.openInEditorTab", () => provider.openEditorPanel()),
    vscode.commands.registerCommand("alphacode.reconnectServer", () => provider.reconnectServer()),
    vscode.commands.registerCommand("alphacode.addSelectionToChat", async () => {
      const snippet = ideContext.createSelectionSnippet();
      if (!snippet) {
        void vscode.window.showInformationMessage("Open a local file in the editor to add it to AlphaCode.");
        return;
      }
      await provider.sendSnippetToChat(snippet);
    }),
    vscode.commands.registerCommand("alphacode.addFileToChat", async (uri?: vscode.Uri) => {
      const snippet = ideContext.createFileSnippet(uri);
      if (!snippet) {
        void vscode.window.showInformationMessage("Select a local file to add it to AlphaCode.");
        return;
      }
      await provider.sendSnippetToChat(snippet);
    }),
    vscode.commands.registerCommand("alphacode.addDiagnosticsToChat", async (uri?: vscode.Uri) => {
      const diagnostics = ideContext.collectDocumentDiagnostics(uri);
      if (diagnostics.length === 0) {
        void vscode.window.showInformationMessage("No errors or warnings found in the active file.");
        return;
      }
      const block = formatDiagnosticsPromptBlock(diagnostics);
      if (!block) return;
      await provider.sendPromptToChat({
        prompt: `Fix these editor diagnostics:\n\n${block}`,
      });
    }),
    vscode.commands.registerCommand(
      FIX_DIAGNOSTIC_COMMAND,
      async (uri?: vscode.Uri, range?: vscode.Range, diagnostics?: readonly vscode.Diagnostic[]) => {
        const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;
        if (!targetUri || targetUri.scheme !== "file") {
          void vscode.window.showInformationMessage("Open a local file with diagnostics to fix with AlphaCode.");
          return;
        }
        const items = ideContext.collectDocumentDiagnostics(targetUri, diagnostics);
        if (items.length === 0) {
          void vscode.window.showInformationMessage("No errors or warnings found at this location.");
          return;
        }
        const block = formatDiagnosticsPromptBlock(items);
        if (!block) return;
        let snippet;
        if (range) {
          try {
            const doc = await vscode.workspace.openTextDocument(targetUri);
            snippet = ideContext.createRangeSnippet(doc, range);
          } catch {
            // Document unavailable; continue with diagnostic details alone.
          }
        }
        await provider.sendPromptToChat({
          prompt: `Fix this diagnostic issue:\n\n${block}`,
          ...(snippet ? { snippet } : {}),
        });
      },
    ),
  );

  const openOnStartup = vscode.workspace.getConfiguration("alphacode").get<boolean>("openOnStartup", false);
  if (openOnStartup) {
    void provider.focusSidebar();
  }
}

export function deactivate(): void {
  // Subscriptions registered on ExtensionContext are disposed automatically by VS Code.
}
