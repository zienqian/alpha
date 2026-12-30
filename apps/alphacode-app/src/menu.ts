import type { MenuItemConstructorOptions } from "electron";
import type { DesktopCommand } from "./commands";

export interface ApplicationMenuOptions {
  platform: NodeJS.Platform;
  locale: string;
  isPackaged: boolean;
  applicationName: string;
  onCommand: (command: DesktopCommand) => void;
  onInstallCli?: () => void;
  onMoveToApplications?: () => void;
  onCheckForUpdates?: () => void;
}

export function buildApplicationMenuTemplate({
  platform,
  locale,
  isPackaged,
  applicationName,
  onCommand,
  onInstallCli,
  onMoveToApplications,
  onCheckForUpdates,
}: ApplicationMenuOptions): MenuItemConstructorOptions[] {
  const chinese = locale.toLowerCase().startsWith("zh");
  const label = (zh: string, en: string) => (chinese ? zh : en);
  const darwin = platform === "darwin";

  const checkForUpdatesItem: MenuItemConstructorOptions[] = onCheckForUpdates
    ? [{
      label: label("检查更新…", "Check for Updates…"),
      click: onCheckForUpdates,
    }]
    : [];

  const macAppMenu: MenuItemConstructorOptions = {
    label: applicationName,
    submenu: [
      { role: "about" },
      ...checkForUpdatesItem,
      { type: "separator" },
      {
        label: label("设置…", "Settings…"),
        accelerator: "CmdOrCtrl+,",
        click: () => onCommand("open-settings"),
      },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ],
  };

  const fileMenu: MenuItemConstructorOptions = {
    label: label("文件", "File"),
    submenu: [
      {
        label: label("新聊天", "New Chat"),
        accelerator: "CmdOrCtrl+N",
        click: () => onCommand("new-chat"),
      },
      {
        label: label("新建 Worktree 会话", "New Worktree Session"),
        accelerator: "CmdOrCtrl+Shift+N",
        click: () => onCommand("new-worktree-chat"),
      },
      {
        label: label("打开项目文件夹…", "Open Project Folder…"),
        accelerator: "CmdOrCtrl+O",
        click: () => onCommand("open-project"),
      },
      ...(!darwin ? [
        { type: "separator" as const },
        {
          label: label("设置…", "Settings…"),
          accelerator: "CmdOrCtrl+,",
          click: () => onCommand("open-settings"),
        },
      ] : []),
    ],
  };

  const editMenu: MenuItemConstructorOptions = {
    label: label("编辑", "Edit"),
    submenu: [
      { role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: label("视图", "View"),
    submenu: [
      {
        label: label("命令面板与搜索…", "Command Palette & Search…"),
        accelerator: "CmdOrCtrl+K",
        click: () => onCommand("command-palette"),
      },
      {
        label: label("切换侧栏", "Toggle Sidebar"),
        accelerator: "CmdOrCtrl+B",
        click: () => onCommand("toggle-sidebar"),
      },
      {
        label: label("切换工作区差异", "Toggle Workspace Diff"),
        accelerator: "CmdOrCtrl+Shift+D",
        click: () => onCommand("toggle-diff"),
      },
      { type: "separator" },
      {
        label: label("Alfi", "Alfi"),
        click: () => onCommand("open-alfi"),
      },
      {
        label: label("定时任务", "Scheduled Tasks"),
        click: () => onCommand("open-schedules"),
      },
      {
        label: label("技能市场", "Skills"),
        click: () => onCommand("open-skills"),
      },
      { type: "separator" },
      { role: "reload" }, { role: "forceReload" }, { type: "separator" },
      { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" },
      { role: "togglefullscreen" }, ...(!isPackaged ? [{ role: "toggleDevTools" as const }] : []),
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: label("窗口", "Window"),
    submenu: [{ role: "minimize" }, { role: "close" }],
  };

  const toolsSubmenu: MenuItemConstructorOptions[] = [];
  if (isPackaged && onInstallCli) {
    toolsSubmenu.push({
      label: label("安装 alphacode 终端命令…", "Install alphacode Terminal Command…"),
      click: onInstallCli,
    });
  }
  if (darwin && isPackaged && onMoveToApplications) {
    toolsSubmenu.push({
      label: label("移至「应用程序」文件夹…", "Move to Applications Folder…"),
      click: onMoveToApplications,
    });
  }
  const toolsMenu: MenuItemConstructorOptions[] = toolsSubmenu.length > 0
    ? [{ label: label("工具", "Tools"), submenu: toolsSubmenu }]
    : [];

  const helpMenu: MenuItemConstructorOptions = {
    label: label("帮助", "Help"),
    submenu: [
      ...(!darwin && checkForUpdatesItem.length ? [...checkForUpdatesItem, { type: "separator" as const }] : []),
      {
        label: label("快捷键", "Keyboard Shortcuts"),
        accelerator: "CmdOrCtrl+/",
        click: () => onCommand("keyboard-shortcuts"),
      },
    ],
  };

  return [
    ...(darwin ? [macAppMenu] : []),
    fileMenu,
    editMenu,
    viewMenu,
    windowMenu,
    ...toolsMenu,
    helpMenu,
  ];
}
