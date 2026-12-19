import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProviders } from "@/components/providers";
import { SidebarProvider } from "@/components/ui/sidebar";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import {
  DEFAULT_SIDEBAR_SORT,
  SIDEBAR_SORT_STORAGE_KEY,
  flattenSortedSessions,
  moveIdByOffset,
  parseSidebarSortPreferences,
  reorderIds,
  sortFolders,
  sortSessions,
} from "@/features/sessions/sidebar-sort";
import type { SessionFolder } from "@/features/sessions/types";

const sampleFolders: SessionFolder[] = [
  {
    id: "proj-zeta",
    name: "Zeta",
    path: "/work/zeta",
    sessions: [
      {
        id: "z-newer",
        title: "Refactor auth",
        description: "",
        messages: [],
        createdAt: "2026-12-01T08:00:00.000Z",
        updatedAt: "2026-12-10T12:00:00.000Z",
      },
      {
        id: "z-older",
        title: "Add billing",
        description: "",
        messages: [],
        createdAt: "2026-12-09T08:00:00.000Z",
        updatedAt: "2026-12-09T09:00:00.000Z",
      },
    ],
  },
  {
    id: "proj-alpha",
    name: "Alpha",
    path: "/work/alpha",
    sessions: [
      {
        id: "a-latest",
        title: "Build dashboard",
        description: "",
        messages: [],
        createdAt: "2026-12-11T08:00:00.000Z",
        updatedAt: "2026-12-11T08:00:00.000Z",
      },
    ],
  },
  {
    id: "proj-beta",
    name: "Beta",
    path: "/work/beta",
    sessions: [],
  },
];

function renderSidebar(folders: SessionFolder[] = sampleFolders, onNewSession: () => void = vi.fn()) {
  return render(
    <AppProviders>
      <SidebarProvider>
        <SessionSidebar
          folders={folders}
          onCreateProject={vi.fn()}
          onDeleteProject={vi.fn().mockResolvedValue(undefined)}
          selectedSessionId="a-latest"
          onSelectSession={vi.fn()}
          onNewSession={onNewSession}
          onRenameSession={vi.fn().mockResolvedValue(undefined)}
          onDeleteSession={vi.fn().mockResolvedValue(undefined)}
          creatingIds={{}}
          loading={false}
          refreshing={false}
          error={null}
          onRefresh={vi.fn()}
          onOpenSettings={vi.fn()}
          settingsActive={false}
        />
      </SidebarProvider>
    </AppProviders>,
  );
}

function openSidebarMenu() {
  const trigger = screen.getByRole("button", { name: "整理与排序" });
  fireEvent.keyDown(trigger, { key: "Enter" });
}

async function openSubmenu(name: string) {
  const trigger = await screen.findByRole("menuitem", { name });
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
}

afterEach(() => {
  window.localStorage.removeItem(SIDEBAR_SORT_STORAGE_KEY);
});

describe("sidebar-sort helpers", () => {
  it("parses valid preferences and falls back safely for corrupt or invalid storage", () => {
    expect(parseSidebarSortPreferences(null)).toEqual(DEFAULT_SIDEBAR_SORT);
    expect(parseSidebarSortPreferences("not-json")).toEqual(DEFAULT_SIDEBAR_SORT);
    expect(
      parseSidebarSortPreferences(
        JSON.stringify({
          organize: "invalid",
          sort: "manual",
          projectOrder: ["p2", "p1", "p2", 123],
          sessionOrderByProject: { p1: ["s2", "s1"] },
          mergedSessionOrder: ["s2"],
        }),
      ),
    ).toEqual({
      organize: "projects",
      sort: "manual",
      projectOrder: ["p2", "p1"],
      sessionOrderByProject: { p1: ["s2", "s1"] },
      mergedSessionOrder: ["s2"],
    });
  });

  it("sorts projects and sessions by last updated or manual order", () => {
    expect(
      sortFolders(sampleFolders, { sort: "updated", projectOrder: [], sessionOrderByProject: {} }).map(f => f.name),
    ).toEqual(["Alpha", "Zeta", "Beta"]);

    const manual = sortFolders(sampleFolders, {
      sort: "manual",
      projectOrder: ["proj-beta", "proj-zeta", "proj-alpha"],
      sessionOrderByProject: { "proj-zeta": ["z-older", "z-newer"] },
    });
    expect(manual.map(f => f.name)).toEqual(["Beta", "Zeta", "Alpha"]);
    expect(manual[1]?.sessions.map(s => s.id)).toEqual(["z-older", "z-newer"]);

    // New unseen sessions appear at the top in manual mode so newly created chats stay visible
    const withNew = sortSessions(
      [
        ...(sampleFolders[0]?.sessions ?? []),
        { id: "z-brand-new", title: "Brand new", description: "", messages: [], updatedAt: "2026-12-12T00:00:00.000Z" },
      ],
      "manual",
      ["z-older", "z-newer"],
    );
    expect(withNew.map(s => s.id)).toEqual(["z-brand-new", "z-older", "z-newer"]);
  });

  it("flattens sessions for merged view in updated and manual modes", () => {
    expect(
      flattenSortedSessions(sampleFolders, { sort: "updated", mergedSessionOrder: [] }).map(item => [
        item.session.id,
        item.folder.name,
      ]),
    ).toEqual([
      ["a-latest", "Alpha"],
      ["z-newer", "Zeta"],
      ["z-older", "Zeta"],
    ]);

    expect(
      flattenSortedSessions(sampleFolders, {
        sort: "manual",
        mergedSessionOrder: ["z-older", "a-latest", "z-newer"],
      }).map(item => item.session.id),
    ).toEqual(["z-older", "a-latest", "z-newer"]);
  });

  it("reorders IDs by drag position and keyboard offset", () => {
    expect(reorderIds(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(reorderIds(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);
    expect(moveIdByOffset(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveIdByOffset(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveIdByOffset(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
  });
});

describe("SessionSidebar Codex-style organize & sort menu", () => {
  it("supports collapsing all projects, switching organize modes, manual reordering, and persisting preferences", async () => {
    const { unmount } = renderSidebar();
    const nav = screen.getByRole("navigation", { name: "文件夹与会话" });

    // Default: 分项目显示 + 最近更新 (Alpha > Zeta > Beta)
    expect(
      within(nav)
        .getAllByRole("button", { name: /^文件夹 / })
        .map(btn => btn.getAttribute("aria-label")),
    ).toEqual(["文件夹 Alpha", "文件夹 Zeta", "文件夹 Beta"]);

    // 1. Collapse all projects from main menu
    openSidebarMenu();
    const collapseBtn = await screen.findByRole("menuitem", { name: "折叠所有项目" });
    fireEvent.click(collapseBtn);
    for (const btn of within(nav).getAllByRole("button", { name: /^文件夹 / })) {
      expect(btn.getAttribute("aria-expanded")).toBe("false");
    }

    // Re-open Zeta folder to inspect its sessions
    fireEvent.click(within(nav).getByRole("button", { name: "文件夹 Zeta" }));

    // 2. Switch 聊天排序方式 -> 手动排序
    openSidebarMenu();
    await openSubmenu("聊天排序方式");
    const manualOption = await screen.findByRole("menuitemradio", { name: "手动排序" });
    expect(manualOption.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(manualOption);

    // Reorder Zeta project up before Alpha via keyboard shortcut (Alt+ArrowUp)
    const zetaFolder = within(nav).getByRole("button", { name: "文件夹 Zeta" });
    fireEvent.keyDown(zetaFolder, { key: "ArrowUp", altKey: true });
    expect(
      within(nav)
        .getAllByRole("button", { name: /^文件夹 / })
        .map(btn => btn.getAttribute("aria-label")),
    ).toEqual(["文件夹 Zeta", "文件夹 Alpha", "文件夹 Beta"]);

    // Reorder session "Add billing" above "Refactor auth" inside Zeta via Alt+ArrowUp
    const addBillingBtn = within(nav).getByRole("button", { name: "Add billing" });
    fireEvent.keyDown(addBillingBtn, { key: "ArrowUp", altKey: true });
    expect(
      within(nav)
        .getAllByRole("button", { name: /^(Add billing|Refactor auth)$/ })
        .map(btn => btn.getAttribute("aria-label")),
    ).toEqual(["Add billing", "Refactor auth"]);

    // 3. Switch 整理侧边栏 -> 合并显示
    openSidebarMenu();
    await openSubmenu("整理侧边栏");
    const mergedOption = await screen.findByRole("menuitemradio", { name: "合并显示" });
    fireEvent.click(mergedOption);

    expect(within(nav).queryAllByRole("button", { name: /^文件夹 / })).toHaveLength(0);
    expect(within(nav).getByText("Alpha")).toBeTruthy();
    expect(within(nav).getAllByText("Zeta")).toHaveLength(2);

    // Reorder in merged mode via Alt+ArrowUp
    const mergedRefactor = within(nav).getByRole("button", { name: "Refactor auth" });
    fireEvent.keyDown(mergedRefactor, { key: "ArrowUp", altKey: true });
    expect(
      within(nav)
        .getAllByRole("button", { name: /^(Add billing|Build dashboard|Refactor auth)$/ })
        .map(btn => btn.getAttribute("aria-label")),
    ).toEqual(["Refactor auth", "Build dashboard", "Add billing"]);

    // 4. Persistence across remounts
    unmount();
    renderSidebar();
    const remountedNav = screen.getByRole("navigation", { name: "文件夹与会话" });
    expect(
      within(remountedNav)
        .getAllByRole("button", { name: /^(Add billing|Build dashboard|Refactor auth)$/ })
        .map(btn => btn.getAttribute("aria-label")),
    ).toEqual(["Refactor auth", "Build dashboard", "Add billing"]);
  });

  it("separates default workspace into a standalone 最近 section and keeps session titles single-line truncated", async () => {
    const foldersWithDefault: SessionFolder[] = [
      ...sampleFolders,
      {
        id: "default-ws",
        name: "默认工作区",
        path: "/home/test/.alphacode/workspace",
        isDefaultWorkspace: true,
        sessions: [
          {
            id: "recent-1",
            title: "这是一条非常长的默认工作区对话标题用于验证单行省略号截断",
            description: "",
            messages: [],
            updatedAt: "2026-12-12T10:00:00.000Z",
          },
        ],
      },
    ];
    renderSidebar(foldersWithDefault);
    const nav = screen.getByRole("navigation", { name: "文件夹与会话" });

    // 默认工作区 should NOT appear as a project folder under 项目
    expect(within(nav).queryByRole("button", { name: "文件夹 默认工作区" })).toBeNull();
    const recentSection = within(nav).getByRole("region", { name: "最近" });
    const recentBtn = within(recentSection).getByRole("button", {
      name: "这是一条非常长的默认工作区对话标题用于验证单行省略号截断",
    });
    expect(recentBtn.querySelector("span")?.className).toContain("truncate");

    // In merged mode, real projects show their project name, default workspace does not, and titles stay truncated
    openSidebarMenu();
    await openSubmenu("整理侧边栏");
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "合并显示" }));
    expect(within(nav).queryByText("默认工作区")).toBeNull();
    expect(within(nav).getByText("Alpha")).toBeTruthy();
    const mergedTitleBtn = within(nav).getByRole("button", { name: "Build dashboard" });
    expect(mergedTitleBtn.querySelector("span")?.className).toContain("truncate");
  });

  it("keeps a 新建对话 entry in the 最近 section that starts a default workspace conversation", async () => {
    const onNewSession = vi.fn();
    renderSidebar([
      ...sampleFolders,
      {
        id: "default-ws",
        name: "默认工作区",
        path: "/home/test/.alphacode/workspace",
        isDefaultWorkspace: true,
        sessions: [
          {
            id: "recent-1",
            title: "默认工作区会话",
            description: "",
            messages: [],
            updatedAt: "2026-12-12T10:00:00.000Z",
          },
        ],
      },
    ], onNewSession);
    const recentSection = screen.getByRole("region", { name: "最近" });
    fireEvent.click(within(recentSection).getByRole("button", { name: "新建对话" }));
    expect(onNewSession).toHaveBeenCalledWith("default-ws");
  });
});
