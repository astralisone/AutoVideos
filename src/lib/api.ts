import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import type { AppState, Discovered, Provider, Resolved, YtdlpHealth } from "./types";

export const resolveUrl = (url: string, cookiesBrowser?: string) =>
  invoke<Resolved>("resolve_url", { url, cookiesBrowser: cookiesBrowser ?? null });
export const discover = (query: string, providers: Provider[], limit: number, cookiesBrowser?: string) =>
  invoke<Discovered>("discover", { query, providers, limit, cookiesBrowser: cookiesBrowser ?? null });
export const openExternal = (url: string) => invoke<void>("open_external", { url });
export const checkYtdlp = () => invoke<YtdlpHealth>("check_ytdlp");
export const loadState = () => invoke<AppState | null>("load_state");
export const saveState = (state: AppState) => invoke<void>("save_state", { state });
export const fileSrc = (path: string) => convertFileSrc(path);
export const updateYtdlp = () => invoke<string>("update_ytdlp");
