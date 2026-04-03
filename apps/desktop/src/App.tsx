import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { usePaopaoRuntime } from "./hooks/usePaopaoRuntime";
import { Sidebar } from "./components/Sidebar";
import { ChatPanel } from "./components/chat/ChatPanel";
import { LandingPanel } from "./components/chat/LandingPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { TaskPanel } from "./components/tasks/TaskPanel";

export function App() {
  const {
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
    handleSelectSession
  } = usePaopaoRuntime();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === "b" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setIsSidebarOpen((current) => !current);
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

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
          workspace={workspace}
          session={session}
          sessions={sessions}
          tasks={tasks}
          busyLabel={busyLabel}
          errorText={errorText}
          onOpenWorkspace={() => void handleWorkspaceOpen()}
          onCreateSession={() => void handleCreateSession()}
          onSelectSession={(sessionId) => void handleSelectSession(sessionId)}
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
                  onToggleSidebar={() => setIsSidebarOpen((current) => !current)}
                />
              </ErrorBoundary>

              <ErrorBoundary fallbackName="Task Panel">
                <TaskPanel
                  tasks={tasks}
                  sessions={sessions}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={setSelectedTaskId}
                  onSelectSession={(sessionId) => void handleSelectSession(sessionId)}
                />
              </ErrorBoundary>
            </div>
          ) : (
            <LandingPanel onOpenWorkspace={() => void handleWorkspaceOpen()} />
          )}
        </main>
      </div>
    </>
  );
}
