import type { ReactNode } from "react";
import { Modal, PanResponder, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Check, X, type LucideIcon } from "lucide-react-native";
import { theme, ui } from "./theme.js";

interface Action {
  icon: LucideIcon;
  label: string;
  onPress(): void;
  disabled?: boolean;
  selected?: boolean;
}

export function IconButton({ icon: Icon, label, onPress, disabled, selected, filled }: Action & { filled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
    accessibilityState={{ disabled, selected }} onPress={onPress}
    style={({ pressed }) => [styles.iconButton, pressed && styles.pressed, disabled && styles.disabled]}>
    <View style={[styles.icon, filled && ui.primary, selected && ui.selected]}>
      <Icon size={21} strokeWidth={1.8} color={filled ? theme.contrast : selected ? theme.accent : theme.ink}/>
    </View>
  </Pressable>;
}

export function MenuItem({ icon: Icon, label, onPress, disabled, selected }: Action) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled}
    onPress={onPress} style={({ pressed }) => [styles.menuRow, pressed && styles.pressed, disabled && styles.disabled]}>
    <Icon size={21} color={theme.ink} strokeWidth={1.7}/>
    <Text style={[ui.text, ui.grow]}>{label}</Text>
    {selected && <Check size={19} color={theme.accent}/>}
  </Pressable>;
}

export function BottomSheet({ title, close, children, locked = false }: {
  title: string; close(): void; children: ReactNode; locked?: boolean;
}) {
  const insets = useSafeAreaInsets();
  const swipe = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !locked && g.dy > 8 && g.dy > Math.abs(g.dx),
    onPanResponderRelease: (_, g) => { if (!locked && (g.dy > 40 || g.vy > .6)) close(); },
  });
  return <Modal transparent visible animationType="slide" statusBarTranslucent
    onRequestClose={() => { if (!locked) close(); }}>
    <View style={[styles.overlay, { paddingTop: insets.top + 12 }]}>
      <Pressable accessible={false} disabled={locked} style={StyleSheet.absoluteFill} onPress={close}/>
      <View style={[styles.sheet, { paddingBottom: insets.bottom + 12 }]}>
        <View {...swipe.panHandlers}>
        <View style={{alignSelf:"center", width:34, height:4, marginTop:10, borderRadius:2, backgroundColor:theme.secondary}}/>
        <View style={styles.header}>
          <Text accessibilityRole="header" numberOfLines={2} style={[ui.heading, ui.grow]}>{title}</Text>
          <IconButton icon={X} label="关闭" disabled={locked} onPress={close}/>
        </View>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>{children}</ScrollView>
      </View>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  iconButton: { width: 46, height: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  icon: { width: 37, height: 37, borderRadius: 19, alignItems: "center", justifyContent: "center" },
  pressed: { backgroundColor: theme.raised },
  disabled: { opacity: .4 },
  menuRow: { flexDirection: "row", minHeight: 52, alignItems: "center", gap: 14, paddingHorizontal: 6, borderRadius: 12 },
  overlay: { flex: 1, justifyContent: "flex-end", alignItems: "center", backgroundColor: "rgba(0,0,0,.58)" },
  sheet: { width: "100%", maxWidth: 600, maxHeight: "100%", backgroundColor: theme.panel,
    borderTopLeftRadius: 25, borderTopRightRadius: 25 },
  header: { flexDirection: "row", alignItems: "center", paddingLeft: 22, paddingRight: 8, paddingTop: 8, paddingBottom: 4 },
  body: { paddingHorizontal: 20, paddingBottom: 8, gap: 5 },
});
