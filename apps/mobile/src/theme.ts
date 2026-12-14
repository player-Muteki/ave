import { StyleSheet, Platform } from "react-native";

export const theme = {
  background: "#191d24", panel: "#21262f", raised: "#292f39", line: "#3a4656", ink: "#f1f4fa",
  secondary: "#adb8cb", accent: "#a5c9ff", selected: "#2c405b", contrast: "#122a4a", ok: "#85dabe",
  warn: "#ffce8a", danger: "#ffaaa9", picture: "#0d1014",
};
const c = theme;
export const ui = StyleSheet.create({
  page: { flex: 1, backgroundColor: c.background },
  grow: { flex: 1, minWidth: 0 },
  pad: { padding: 18, gap: 12 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 25 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  wrap: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7 },
  panel: { backgroundColor: c.panel, paddingHorizontal: 17, paddingVertical: 18, gap: 10, borderBottomColor: c.line, borderBottomWidth: StyleSheet.hairlineWidth },
  bar: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, minHeight: 58, borderBottomColor: c.line, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 20, fontWeight: "600", lineHeight: 28, color: c.ink },
  heading: { fontSize: 16, fontWeight: "600", color: c.ink, lineHeight: 23 },
  text: { fontSize: 15, color: c.ink, lineHeight: 24 },
  small: { fontSize: 13, color: c.secondary, lineHeight: 20 },
  mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 12, color: c.secondary, lineHeight: 18 },
  button: { minHeight: 42, minWidth: 42, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: c.raised,
    borderRadius: 8, justifyContent: "center", alignItems: "center" },
  primary: { backgroundColor: c.accent },
  link: { backgroundColor: "transparent", paddingHorizontal: 6 },
  selected: { backgroundColor: c.selected },
  buttonText: { fontSize: 14, fontWeight: "500", color: c.ink, lineHeight: 21 },
  input: { fontSize: 15, lineHeight: 22, color: c.ink, backgroundColor: c.raised, borderRadius: 10,
    paddingHorizontal: 13, paddingVertical: 10, minHeight: 46, maxHeight: 142, textAlignVertical: "top" },
  message: { paddingVertical: 12, paddingHorizontal: 18, gap: 6 },
  line: { paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line },
  warning: { color: c.warn, fontSize: 14, lineHeight: 22 },
  error: { color: c.danger, fontSize: 14, lineHeight: 22 },
  feedback: { paddingHorizontal: 17, paddingVertical: 8, backgroundColor: c.raised },
  sheet: { backgroundColor: c.panel, margin: 18, padding: 19, borderRadius: 16, gap: 14 },
  overlay: { flex: 1, justifyContent: "center", backgroundColor: "rgba(8,11,16,.68)" },
  frame: { width: "100%", aspectRatio: 16 / 9, backgroundColor: c.picture, borderRadius: 5, overflow: "hidden", alignItems: "center", justifyContent: "center" },
});
