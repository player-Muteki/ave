import type { ComponentType } from "react";
import type { LibraryState } from "@ave/client-sdk";
import type { Clip } from "./chat-video.js";
import type { ChatMessage, Project } from "@ave/contracts";
export const ReviewBrowser: ComponentType<{chat():void; timeline():void; model:string; state:LibraryState}>;
export const ReviewFrames: ComponentType<{item: ChatMessage}>;
export const ClipReview: ComponentType<{openClip(clip:Clip,button:HTMLButtonElement):void; closePanel():void; quote(text:string):void; clip: Clip; project: Project; model: string}>;
