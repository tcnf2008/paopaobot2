import React from "react";

type LandingPanelProps = {
  onOpenWorkspace: () => void;
};

export function LandingPanel({ onOpenWorkspace }: LandingPanelProps) {
  return (
    <div className="landing-panel">
      <div className="landing-content">
        <header className="landing-header">
          <div className="brand-logo">
            <svg
              width="64"
              height="64"
              viewBox="0 0 24 24"
              fill="none"
              stroke="url(#brand-gradient)"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <defs>
                <linearGradient id="brand-gradient" x1="0" y1="0" x2="24" y2="24">
                  <stop offset="0%" stopColor="#44c7f5" />
                  <stop offset="100%" stopColor="#1d9bf0" />
                </linearGradient>
              </defs>
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </div>
          <h1>泡泡Bot</h1>
          <p className="subtitle">您的 AI 原生数字助理，像 Claude Code 一样思考和执行。</p>
        </header>

        <section className="starting-points">
          <div className="points-grid">
            <div className="point-card">
              <div className="point-icon">🔍</div>
              <h3>智能检索</h3>
              <p>可以快速 Grep 项目中的代码或 TODO，并为您分析上下文。</p>
            </div>
            <div className="point-card">
              <div className="point-icon">💻</div>
              <h3>终端执行</h3>
              <p>不仅仅是回答问题，还能直接通过 Bash 获取系统状态或调试代码。</p>
            </div>
            <div className="point-card">
              <div className="point-icon">📝</div>
              <h3>代码修改</h3>
              <p>基于 Diff 的代码修改能力，确保生成的代码能够被准确应用。</p>
            </div>
          </div>
        </section>

        <section className="cta-section">
          <button className="primary-button landing-cta" onClick={onOpenWorkspace}>
            <span>打开工作区</span>
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
          <div className="hint-text">选择一个代码库目录，开启 AI 协作之旅。</div>
        </section>

        <section className="example-commands">
          <div className="section-label">您可以尝试这样交流：</div>
          <div className="example-list">
            <code>Read README.md</code>
            <code>Grep "TODO" in src folder</code>
            <code>Check current node version</code>
          </div>
        </section>
      </div>
    </div>
  );
}
