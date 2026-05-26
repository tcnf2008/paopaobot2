import { useEffect, useMemo, useState } from "react";
import type { SkillScope, SkillSnapshot } from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type SkillsLibraryProps = Record<string, never>;

type SkillFilter = "all" | SkillScope;

const FILTER_OPTIONS: Array<{ id: SkillFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "builtin", label: "内置" },
  { id: "user", label: "全局" }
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

/** 技能详情弹框 */
function SkillDetailDialog({
  skill,
  onClose,
  onExport
}: {
  skill: SkillSnapshot;
  onClose: () => void;
  onExport: () => void;
}) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div className="skill-dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="skill-dialog"
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="skill-dialog-top">
          <div className="skill-dialog-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
              <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
            </svg>
          </div>
          <button className="icon-button" type="button" aria-label="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="skill-dialog-title-row">
          <h3>{skill.title}</h3>
          <span className="skill-dialog-scope">{formatSkillScope(skill.scope)}</span>
        </div>
        <p className="skill-dialog-description">{skill.description}</p>

        <div className="skill-dialog-body">
          {skill.useWhen.length > 0 ? (
            <section className="skill-dialog-section">
              <div className="section-label">适用场景</div>
              <ul className="skill-dialog-list">
                {skill.useWhen.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}

          {skill.avoidWhen.length > 0 ? (
            <section className="skill-dialog-section">
              <div className="section-label">避免场景</div>
              <ul className="skill-dialog-list">
                {skill.avoidWhen.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}

          {skill.quickStart.length > 0 ? (
            <section className="skill-dialog-section">
              <div className="section-label">快速开始</div>
              <ul className="skill-dialog-list">
                {skill.quickStart.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </section>
          ) : null}

          {skill.tags.length > 0 ? (
            <section className="skill-dialog-section">
              <div className="section-label">标签</div>
              <div className="tag-cluster">
                {skill.tags.map((tag) => (
                  <span key={tag} className="tag-pill">{tag}</span>
                ))}
              </div>
            </section>
          ) : null}

          <section className="skill-dialog-section">
            <div className="section-label">详细信息</div>
            <div className="skill-dialog-meta-grid">
              <span className="skill-dialog-meta-label">版本</span>
              <span>{skill.version ?? "未指定"}</span>
              <span className="skill-dialog-meta-label">状态</span>
              <span>{formatSkillStatus(skill.status)}</span>
              <span className="skill-dialog-meta-label">最近使用</span>
              <span>{formatRelativeDate(skill.lastUsedAt)}</span>
              <span className="skill-dialog-meta-label">入口</span>
              <span className="skill-dialog-meta-path">{skill.entryPath}</span>
            </div>
          </section>
        </div>

        <div className="skill-dialog-footer">
          <button type="button" className="secondary-button" onClick={onExport}>导出</button>
        </div>
      </div>
    </div>
  );
}

export function SkillsLibrary(_props: SkillsLibraryProps) {
  const workspace = usePaopaoSelector((state) => state.workspace);
  const busyLabel = usePaopaoSelector((state) => state.busyLabel);
  const skillLibrary = usePaopaoSelector((state) => state.skillLibrary);
  const actions = usePaopaoActions();
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [query, setQuery] = useState("");
  const [detailSkillId, setDetailSkillId] = useState<string | null>(null);

  // 首次挂载以及工作区发生变更时，自动触发拉取最新的技能目录数据，确保与运行时环境状态实时同步
  useEffect(() => {
    void actions.reloadSkills(workspace?.id);
  }, [workspace?.id, actions]);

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

  /** 按 scope 分组 */
  const groupedSkills = useMemo(() => {
    const groups: Array<{ scope: SkillScope; label: string; skills: SkillSnapshot[] }> = [];
    const builtinSkills = filteredSkills.filter((skill) => skill.scope === "builtin");
    const userSkills = filteredSkills.filter((skill) => skill.scope === "user");

    if (builtinSkills.length > 0) {
      groups.push({ scope: "builtin", label: "内置", skills: builtinSkills });
    }
    if (userSkills.length > 0) {
      groups.push({ scope: "user", label: "全局", skills: userSkills });
    }
    return groups;
  }, [filteredSkills]);

  const detailSkill = detailSkillId
    ? skillLibrary.skills.find((skill) => skill.id === detailSkillId) ?? null
    : null;

  return (
    <section className="panel skills-library-panel">
      <div className="skills-library-toolbar">
        <div className="skills-search-wrapper">
          <svg className="skills-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            className="skills-search-input"
            placeholder="搜索技能"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <select
          className="skills-filter-select"
          value={filter}
          onChange={(event) => setFilter(event.target.value as SkillFilter)}
        >
          {FILTER_OPTIONS.map((option) => (
            <option key={option.id} value={option.id}>{option.label}</option>
          ))}
        </select>
      </div>

      <div className="skills-catalog-body">
        {groupedSkills.length === 0 ? (
          <div className="empty-inline">没有匹配的技能。</div>
        ) : (
          groupedSkills.map((group) => (
            <div key={group.scope} className="skills-scope-group">
              <div className="skills-scope-title">{group.label}</div>
              <div className="skills-card-grid">
                {group.skills.map((skill) => (
                  <button
                    key={skill.id}
                    type="button"
                    className="skill-card"
                    onClick={() => setDetailSkillId(skill.id)}
                  >
                    <div className="skill-card-icon">
                      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                        <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                        <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                      </svg>
                    </div>
                    <div className="skill-card-content">
                      <div className="skill-card-title">{skill.title}</div>
                      <div className="skill-card-desc">{skill.description}</div>
                    </div>
                    <span className={`skill-card-indicator ${skill.status}`}>
                      {skill.status === "enabled" ? (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <line x1="12" y1="5" x2="12" y2="19" />
                          <line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="skills-library-actions">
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
      </div>

      {detailSkill ? (
        <SkillDetailDialog
          skill={detailSkill}
          onClose={() => setDetailSkillId(null)}
          onExport={() => {
            void actions.exportSkill({ workspaceId: workspace?.id, skillId: detailSkill.id });
            setDetailSkillId(null);
          }}
        />
      ) : null}
    </section>
  );
}
