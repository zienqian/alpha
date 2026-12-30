import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { Actions, I18nLabel, Layout, TabNode, TabSetNode, type Action, type ITabSetRenderValues } from "flexlayout-react";
import { ChevronDown, ChevronLeft, ChevronUp, Maximize2, Minimize2, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SessionPane } from "@/features/sessions/session-pane";
import { WorkspaceContextControl } from "@/features/sessions/context-usage";
import { WorkspaceGitSummaryControls } from "@/features/sessions/workspace-diff-sheet";
import { WorkspaceBrowserControl } from "@/features/sessions/workspace-browser-sidebar";
import { WorkspaceBackgroundTasksControl } from "@/features/sessions/workspace-background-tasks-sidebar";
import { useSessionWorkspace, type SessionWorkspace } from "@/features/sessions/use-session-workspace";
import { useSharedWorkspace } from "@/features/sessions/workspace-state";
import { SessionApiError } from "@/features/sessions/api";
import { useExperimentalFeatures } from "@/features/settings/experimental-features";
import { addPanel, collapseAxis, collapseGroup, expandGroupAction, focusedTab, focusPanel, getPanels, isCollapsed, minimumSize, readCanvas, removePanel, saveCanvas, selectPanel, sessionIdOf, syncCollapsedGroups, tabJson } from "./layout";
import { beginDockDrag, findDockTarget } from "./dock-drag";
import { beginCollapsedResize } from "./collapsed-resize";
import "flexlayout-react/style/light.css";
import "./session-canvas.css";

// Use the same Lucide strokes as the rest of the workspace, including the
// controls owned by FlexLayout. Keep the icon map stable between renders.
const layoutIcons = {
  close: <X aria-hidden="true" />,
  maximize: <Maximize2 aria-hidden="true" />,
  restore: <Minimize2 aria-hidden="true" />,
  more: <ChevronDown aria-hidden="true" />,
};

const CanvasSession = memo(function CanvasSession({ sessionId, panelId, closeMissing, focus }: {
  sessionId: string; panelId: string; closeMissing: (id: string, sessionId: string) => void; focus: (id: string) => void;
}) {
  const { t } = useTranslation();
  const { setCanvasPanelSession } = useSharedWorkspace();
  const workspace = useSessionWorkspace(sessionId);
  const title = workspace.selectedSession?.title || t("sessions:new");
  const error = workspace.history.error;
  const hasHistory = Boolean(workspace.history.data);
  useEffect(() => {
    setCanvasPanelSession(panelId, sessionId);
    return () => { setCanvasPanelSession(panelId, undefined); };
  }, [panelId, sessionId, setCanvasPanelSession]);
  useEffect(() => {
    if (!hasHistory && error instanceof SessionApiError && error.status === 404) closeMissing(panelId, sessionId);
  }, [error, hasHistory, panelId, sessionId, closeMissing]);
  return <section className="session-canvas-panel canvas-panel-body" aria-label={title}
    onPointerDownCapture={() => focus(panelId)} onFocusCapture={() => focus(panelId)}>
    <SessionPane workspace={workspace} contentId={panelId + "-content"} />
  </section>;
});

// Hidden tabs keep their lightweight layout node, but release the conversation
// view and its transport subscription. Drafts and commands live above the layout.
const DockedSession = memo(function DockedSession({ node, closeMissing, focus }: {
  node: TabNode; closeMissing: (id: string, sessionId: string) => void; focus: (id: string) => void;
}) {
  // FlexLayout caches factory output. Observe only the session binding so a
  // sidebar selection updates content without rebuilding it during resizing.
  const subscribe = useCallback((notify: () => void) => {
    const model = node.getModel();
    const changed = (action: Action) => { if (!action.isAdjusting() || action.type !== Actions.ADJUST_WEIGHTS) notify(); };
    model.addChangeListener(changed);
    return () => model.removeChangeListener(changed);
  }, [node]);
  const snapshot = useCallback(() => isCollapsed(node.getParent()) ? "" : sessionIdOf(node), [node]);
  const sessionId = useSyncExternalStore(subscribe, snapshot);
  const subscribeVisibility = useCallback((notify: () => void) => {
    node.setEventListener("visibility", notify);
    return () => node.removeEventListener("visibility");
  }, [node]);
  const visibilitySnapshot = useCallback(() => node.isVisible(), [node]);
  const visible = useSyncExternalStore(subscribeVisibility, visibilitySnapshot);
  return visible && sessionId ? <CanvasSession sessionId={sessionId} panelId={node.getId()} closeMissing={closeMissing} focus={focus} /> : null;
});

function CollapseButton({ node }: { node: TabSetNode }) {
  const { t } = useTranslation();
  const Icon = collapseAxis(node) === "vertical" ? ChevronLeft : ChevronUp;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={t("sessions:canvas.collapse")}
          onClick={() => collapseGroup(node)}><Icon aria-hidden="true" /></Button>
      </TooltipTrigger>
      <TooltipContent>{t("sessions:canvas.collapse")}</TooltipContent>
    </Tooltip>
  );
}

export default function SessionCanvas({ workspace }: { workspace: SessionWorkspace }) {
  const { t } = useTranslation();
  const preferences = useExperimentalFeatures();
  const [model] = useState(() => {
    const initial = readCanvas();
    selectPanel(initial, workspace.selectedSessionId, workspace.selectedSession?.title || t("sessions:new"));
    return initial;
  });
  const [revision, setRevision] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  const synchronizing = useRef(false);
  const previousSelection = useRef(workspace.selectedSessionId);
  const latest = useRef({ model, workspace, preferences, t });
  latest.current = { model, workspace, preferences, t };

  useLayoutEffect(() => {
    const changed = (action: Action) => {
      // Live splitter updates are applied by FlexLayout without a parent render
      // or storage write. A single final action commits the proportions.
      if (action.isAdjusting()) return;
      setRevision(value => value + 1);
      saveCanvas(model);
      if (synchronizing.current) return;
      const selected = focusedTab(model);
      const current = latest.current.workspace;
      if (selected && sessionIdOf(selected) !== current.selectedSessionId) current.selectSession(sessionIdOf(selected), undefined, true, true);
    };
    model.addChangeListener(changed);
    return () => model.removeChangeListener(changed);
  }, [model]);

  useLayoutEffect(() => {
    if (getPanels(model).length) return;
    // Closing the last tab returns to the default new-conversation composer,
    // preserving any unsent default draft instead of creating a sidebar entry.
    const { workspace, t } = latest.current;
    const id = workspace.newSession();
    if (id) addPanel(model, id, t("sessions:new"));
  }, [model, revision]);

  useLayoutEffect(() => { syncCollapsedGroups(model); }, [model, revision]);

  const startDrag = useCallback((event: PointerEvent<HTMLElement>, id: string) => {
    if (event.button !== 0 || event.isPrimary === false || !container.current) return;
    const { model, workspace, t } = latest.current;
    const panel = getPanels(model).find(panel => panel.sessionId === id);
    const session = workspace.folders.flatMap(folder => folder.sessions).find(session => session.id === id);
    if (!panel && !session && id !== workspace.selectedSessionId) return;
    const title = session?.title || workspace.selectedSession?.title || t("sessions:new");
    cancelDrag.current?.();
    const canvas = container.current;
    cancelDrag.current = beginDockDrag({ event: event.nativeEvent, source: event.currentTarget, canvas, title,
      target: (x, y) => findDockTarget(canvas, model, panel?.panelId, x, y),
      commit: target => {
        if (model !== latest.current.model) return;
        const action = panel ? Actions.moveNode(panel.panelId, target.id, target.location, target.index, true)
          : Actions.addTab(tabJson(id, title), target.id, target.location, target.index, true);
        const group = model.getNodeById(target.id);
        model.doAction(group instanceof TabSetNode && isCollapsed(group) ? Actions.group([expandGroupAction(group), action]) : action);
      },
    });
  }, []);

  const tabPointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const splitter = target.closest<HTMLElement>(".flexlayout__splitter");
    if (splitter) {
      cancelDrag.current?.();
      const cancel = beginCollapsedResize(event.nativeEvent, splitter, latest.current.model);
      if (cancel) { cancelDrag.current = cancel; event.preventDefault(); event.stopPropagation(); }
      return;
    }
    if (target.closest("button, input, a, [role=button], .flexlayout__tab_button_trailing")) return;
    const tab = target.closest("[role=tab]");
    const marker = tab?.querySelector<HTMLElement>("[data-canvas-tab]");
    const groupMarker = target.closest(".flexlayout__tabset_tabbar_outer")?.querySelector<HTMLElement>("[data-canvas-group]");
    const node = marker?.dataset.canvasTab ? latest.current.model.getNodeById(marker.dataset.canvasTab)
      : groupMarker?.dataset.canvasGroup ? (latest.current.model.getNodeById(groupMarker.dataset.canvasGroup) as TabSetNode)?.getSelectedNode() : undefined;
    if (node instanceof TabNode) startDrag(event, sessionIdOf(node));
  }, [startDrag]);

  useEffect(() => () => cancelDrag.current?.(), [model]);

  useLayoutEffect(() => {
    const ref = preferences.sessionDragHandler;
    ref.current = startDrag;
    return () => { if (ref.current === startDrag) ref.current = undefined; };
  }, [preferences.sessionDragHandler, startDrag]);

  useEffect(() => {
    synchronizing.current = true;
    try {
      const actions: Action[] = [];
      for (const panel of getPanels(model)) {
        const replacement = workspace.replacements[panel.sessionId];
        if (workspace.deletedIds.has(panel.sessionId)) actions.push(Actions.deleteTab(panel.panelId));
        else if (replacement) actions.push(Actions.updateNodeAttributes(panel.panelId, { config: { sessionId: replacement } }));
      }
      if (actions.length) model.doAction(Actions.group(actions));
      if (previousSelection.current !== workspace.selectedSessionId) {
        const removedSelection = workspace.deletedIds.has(previousSelection.current);
        previousSelection.current = workspace.selectedSessionId;
        const title = workspace.selectedSession?.title || t("sessions:new");
        // A replacement draft must not overwrite a surviving workspace's panel.
        if (removedSelection && getPanels(model).length) {
          const panelId = addPanel(model, workspace.selectedSessionId, title);
          if (panelId) focusPanel(model, panelId);
        } else selectPanel(model, workspace.selectedSessionId, title);
      }
      const names: Action[] = [];
      for (const panel of getPanels(model)) {
        const session = workspace.folders.flatMap(folder => folder.sessions).find(session => session.id === panel.sessionId);
        const name = session?.title || (panel.sessionId === workspace.selectedSessionId ? workspace.selectedSession?.title : undefined) || t("sessions:new");
        const node = model.getNodeById(panel.panelId) as TabNode;
        if (node.getName() !== name) names.push(Actions.updateNodeAttributes(panel.panelId, { name }));
      }
      if (names.length) model.doAction(Actions.group(names));
    } finally { synchronizing.current = false; }
  }, [model, workspace.selectedSessionId, workspace.deletedIds, workspace.replacements, workspace.folders, workspace.selectedSession?.title, t]);

  const focus = useCallback((id: string) => {
    const { model, workspace } = latest.current;
    focusPanel(model, id);
    const node = model.getNodeById(id);
    if (node instanceof TabNode && sessionIdOf(node) !== workspace.selectedSessionId) workspace.selectSession(sessionIdOf(node), undefined, true, true);
  }, []);
  const closeMissing = useCallback((id: string, sessionId: string) => {
    const { model, workspace } = latest.current;
    // Keep the active or sole panel visible so deep links and transient refresh
    // errors can render their error state and retry button without falling back.
    if (getPanels(model).length <= 1 || sessionId === workspace.selectedSessionId) return;
    removePanel(model, id);
  }, []);
  const add = useCallback((id: string) => {
    const { model, workspace, t } = latest.current;
    const session = workspace.folders.flatMap(folder => folder.sessions).find(session => session.id === id);
    if (!session && id !== workspace.selectedSessionId) return;
    const panelId = addPanel(model, id, session?.title || workspace.selectedSession?.title || t("sessions:new"));
    if (panelId) focus(panelId);
  }, [focus]);
  useEffect(() => {
    if (!preferences.addition) return;
    add(preferences.addition.sessionId);
    preferences.setAddition(undefined);
  }, [preferences, add]);

  const factory = useCallback((node: TabNode) => <DockedSession node={node} closeMissing={closeMissing} focus={focus} />, [closeMissing, focus]);
  const renderGroup = useCallback((node: unknown, values: ITabSetRenderValues) => {
    if (!(node instanceof TabSetNode)) return;
    values.leading = <div data-canvas-group={node.getId()}>
      {isCollapsed(node) ? <div className="canvas-collapsed-titles" role="group" aria-label={t("sessions:canvas.collapsedSessions")}>
        {node.getTabNodes().map(tab => <button key={tab.getId()} type="button" className="canvas-collapsed-title"
          data-selected={tab.isSelected()} title={t("sessions:canvas.expandNamed", { title: tab.getName() })}
          aria-label={t("sessions:canvas.expandNamed", { title: tab.getName() })} onClick={() => focus(tab.getId())}>
          <span>{tab.getName()}</span>
        </button>)}
      </div> : null}
    </div>;
    if (!isCollapsed(node)) {
      const selectedTab = node.getSelectedNode();
      const tabSessionId = selectedTab instanceof TabNode ? sessionIdOf(selectedTab) : undefined;
      values.buttons.push(
        <div
          key="inspector-switcher"
          data-inspector-switcher="true"
          className="inline-flex items-center gap-0.5 empty:hidden"
        >
          <WorkspaceContextControl sessionId={tabSessionId} />
          <WorkspaceBackgroundTasksControl sessionId={tabSessionId} />
          <WorkspaceBrowserControl sessionId={tabSessionId} />
          <WorkspaceGitSummaryControls sessionId={tabSessionId} />
        </div>,
      );
      values.buttons.push(<CollapseButton key="collapse" node={node} />);
    }
  }, [focus, t]);
  const translate = useCallback((key: string) => {
    switch (key) {
      case I18nLabel.Close_Tab: return t("sessions:canvas.closeTab");
      case I18nLabel.Close_Tabset: return t("sessions:canvas.closeGroup");
      case I18nLabel.Move_Tabset: case I18nLabel.Move_Tabs: return t("sessions:canvas.moveTabs");
      case I18nLabel.Maximize: return t("sessions:canvas.maximize");
      case I18nLabel.Restore: return t("sessions:canvas.restore");
      case I18nLabel.Overflow_Menu_Tooltip: return t("sessions:canvas.openSessions");
      case I18nLabel.Splitter: return t("sessions:canvas.splitter");
      case I18nLabel.Error_rendering_component: return t("sessions:canvas.failed");
      case I18nLabel.Error_rendering_component_retry: return t("sessions:retryHistory");
      default: return key;
    }
  }, [t]);
  const panels = getPanels(model);
  const minimum = minimumSize(model.getMaximizedTabset() ?? model.getRootRow());

  return <div id="session-content" tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
    <div ref={container} className="session-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"
      onPointerDownCapture={tabPointerDown} onDragStartCapture={event => {
        if ((event.target as HTMLElement).closest(".flexlayout__tabset_tabbar_outer")) event.preventDefault();
      }}>
      <div className="canvas-layout-surface relative w-full flex-1 shrink-0" style={{ minWidth: Math.max(220, minimum.width), minHeight: Math.max(220, minimum.height) }}>
      {panels.length > 0 && <Layout model={model} factory={factory} icons={layoutIcons} realtimeResize
        invalidateTabContentOnParentRender={false} supportsPopout={false} tabDragSpeed={0.12}
        onRenderTab={(node, values) => { values.content = <span data-canvas-tab={node.getId()}>{values.content}</span>; }}
        onRenderTabSet={renderGroup} i18nTranslator={translate}
        onContextMenu={(_node, event) => event.preventDefault()}
        keyMap={{ renameTab: undefined, focusTabToggle: "F6" }} />}
      </div>
    </div>
  </div>;
}
