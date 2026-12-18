import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { BookOpen, ChevronDown, ChevronRight, SquareTerminal } from "lucide-react-native";
import type { ChatMessage } from "@ave/contracts";
import { statusText } from "@ave/client-sdk";
import { CopyButton } from "./reply.js";
import { duration, failed, summary, title } from "./steps.js";
import { theme, ui } from "./theme.js";

function Code({ label, text, shell }: {label: string; text: string; shell?: boolean}) {
  return <View style={styles.code}>
    <View style={ui.row}>
      <Text style={[ui.small, ui.grow]}>{label}</Text>
      <CopyButton code text={text}/>
    </View>
    <ScrollView horizontal nestedScrollEnabled>
      <Text selectable style={[ui.mono, styles.source]}>{shell && <Text style={ui.small}>$ </Text>}{text}</Text>
    </ScrollView>
  </View>;
}

function Step({ step, hold }: {step: ChatMessage; hold(): void}) {
  const [open, setOpen] = useState(false);
  const Arrow = open ? ChevronDown : ChevronRight;
  const { command, parameters, output } = step.trace ?? {};
  const detail = step.text !== step.tool ? step.text : "";
  const status = step.status ? statusText[step.status] : "";
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{expanded:open}} onPress={() => { if (!open) hold(); setOpen(!open); }}
      style={({pressed}) => [styles.line, pressed && styles.pressed]}>
      <SquareTerminal size={16} color={theme.secondary}/>
      <Text numberOfLines={1} style={[ui.small, ui.grow, failed(step) && ui.error]}>
        {status} {command ?? (detail || title(step))}
      </Text>
      {step.elapsedMs !== undefined && <Text style={ui.small}>{duration(step.elapsedMs)}</Text>}
      <Arrow size={16} color={theme.secondary}/>
    </Pressable>
    {open && <View style={styles.details}>
      <Text selectable style={ui.small}>{title(step)}{step.tool ? " · " + step.tool : ""}</Text>
      {!!command && <Code label="Shell" text={command} shell/>}
      {!!parameters && <Code label="参数 · JSON" text={parameters}/>}
      {!!detail && !parameters && !command && <Code label="调用摘要" text={detail}/>}
      {!!output && <Code label={failed(step) ? "错误信息" : "输出"} text={output}/>}
      {!!step.frames?.length && <Text selectable style={ui.mono}>查看帧 {step.frames.join(" · ")}</Text>}
      {!command && !parameters && !output && <Text style={ui.small}>此记录没有更多执行详情</Text>}
    </View>}
  </View>;
}

export function Execution({ steps, hold }: {steps: ChatMessage[]; hold(): void}) {
  const [open, setOpen] = useState(false);
  const Arrow = open ? ChevronDown : ChevronRight;
  return <View style={styles.group}>
    <Pressable accessibilityRole="button" accessibilityState={{expanded:open}}
      onPress={() => { if (!open) hold(); setOpen(!open); }} style={({pressed}) => [styles.line, pressed && styles.pressed]}>
      <BookOpen size={17} color={theme.secondary}/>
      <Text style={[ui.small, {fontSize:14,flexShrink:1}, steps.some(failed) && ui.error]}>{summary(steps)}</Text>
      <Arrow size={17} color={theme.secondary}/>
    </Pressable>
    {open && <View style={styles.rail}>{steps.map(step => <Step key={step.id} step={step} hold={hold}/>)}</View>}
  </View>;
}

const styles = StyleSheet.create({
  group: {paddingHorizontal:18, paddingVertical:3},
  line: {flexDirection:"row", gap:8, alignItems:"center", minHeight:46, borderRadius:9},
  pressed: {backgroundColor:theme.raised},
  rail: {marginLeft:8, paddingLeft:13, borderLeftWidth:1, borderColor:theme.line},
  details: {gap:7, paddingBottom:12},
  code: {backgroundColor:theme.panel, borderColor:theme.line, borderWidth:1, borderRadius:13, paddingHorizontal:12, paddingBottom:12},
  source: {fontSize:13, lineHeight:21, color:theme.ink},
});
