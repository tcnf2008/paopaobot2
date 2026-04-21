import { useEffect, useMemo, useState } from "react";
import type { SkillScope, SkillSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SkillsLibraryProps = {
  onClose: () => void;
};

type SkillFilter = "all" | SkillScope;

const FILTER_OPTIONS: Array<{ id: SkillFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "user", label: "全局" },
  { id: "builtin", label: "内置" }
];

function formatRelativeDate(value: string | null): string {
  if (!value) {
    return "未使用";
  }

  const target = new Date(value).getTime();
  if (Number.isNaN(target)) {
    return value;
  }

  const deltaMinutes = Math.max(0, Math.round((Date.now() - target) / 60_000));
  if (deltaMinutes < 1) {
    return "刚刚";
  }
  if (deltaMinutes < 60) {
    return `${deltaMinutes} 分钟前`;
  }

  const deltaHours = Math.round(deltaMinutes / 60);
  if (deltaHours < 24) {
    return `${deltaHours} 小时前`;
  }

  const deltaDays = Math.round(deltaHours / 24);
  if (deltaDays < 30) {
    return `${deltaDays} 天前`;
  }

  return new Date(value).toLocaleDateString();
}

function matchesQuery(skill: SkillSnapshot, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return true;
  }

  return [
    skill.title,
    skill.name,
    skill.description,
    skill.scope,
    skill.status,
    ...skill.tags
  ]
    .join(" ")
    .toLowerCase()
    .includes(normalized);
}

function formatSkillStatus(status: SkillSnapshot["status"]): string {
  switch (status) {
    case "enabled":
      return "已启用";
    case "disabled":
      return "未启用";
    default:
      return status;
  }
}

function formatSkillScope(scope: SkillScope): string {
  switch (scope) {
    case "user":
      return "全局";
    case "builtin":
      return "内置";
    default:
      return scope;
  }
}

export function SkillsLibrary({ onClose }: SkillsLibraryProps) {
  const workspace = usePaopaoSelector((state) => state.workspace);
  const busyLabel = usePaopaoSelector((state) => state.busyLabel);
  const skillLibrary = usePaopaoSelector((state) => state.skillLibrary);
  const actions = usePaopaoActions();
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);

  const filteredSkills = useMemo(() => {
    return skillLibrary.skills
      .filter((skill) => {
        if (filter !== "all") {
          return skill.scope === filter;
        }
        return true;
      })
      .filter((skill) => matchesQuery(skill, query))
      .sort((left, right) => {
        return (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? "") || left.title.localeCompare(right.title);
      });
  }, [filter, query, skillLibrary.skills]);

  useEffect(() => {
    if (filteredSkills.length === 0) {
      setSelectedSkillId(null);
      return;
    }

    if (!selectedSkillId || !filteredSkills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(filteredSkills[0]?.id ?? null);
    }
  }, [filteredSkills, selectedSkillId]);

  const selectedSkill =
    filteredSkills.find((skill) => skill.id === selectedSkillId) ??
    skillLibrary.skills.find((skill) => skill.id === selectedSkillId) ??
    null;

  return (
    <div className="skills-library-backdrop" role="presentation" onClick={onClose}>
      <section
        className="skills-library-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="skills-library-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="skills-library-header">
          <div>
            <div className="eyebrow">技能目录</div>
            <h2 id="skills-library-title">技能库</h2>
            <p className="skills-library-copy">
              查看全局技能和内置技能。
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="关闭技能库" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="skills-library-toolbar">
          <input
            className="skills-search-input"
            placeholder="搜索技能名称、描述或标签"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="skills-toolbar-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => void actions.reloadSkills(workspace?.id)}
              disabled={!!busyLabel}
            >
              重新加载
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void actions.importSkill({ scope: "user", workspaceId: workspace?.id })}
              disabled={!!busyLabel}
            >
              导入全局技能
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() =>
                selectedSkill
                  ? void actions.exportSkill({
                      workspaceId: workspace?.id,
                      skillId: selectedSkill.id
                    })
                  : undefined
              }
              disabled={!selectedSkill || !!busyLabel}
            >
              导出选中技能
            </button>
          </div>
        </div>

        <div className="skills-filter-row">
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`filter-chip ${filter === option.id ? "active" : ""}`}
              onClick={() => setFilter(option.id)}
            >
              {option.label}
            </button>
          ))}
          <div className="skills-summary">
            {skillLibrary.skills.length} 个技能
          </div>
        </div>

        <div className="skills-library-grid">
          <div className="skills-list-pane">
            {filteredSkills.length === 0 ? (
              <div className="empty-inline">没有匹配的技能。</div>
            ) : (
              filteredSkills.map((skill) => {
                return (
                  <button
                    key={skill.id}
                    type="button"
                    className={`skill-list-item ${selectedSkill?.id === skill.id ? "selected" : ""}`}
                    onClick={() => setSelectedSkillId(skill.id)}
                  >
                    <div className="skill-list-item-header">
                      <div>
                        <div className="skill-list-item-title-row">
                          <span className="skill-list-item-title">{skill.title}</span>
                        </div>
                        <div className="skill-list-item-meta">
                          <span>{formatSkillScope(skill.scope)}</span>
                          <span>{formatSkillStatus(skill.status)}</span>
                        </div>
                      </div>
                      <span className={`skill-status-dot ${skill.status}`} />
                    </div>
                    <p>{skill.description}</p>
                    <div className="skill-list-item-footer">
                      <span>{skill.tags.slice(0, 3).join(" · ") || "无标签"}</span>
                      <span>{formatRelativeDate(skill.lastUsedAt)}</span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className="skill-detail-pane">
            {selectedSkill ? (
              <>
                <div className="skill-detail-header">
                  <div>
                      <div className="section-label">技能详情</div>
                    <h3>{selectedSkill.title}</h3>
                  </div>
                  <div className="skill-detail-badges">
                    <span className={`settings-badge ${selectedSkill.status === "enabled" ? "active" : "planned"}`}>
                      {formatSkillStatus(selectedSkill.status)}
                    </span>
                    <span className="settings-badge planned">{formatSkillScope(selectedSkill.scope)}</span>
                  </div>
                </div>

                <p className="skill-detail-description">{selectedSkill.description}</p>

                <div className="skill-detail-metadata">
                  <div className="detail-chip">ID: {selectedSkill.id}</div>
                  <div className="detail-chip">版本: {selectedSkill.version ?? "未指定"}</div>
                  <div className="detail-chip">结构版本: v{selectedSkill.schemaVersion}</div>
                  <div className="detail-chip">最近使用: {formatRelativeDate(selectedSkill.lastUsedAt)}</div>
                </div>

                {selectedSkill.tags.length > 0 ? (
                  <div className="tag-cluster">
                    {selectedSkill.tags.map((tag) => (
                      <span key={tag} className="tag-pill">
                        {tag}
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="skills-detail-sections">
                  <section className="skills-detail-card">
                    <div className="section-label">适用场景</div>
                    {selectedSkill.useWhen.length > 0 ? (
                      selectedSkill.useWhen.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明适用场景。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">避免场景</div>
                    {selectedSkill.avoidWhen.length > 0 ? (
                      selectedSkill.avoidWhen.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明避免场景。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">快速开始</div>
                    {selectedSkill.quickStart.length > 0 ? (
                      selectedSkill.quickStart.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明快速开始。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">兼容性</div>
                    <div className="detail-list-item">
                      首选智能体: {selectedSkill.compatibility.preferredAgents.join(", ") || "无"}
                    </div>
                    <div className="detail-list-item">
                      推荐工具: {selectedSkill.compatibility.recommendedTools.join(", ") || "无"}
                    </div>
                    <div className="detail-list-item">
                      必需工具: {selectedSkill.compatibility.requiredTools.join(", ") || "无"}
                    </div>
                    <div className="detail-list-item">
                      文件模式: {selectedSkill.compatibility.filePatterns.join(", ") || "无"}
                    </div>
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">资源</div>
                    {selectedSkill.resourceIndex.length > 0 ? (
                      selectedSkill.resourceIndex.map((resource) => (
                        <div key={resource.relativePath} className="detail-list-item">
                          <span>{resource.relativePath}</span>
                          <span className="detail-list-muted">{resource.kind}</span>
                        </div>
                      ))
                    ) : (
                      <div className="empty-inline">没有附加资源。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">使用信息</div>
                    <div className="detail-list-item">
                      索引时间: {formatRelativeDate(selectedSkill.lastIndexedAt)}
                    </div>
                    <div className="detail-list-item">入口: {selectedSkill.entryPath}</div>
                    <div className="detail-list-item">根目录: {selectedSkill.rootDir}</div>
                  </section>
                </div>
              </>
            ) : (
              <div className="empty-state premium-empty">
                <div className="sparkle-icon">§</div>
                <h3>选择一个技能</h3>
                <p>左侧列表会展示全局可用的技能，详情区展示它的使用时机和附加资源。</p>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
