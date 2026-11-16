import React, { useEffect, useState, useRef } from "react";
import type { WorkspaceEntrySnapshot } from "@paopao/shared";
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
  const [currentPath, setCurrentPath] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;

    async function fetchItems() {
      try {
        const resultItems: MentionItem[] = [];

        // Determine if query implies a deeper path. e.g. "src/components/"
        const segments = query.split("/");
        const searchPath = segments.slice(0, -1).join("/");
        const searchName = segments[segments.length - 1] || "";

        if (searchPath !== currentPath) {
          setCurrentPath(searchPath);
        }

        // Fetch directory contents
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

        // Add skills at the bottom only if we are at the root level (no path specified)
        if (!searchPath) {
          const appState = await window.paopao.bootstrapApp();
          const skills = appState.skillLibrary?.skills || [];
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
        }
      } catch (error) {
        console.error("Failed to fetch mention items:", error);
      }
    }

    void fetchItems();

    return () => {
      active = false;
    };
  }, [workspaceId, query, currentPath]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        isImeKeyboardEvent(e, {
          isComposing: isImeActive?.()
        })
      ) {
        return;
      }

      if (items.length === 0) return;
      
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev + 1) % items.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const selected = items[selectedIndex];
        if (selected) {
          if (selected.type === "folder") {
            // Keep menu open but update the "query" technically?
            // Wait, we need to pass the updated query back to the composer,
            // but Composer controls the query text.
            // It might be easier to insert the folder path and continue typing.
            // Let's just insert it as a partial mention if possible, 
            // but the requirement says "continue iterating".
            // Since we can't easily modify the input query from here, 
            // maybe we can let the parent know, or we can just autocomplete the text in the editor.
            // Let's just emit onSelect which will insert it. Wait, if it's a folder, we don't want a capsule yet.
            // We want to replace the current query in the text with the folder path.
            // For now, let's just emit a special event or handle it in onSelect.
            onSelect(selected);
          } else {
            onSelect(selected);
          }
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [items, selectedIndex, onSelect, isImeActive]);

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
      style={{
        position: "absolute",
        top: position.top - 200, // Show above if possible, or adjust dynamically
        left: position.left,
        backgroundColor: "var(--bg-surface)",
        border: "1px solid var(--border-color)",
        borderRadius: "6px",
        boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
        zIndex: 1000,
        maxHeight: "200px",
        overflowY: "auto",
        minWidth: "200px",
        display: "flex",
        flexDirection: "column",
        padding: "4px 0"
      }}
      ref={menuRef}
    >
      {items.map((item, index) => (
        <div
          key={`${item.type}-${item.value}`}
          onClick={() => onSelect(item)}
          style={{
            padding: "8px 12px",
            cursor: "pointer",
            backgroundColor: index === selectedIndex ? "var(--bg-hover)" : "transparent",
            display: "flex",
            alignItems: "center",
            gap: "8px"
          }}
        >
          <span style={{ fontSize: "14px", color: "var(--text-secondary)" }}>
            {item.type === "folder" ? "📁" : item.type === "file" ? "📄" : "⚡"}
          </span>
          <span style={{ fontSize: "14px", color: "var(--text-primary)" }}>{item.label}</span>
        </div>
      ))}
    </div>
  );
}
