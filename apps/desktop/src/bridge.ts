/**
 * What a call from the review frame means.
 *
 * The frame speaks protocol version 3, so it may call a native method as well
 * as a version 2 one. A native method is not in the version 2 registry, so it
 * is recognised and parsed with its own. Anything that is neither, or that
 * moves bytes or writes a legacy project from the renderer, is refused: those
 * go through the desktop's own file and cut actions, which keep paths in the
 * main process.
 *
 * This is a pure function so the rule can be checked without starting Electron.
 */
import {
  editorFailure, isMethod, isNativeMethod, nativeOperations, operations,
} from "@ave/contracts";

export interface BridgeTransport {
  call(method: string, params: unknown): Promise<unknown>;
  login(params: { method: "browser" | "device_code" }): Promise<unknown>;
}

export function routeCall(method: string, params: unknown, transport: BridgeTransport): Promise<unknown> {
  if (isNativeMethod(method)) {
    return transport.call(method, nativeOperations[method].input.parse(params));
  }
  if (!isMethod(method) || /^(upload\.|download\.|voice\.|notification\.|cut\.|project\.run$)/.test(method))
    editorFailure("PERMISSION_DENIED", "请使用桌面专用的素材或工程操作");
  const data = operations[method].input.parse(params);
  if (method === "model.login") return transport.login(data as { method: "browser" | "device_code" });
  return transport.call(method, data);
}
