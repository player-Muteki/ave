/** Validate and route only native v4 calls from the review frame. */
import {
  editorFailure, isNativeV4Method, nativeV4Operations,
} from "@ave/contracts/native";

export interface BridgeTransport {
  call(method: string, params: unknown): Promise<unknown>;
  login(params: { method: "browser" | "device_code" }): Promise<unknown>;
}

export function routeCall(method: string, params: unknown, transport: BridgeTransport): Promise<unknown> {
  if (method === "model.login") {
    const data = nativeV4Operations["model.login"].input.parse(params) as { method: "browser" | "device_code" };
    return transport.login(data);
  }
  if (!isNativeV4Method(method)) {
    editorFailure("PERMISSION_DENIED", "原生桌面不提供此旧方法");
  }
  if (/^(?:native\.(?:media\.|preview\.download$|export\.download$)|notification\.)/.test(method)) {
    editorFailure("PERMISSION_DENIED", "请使用桌面专用的原生传输操作");
  }
  return transport.call(method, nativeV4Operations[method].input.parse(params));
}
