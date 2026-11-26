import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  getModelDisplayName,
  resolveThinkingEffortForModel,
  THINKING_EFFORT_ORDER,
  type LlmModelConfig,
  type ThinkingEffort
} from "@paopao/shared";

type ModelSelectorProps = {
  models: LlmModelConfig[];
  defaultModelId: string | null;
  selectedModel: LlmModelConfig | null;
  selectedEffort: ThinkingEffort | null;
  isFallback?: boolean;
  disabled?: boolean;
  onSelect: (modelId: string, thinkingEffort: ThinkingEffort | null) => Promise<void> | void;
  onOpenSettings: () => void;
};

type MenuCoords = {
  left: number;
  bottom: number;
  maxHeight: number;
};

type SubmenuCoords = {
  left: number;
  top: number;
};

const EFFORT_META: Record<ThinkingEffort, { label: string; description: string }> = {
  off: { label: "Off", description: "关闭思考，直接输出" },
  minimal: { label: "Minimal", description: "极轻度思考" },
  low: { label: "Low", description: "快速推理，低延迟" },
  medium: { label: "Medium", description: "均衡推理深度与速度" },
  high: { label: "High", description: "深度思考，适合复杂问题" },
  max: { label: "Max", description: "极限推理预算" }
};

function getOrderedSupportedEfforts(model: LlmModelConfig): ThinkingEffort[] {
  const configured = new Set(model.thinking?.supportedEfforts ?? []);
  const ordered = THINKING_EFFORT_ORDER.filter((effort) => configured.has(effort));
  return ordered.length > 0 ? ordered : ["medium"];
}

export function formatThinkingEffortLabel(effort: ThinkingEffort | null | undefined): string {
  if (!effort) {
    return "";
  }
  return EFFORT_META[effort]?.label ?? effort;
}

export function ModelSelector({
  models,
  defaultModelId,
  selectedModel,
  selectedEffort,
  isFallback = false,
  disabled = false,
  onSelect,
  onOpenSettings
}: ModelSelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [hoveredModelId, setHoveredModelId] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const [inSubmenu, setInSubmenu] = useState(false);
  const [submenuEffortIndex, setSubmenuEffortIndex] = useState<number>(0);
  const [menuCoords, setMenuCoords] = useState<MenuCoords | null>(null);
  const [submenuCoords, setSubmenuCoords] = useState<SubmenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const hoverTimerRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);

  const hoveredModel = useMemo(
    () => models.find((model) => model.id === hoveredModelId && model.thinking?.enabled) ?? null,
    [hoveredModelId, models]
  );

  function clearHoverTimer(): void {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }

  function updateMenuCoords(): void {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }

    const rect = trigger.getBoundingClientRect();
    const menuWidth = 292;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    const maxHeight = Math.max(180, rect.top - 24);
    setMenuCoords({ left, bottom, maxHeight });
  }

  function updateSubmenuCoords(modelId: string): void {
    const menuEl = menuRef.current;
    const rowEl = rowRefs.current[modelId];
    if (!menuEl || !rowEl) {
      return;
    }

    const menuRect = menuEl.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const submenuWidth = 228;
    const actualHeight = submenuRef.current?.offsetHeight ?? 320;
    const fitsRight = menuRect.right + 8 + submenuWidth <= window.innerWidth - 12;
    const left = fitsRight
      ? menuRect.right + 8
      : Math.max(12, menuRect.left - submenuWidth - 8);
    const top = Math.max(
      12,
      Math.min(rowRect.top - 8, window.innerHeight - actualHeight - 12)
    );
    setSubmenuCoords({ left, top });
  }

  useEffect(() => {
    return () => clearHoverTimer();
  }, []);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      setHoveredModelId(null);
      setInSubmenu(false);
      setSubmenuCoords(null);
      clearHoverTimer();
      return;
    }

    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      updateMenuCoords();
      const selectedIndex = selectedModel
        ? Math.max(
            0,
            models.findIndex((model) => model.id === selectedModel.id)
          )
        : 0;
      setFocusedIndex(selectedIndex);
      setInSubmenu(false);
      if (selectedModel?.thinking?.enabled) {
        setHoveredModelId(selectedModel.id);
      }
      window.requestAnimationFrame(() => {
        menuRef.current?.focus();
      });
    }

    const handleResize = () => updateMenuCoords();
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        submenuRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, models, selectedModel]);

  useEffect(() => {
    if (!isOpen || !hoveredModel) {
      setSubmenuCoords(null);
      return;
    }

    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      updateSubmenuCoords(hoveredModel.id);
      raf2 = window.requestAnimationFrame(() => {
        updateSubmenuCoords(hoveredModel.id);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) {
        window.cancelAnimationFrame(raf2);
      }
    };
  }, [hoveredModel, isOpen]);

  async function handleChoose(model: LlmModelConfig, effort: ThinkingEffort | null): Promise<void> {
    if (disabled || isSaving) {
      return;
    }

    const resolvedEffort = resolveThinkingEffortForModel(model, effort);
    setIsSaving(true);
    try {
      await onSelect(model.id, resolvedEffort);
      setIsOpen(false);
    } catch {
      // Error toast/state is already handled by paopaoStore.
    } finally {
      setIsSaving(false);
    }
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (models.length === 0) {
      return;
    }

    if (inSubmenu && hoveredModel) {
      const efforts = getOrderedSupportedEfforts(hoveredModel);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSubmenuEffortIndex((current) => (current + 1) % efforts.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSubmenuEffortIndex((current) => (current - 1 + efforts.length) % efforts.length);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setInSubmenu(false);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const chosenEffort = efforts[submenuEffortIndex] ?? hoveredModel.thinking.defaultEffort;
        void handleChoose(hoveredModel, chosenEffort);
        return;
      }
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = (focusedIndex + 1) % models.length;
      setFocusedIndex(next);
      setInSubmenu(false);
      const nextModel = models[next];
      if (nextModel?.thinking?.enabled) {
        setHoveredModelId(nextModel.id);
      } else {
        setHoveredModelId(null);
      }
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = (focusedIndex - 1 + models.length) % models.length;
      setFocusedIndex(next);
      setInSubmenu(false);
      const nextModel = models[next];
      if (nextModel?.thinking?.enabled) {
        setHoveredModelId(nextModel.id);
      } else {
        setHoveredModelId(null);
      }
      return;
    }

    if (event.key === "ArrowRight") {
      const currentModel = models[focusedIndex];
      if (currentModel?.thinking?.enabled) {
        event.preventDefault();
        setHoveredModelId(currentModel.id);
        const efforts = getOrderedSupportedEfforts(currentModel);
        const activeEffort =
          currentModel.id === selectedModel?.id
            ? selectedEffort ?? currentModel.thinking.defaultEffort
            : currentModel.thinking.defaultEffort;
        const idx = Math.max(0, efforts.indexOf(activeEffort));
        setSubmenuEffortIndex(idx);
        setInSubmenu(true);
      }
      return;
    }

    if (event.key === "ArrowLeft") {
      if (hoveredModelId) {
        event.preventDefault();
        setHoveredModelId(null);
        setInSubmenu(false);
      }
      return;
    }

    if (event.key === "Enter") {
      const currentModel = models[focusedIndex];
      if (currentModel) {
        event.preventDefault();
        const fallbackEffort =
          currentModel.id === selectedModel?.id
            ? selectedEffort
            : currentModel.thinking?.defaultEffort ?? null;
        void handleChoose(currentModel, fallbackEffort);
      }
    }
  }

  const triggerDisplayName = selectedModel ? getModelDisplayName(selectedModel) : "未配置模型";
  const triggerEffortLabel =
    selectedModel?.thinking?.enabled && selectedEffort
      ? formatThinkingEffortLabel(selectedEffort)
      : "";
  const triggerTooltip = disabled
    ? "回复生成中，暂不可切换模型"
    : isFallback
      ? "原会话模型已被移除，已自动回退到默认模型（点击切换）"
      : "切换当前会话模型与思考强度";

  return (
    <div className="model-selector">
      <button
        ref={triggerRef}
        type="button"
        className={`model-selector-trigger ${isOpen ? "open" : ""} ${isFallback ? "is-fallback" : ""}`}
        disabled={disabled || isSaving || models.length === 0}
        onClick={() => setIsOpen((current) => !current)}
        title={triggerTooltip}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <span className="model-selector-dot" aria-hidden="true" />
        <span className="model-selector-name">{triggerDisplayName}</span>
        {triggerEffortLabel ? (
          <span className="model-selector-effort">{triggerEffortLabel}</span>
        ) : null}
        <svg
          className="model-selector-chevron"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {isOpen && menuCoords
        ? createPortal(
            <>
              <div
                ref={menuRef}
                className="model-popover"
                role="menu"
                tabIndex={-1}
                style={{
                  left: `${menuCoords.left}px`,
                  bottom: `${menuCoords.bottom}px`,
                  maxHeight: `${menuCoords.maxHeight}px`
                }}
                onKeyDown={handleMenuKeyDown}
                onMouseLeave={() => {
                  clearHoverTimer();
                  hoverTimerRef.current = window.setTimeout(() => {
                    setHoveredModelId(null);
                  }, 140);
                }}
                onMouseEnter={() => clearHoverTimer()}
              >
                <div className="model-popover-header">
                  <span className="model-popover-title">Model</span>
                  <button
                    type="button"
                    className="model-popover-manage"
                    onClick={() => {
                      setIsOpen(false);
                      onOpenSettings();
                    }}
                  >
                    管理模型
                  </button>
                </div>

                <div className="model-popover-list">
                  {models.map((model, index) => {
                    const isSelected = selectedModel?.id === model.id;
                    const supportsThinking = Boolean(model.thinking?.enabled);
                    const displayedEffort = supportsThinking
                      ? isSelected
                        ? selectedEffort ?? model.thinking.defaultEffort
                        : model.thinking.defaultEffort
                      : null;
                    const isHovered = hoveredModelId === model.id;
                    const isFocused = focusedIndex === index;

                    return (
                      <button
                        key={model.id}
                        ref={(element) => {
                          rowRefs.current[model.id] = element;
                        }}
                        type="button"
                        role="menuitem"
                        className={`model-popover-item ${isSelected ? "selected" : ""} ${
                          isHovered || isFocused ? "highlighted" : ""
                        }`}
                        onMouseEnter={() => {
                          clearHoverTimer();
                          setFocusedIndex(index);
                          if (supportsThinking) {
                            setHoveredModelId(model.id);
                          } else {
                            setHoveredModelId(null);
                          }
                        }}
                        onClick={() => {
                          const targetEffort = isSelected
                            ? selectedEffort ?? model.thinking?.defaultEffort ?? null
                            : model.thinking?.defaultEffort ?? null;
                          void handleChoose(model, targetEffort);
                        }}
                      >
                        <span className="model-popover-item-main">
                          <span className="model-popover-item-name">
                            {getModelDisplayName(model)}
                          </span>
                          {displayedEffort ? (
                            <span className="model-popover-item-effort">
                              {formatThinkingEffortLabel(displayedEffort)}
                            </span>
                          ) : null}
                          {model.id === defaultModelId ? (
                            <span className="model-popover-default-tag">默认</span>
                          ) : null}
                        </span>

                        <span className="model-popover-item-indicators">
                          {isSelected ? (
                            <svg
                              className="model-popover-check"
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              aria-hidden="true"
                            >
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : null}
                          {supportsThinking ? (
                            <svg
                              className="model-popover-arrow"
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              aria-hidden="true"
                            >
                              <polyline points="9 18 15 12 9 6" />
                            </svg>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {hoveredModel && submenuCoords ? (
                <div
                  ref={submenuRef}
                  className="model-effort-submenu"
                  role="menu"
                  style={{
                    left: `${submenuCoords.left}px`,
                    top: `${submenuCoords.top}px`
                  }}
                  onMouseEnter={() => clearHoverTimer()}
                  onMouseLeave={() => {
                    clearHoverTimer();
                    hoverTimerRef.current = window.setTimeout(() => {
                      setHoveredModelId(null);
                    }, 140);
                  }}
                >
                  <div className="model-effort-submenu-header">
                    <span>{getModelDisplayName(hoveredModel)}</span>
                    <span className="model-effort-submenu-subtitle">思考强度</span>
                  </div>
                  <div className="model-effort-submenu-list">
                    {getOrderedSupportedEfforts(hoveredModel).map((effort, effortIdx) => {
                      const isCurrentModel = selectedModel?.id === hoveredModel.id;
                      const isActiveEffort = isCurrentModel && selectedEffort === effort;
                      const isSubmenuHighlighted = inSubmenu && submenuEffortIndex === effortIdx;
                      const isDefaultEffort = hoveredModel.thinking.defaultEffort === effort;
                      const meta = EFFORT_META[effort];

                      return (
                        <button
                          key={effort}
                          type="button"
                          role="menuitem"
                          className={`model-effort-item ${isActiveEffort ? "selected" : ""} ${
                            isSubmenuHighlighted ? "highlighted" : ""
                          }`}
                          onMouseEnter={() => {
                            setSubmenuEffortIndex(effortIdx);
                          }}
                          onClick={() => void handleChoose(hoveredModel, effort)}
                        >
                          <div className="model-effort-item-copy">
                            <div className="model-effort-item-title-row">
                              <span className="model-effort-item-title">{meta.label}</span>
                              {isDefaultEffort ? (
                                <span className="model-popover-default-tag">默认</span>
                              ) : null}
                            </div>
                            <span className="model-effort-item-desc">{meta.description}</span>
                          </div>
                          {isActiveEffort ? (
                            <svg
                              className="model-popover-check"
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              aria-hidden="true"
                            >
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </>,
            document.body
          )
        : null}
    </div>
  );
}
