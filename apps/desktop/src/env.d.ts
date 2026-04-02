/// <reference types="vite/client" />

import type { DesktopApi } from "@paopao/shared";

declare global {
  interface Window {
    paopao: DesktopApi;
  }
}

export {};
