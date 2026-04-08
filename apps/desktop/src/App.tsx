import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { usePaopaoRuntime } from "./hooks/usePaopaoRuntime";
import { Sidebar } from "./components/Sidebar";
import { SettingsPanel } from "./components/SettingsPanel";
import { ChatPanel } from "./components/chat/ChatPanel";
import { LandingPanel } from "./components/chat/LandingPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { TaskPanel } from "./components/tasks/TaskPanel";

export function App() {
  const {
    appSettings,
    sidebar,
    workspace,
    session,
    sessions,
    tasks,
    messages,
    streamingText,
    streamingToolName,
    streamingToolArguments,
    isStreaming,
    busyLabel,
    errorText,
    disabled,
    handleWorkspaceOpen,
    handleSendMessage,
    handleCreateSession,
    handleSelectSession,
    handleDeleteSession,
    handleCancelSession,
    handleCloseWorkspace,
    handleOpenWorkspaceInFinder,
    handleReorderWorkspaces,
    handleSetWorkspaceCollapsed,
    handleSetWorkspaceOverflowExpanded,
    handleUpdateAppSettings
  } = usePaopaoRuntime();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === "b" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setIsSidebarOpen((current) => !current);
        return;
      }

      if (event.key.toLowerCase() === "n" && event.shiftKey && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (workspace) {
          void handleCreateSession(workspace.id);
        }
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [handleCreateSession, workspace]);

  useEffect(() => {
    if (!isSettingsOpen) {
      return;
    }

    const handleEscapeKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsSettingsOpen(false);
      }
    };

    window.addEventListener("keydown", handleEscapeKey);
    return () => window.removeEventListener("keydown", handleEscapeKey);
  }, [isSettingsOpen]);

  useEffect(() => {
    if (tasks.length === 0) {
      setSelectedTaskId(null);
      return;
    }

    if (!selectedTaskId || !tasks.some((task) => task.id === selectedTaskId)) {
      setSelectedTaskId(tasks[0].id);
    }
  }, [tasks, selectedTaskId]);

  return (
    <>
      <Toaster theme="dark" position="bottom-right" />
      <div className={`app-shell ${!isSidebarOpen ? "sidebar-closed" : ""}`}>
        <Sidebar
          sidebar={sidebar}
          workspace={workspace}
          session={session}
          busyLabel={busyLabel}
          errorText={errorText}
          onOpenWorkspace={() => void handleWorkspaceOpen()}
          onCreateSession={(workspaceId) => void handleCreateSession(workspaceId)}
          onSelectSession={(workspaceId, sessionId) => void handleSelectSession(workspaceId, sessionId)}
          onDeleteSession={(workspaceId, sessionId) => void handleDeleteSession(workspaceId, sessionId)}
          onCloseWorkspace={(workspaceId) => void handleCloseWorkspace(workspaceId)}
          onOpenWorkspaceInFinder={(workspaceId) => void handleOpenWorkspaceInFinder(workspaceId)}
          onReorderWorkspaces={(workspaceIds) => void handleReorderWorkspaces(workspaceIds)}
          onSetWorkspaceCollapsed={(workspaceId, isCollapsed) =>
            void handleSetWorkspaceCollapsed(workspaceId, isCollapsed)
          }
          onSetWorkspaceOverflowExpanded={(workspaceId, isExpanded) =>
            void handleSetWorkspaceOverflowExpanded(workspaceId, isExpanded)
          }
          onOpenSettings={() => setIsSettingsOpen(true)}
        />

        <main className="main-grid">
          {workspace ? (
            <div className="workspace-panels">
              <ErrorBoundary fallbackName="Chat Panel">
                <ChatPanel
                  session={session}
                  messages={messages}
                  streamingText={streamingText}
                  streamingToolName={streamingToolName}
                  streamingToolArguments={streamingToolArguments}
                  isStreaming={isStreaming}
                  disabled={disabled}
                  onSendMessage={handleSendMessage}
                  onCancelSession={() =>
                    workspace && session ? handleCancelSession(workspace.id, session.id) : Promise.resolve()
                  }
                  onToggleSidebar={() => setIsSidebarOpen((current) => !current)}
                />
              </ErrorBoundary>

              <ErrorBoundary fallbackName="Task Panel">
                <TaskPanel
                  tasks={tasks}
                  sessions={sessions}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={setSelectedTaskId}
                  onSelectSession={(sessionId) =>
                    workspace ? void handleSelectSession(workspace.id, sessionId) : undefined
                  }
                />
              </ErrorBoundary>
            </div>
          ) : (
            <LandingPanel onOpenWorkspace={() => void handleWorkspaceOpen()} />
          )}
        </main>
      </div>
      {isSettingsOpen ? (
        <SettingsPanel
          settings={appSettings}
          onClose={() => setIsSettingsOpen(false)}
          onUpdateSettings={handleUpdateAppSettings}
        />
      ) : null}
    </>
  );
}
