import { lazy, Suspense, useEffect, useState } from "react";
import { Toaster, toast } from "sonner";
import { Sidebar } from "./components/Sidebar";
import { SettingsPanel } from "./components/SettingsPanel";
import { LandingPanel } from "./components/chat/LandingPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  usePaopaoActions,
  usePaopaoBootstrap,
  usePaopaoSelector
} from "./state/paopaoStore";

const ChatPanel = lazy(() =>
  import("./components/chat/ChatPanel").then((module) => ({
    default: module.ChatPanel
  }))
);
const TaskPanel = lazy(() =>
  import("./components/tasks/TaskPanel").then((module) => ({
    default: module.TaskPanel
  }))
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((module) => ({
    default: module.CommandPalette
  }))
);
const SkillsLibrary = lazy(() =>
  import("./components/SkillsLibrary").then((module) => ({
    default: module.SkillsLibrary
  }))
);
const AutomationCenter = lazy(() =>
  import("./components/AutomationCenter").then((module) => ({
    default: module.AutomationCenter
  }))
);

function PanelLoadingFallback({
  title,
  copy
}: {
  title: string;
  copy: string;
}) {
  return (
    <section className="panel panel-loading">
      <div className="panel-loading-content">
        <div className="panel-loading-eyebrow">Loading</div>
        <h2>{title}</h2>
        <p>{copy}</p>
      </div>
    </section>
  );
}

export function App() {
  usePaopaoBootstrap();
  const workspace = usePaopaoSelector((state) => state.workspace);
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const errorText = usePaopaoSelector((state) => state.errorText);
  const isTaskPanelCollapsed = usePaopaoSelector((state) => state.appSettings.isTaskPanelCollapsed);
  const actions = usePaopaoActions();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSkillsLibraryOpen, setIsSkillsLibraryOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [activeView, setActiveView] = useState<"chat" | "automation">("chat");

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === "b" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setIsSidebarOpen((current) => !current);
        return;
      }

      if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setIsCommandPaletteOpen((current) => !current);
        return;
      }

      if (event.key.toLowerCase() === "n" && event.shiftKey && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (workspaceId) {
          void actions.createSession(workspaceId);
        }
        return;
      }

      if (event.key === "Escape") {
        if (isCommandPaletteOpen) {
          setIsCommandPaletteOpen(false);
          return;
        }

        if (isSkillsLibraryOpen) {
          setIsSkillsLibraryOpen(false);
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [actions, isCommandPaletteOpen, isSkillsLibraryOpen, workspaceId]);

  return (
    <>
      <Toaster theme="dark" position="bottom-right" />
      <div className={`app-shell ${!isSidebarOpen ? "sidebar-closed" : ""}`}>
        <Sidebar
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenSkillsLibrary={() => setIsSkillsLibraryOpen(true)}
          onOpenAutomation={() => setActiveView("automation")}
          isAutomationView={activeView === "automation"}
          onOpenChatView={() => setActiveView("chat")}
        />

        <main className="main-grid">
          {workspace ? (
            activeView === "automation" ? (
              <ErrorBoundary fallbackName="Automation Center">
                <Suspense
                  fallback={
                    <PanelLoadingFallback
                      title="正在加载自动化中心"
                      copy="先恢复自动化列表和运行历史，再接入管理操作。"
                    />
                  }
                >
                  <AutomationCenter
                    onOpenSession={() => {
                      setActiveView("chat");
                    }}
                  />
                </Suspense>
              </ErrorBoundary>
            ) : (
              <div className={`workspace-panels ${isTaskPanelCollapsed ? "tasks-collapsed" : ""}`}>
                <ErrorBoundary fallbackName="Chat Panel">
                  <Suspense
                    fallback={
                      <PanelLoadingFallback
                        title="正在加载聊天区"
                        copy="先把会话渲染逻辑按需载入，再恢复当前上下文。"
                      />
                    }
                  >
                    <ChatPanel onToggleSidebar={() => setIsSidebarOpen((current) => !current)} />
                  </Suspense>
                </ErrorBoundary>

                <ErrorBoundary fallbackName="Task Panel">
                  <Suspense
                    fallback={
                      <PanelLoadingFallback
                        title="正在加载任务区"
                        copy="任务图谱和子代理关系会在这一块完成初始化。"
                      />
                    }
                  >
                    <TaskPanel
                      collapsed={isTaskPanelCollapsed}
                      onToggleCollapsed={() => {
                        void actions.updateAppSettings({
                          isTaskPanelCollapsed: !isTaskPanelCollapsed
                        });
                      }}
                    />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )
          ) : (
            <LandingPanel onOpenWorkspace={() => void actions.openWorkspace()} />
          )}
        </main>
      </div>

      {isSettingsOpen ? <SettingsPanel onClose={() => setIsSettingsOpen(false)} /> : null}
      {isSkillsLibraryOpen ? (
        <Suspense fallback={null}>
          <SkillsLibrary onClose={() => setIsSkillsLibraryOpen(false)} />
        </Suspense>
      ) : null}
      {isCommandPaletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onOpenSkillsLibrary={() => setIsSkillsLibraryOpen(true)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
