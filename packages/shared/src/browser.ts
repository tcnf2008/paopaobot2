export type BrowserSessionStatus = "idle" | "open" | "closed" | "error";

export type BrowserInteractableElementSnapshot = {
  ref?: string;
  selector: string;
  tagName: string;
  role: string | null;
  type: string | null;
  text: string;
  placeholder?: string | null;
  value?: string | null;
  checked?: boolean | null;
  inViewport?: boolean;
  href: string | null;
  disabled: boolean;
};

export type BrowserNetworkRequestSnapshot = {
  id: string;
  url: string;
  method: string;
  status: number;
  resourceType: string;
  contentType: string | null;
  timestamp: string;
  bodyPreview?: string | null;
};

export type BrowserSessionSnapshot = {
  sessionId: string;
  workspaceId: string;
  status: BrowserSessionStatus;
  live: boolean;
  url: string | null;
  title: string | null;
  openedAt: string | null;
  lastUpdatedAt: string | null;
  lastInspectionAt: string | null;
  lastAction: string | null;
  lastError: string | null;
  lastScreenshotPath: string | null;
  viewport: {
    width: number;
    height: number;
  };
  textPreview: string;
  inspectedSelector?: string | null;
  interactables: BrowserInteractableElementSnapshot[];
  networkRequests?: BrowserNetworkRequestSnapshot[];
};
