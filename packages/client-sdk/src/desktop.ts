import type {
  StudioEvent, NativeCreateFromMedia, NativeProject,
  NativeV4Method, NativeV4Params, NativeV4Result,
} from "@ave/contracts/native";

/** Trusted desktop bridge for the native-only workstation. */
export type DesktopMethod = NativeV4Method;
export type NativeCreateSettings = Omit<NativeCreateFromMedia, "assets" | "requestId">;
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

/** No socket, host path or long-lived credential crosses this API. */
export interface Desktop {
  status(): Promise<Status>;
  lan(enabled: boolean): Promise<void>;
  call<M extends NativeV4Method>(method: M, params: NativeV4Params<M>): Promise<NativeV4Result<M>>;
  nativePreview(target: { project: string; id: string }): string;
  createNativeProject(settings: NativeCreateSettings, dropped?: boolean): Promise<NativeProject | null>;
  saveNativeExport(target: { project: string; digest: string }): Promise<boolean>;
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
