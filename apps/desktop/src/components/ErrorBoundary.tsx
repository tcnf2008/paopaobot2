import React, { ErrorInfo, ReactNode } from "react";

interface Props {
  children?: ReactNode;
  fallbackName?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null
  };

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("ErrorBoundary caught an error:", error, errorInfo);
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div 
          className="empty-state" 
          style={{ 
            margin: 16, 
            border: "1px solid rgba(248, 113, 113, 0.3)",
            background: "rgba(30, 10, 10, 0.4)"
          }}
        >
          <h3 style={{ color: "#ff9595", marginTop: 0 }}>
            {this.props.fallbackName ? `${this.props.fallbackName} Crashed` : "Something went wrong."}
          </h3>
          <div 
            className="error-text" 
            style={{ 
              fontSize: 11, 
              fontFamily: "monospace", 
              whiteSpace: "pre-wrap", 
              maxHeight: 200, 
              overflow: "auto",
              marginTop: 8
            }}
          >
            {this.state.error?.toString()}
          </div>
          <button 
            className="primary-button" 
            style={{ marginTop: 12, background: "rgba(248, 113, 113, 0.2)", color: "#ff9595", border: "1px solid rgba(248, 113, 113, 0.4)" }}
            onClick={() => this.setState({ hasError: false, error: null })}
          >
            尝试恢复 (Try again)
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
