import { editorFailure } from "@ave/contracts";

// AVE owns this capability query. Keep the sibling's evolving data model out of
// both the client protocol and the model's tool schema.
export const pixelweave = {
  readOnly(operation: unknown) {
    return operation === "capabilities";
  },

  execute(operation: string) {
    if (!this.readOnly(operation)) editorFailure("CAPABILITY_UNAVAILABLE", "PixelWeave 暂不支持此操作");
    return { available: false, reason: "PixelWeave 接口尚未稳定" };
  },
};
