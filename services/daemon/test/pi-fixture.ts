import { onTestFinished } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { serveFixture } from "../../../scripts/helpers/loopback-model.mjs";

type Step = string | { tool: string; input: object };
export async function localModel(steps: Step[]) {
  const fixture = await serveFixture(steps);
  onTestFinished(() => fixture.close());
  return { requests: fixture.requests, options: { credentials: new InMemoryCredentialStore(),
    local: { id: "fixture", baseUrl: fixture.url, vision: true } } };
}
