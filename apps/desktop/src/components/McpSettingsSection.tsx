import { useEffect, useState } from "react";
import { toast } from "sonner";
import type {
  McpServerConfigInput,
  McpServerScope,
  McpServerStatusSnapshot,
  McpServerTransport
} from "@paopao/shared";
import { usePaopaoActions, usePaopaoSelector } from "../state/paopaoStore";

type McpEditorDraft = {
  mode: "create" | "edit";
  previousServerName?: string;
  serverName: string;
  scope: McpServerScope;
  transport: McpServerTransport;
  command: string;
  argsText: string;
  cwd: string;
  envText: string;
  url: string;
  headersText: string;
  timeoutMs: string;
  enabled: boolean;
  autoApprove: boolean;
  trusted: boolean;
};

const STATUS_LABELS: Record<McpServerStatusSnapshot["status"], string> = {
  connected: "已连接",
  connecting: "连接中...",
  auth_required: "需要认证",
  authenticating: "等待登录...",
  error: "连接失败",
  disabled: "已禁用",
  untrusted: "待信任"
};

function formatKeyValueLines(record?: Record<string, string>, separator = "="): string {
  if (!record) {
    return "";
  }
  return Object.entries(record)
    .map(([key, value]) => `${key}${separator}${value}`)
    .join("\n");
}

function parseKeyValueLines(raw: string, separator: "=" | ":"): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const idx = line.indexOf(separator);
    if (idx <= 0) {
      throw new Error(`格式错误："${line}" 应使用 "${separator}" 分隔键值。`);
    }
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!key) {
      throw new Error(`键名不能为空："${line}"`);
    }
    result[key] = value;
  }
  return result;
}

function buildCreateDraft(hasWorkspace: boolean): McpEditorDraft {
  return {
    mode: "create",
    serverName: "",
    scope: hasWorkspace ? "workspace" : "global",
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    envText: "",
    url: "",
    headersText: "",
    timeoutMs: "30000",
    enabled: true,
    autoApprove: false,
    trusted: true
  };
}

function isHttpMcpConfig(
  config: McpServerConfigInput
): config is Extract<McpServerConfigInput, { type: "http" | "sse" }> {
  return config.type === "http" || config.type === "sse";
}

function buildEditDraft(item: McpServerStatusSnapshot): McpEditorDraft {
  const cfg = item.config;
  if (isHttpMcpConfig(cfg)) {
    return {
      mode: "edit",
      previousServerName: item.serverName,
      serverName: item.serverName,
      scope: item.scope,
      transport: item.transport,
      command: "",
      argsText: "",
      cwd: "",
      envText: "",
      url: cfg.url,
      headersText: formatKeyValueLines(cfg.headers, ": "),
      timeoutMs: cfg.timeoutMs ? String(cfg.timeoutMs) : "30000",
      enabled: item.enabled,
      autoApprove: item.autoApprove,
      trusted: item.trusted
    };
  }
  return {
    mode: "edit",
    previousServerName: item.serverName,
    serverName: item.serverName,
    scope: item.scope,
    transport: item.transport,
    command: cfg.command,
    argsText: cfg.args ? cfg.args.join("\n") : "",
    cwd: cfg.cwd ?? "",
    envText: formatKeyValueLines(cfg.env, "="),
    url: "",
    headersText: "",
    timeoutMs: cfg.timeoutMs ? String(cfg.timeoutMs) : "30000",
    enabled: item.enabled,
    autoApprove: item.autoApprove,
    trusted: item.trusted
  };
}

export function McpSettingsSection() {
  const workspaceId = usePaopaoSelector((state) => state.workspace?.id ?? null);
  const mcpServers = usePaopaoSelector((state) => state.mcpServers);
  const mcpLoading = usePaopaoSelector((state) => state.mcpLoading);
  const actions = usePaopaoActions();

  const [draft, setDraft] = useState<McpEditorDraft | null>(null);
  const [importScope, setImportScope] = useState<McpServerScope>("global");
  const [importJsonText, setImportJsonText] = useState<string>("");
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [expandedToolsKeys, setExpandedToolsKeys] = useState<Record<string, boolean>>({});
  const [pendingDeleteKey, setPendingDeleteKey] = useState<string | null>(null);
  const [busyServerKeys, setBusyServerKeys] = useState<Record<string, boolean>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    setDraft(null);
    setIsImportOpen(false);
    setPendingDeleteKey(null);
    setFormError(null);
    void actions.refreshMcpServers(workspaceId);
  }, [actions, workspaceId]);

  const servers = mcpServers?.servers ?? [];
  const connectedCount = servers.filter((item) => item.status === "connected").length;
  const hasWorkspace = Boolean(workspaceId && mcpServers?.workspaceConfigPath);
  const isBusy = mcpLoading || isSubmitting;

  const getServerKey = (item: McpServerStatusSnapshot) => `${item.scope}:${item.serverName}`;

  const runInlineAction = async (
    task: () => Promise<unknown>,
    successMessage?: string,
    serverKey?: string
  ) => {
    if (serverKey) {
      setBusyServerKeys((prev) => ({ ...prev, [serverKey]: true }));
    }
    try {
      await task();
      if (successMessage) {
        toast.success(successMessage);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      if (serverKey) {
        setBusyServerKeys((prev) => {
          const next = { ...prev };
          delete next[serverKey];
          return next;
        });
      }
    }
  };

  const handleSaveDraft = async () => {
    if (!draft) {
      return;
    }
    setFormError(null);
    const serverName = draft.serverName.trim();
    if (!serverName) {
      setFormError("请填写 MCP 服务名称（如 github、filesystem）。");
      return;
    }

    const rawTimeout = draft.timeoutMs.trim();
    const parsedTimeout = rawTimeout ? Number.parseInt(rawTimeout, 10) : 30_000;
    if (!Number.isFinite(parsedTimeout) || parsedTimeout < 1_000) {
      setFormError("超时时间必须是大于等于 1000 的整数（毫秒）。");
      return;
    }
    const timeoutMs = parsedTimeout;

    let config: McpServerConfigInput;
    try {
      if (draft.transport === "http" || draft.transport === "sse") {
        const url = draft.url.trim();
        if (!url) {
          setFormError("请填写服务的 HTTP/SSE URL。");
          return;
        }
        try {
          const parsedUrl = new URL(url);
          if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
            setFormError("HTTP/SSE URL 仅支持 http:// 或 https:// 协议。");
            return;
          }
        } catch {
          setFormError("HTTP/SSE URL 格式无效。");
          return;
        }
        const headers = parseKeyValueLines(draft.headersText, ":");
        config = {
          type: draft.transport,
          url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          enabled: draft.enabled,
          autoApprove: draft.autoApprove,
          timeoutMs
        };
      } else {
        const command = draft.command.trim();
        if (!command) {
          setFormError("请填写启动命令（如 npx、uvx、node、python3）。");
          return;
        }
        const args = draft.argsText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const env = parseKeyValueLines(draft.envText, "=");
        config = {
          type: "stdio",
          command,
          ...(args.length > 0 ? { args } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
          enabled: draft.enabled,
          autoApprove: draft.autoApprove,
          ...(draft.scope === "workspace" ? { trusted: draft.trusted } : {}),
          timeoutMs
        };
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "配置解析失败。");
      return;
    }

    setIsSubmitting(true);
    try {
      const savedScope = draft.scope;
      const snapshot = await actions.upsertMcpServer({
        scope: savedScope,
        workspaceId,
        serverName,
        previousServerName: draft.mode === "edit" ? draft.previousServerName : undefined,
        config
      });
      setDraft(null);
      const savedItem = snapshot.servers.find(
        (item) => item.scope === savedScope && item.serverName === serverName
      );
      if (savedItem?.status === "auth_required") {
        toast.info(`MCP 服务 "${serverName}" 需要 OAuth 认证，正在打开浏览器登录...`);
        void runInlineAction(
          () =>
            actions.authenticateMcpServer({
              scope: savedScope,
              workspaceId,
              serverName
            }),
          `MCP 服务 "${serverName}" 认证并连接成功`
        );
      } else {
        toast.success(`MCP 服务 "${serverName}" 已保存`);
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "保存失败。");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleImportJson = async () => {
    setFormError(null);
    if (!importJsonText.trim()) {
      setFormError("请先粘贴 mcpServers JSON 配置。");
      return;
    }
    setIsSubmitting(true);
    try {
      const snapshot = await actions.importMcpServersJson({
        scope: importScope,
        workspaceId,
        rawJson: importJsonText
      });
      const authCount = snapshot.servers.filter(
        (item) => item.scope === importScope && item.status === "auth_required"
      ).length;
      if (authCount > 0) {
        toast.info(`已导入配置，其中 ${authCount} 个服务需要点击「登录认证」后才能连接`);
      } else {
        toast.success("MCP JSON 配置导入成功");
      }
      setIsImportOpen(false);
      setImportJsonText("");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "导入失败。");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenConfigFile = async (filePath: string) => {
    try {
      await window.paopao.openExternalPath(filePath);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "打开配置文件失败");
    }
  };

  return (
    <div className="settings-section">
      <div className="settings-section-header">
        <div>
          <div className="section-label">MCP 服务</div>
        </div>
        <div className="settings-model-header-actions">
          <span className="settings-badge active">
            已连接 {connectedCount} / {servers.length}
          </span>
          <button
            type="button"
            className="settings-mini-button"
            disabled={mcpLoading}
            onClick={() => void actions.reloadAllMcpServers(workspaceId)}
          >
            {mcpLoading ? "刷新中..." : "全部重连"}
          </button>
          <button
            type="button"
            className="settings-mini-button"
            onClick={() => {
              setFormError(null);
              setDraft(null);
              setImportScope(hasWorkspace ? "workspace" : "global");
              setIsImportOpen((prev) => !prev);
            }}
          >
            导入 JSON
          </button>
          <button
            type="button"
            className="settings-primary-chip-button"
            onClick={() => {
              setFormError(null);
              setIsImportOpen(false);
              setDraft(buildCreateDraft(hasWorkspace));
            }}
          >
            + 添加服务
          </button>
        </div>
      </div>

      <p className="settings-section-copy">
        管理全局与当前工作区的 MCP（Model Context Protocol）服务。Agent 会通过内置{" "}
        <code>ToolSearch</code> 按需发现并激活这些工具；非只读且未开启免审批的工具调用仍会弹出确认。
      </p>

      {mcpServers ? (
        <div className="mcp-config-paths">
          <div className="mcp-config-path-row">
            <span>
              全局配置：<code>{mcpServers.globalConfigPath}</code>
            </span>
            <button
              type="button"
              className="settings-mini-button"
              onClick={() => void handleOpenConfigFile(mcpServers.globalConfigPath)}
            >
              打开文件
            </button>
          </div>
          {mcpServers.workspaceConfigPath ? (
            <div className="mcp-config-path-row">
              <span>
                工作区配置：<code>{mcpServers.workspaceConfigPath}</code>
              </span>
              <button
                type="button"
                className="settings-mini-button"
                onClick={() => void handleOpenConfigFile(mcpServers.workspaceConfigPath!)}
              >
                打开文件
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="settings-model-list">
        {servers.length === 0 ? (
          <div className="settings-model-empty">
            暂无已配置的 MCP 服务。点击右上角「+ 添加服务」或「导入 JSON」即可接入外部工具。
          </div>
        ) : (
          servers.map((item) => {
            const key = getServerKey(item);
            const isExpanded = Boolean(expandedToolsKeys[key]);
            const isConfirmingDelete = pendingDeleteKey === key;
            const isEditing =
              draft?.mode === "edit" &&
              draft.scope === item.scope &&
              draft.previousServerName === item.serverName;

            return (
              <div
                key={key}
                className={`settings-model-card ${item.status === "connected" ? "is-default" : ""} ${
                  isEditing ? "is-editing" : ""
                }`}
              >
                <div className="settings-model-card-top">
                  <div className="settings-model-card-title-group">
                    <span className={`mcp-status-dot status-${item.status}`} />
                    <strong className="settings-model-card-name">{item.serverName}</strong>
                    <span className="settings-badge">
                      {item.scope === "workspace" ? "工作区" : "全局"}
                    </span>
                    <span className="settings-badge">{item.transport}</span>
                    {item.autoApprove ? (
                      <span className="settings-badge active">免审批</span>
                    ) : null}
                    {item.overriddenByWorkspace ? (
                      <span className="settings-badge">已被工作区同名配置覆盖</span>
                    ) : (
                      <span
                        className={`settings-badge ${
                          item.status === "connected" ? "active" : ""
                        }`}
                      >
                        {STATUS_LABELS[item.status]}
                        {item.status === "connected" ? ` (${item.tools.length} 个工具)` : ""}
                      </span>
                    )}
                  </div>

                  <div className="settings-model-card-actions">
                    {item.status === "auth_required" && !item.overriddenByWorkspace ? (
                      <button
                        type="button"
                        className="settings-mini-button settings-model-default-button is-active"
                        disabled={isBusy || Boolean(busyServerKeys[key])}
                        onClick={() =>
                          void runInlineAction(
                            () =>
                              actions.authenticateMcpServer({
                                scope: item.scope,
                                workspaceId,
                                serverName: item.serverName
                              }),
                            `MCP 服务 "${item.serverName}" 认证并连接成功`,
                            key
                          )
                        }
                      >
                        登录认证
                      </button>
                    ) : null}
                    {item.status === "authenticating" && !item.overriddenByWorkspace ? (
                      <button type="button" className="settings-mini-button" disabled>
                        等待浏览器登录...
                      </button>
                    ) : null}
                    {item.status === "untrusted" && !item.overriddenByWorkspace ? (
                      <button
                        type="button"
                        className="settings-mini-button settings-model-default-button is-active"
                        disabled={isBusy || Boolean(busyServerKeys[key])}
                        onClick={() =>
                          void runInlineAction(
                            () =>
                              actions.trustMcpServer({
                                scope: item.scope,
                                workspaceId,
                                serverName: item.serverName
                              }),
                            `已信任并连接 "${item.serverName}"`,
                            key
                          )
                        }
                      >
                        信任并连接
                      </button>
                    ) : null}
                    {!item.overriddenByWorkspace ? (
                      <>
                        <button
                          type="button"
                          className="settings-mini-button"
                          disabled={isBusy || Boolean(busyServerKeys[key])}
                          onClick={() =>
                            void runInlineAction(
                              () =>
                                actions.toggleMcpServer({
                                  scope: item.scope,
                                  workspaceId,
                                  serverName: item.serverName,
                                  enabled: !item.enabled
                                }),
                              undefined,
                              key
                            )
                          }
                        >
                          {item.enabled ? "禁用" : "启用"}
                        </button>
                        {item.enabled && item.status !== "untrusted" && item.status !== "authenticating" ? (
                          <button
                            type="button"
                            className="settings-mini-button"
                            disabled={isBusy || Boolean(busyServerKeys[key])}
                            onClick={() =>
                              void runInlineAction(
                                () =>
                                  actions.reloadMcpServer({
                                    scope: item.scope,
                                    workspaceId,
                                    serverName: item.serverName
                                  }),
                                undefined,
                                key
                              )
                            }
                          >
                            重连
                          </button>
                        ) : null}
                        {item.hasOAuthToken ? (
                          <button
                            type="button"
                            className="settings-mini-button"
                            disabled={isBusy || Boolean(busyServerKeys[key])}
                            onClick={() =>
                              void runInlineAction(
                                () =>
                                  actions.clearMcpServerAuth({
                                    scope: item.scope,
                                    workspaceId,
                                    serverName: item.serverName
                                  }),
                                `已清除 "${item.serverName}" 的登录凭证`,
                                key
                              )
                            }
                          >
                            退出登录
                          </button>
                        ) : null}
                      </>
                    ) : null}
                    {item.tools.length > 0 ? (
                      <button
                        type="button"
                        className="settings-mini-button"
                        onClick={() =>
                          setExpandedToolsKeys((prev) => ({
                            ...prev,
                            [key]: !prev[key]
                          }))
                        }
                      >
                        {isExpanded ? "收起工具" : `工具 (${item.tools.length})`}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="settings-mini-button"
                      disabled={isBusy}
                      onClick={() => {
                        setFormError(null);
                        setIsImportOpen(false);
                        setDraft(buildEditDraft(item));
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className={`settings-mini-button danger ${isConfirmingDelete ? "confirm" : ""}`}
                      disabled={isBusy || Boolean(busyServerKeys[key])}
                      onClick={() => {
                        if (!isConfirmingDelete) {
                          setPendingDeleteKey(key);
                          return;
                        }
                        setPendingDeleteKey(null);
                        void runInlineAction(
                          () =>
                            actions.deleteMcpServer({
                              scope: item.scope,
                              workspaceId,
                              serverName: item.serverName
                            }),
                          `已删除 "${item.serverName}"`,
                          key
                        );
                      }}
                    >
                      {isConfirmingDelete ? "确认删除" : "删除"}
                    </button>
                  </div>
                </div>

                <div className="settings-model-card-meta">
                  {isHttpMcpConfig(item.config) ? (
                    <code>{item.config.url}</code>
                  ) : (
                    <code>
                      {item.config.command} {(item.config.args ?? []).join(" ")}
                    </code>
                  )}
                </div>

                {item.lastError && !item.overriddenByWorkspace ? (
                  <div
                    className={
                      item.status === "auth_required" || item.status === "authenticating"
                        ? "mcp-auth-banner"
                        : "mcp-error-banner"
                    }
                  >
                    {item.lastError}
                  </div>
                ) : null}

                {isExpanded && item.tools.length > 0 ? (
                  <div className="mcp-tools-drawer">
                    {item.tools.map((tool) => (
                      <div key={tool.fullToolName} className="mcp-tool-item">
                        <div className="mcp-tool-item-header">
                          <code>{tool.remoteToolName}</code>
                          <span className="settings-badge">
                            {tool.readOnlyHint
                              ? "只读"
                              : tool.destructiveHint
                                ? "高危修改"
                                : "可修改"}
                          </span>
                        </div>
                        <div className="mcp-tool-item-desc">{tool.description}</div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {isImportOpen ? (
        <div className="settings-model-editor">
          <div className="settings-model-editor-header">
            <strong>导入 MCP JSON 配置</strong>
            <button
              type="button"
              className="settings-mini-button"
              onClick={() => {
                setIsImportOpen(false);
                setFormError(null);
              }}
            >
              取消
            </button>
          </div>
          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field-label">写入位置</span>
              <select
                className="settings-input"
                value={importScope}
                onChange={(event) => setImportScope(event.target.value as McpServerScope)}
              >
                <option value="global">全局 (~/.paopao/mcp-servers.json)</option>
                <option value="workspace" disabled={!hasWorkspace}>
                  当前工作区 (.paopao/mcp-servers.json){!hasWorkspace ? "（未打开工作区）" : ""}
                </option>
              </select>
            </label>
            <label className="settings-field settings-field-full">
              <span className="settings-field-label">
                JSON 内容（兼容标准 {"{ \"mcpServers\": { ... } }"} 格式）
              </span>
              <textarea
                className="settings-input mcp-textarea"
                rows={7}
                placeholder={`{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]\n    }\n  }\n}`}
                value={importJsonText}
                onChange={(event) => setImportJsonText(event.target.value)}
              />
            </label>
          </div>
          {formError ? <div className="mcp-error-banner">{formError}</div> : null}
          <div className="settings-model-editor-footer">
            <button
              type="button"
              className="settings-primary-chip-button"
              disabled={isSubmitting}
              onClick={() => void handleImportJson()}
            >
              {isSubmitting ? "导入中..." : "确认导入并连接"}
            </button>
          </div>
        </div>
      ) : null}

      {draft ? (
        <div className="settings-model-editor">
          <div className="settings-model-editor-header">
            <strong>
              {draft.mode === "create" ? "添加 MCP 服务" : `编辑 MCP 服务：${draft.previousServerName}`}
            </strong>
            <button
              type="button"
              className="settings-mini-button"
              onClick={() => {
                setDraft(null);
                setFormError(null);
              }}
            >
              取消
            </button>
          </div>

          <div className="settings-form-grid">
            <label className="settings-field">
              <span className="settings-field-label">服务名称 *</span>
              <input
                className="settings-input"
                placeholder="例如：github / postgres / filesystem"
                value={draft.serverName}
                onChange={(event) =>
                  setDraft((current) =>
                    current ? { ...current, serverName: event.target.value } : current
                  )
                }
              />
            </label>

            <label className="settings-field">
              <span className="settings-field-label">作用域</span>
              <select
                className="settings-input"
                value={draft.scope}
                disabled={draft.mode === "edit"}
                onChange={(event) =>
                  setDraft((current) =>
                    current
                      ? { ...current, scope: event.target.value as McpServerScope }
                      : current
                  )
                }
              >
                <option value="global">全局 (~/.paopao/mcp-servers.json)</option>
                <option value="workspace" disabled={!hasWorkspace}>
                  当前工作区 (.paopao/mcp-servers.json)
                </option>
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field-label">传输方式</span>
              <select
                className="settings-input"
                value={draft.transport}
                onChange={(event) =>
                  setDraft((current) =>
                    current
                      ? { ...current, transport: event.target.value as McpServerTransport }
                      : current
                  )
                }
              >
                <option value="stdio">Stdio（本地子进程）</option>
                <option value="http">HTTP（Streamable HTTP）</option>
                <option value="sse">SSE</option>
              </select>
            </label>

            <label className="settings-field">
              <span className="settings-field-label">超时时间 (ms)</span>
              <input
                className="settings-input"
                type="number"
                min={1000}
                step={1000}
                value={draft.timeoutMs}
                onChange={(event) =>
                  setDraft((current) =>
                    current ? { ...current, timeoutMs: event.target.value } : current
                  )
                }
              />
            </label>

            {draft.transport === "stdio" ? (
              <>
                <label className="settings-field">
                  <span className="settings-field-label">启动命令 *</span>
                  <input
                    className="settings-input"
                    placeholder="例如：npx / uvx / node"
                    value={draft.command}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, command: event.target.value } : current
                      )
                    }
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-field-label">工作目录（选填）</span>
                  <input
                    className="settings-input"
                    placeholder="默认使用当前工作区"
                    value={draft.cwd}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, cwd: event.target.value } : current
                      )
                    }
                  />
                </label>

                <label className="settings-field settings-field-full">
                  <span className="settings-field-label">命令参数（每行一个参数）</span>
                  <textarea
                    className="settings-input mcp-textarea"
                    rows={3}
                    placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path/to/dir"}
                    value={draft.argsText}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, argsText: event.target.value } : current
                      )
                    }
                  />
                </label>

                <label className="settings-field settings-field-full">
                  <span className="settings-field-label">环境变量（每行 KEY=VALUE，选填）</span>
                  <textarea
                    className="settings-input mcp-textarea"
                    rows={3}
                    placeholder={"GITHUB_PERSONAL_ACCESS_TOKEN=ghp_xxx"}
                    value={draft.envText}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, envText: event.target.value } : current
                      )
                    }
                  />
                </label>
              </>
            ) : (
              <>
                <label className="settings-field settings-field-full">
                  <span className="settings-field-label">服务 URL *</span>
                  <input
                    className="settings-input"
                    placeholder="https://example.com/mcp"
                    value={draft.url}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, url: event.target.value } : current
                      )
                    }
                  />
                </label>

                <label className="settings-field settings-field-full">
                  <span className="settings-field-label">请求头（每行 Key: Value，选填）</span>
                  <textarea
                    className="settings-input mcp-textarea"
                    rows={3}
                    placeholder={"Authorization: Bearer xxx"}
                    value={draft.headersText}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, headersText: event.target.value } : current
                      )
                    }
                  />
                </label>
              </>
            )}

            <div className="settings-field settings-field-full mcp-checkbox-row">
              <label className="mcp-checkbox-label">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) =>
                    setDraft((current) =>
                      current ? { ...current, enabled: event.target.checked } : current
                    )
                  }
                />
                <span>启用该服务</span>
              </label>

              <label className="mcp-checkbox-label">
                <input
                  type="checkbox"
                  checked={draft.autoApprove}
                  onChange={(event) =>
                    setDraft((current) =>
                      current ? { ...current, autoApprove: event.target.checked } : current
                    )
                  }
                />
                <span>工具免审批自动执行（autoApprove）</span>
              </label>

              {draft.scope === "workspace" && draft.transport === "stdio" ? (
                <label className="mcp-checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.trusted}
                    onChange={(event) =>
                      setDraft((current) =>
                        current ? { ...current, trusted: event.target.checked } : current
                      )
                    }
                  />
                  <span>信任工作区本地命令执行（trusted）</span>
                </label>
              ) : null}
            </div>
          </div>

          {formError ? <div className="mcp-error-banner">{formError}</div> : null}

          <div className="settings-model-editor-footer">
            <button
              type="button"
              className="settings-primary-chip-button"
              disabled={isSubmitting}
              onClick={() => void handleSaveDraft()}
            >
              {isSubmitting ? "保存并连接中..." : "保存并连接"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
