import React, { useEffect, useState, useRef } from "react";
import { isImeKeyboardEvent } from "./imeHandling";

export interface SlashCommandItem {
  id: string;
  command: string;
  title: string;
  description: string;
  icon: string;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "plan",
    command: "/plan",
    title: "实施规划 (Plan Mode)",
    description: "制定详细技术实施方案，分析关键依赖与风险",
    icon: "📋"
  },
  {
    id: "compact",
    command: "/compact",
    title: "压缩上下文 (Compact)",
    description: "立即精简整理当前会话历史，沉淀持久工作记忆",
    icon: "🗜️"
  },
  {
    id: "review",
    command: "/review",
    title: "代码审查 (Review)",
    description: "针对当前工作区改动运行自动化代码审查",
    icon: "🔍"
  },
  {
    id: "clear",
    command: "/clear",
    title: "新建会话 (New Session)",
    description: "重置会话上下文，开启全新对话",
    icon: "✨"
  },
  {
    id: "help",
    command: "/help",
    title: "帮助与提示 (Help)",
    description: "查看快捷指令与可用技能说明",
    icon: "💡"
  }
];

interface SlashMenuProps {
  query: string;
  onSelect: (item: SlashCommandItem) => void;
  onClose: () => void;
  position: { top: number; left: number };
  isImeActive?: () => boolean;
}

export function SlashMenu({ query, onSelect, onClose, position, isImeActive }: SlashMenuProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

  const cleanQuery = query.startsWith("/") ? query.slice(1).toLowerCase() : query.toLowerCase();

  const filteredCommands = SLASH_COMMANDS.filter((cmd) => {
    if (!cleanQuery) return true;
    return (
      cmd.command.toLowerCase().includes(cleanQuery) ||
      cmd.title.toLowerCase().includes(cleanQuery) ||
      cmd.description.toLowerCase().includes(cleanQuery)
    );
  });

  useEffect(() => {
    setSelectedIndex(0);
    if (filteredCommands.length === 0) {
      onClose();
    }
  }, [cleanQuery, filteredCommands.length, onClose]);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [onClose]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        isImeKeyboardEvent(e, {
          isComposing: isImeActive?.()
        })
      ) {
        return;
      }

      if (filteredCommands.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((prev) => (prev + 1) % filteredCommands.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const selected = filteredCommands[selectedIndex];
        if (selected) {
          onSelect(selected);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [filteredCommands, selectedIndex, onSelect, onClose, isImeActive]);

  useEffect(() => {
    if (menuRef.current) {
      const selectedEl = menuRef.current.children[selectedIndex] as HTMLElement;
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
    }
  }, [selectedIndex]);

  if (filteredCommands.length === 0) {
    return null;
  }

  return (
    <div
      ref={menuRef}
      className="composer-popup-menu"
      onMouseDown={(e) => {
        // Prevent clicking inside the menu from stealing focus from contentEditable
        e.preventDefault();
      }}
      style={{
        left: Math.max(8, position.left - 20),
        width: "320px",
        maxHeight: "260px"
      }}
    >
      <div className="composer-popup-header">
        <span>常用指令</span>
        <span style={{ fontSize: "10px", color: "var(--text-tertiary, #64748b)", textTransform: "none" }}>
          ↑↓ 导航 · Enter 选择
        </span>
      </div>
      {filteredCommands.map((cmd, index) => (
        <div
          key={cmd.id}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={() => onSelect(cmd)}
          className={`composer-popup-item ${index === selectedIndex ? "active" : ""}`}
        >
          <span className="composer-popup-item-icon">{cmd.icon}</span>
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <span className="composer-popup-item-tag">{cmd.command}</span>
              <span className="composer-popup-item-title">{cmd.title}</span>
            </div>
            <span className="composer-popup-item-desc">{cmd.description}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
