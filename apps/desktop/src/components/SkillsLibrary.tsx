import { useEffect, useMemo, useState } from "react";
import type { SkillScope, SkillSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SkillsLibraryProps = {
  onClose: () => void;
};

type SkillFilter = "all" | "active" | SkillScope;

const FILTER_OPTIONS: Array<{ id: SkillFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "workspace", label: "Workspace" },
  { id: "user", label: "User" },
  { id: "builtin", label: "Builtin" }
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

export function SkillsLibrary({ onClose }: SkillsLibraryProps) {
  const workspace = usePaopaoSelector((state) => state.workspace);
  const session = usePaopaoSelector((state) => state.session);
  const busyLabel = usePaopaoSelector((state) => state.busyLabel);
  const skillLibrary = usePaopaoSelector((state) => state.skillLibrary);
  const actions = usePaopaoActions();
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);

  const activeSkillIds = useMemo(
    () => new Set(skillLibrary.activeSkills.map((skill) => skill.skillId)),
    [skillLibrary.activeSkills]
  );

  const filteredSkills = useMemo(() => {
    return skillLibrary.skills
      .filter((skill) => {
        if (filter === "active") {
          return activeSkillIds.has(skill.id);
        }
        if (filter !== "all") {
          return skill.scope === filter;
        }
        return true;
      })
      .filter((skill) => matchesQuery(skill, query))
      .sort((left, right) => {
        const activeDelta = Number(activeSkillIds.has(right.id)) - Number(activeSkillIds.has(left.id));
        if (activeDelta !== 0) {
          return activeDelta;
        }
        return (
          right.qualityScore - left.qualityScore ||
          (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? "") ||
          left.title.localeCompare(right.title)
        );
      });
  }, [activeSkillIds, filter, query, skillLibrary.skills]);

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
  const selectedActiveSkill = selectedSkill
    ? skillLibrary.activeSkills.find((skill) => skill.skillId === selectedSkill.id) ?? null
    : null;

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
            <div className="eyebrow">Skill Catalog</div>
            <h2 id="skills-library-title">Skills Library</h2>
            <p className="skills-library-copy">
              查看当前 workspace 可见的 builtin、user、workspace skills，以及当前会话已激活的技能。
            </p>
          </div>
          <button className="icon-button" type="button" aria-label="Close skills library" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="skills-library-toolbar">
          <input
            className="skills-search-input"
            placeholder="搜索 skill 名称、描述或 tag"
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
              Reload
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void actions.importSkill({ scope: "user", workspaceId: workspace?.id })}
              disabled={!!busyLabel}
            >
              Import User Skill
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void actions.importSkill({ scope: "workspace", workspaceId: workspace?.id })}
              disabled={!workspace || !!busyLabel}
            >
              Import Workspace Skill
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
              Export Selected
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
            {skillLibrary.skills.length} skills · {skillLibrary.activeSkills.length} active
          </div>
        </div>

        <div className="skills-library-grid">
          <div className="skills-list-pane">
            {filteredSkills.length === 0 ? (
              <div className="empty-inline">没有匹配的 skill。</div>
            ) : (
              filteredSkills.map((skill) => {
                const isActive = activeSkillIds.has(skill.id);
                const activeSkill = skillLibrary.activeSkills.find((item) => item.skillId === skill.id) ?? null;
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
                          {isActive ? <span className="settings-badge active">Active</span> : null}
                        </div>
                        <div className="skill-list-item-meta">
                          <span>{skill.scope}</span>
                          <span>{skill.status}</span>
                          <span>Q {skill.qualityScore.toFixed(2)}</span>
                        </div>
                      </div>
                      <span className={`skill-status-dot ${skill.status}`} />
                    </div>
                    <p>{skill.description}</p>
                    <div className="skill-list-item-footer">
                      <span>{skill.tags.slice(0, 3).join(" · ") || "无 tags"}</span>
                      <span>
                        {activeSkill ? `loaded ${activeSkill.loadLevel}` : formatRelativeDate(skill.lastUsedAt)}
                      </span>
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
                    <div className="section-label">Skill Detail</div>
                    <h3>{selectedSkill.title}</h3>
                  </div>
                  <div className="skill-detail-badges">
                    <span className={`settings-badge ${selectedSkill.status === "enabled" ? "active" : "planned"}`}>
                      {selectedSkill.status}
                    </span>
                    <span className="settings-badge planned">{selectedSkill.scope}</span>
                  </div>
                </div>

                <p className="skill-detail-description">{selectedSkill.description}</p>

                <div className="skill-detail-metadata">
                  <div className="detail-chip">ID: {selectedSkill.id}</div>
                  <div className="detail-chip">Version: {selectedSkill.version ?? "unspecified"}</div>
                  <div className="detail-chip">Schema: v{selectedSkill.schemaVersion}</div>
                  <div className="detail-chip">Last Used: {formatRelativeDate(selectedSkill.lastUsedAt)}</div>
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
                    <div className="section-label">Use When</div>
                    {selectedSkill.useWhen.length > 0 ? (
                      selectedSkill.useWhen.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明 Use When。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">Avoid When</div>
                    {selectedSkill.avoidWhen.length > 0 ? (
                      selectedSkill.avoidWhen.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明 Avoid When。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">Quick Start</div>
                    {selectedSkill.quickStart.length > 0 ? (
                      selectedSkill.quickStart.map((item) => <div key={item} className="detail-list-item">{item}</div>)
                    ) : (
                      <div className="empty-inline">未声明 Quick Start。</div>
                    )}
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">Compatibility</div>
                    <div className="detail-list-item">
                      preferred agents: {selectedSkill.compatibility.preferredAgents.join(", ") || "none"}
                    </div>
                    <div className="detail-list-item">
                      recommended tools: {selectedSkill.compatibility.recommendedTools.join(", ") || "none"}
                    </div>
                    <div className="detail-list-item">
                      required tools: {selectedSkill.compatibility.requiredTools.join(", ") || "none"}
                    </div>
                    <div className="detail-list-item">
                      file patterns: {selectedSkill.compatibility.filePatterns.join(", ") || "none"}
                    </div>
                  </section>

                  <section className="skills-detail-card">
                    <div className="section-label">Resources</div>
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
                    <div className="section-label">Usage</div>
                    <div className="detail-list-item">
                      helpful: {selectedSkill.helpfulCount} · unhelpful: {selectedSkill.unhelpfulCount}
                    </div>
                    <div className="detail-list-item">
                      indexed: {formatRelativeDate(selectedSkill.lastIndexedAt)}
                    </div>
                    <div className="detail-list-item">entry: {selectedSkill.entryPath}</div>
                    <div className="detail-list-item">root: {selectedSkill.rootDir}</div>
                  </section>

                  {selectedActiveSkill ? (
                    <section className="skills-detail-card">
                      <div className="section-label">Active In Session</div>
                      <div className="detail-list-item">trigger: {selectedActiveSkill.triggerMode}</div>
                      <div className="detail-list-item">load: {selectedActiveSkill.loadLevel}</div>
                      <div className="detail-list-item">
                        sections: {selectedActiveSkill.loadedSections.join(", ") || "none"}
                      </div>
                      <div className="detail-list-item">
                        resources: {selectedActiveSkill.loadedResourcePaths.join(", ") || "none"}
                      </div>
                      <div className="detail-list-item">
                        reasons: {selectedActiveSkill.selectionReasons.join(" | ") || "none"}
                      </div>
                    </section>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="empty-state premium-empty">
                <div className="sparkle-icon">§</div>
                <h3>选择一个 Skill</h3>
                <p>左侧列表会展示当前 workspace 可见的 skill，详情区展示它的使用时机、资源和活跃状态。</p>
              </div>
            )}
          </div>
        </div>

        {session ? (
          <div className="skills-library-footer">
            当前会话：{session.title} · Active Skills:{" "}
            {skillLibrary.activeSkills.map((skill) => skill.skillId).join(", ") || "none"}
          </div>
        ) : null}
      </section>
    </div>
  );
}
