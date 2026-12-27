import type {
  NativeProject, NativeV4Method, NativeV4Params, NativeV4Result,
} from "@ave/contracts/native";

/** Native-only RPC access; this module has no legacy library or registry import. */
export function nativeCall<M extends NativeV4Method>(
  method: M,
  params: NativeV4Params<M>,
): Promise<NativeV4Result<M>> {
  return window.ave.call(method, params);
}

export function nativeProjectRows(): Promise<NativeProject[]> {
  return nativeCall("native.project.list", {});
}

export function nativePreviewUrl(target: { project: string; id: string }): string {
  return window.ave.nativePreview(target);
}
