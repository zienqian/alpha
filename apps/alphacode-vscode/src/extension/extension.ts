import * as vscode from "vscode";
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
  );

  const openOnStartup = vscode.workspace.getConfiguration("alphacode").get<boolean>("openOnStartup", false);
  if (openOnStartup) {
    void provider.focusSidebar();
  }
}

export function deactivate(): void {
  // Subscriptions registered on ExtensionContext are disposed automatically by VS Code.
}
