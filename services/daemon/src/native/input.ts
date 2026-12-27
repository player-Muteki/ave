import type { ContentAddressedStore } from "@ave/cas";
import { editorFailure, type BlobRef } from "@ave/contracts";

/** Explicit refusal only: no parser, migration, recovery or legacy runtime. */
const LEGACY_PROJECT_NAME = /\.fcproj$/i;
const LEGACY_PROJECT_FORMAT = /"format"\s*:\s*"filmcraft\.project"/i;
const SNIFF_BYTES = 64n * 1024n;

function refuse(): never {
  editorFailure(
    "SCHEMA_UNSUPPORTED",
    "旧版工程文件不受支持；请新建 .ave 原生工程。原文件不会被打开、迁移或修改",
  );
}

export function rejectLegacyProjectName(name: string): void {
  if (LEGACY_PROJECT_NAME.test(name)) refuse();
}

/** Detect the old document marker even when a client disguises its filename. */
export async function rejectLegacyProjectContents(
  cas: ContentAddressedStore,
  ref: BlobRef,
): Promise<void> {
  const declared = BigInt(ref.bytes);
  const length = declared < SNIFF_BYTES ? declared : SNIFF_BYTES;
  if (length === 0n) return;
  const prefix = await cas.readChunk(ref, 0n, length);
  if (LEGACY_PROJECT_FORMAT.test(new TextDecoder().decode(prefix))) refuse();
}
