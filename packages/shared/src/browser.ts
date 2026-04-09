export type BrowserSessionStatus = "idle" | "open" | "closed" | "error";

export type BrowserInteractableElementSnapshot = {
  selector: string;
  tagName: string;
  role: string | null;
  type: string | null;
  text: string;
  href: string | null;
  disabled: boolean;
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
  interactables: BrowserInteractableElementSnapshot[];
};
