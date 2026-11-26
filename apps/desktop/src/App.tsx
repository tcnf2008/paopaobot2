import { lazy, Suspense, useEffect, useState } from "react";
import { Toaster, toast } from "sonner";
import { isAppSettingsConfigured } from "@paopao/shared";
import { Sidebar } from "./components/Sidebar";
import { OnboardingPanel } from "./components/OnboardingPanel";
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
        <div className="panel-loading-eyebrow">加载中</div>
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
  const appSettingsLoaded = usePaopaoSelector((state) => state.appSettingsLoaded);
  const bootstrapLoaded = usePaopaoSelector((state) => state.bootstrapLoaded);
  const isTaskPanelCollapsed = usePaopaoSelector((state) => state.appSettings.isTaskPanelCollapsed);
  const needsOnboarding = usePaopaoSelector((state) => !isAppSettingsConfigured(state.appSettings));
  const actions = usePaopaoActions();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [activeView, setActiveView] = useState<"chat" | "automation" | "skills">("chat");

  useEffect(() => {
    if (errorText) {
      toast.error(errorText);
    }
  }, [errorText]);

  const isStartupReady = appSettingsLoaded && bootstrapLoaded;

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (!isStartupReady || needsOnboarding) {
        return;
      }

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
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [actions, isCommandPaletteOpen, needsOnboarding, isStartupReady, workspaceId]);

  if (!isStartupReady) {
    return (
      <>
        <Toaster theme="dark" position="bottom-right" />
        <div className="startup-screen">
          <PanelLoadingFallback
            title="正在启动泡泡Bot"
            copy="先读取应用配置并恢复本地会话状态，再进入首启引导或主工作台。"
          />
        </div>
      </>
    );
  }

  if (needsOnboarding) {
    return (
      <>
        <Toaster theme="dark" position="bottom-right" />
        <OnboardingPanel onOpenSettings={() => setIsSettingsOpen(true)} />
        {isSettingsOpen ? <SettingsPanel onClose={() => setIsSettingsOpen(false)} /> : null}
      </>
    );
  }

  return (
    <>
      <Toaster theme="dark" position="bottom-right" />
      <div className={`app-shell ${!isSidebarOpen ? "sidebar-closed" : ""}`}>
        <Sidebar
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenSkills={() => setActiveView("skills")}
          isSkillsView={activeView === "skills"}
          onOpenAutomation={() => setActiveView("automation")}
          isAutomationView={activeView === "automation"}
          onOpenChatView={() => setActiveView("chat")}
        />

        <main className="main-grid">
          {workspace ? (
            activeView === "automation" ? (
              <ErrorBoundary fallbackName="自动化中心">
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
            ) : activeView === "skills" ? (
              <ErrorBoundary fallbackName="技能库">
                <Suspense
                  fallback={
                    <PanelLoadingFallback
                      title="正在加载技能库"
                      copy="先载入技能目录和索引信息，再展示技能详情。"
                    />
                  }
                >
                  <SkillsLibrary />
                </Suspense>
              </ErrorBoundary>
            ) : (
              <div className={`workspace-panels ${isTaskPanelCollapsed ? "tasks-collapsed" : ""}`}>
                <ErrorBoundary fallbackName="聊天区">
                  <Suspense
                    fallback={
                      <PanelLoadingFallback
                        title="正在加载聊天区"
                        copy="先把会话渲染逻辑按需载入，再恢复当前上下文。"
                      />
                    }
                  >
                    <ChatPanel
                      onToggleSidebar={() => setIsSidebarOpen((current) => !current)}
                      onOpenSettings={() => setIsSettingsOpen(true)}
                    />
                  </Suspense>
                </ErrorBoundary>

                <ErrorBoundary fallbackName="任务区">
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
      {isCommandPaletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            isOpen={isCommandPaletteOpen}
            onClose={() => setIsCommandPaletteOpen(false)}
            onOpenSettings={() => setIsSettingsOpen(true)}
            onOpenSkillsLibrary={() => setActiveView("skills")}
          />
        </Suspense>
      ) : null}
    </>
  );
}
