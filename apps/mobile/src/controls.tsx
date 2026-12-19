import { Pressable, Text } from "react-native";
import type { LucideIcon } from "lucide-react-native";
import type { Flow } from "@ave/client-sdk";
import { theme, ui } from "./theme.js";

export type Run = (fn: () => Promise<unknown>) => void;
export type Transfer = (name: string, fn: (flow: Flow) => Promise<void>) => void;

export function Button({ children, onPress, kind, disabled, hint, icon: Icon }: {
  children: string;
  onPress(): void;
  kind?: "primary" | "link" | "selected" | "danger";
  disabled?: boolean;
  hint?: string;
  icon?: LucideIcon;
}) {
  const color = kind === "primary" ? theme.contrast : kind === "danger" ? theme.danger
    : kind === "link" || kind === "selected" ? theme.accent : theme.ink;
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected: kind === "selected" }}
    accessibilityHint={hint} disabled={disabled} onPress={onPress} style={({ pressed }) => [
      ui.button, kind && kind !== "danger" && ui[kind], { opacity: disabled ? .48 : pressed ? .72 : 1 },
    ]}>
    {Icon && <Icon size={19} color={color} strokeWidth={1.8}/>}
    <Text style={[ui.buttonText, { color }]}>{children}</Text>
  </Pressable>;
}
