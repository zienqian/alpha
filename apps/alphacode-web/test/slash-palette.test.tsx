import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { extractSlashQuery } from "@/features/sessions/slash-command-palette";
import { mockSessionApi } from "./fixtures/session-api";
import { replaceDraft } from "./fixtures/draft-editor";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  localStorage.removeItem("alphacode-theme");
});

const renderApp = () => render(<AppProviders><App /></AppProviders>);
const editorInput = () => screen.getByRole("textbox", { name: "消息草稿" });

describe("Phase 3: Composer slash command & skills palette", () => {
  it("extracts slash queries only for single-token leading commands", () => {
    expect(extractSlashQuery("/")).toBe("");
    expect(extractSlashQuery("/plan")).toBe("plan");
    expect(extractSlashQuery("/better-ui")).toBe("better-ui");
    expect(extractSlashQuery("/usr/local/bin")).toBeNull();
    expect(extractSlashQuery("/remember keep it short")).toBeNull();
    expect(extractSlashQuery("please run /plan")).toBeNull();
    expect(extractSlashQuery("/plan\nsecond line")).toBeNull();
    expect(extractSlashQuery("")).toBeNull();
  });

  it("lazily fetches user-invocable skills when '/' is typed, filters commands & skills, and executes /plan", async () => {
    const api = mockSessionApi();
    renderApp();

    // Open a saved session and wait for it to connect
    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // No /api/skills request before opening palette
    expect(api.fetch.mock.calls.some(([url]) => String(url).startsWith("/api/skills"))).toBe(false);

    // Type "/" -> opens palette & lazily fetches skills
    replaceDraft(editorInput(), "/");
    const listbox = await screen.findByRole("listbox", { name: "命令与技能列表" });
    expect(await within(listbox).findByRole("option", { name: /\/review-pr/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /\/better-ui/ })).toBeTruthy();
    expect(within(listbox).queryByRole("option", { name: /\/hidden-internal/ })).toBeNull();
    expect(within(listbox).getByRole("option", { name: /\/plan/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /\/compact/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /\/hooks/ })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: /\/permissions/ })).toBeTruthy();

    // Escape closes the palette
    fireEvent.keyDown(editorInput(), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "命令与技能列表" })).toBeNull();

    // Typing "/pl" reopens and filters to /plan -> Enter switches to Plan mode without sending a prompt
    replaceDraft(editorInput(), "/pl");
    const filtered = await screen.findByRole("listbox", { name: "命令与技能列表" });
    expect(within(filtered).getByRole("option", { name: /\/plan/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(editorInput(), { key: "Enter" });

    const activePlanButton = await screen.findByRole("button", { name: /切回执行模式/ });
    expect(activePlanButton.getAttribute("aria-pressed")).toBe("true");
    expect(editorInput().textContent?.trim()).toBe("");
    expect(api.fetch.mock.calls.some(([url]) => String(url).endsWith("/requests"))).toBe(false);
  });

  it("inserts selected skill with trailing space, supports /compact execution, and navigates via /skills", async () => {
    const api = mockSessionApi();
    renderApp();

    fireEvent.click(await screen.findByRole("button", { name: "项目说明与约定" }));
    await screen.findByRole("heading", { name: "开发约定" }, { timeout: 5000 });

    // Type "/review-pr" -> Enter inserts "/review-pr " and closes palette
    replaceDraft(editorInput(), "/review-pr");
    const skillListbox = await screen.findByRole("listbox", { name: "命令与技能列表" });
    expect(await within(skillListbox).findByRole("option", { name: /\/review-pr/ })).toBeTruthy();
    fireEvent.keyDown(editorInput(), { key: "Enter" });

    await waitFor(() => expect(editorInput().textContent).toBe("/review-pr "));
    expect(screen.queryByRole("listbox", { name: "命令与技能列表" })).toBeNull();

    // Type "/comp" -> Enter sends /compact to /requests
    replaceDraft(editorInput(), "/comp");
    const compactListbox = await screen.findByRole("listbox", { name: "命令与技能列表" });
    expect(within(compactListbox).getByRole("option", { name: /\/compact/ })).toBeTruthy();
    fireEvent.keyDown(editorInput(), { key: "Enter" });

    await waitFor(() => expect(
      api.fetch.mock.calls.some(([url, init]) => String(url).endsWith("/requests") && String(init?.body).includes('"/compact"')),
    ).toBe(true));

    // Type "/sk" -> click /skills -> navigates to /skills route
    replaceDraft(editorInput(), "/sk");
    const skillsCmd = await screen.findByRole("option", { name: /\/skills/ });
    fireEvent.click(skillsCmd);
    await waitFor(() => expect(window.location.pathname).toBe("/skills"));
  });
});
