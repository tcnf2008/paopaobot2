import { useState } from "react";
import type { AppAccessPermission } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SettingsPanelProps = {
  onClose: () => void;
};

type PlannedSetting = {
  title: string;
  description: string;
};

const plannedSettingGroups: Array<{ title: string; items: PlannedSetting[] }> = [
  {
    title: "安全与访问",
    items: [
      {
        title: "危险 Shell 操作二次确认",
        description: "对 rm、mv、大范围 chmod 等高风险命令增加额外确认。"
      },
      {
        title: "跨 Workspace Sidechain",
        description: "遇到外部仓库路径时，自动建议切换 workspace 或新开 sidechain。"
      }
    ]
  },
  {
    title: "模型与执行",
    items: [
      {
        title: "默认模型",
        description: "切换新建会话优先使用的模型或 provider。"
      },
      {
        title: "自动重试策略",
        description: "控制 simulated tool call、超时和限流的自动重试次数。"
      },
      {
        title: "工具迭代上限",
        description: "限制单轮任务中允许的最大工具调用步数。"
      }
    ]
  },
  {
    title: "界面与交互",
    items: [
      {
        title: "默认侧边栏状态",
        description: "启动时默认展开或折叠侧边栏。"
      },
      {
        title: "自动滚动策略",
        description: "控制新消息到达时是否自动滚动到底部。"
      },
      {
        title: "时间显示格式",
        description: "在相对时间和绝对时间之间切换。"
      }
    ]
  },
  {
    title: "存储与记忆",
    items: [
      {
        title: "自动 Memory 提取",
        description: "控制什么时候把会话内容沉淀为长期记忆。"
      },
      {
        title: "Tool Output 压缩阈值",
        description: "限制超长工具输出被持久化和展示的阈值。"
      }
    ]
  }
];

const accessPermissionOptions: Array<{
  value: AppAccessPermission;
  title: string;
  description: string;
  risk: string;
}> = [
  {
    value: "workspace_only",
    title: "仅访问当前 workspace",
    description: "Read/Edit/Write/Grep/Glob 以及受控 Bash 仅允许访问当前 workspace 内路径。",
    risk: "推荐默认值，越界访问会被 runtime 拦截。"
  },
  {
    value: "full_disk_access",
    title: "完全访问权限",
    description: "允许代理访问和修改整台电脑上的任意文件，不再限制在当前 workspace。",
    risk: "高风险。仅在你明确需要跨仓库或系统级文件操作时启用。"
  }
];

function isHighRiskPermission(value: AppAccessPermission): boolean {
  return value === "full_disk_access";
}

export function SettingsPanel({
  onClose,
}: SettingsPanelProps) {
  const settings = usePaopaoSelector((state) => state.appSettings);
  const actions = usePaopaoActions();
  const [isSaving, setIsSaving] = useState(false);

  async function handleAccessPermissionChange(value: AppAccessPermission): Promise<void> {
    if (value === settings.accessPermission || isSaving) {
      return;
    }

    setIsSaving(true);
    try {
      await actions.updateAppSettings({
        accessPermission: value
      });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <div className="settings-backdrop" role="presentation" onClick={onClose}>
      <section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="settings-panel-header">
          <div>
            <div className="eyebrow">应用配置</div>
            <h2 id="settings-title">Settings</h2>
            <p className="settings-panel-copy">
              这里放应用级策略。当前“访问权限”会立即影响 runtime 的文件工具和受控 Bash。
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="Close settings" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-header">
            <div>
              <div className="section-label">已生效</div>
              <h3>访问权限</h3>
            </div>
            <span className={`settings-badge ${isHighRiskPermission(settings.accessPermission) ? "danger" : "active"}`}>
              {settings.accessPermission === "full_disk_access" ? "高风险" : "默认"}
            </span>
          </div>
          <p className="settings-section-copy">
            这是应用级配置，不跟随 workspace 切换。切换后，后续会话轮次会按新的访问边界执行。
          </p>
          <div className="settings-option-list">
            {accessPermissionOptions.map((option) => {
              const checked = settings.accessPermission === option.value;

              return (
                <label
                  key={option.value}
                  className={`settings-option-card ${checked ? "selected" : ""} ${
                    isHighRiskPermission(option.value) ? "danger" : ""
                  }`}
                >
                  <input
                    type="radio"
                    name="access-permission"
                    value={option.value}
                    checked={checked}
                    disabled={isSaving}
                    onChange={() => void handleAccessPermissionChange(option.value)}
                  />
                  <div className="settings-option-body">
                    <div className="settings-option-title-row">
                      <span className="settings-option-title">{option.title}</span>
                      <span className={`settings-badge ${isHighRiskPermission(option.value) ? "danger" : "active"}`}>
                        {isHighRiskPermission(option.value) ? "危险" : "推荐"}
                      </span>
                    </div>
                    <p>{option.description}</p>
                    <div className="settings-option-risk">{option.risk}</div>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        <div className="settings-roadmap">
          <div className="settings-section-header">
            <div>
              <div className="section-label">规划中</div>
              <h3>后续可配置项</h3>
            </div>
          </div>
          <div className="settings-roadmap-grid">
            {plannedSettingGroups.map((group) => (
              <section key={group.title} className="settings-roadmap-card">
                <div className="settings-roadmap-title-row">
                  <h4>{group.title}</h4>
                  <span className="settings-badge planned">Planned</span>
                </div>
                <div className="settings-roadmap-list">
                  {group.items.map((item) => (
                    <article key={item.title} className="settings-roadmap-item">
                      <div className="settings-roadmap-item-title">{item.title}</div>
                      <p>{item.description}</p>
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
