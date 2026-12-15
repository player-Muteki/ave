import type { ComponentType } from "react";
import type { LibraryState } from "@ave/client-sdk";
import type { ChatMessage } from "@ave/contracts";
export const ReviewBrowser: ComponentType<{chat():void; timeline():void; model:string; state:LibraryState}>;
export const ReviewFrames: ComponentType<{item: ChatMessage}>;
