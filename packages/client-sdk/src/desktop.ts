import type {
  Method, Params, Result, StudioEvent, Target, Project,
  NativeMethod, NativeParams, NativeResult,
} from "@ave/contracts";

/**
 * The methods the review frame may call through the desktop bridge.
 *
 * The frame speaks protocol version 3, so it may call a native method as well
 * as a version 2 one. What it may not call is anything that moves bytes or
 * writes a legacy project from the renderer: those go through the desktop's own
 * file and cut actions, which keep paths in the main process.
 */
export type DesktopV2Method = Exclude<Method, "notification.subscribe" | "project.run" | "cut.save" | "download.chunk" | "voice.transcribe" | `upload.${string}`>;
export type DesktopMethod = DesktopV2Method | NativeMethod;
export type Version = { project: string; version: number };
export type Status = {
  connected: boolean;
  lan: boolean;
  relayConfigured: boolean;
  generation: number;
  signing?: boolean;
  error?: string;
};
export type Progress = { name: string; bytes: number; total: number };
type Listen<T> = (callback: (event: T) => void) => () => void;

/** Exposed to the trusted review frame. No socket, path or long-lived credential crosses this API. */
export interface Desktop {
  status(): Promise<Status>;
  lan(enabled: boolean): Promise<void>;
  /** A version 2 method, parsed and answered by the version 2 registry. */
  call<M extends DesktopV2Method>(method: M, params: Params<M>): Promise<Result<M>>;
  /** A native method, parsed and answered by the version 3 registry. */
  call<M extends NativeMethod>(method: M, params: NativeParams<M>): Promise<NativeResult<M>>;
  media(target: Target): string;
  localProfile(): Promise<{ name: string; photo?: string }>;
  getSources(project: string): Promise<{ folders: string[]; names: Record<string,string>; memory: string }>;
  workspaceVideos(project: string): Promise<{ token: string; name: string }[]>;
  chooseSource(): Promise<{ token: string; name: string } | null>;
  setSources(project: string, folders: string[], memory: string): Promise<void>;
  selectMedia(project: string, audio: boolean): Promise<{ token: string; name: string }[]>;
  attach(ref: Version, token: string): Promise<Project | null>;
  importFiles(ref: Version, dropped?: boolean): Promise<Project | null>;
  saveFilm(job: string, part?: "captions"): Promise<boolean>;
  cancelTransfer(): Promise<void>;
  onEvent: Listen<StudioEvent>;
  onStatus: Listen<Status>;
  onTransfer: Listen<Progress | null>;
  onSelect: Listen<string>;
  onPause: Listen<void>;
  onClose: Listen<void>;
  minimize(): Promise<void>;
  close(): Promise<void>;
}
