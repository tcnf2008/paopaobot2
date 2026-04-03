import { useEffect, useState } from "react";
import { Toaster } from "sonner";
import { usePaopaoRuntime } from "./hooks/usePaopaoRuntime";
import { Sidebar } from "./components/Sidebar";
import { ChatPanel } from "./components/chat/ChatPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";

export function App() {
  const {
    workspace,
    session,
    messages,
    busyLabel,
    errorText,
    disabled,
    handleWorkspaceOpen,
    handleSendMessage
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
          busyLabel={busyLabel}
          errorText={errorText}
          onOpenWorkspace={() => void handleWorkspaceOpen()}
        />

        <main className="main-grid">
          <ErrorBoundary fallbackName="Chat Panel">
            <ChatPanel
              session={session}
              messages={messages}
              disabled={disabled}
              onSendMessage={handleSendMessage}
              onToggleSidebar={() => setIsSidebarOpen((current) => !current)}
            />
          </ErrorBoundary>
        </main>
      </div>
    </>
  );
}
