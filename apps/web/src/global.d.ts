import type { Desktop } from "@ave/client-sdk";
declare global {
  interface Window { ave: Desktop }
}
declare module "*.css";
