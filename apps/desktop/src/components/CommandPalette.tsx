import { useEffect, useMemo, useRef, useState } from "react";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";
import { isImeKeyboardEvent } from "./chat/imeHandling";

type CommandPaletteProps = {
  isOpen: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenSkillsLibrary: () => void;
};

type CommandItem = {
  id: string;
  title: string;
  subtitle: string;
  keywords: string;
  group: "actions" | "sessions";
  badge?: string;
  isActive?: boolean;
  run: () => void;
};

type CommandSection = {
  id: string;
  title: string;
  items: CommandItem[];
};

function normalizeSearchText(value: string): string {
  return value.trim().toLowerCase();
}

export function CommandPalette({
  isOpen,
  onClose,
  onOpenSettings,
  onOpenSkillsLibrary
}: CommandPaletteProps) {
  const sidebar = usePaopaoSelector((state) => state.sidebar);
  const workspace = usePaopaoSelector((state) => state.workspace);
  const session = usePaopaoSelector((state) => state.session);
  const actions = usePaopaoActions();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);

  const items = useMemo<CommandItem[]>(() => {
    const commandItems: CommandItem[] = [
        {
          id: "open-workspace",
          title: "打开工作区",
          subtitle: "选择一个新的代码目录",
          keywords: "open workspace project folder finder",
          group: "actions",
          badge: "操作",
        run: () => {
          onClose();
          void actions.openWorkspace();
        }
      },
        {
          id: "open-settings",
          title: "打开设置",
          subtitle: "调整应用级策略",
          keywords: "settings preferences config access permission",
          group: "actions",
          badge: "操作",
        run: () => {
          onClose();
          onOpenSettings();
        }
      },
        {
          id: "open-skills-library",
          title: "打开技能库",
          subtitle: "查看全局和内置技能",
          keywords: "skills library catalog reload import export active",
          group: "actions",
          badge: "操作",
        run: () => {
          onClose();
          onOpenSkillsLibrary();
        }
      }
    ];

    if (workspace) {
      commandItems.unshift(
        {
          id: `create-session:${workspace.id}`,
          title: "新建当前会话",
          subtitle: workspace.name,
          keywords: `new create session ${workspace.name}`,
          group: "actions",
          badge: "当前",
          run: () => {
            onClose();
            void actions.createSession(workspace.id);
          }
        },
        {
          id: `reveal-workspace:${workspace.id}`,
          title: "在访达中打开当前工作区",
          subtitle: workspace.rootPath,
          keywords: `finder reveal workspace ${workspace.name} ${workspace.rootPath}`,
          group: "actions",
          badge: "当前",
          run: () => {
            onClose();
            void actions.openWorkspaceInFinder(workspace.id);
          }
        },
        {
          id: `reload-skills:${workspace.id}`,
          title: "重新加载当前技能",
          subtitle: workspace.name,
          keywords: `reload skills ${workspace.name} skill catalog`,
          group: "actions",
          badge: "当前",
          run: () => {
            onClose();
            void actions.reloadSkills(workspace.id);
          }
        }
      );
    }

    for (const group of sidebar.groups) {
      const workspaceBadge =
        group.workspace.id === workspace?.id ? "当前" : group.workspace.name;
      for (const item of group.sessions) {
        commandItems.push({
          id: `session:${group.workspace.id}:${item.id}`,
          title: item.title,
          subtitle: `${group.workspace.name} · ${item.status}`,
          keywords: `${item.title} ${group.workspace.name} ${item.status} conversation chat session`,
          group: "sessions",
          badge: workspaceBadge,
          isActive: item.id === session?.id && group.workspace.id === workspace?.id,
          run: () => {
            onClose();
            void actions.selectSession(group.workspace.id, item.id);
          }
        });
      }
    }

    return commandItems;
  }, [actions, onClose, onOpenSettings, onOpenSkillsLibrary, session?.id, sidebar.groups, workspace]);

  const filteredItems = useMemo(() => {
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery) {
      return items;
    }

    return items.filter((item) =>
      `${item.title} ${item.subtitle} ${item.keywords}`.toLowerCase().includes(normalizedQuery)
    );
  }, [items, query]);

  const sections = useMemo<CommandSection[]>(() => {
    const actionsSection = filteredItems.filter((item) => item.group === "actions");
    const sessionsSection = filteredItems.filter((item) => item.group === "sessions");
    return [
      {
        id: "actions",
        title: "快捷操作",
        items: actionsSection
      },
      {
        id: "sessions",
        title: "会话跳转",
        items: sessionsSection
      }
    ].filter((section) => section.items.length > 0);
  }, [filteredItems]);

  useEffect(() => {
    if (!isOpen) {
      setQuery("");
      setSelectedIndex(0);
      return;
    }

    setSelectedIndex(0);
    window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
  }, [isOpen]);

  useEffect(() => {
    setSelectedIndex((current) => {
      if (filteredItems.length === 0) {
        return 0;
      }
      return Math.min(current, filteredItems.length - 1);
    });
  }, [filteredItems.length]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const activeElement = listRef.current?.querySelector<HTMLElement>(
      `[data-command-index="${selectedIndex}"]`
    );
    activeElement?.scrollIntoView({
      block: "nearest"
    });
  }, [isOpen, selectedIndex, filteredItems]);

  if (!isOpen) {
    return null;
  }

  let commandIndex = -1;

  return (
    <div className="command-palette-backdrop" role="presentation" onClick={onClose}>
      <section
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="command-palette-header">
          <div>
            <div className="eyebrow">命令面板</div>
            <h2 id="command-palette-title">命令面板</h2>
            <p className="command-palette-copy">优先处理当前工作区与最近会话，适合纯键盘切换。</p>
          </div>
          <button className="icon-button" type="button" aria-label="关闭命令面板" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <input
          ref={inputRef}
          className="command-palette-input"
          placeholder="搜索命令、工作区或会话"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
              return;
            }

            if (event.key === "ArrowDown" || (event.key === "j" && event.ctrlKey)) {
              event.preventDefault();
              setSelectedIndex((current) =>
                filteredItems.length === 0 ? 0 : Math.min(current + 1, filteredItems.length - 1)
              );
              return;
            }

            if (event.key === "ArrowUp" || (event.key === "k" && event.ctrlKey)) {
              event.preventDefault();
              setSelectedIndex((current) => Math.max(current - 1, 0));
              return;
            }

            if (isImeKeyboardEvent(event)) {
              return;
            }

            if (event.key === "Enter") {
              event.preventDefault();
              filteredItems[selectedIndex]?.run();
            }
          }}
        />

        <div ref={listRef} className="command-palette-list">
          {filteredItems.length === 0 ? (
          <div className="empty-inline">没有匹配项。</div>
          ) : (
            sections.map((section) => (
              <section key={section.id} className="command-palette-section">
                <div className="command-palette-section-title">{section.title}</div>
                <div className="command-palette-section-list">
                  {section.items.map((item) => {
                    commandIndex += 1;
                    const currentIndex = commandIndex;
                    const isSelected = currentIndex === selectedIndex;

                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-command-index={currentIndex}
                        className={`command-palette-item ${isSelected ? "active" : ""} ${
                          item.isActive ? "is-current" : ""
                        }`}
                        onMouseEnter={() => setSelectedIndex(currentIndex)}
                        onClick={() => item.run()}
                      >
                        <span className="command-palette-item-main">
                          <span className="command-palette-item-title-row">
                            <span className="command-palette-item-title">{item.title}</span>
                            {item.badge ? (
                              <span className={`command-palette-item-badge ${item.isActive ? "active" : ""}`}>
                                {item.badge}
                              </span>
                            ) : null}
                          </span>
                          <span className="command-palette-item-subtitle">{item.subtitle}</span>
                        </span>
                        {item.isActive ? <span className="command-palette-item-meta">当前</span> : null}
                      </button>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        <div className="command-palette-footer">
          <span>Enter 执行</span>
          <span>↑↓ / Ctrl+J K 选择</span>
          <span>Esc 关闭</span>
        </div>
      </section>
    </div>
  );
}
