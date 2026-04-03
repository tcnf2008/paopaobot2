import { useState, useEffect } from "react";
import { Panel, Group as PanelGroup, Separator as PanelResizeHandle } from "react-resizable-panels";
import { Toaster } from "sonner";
import { usePaopaoRuntime } from "./hooks/usePaopaoRuntime";
import { Sidebar } from "./components/Sidebar";
import { ChatPanel } from "./components/chat/ChatPanel";
import { TasksPanel } from "./components/tasks/TasksPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";

export function App() {
  const {
    workspace,
    conversation,
    messages,
    tasks,
    selectedTaskId,
    selectedTask,
    taskDetail,
    busyLabel,
    errorText,
    handleWorkspaceOpen,
    handleSendMessage,
    handleResumeTask,
    handleRetryTask,
    setSelectedTaskId
  } = usePaopaoRuntime();

  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isTasksPanelOpen, setIsTasksPanelOpen] = useState(true);

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "b" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setIsSidebarOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

  return (
    <>
      <Toaster theme="dark" position="bottom-right" />
      <div className={`app-shell ${!isSidebarOpen ? "sidebar-closed" : ""}`}>
        <Sidebar
          workspace={workspace}
          busyLabel={busyLabel}
          errorText={errorText}
          onOpenWorkspace={() => void handleWorkspaceOpen()}
        />

        <main className="main-grid">
          <PanelGroup orientation="horizontal">
            <Panel defaultSize={55} minSize={30}>
              <ErrorBoundary fallbackName="Chat Panel">
                <ChatPanel
                  conversation={conversation}
                  messages={messages}
                  disabled={!workspace || !!busyLabel}
                  onSendMessage={handleSendMessage}
                  onToggleSidebar={() => setIsSidebarOpen((v) => !v)}
                  onToggleTasks={() => setIsTasksPanelOpen((v) => !v)}
                />
              </ErrorBoundary>
            </Panel>

            {isTasksPanelOpen && <PanelResizeHandle className="resize-handle-horizontal" />}

            {isTasksPanelOpen && (
              <Panel defaultSize={45} minSize={30}>
                <ErrorBoundary fallbackName="Tasks Panel">
                  <TasksPanel
                    tasks={tasks}
                    selectedTaskId={selectedTaskId}
                    selectedTask={selectedTask}
                    taskDetail={taskDetail}
                    disabled={!!busyLabel}
                    onSelectTask={setSelectedTaskId}
                    onResumeTask={handleResumeTask}
                    onRetryTask={handleRetryTask}
                  />
                </ErrorBoundary>
              </Panel>
            )}
          </PanelGroup>
        </main>
      </div>
    </>
  );
}
