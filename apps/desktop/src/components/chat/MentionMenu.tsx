import React, { useEffect, useState, useRef } from "react";
import { usePaopaoSelector } from "../../state/paopaoStore";
import { isImeKeyboardEvent } from "./imeHandling";

export type MentionType = "file" | "folder" | "skill";

export interface MentionItem {
  type: MentionType;
  label: string;
  value: string;
}

interface MentionMenuProps {
  workspaceId: string;
  query: string;
  onSelect: (item: MentionItem) => void;
  onClose: () => void;
  position: { top: number; left: number };
  isImeActive?: () => boolean;
}

export function MentionMenu({ workspaceId, query, onSelect, onClose, position, isImeActive }: MentionMenuProps) {
  const [items, setItems] = useState<MentionItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const skills = usePaopaoSelector((state) => state.skillLibrary.skills);
  const onCloseRef = useRef(onClose);
  const onSelectRef = useRef(onSelect);
  const isImeActiveRef = useRef(isImeActive);
  onCloseRef.current = onClose;
  onSelectRef.current = onSelect;
  isImeActiveRef.current = isImeActive;

  useEffect(() => {
    let active = true;

    async function fetchItems() {
      try {
        const resultItems: MentionItem[] = [];

        // Determine if query implies a deeper path. e.g. "src/components/"
        const segments = query.split("/");
        const searchPath = segments.slice(0, -1).join("/");
        const searchName = segments[segments.length - 1] || "";

        // Fetch directory contents if workspace exists
        if (workspaceId) {
          const dirResult = await window.paopao.listWorkspaceDirectory({
            workspaceId,
            dirPath: searchPath || undefined
          });

          const filteredDir = dirResult.entries.filter((entry) =>
            entry.name.toLowerCase().includes(searchName.toLowerCase())
          );

          // Folders first
          filteredDir.filter((e) => e.isDirectory).forEach((e) => {
            resultItems.push({
              type: "folder",
              label: e.path + "/",
              value: e.path
            });
          });
          
          // Then files
          filteredDir.filter((e) => !e.isDirectory).forEach((e) => {
            resultItems.push({
              type: "file",
              label: e.path,
              value: e.path
            });
          });
        }

        // Add skills at the bottom only if we are at the root level (no path specified)
        if (!searchPath) {
          const filteredSkills = skills.filter((skill) =>
            skill.id.toLowerCase().includes(searchName.toLowerCase())
          );
          
          filteredSkills.forEach((skill) => {
            resultItems.push({
              type: "skill",
              label: skill.id,
              value: skill.id
            });
          });
        }

        if (active) {
          setItems(resultItems);
          setSelectedIndex(0);
          if (resultItems.length === 0) {
            onCloseRef.current();
          }
        }
      } catch (error) {
        console.error("Failed to fetch mention items:", error);
      }
    }

    void fetchItems();

    return () => {
      active = false;
    };
  }, [workspaceId, query, skills]);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        isImeKeyboardEvent(e, {
          isComposing: isImeActiveRef.current?.()
        })
      ) {
        return;
      }

      if (items.length === 0) return;
      
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((prev) => (prev + 1) % items.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const selected = items[selectedIndex];
        if (selected) {
          onSelectRef.current(selected);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [items, selectedIndex]);

  useEffect(() => {
    // Scroll selected item into view
    if (menuRef.current) {
      const selectedEl = menuRef.current.children[selectedIndex] as HTMLElement;
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
    }
  }, [selectedIndex]);

  if (items.length === 0) {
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
        minWidth: "260px",
        maxWidth: "380px",
        maxHeight: "260px"
      }}
    >
      <div className="composer-popup-header">
        <span>引用文件或技能</span>
        <span style={{ fontSize: "10px", color: "var(--text-tertiary, #64748b)", textTransform: "none" }}>
          ↑↓ 导航 · Enter 选择
        </span>
      </div>
      {items.map((item, index) => (
        <div
          key={`${item.type}-${item.value}`}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={() => onSelect(item)}
          className={`composer-popup-item ${index === selectedIndex ? "active" : ""}`}
        >
          <span className="composer-popup-item-icon">
            {item.type === "folder" ? "📁" : item.type === "file" ? "📄" : "⚡"}
          </span>
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
            <span
              className="composer-popup-item-label"
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap"
              }}
            >
              {item.label}
            </span>
            <span
              style={{
                fontSize: "11px",
                color: "var(--text-tertiary, #64748b)"
              }}
            >
              {item.type === "folder" ? "文件夹" : item.type === "file" ? "文件路径" : "Agent 技能"}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}
