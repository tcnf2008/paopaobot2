import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { usePaopaoRuntime } from "./hooks/usePaopaoRuntime";
import { Sidebar } from "./components/Sidebar";
import { ChatPanel } from "./components/chat/ChatPanel";
import { LandingPanel } from "./components/chat/LandingPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";

export function App() {
  const {
    workspace,
    session,
    sessions,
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

  return (
    <>
      <Toaster theme="dark" position="bottom-right" />
      <div className={`app-shell ${!isSidebarOpen ? "sidebar-closed" : ""}`}>
        <Sidebar
          workspace={workspace}
          session={session}
          sessions={sessions}
          busyLabel={busyLabel}
          errorText={errorText}
          onOpenWorkspace={() => void handleWorkspaceOpen()}
          onCreateSession={() => void handleCreateSession()}
          onSelectSession={(sessionId) => void handleSelectSession(sessionId)}
        />

        <main className="main-grid">
          {workspace ? (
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
          ) : (
            <LandingPanel onOpenWorkspace={() => void handleWorkspaceOpen()} />
          )}
        </main>
      </div>
    </>
  );
}
