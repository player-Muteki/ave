import { useEffect, useRef, useState } from "react";
import { AppState, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useAudioRecorder, RecordingPresets, setAudioModeAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { File } from "expo-file-system";
import { terminal, type Job, type Project, type Turn, type Prompt } from "@ave/contracts";
import { statusText, versionOf, type Flow } from "@ave/client-sdk";
import { ArrowUp, Camera, FolderOpen, Check, ChevronDown, ClipboardList, Images, Mic, Plus, Square, WandSparkles, X, type LucideIcon } from "lucide-react-native";
import { BottomSheet, IconButton, MenuItem } from "./surface.js";
import { theme, ui } from "./theme.js";
import { mediaFromPhone, speech } from "./media.js";
import type { Fleet } from "./fleet.js";

export type Drafts = Map<string, Prompt>;
export type Session = ReturnType<Fleet["session"]>;
export type Run = (fn: () => Promise<unknown>) => void;
export type Transfer = (name: string, fn: (flow: Flow) => Promise<void>) => void;

export function Button({ children, onPress, kind, disabled, hint, icon: Icon }: {
  children: string; onPress(): void; kind?: "primary" | "link" | "selected" | "danger"; disabled?: boolean; hint?: string; icon?: LucideIcon;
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

export function Status({ value }: { value: Job["status"] | null | undefined }) {
  if (!value) return null;
  return <Text style={[ui.small, { color: value === "waiting" ? theme.warn : value === "failed" ? theme.danger :
    value === "succeeded" ? theme.ok : value === "running" ? theme.accent : theme.secondary }]}>{statusText[value]}</Text>;
}

export function Composer({ quote, clearQuote, session, p, turn, run, transfer, busy, visible, draftKey, drafts, online }: {
  quote: string; clearQuote(): void;
  session: Session; p: Project; turn: Turn | null; run: Run; transfer: Transfer; busy: boolean; visible: boolean;
  draftKey: string; drafts: Drafts; online: boolean;
}) {
  const [draft, change] = useState<Prompt>(() => drafts.get(draftKey) ?? { text: "", mode: "edit" });
  const { text, mode } = draft;
  function update(value: string, nextMode = mode) {
    const next = { text: value, mode: nextMode };
    if (value) drafts.set(draftKey, next);
    else drafts.delete(draftKey);
    change(next);
  }
  useEffect(() => {
    if (!quote) return;
    update([text, quote].filter(Boolean).join(" ") + " ");
    clearQuote();
  }, [quote]);
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState(false);
  const [menu, setMenu] = useState<"media" | "mode">();
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const running = !!turn && !terminal(turn.status);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = useRef(false);
  const alive = useRef(true);
  async function stop(keep: boolean) {
    if (!active.current) return;
    active.current = false;
    clearTimeout(timer.current);
    setRecording(false);
    await recorder.stop();
    const uri = recorder.uri;
    if (!uri) throw new Error("没有录到声音");
    if (!keep || !alive.current) {
      const f = new File(uri);
      if (f.exists) f.delete();
      return;
    }
    transfer("语音转写", async flow => {
      const words = await speech(session, p, uri, flow);
      if (alive.current) {
        const current = drafts.get(draftKey);
        update([current?.text, words].filter(Boolean).join(" "), current?.mode ?? mode);
      }
    });
  }
  useEffect(() => {
    alive.current = true;
    const listener = AppState.addEventListener("change", value => {
      if (value !== "active" && active.current) run(() => stop(false));
    });
    return () => {
      alive.current = false; listener.remove(); clearTimeout(timer.current);
      if (active.current) void stop(false).catch(() => {});
    };
  }, []);

  async function voice() {
    if (recording) return stop(true);
    if (!(await requestRecordingPermissionsAsync()).granted) throw new Error("请在系统设置允许使用麦克风");
    if (!alive.current) return;
    await setAudioModeAsync({ playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    if (!alive.current) throw new Error("录音已取消");
    recorder.record();
    active.current = true;
    setRecording(true);
    timer.current = setTimeout(() => run(() => stop(true)), 120_000);
  }
  function handle(fn: () => Promise<unknown>) {
    setPending(true);
    run(async () => {
      try { await fn(); }
      finally { if (alive.current) setPending(false); }
    });
  }
  function send() {
    handle(async () => {
      if (running) await session.call("chat.steer", { turn: turn.id, text });
      else await session.call("chat.ask", { ...versionOf(p), prompt: { text, mode } });
      if (drafts.get(draftKey) === draft) update("");
      if (alive.current) Keyboard.dismiss();
    });
  }
  function add(capture: boolean | "file") {
    setMenu(undefined);
    transfer("上传素材", flow => mediaFromPhone(session, p, capture, flow));
  }
  const locked = busy || pending || !online;
  function chooseMode(next: Prompt["mode"]) {
    update(text, next);
    setMenu(undefined);
  }
  function openMenu(next: "media" | "mode") {
    Keyboard.dismiss();
    setMenu(next);
  }
  if (!visible && !recording) return null;
  return <View style={ui.composer}>
    {menu === "media" && <BottomSheet title="添加素材" close={() => setMenu(undefined)}>
      <MenuItem icon={Images} label="从相册选择" disabled={locked} onPress={() => add(false)}/>
      <MenuItem icon={FolderOpen} label="从文件选择" disabled={locked} onPress={() => add("file")}/>
      <MenuItem icon={Camera} label="拍摄素材" disabled={locked} onPress={() => add(true)}/>
    </BottomSheet>}
    {menu === "mode" && <BottomSheet title="选择剪辑方式" close={() => setMenu(undefined)}>
      <MenuItem icon={WandSparkles} label="直接剪辑" selected={mode === "edit"} disabled={running} onPress={() => chooseMode("edit")}/>
      <MenuItem icon={ClipboardList} label="只出方案" selected={mode === "plan"} disabled={running} onPress={() => chooseMode("plan")}/>
    </BottomSheet>}
    {recording ? <View style={styles.record}>
      <Mic size={18} color={theme.danger}/>
      <Text accessibilityLiveRegion="polite" style={ui.text}>正在录音，结束后可修改文字</Text>
    </View> : <TextInput multiline value={text} onChangeText={update} maxLength={64000} style={styles.prompt}
      editable={!pending} placeholderTextColor={theme.secondary} selectionColor={theme.accent}
      placeholder={!online ? "重连中，可以先写下想法" : running ? "补充要求或调整方向…" : "告诉 AVE 你想怎么剪…"} accessibilityLabel="剪辑指令"/>}
    <View style={styles.toolbar}>
      {recording ? <>
        <IconButton icon={X} label="取消录音" onPress={() => handle(() => stop(false))}/>
        <View style={ui.grow}/>
        <IconButton filled icon={Check} label="结束录音并转写" disabled={locked} onPress={() => handle(voice)}/>
      </> : <>
        <IconButton icon={Plus} label="添加素材" disabled={locked} onPress={() => openMenu("media")}/>
        {running ? <Pressable accessibilityRole="button" style={styles.mode} disabled={!online}
          onPress={() => run(() => session.call("chat.stop", { turn: turn.id }))}>
          <Square size={12} color={theme.danger} fill={theme.danger}/>
          <Text style={ui.error}>停止</Text>
        </Pressable> : <Pressable accessibilityRole="button" accessibilityHint="选择剪辑模式"
          style={styles.mode} onPress={() => openMenu("mode")} disabled={busy || pending}>
          <Text style={ui.small}>{mode === "edit" ? "直接剪辑" : "只出方案"}</Text>
          <ChevronDown size={15} color={theme.secondary}/>
        </Pressable>}
        <View style={ui.grow}/>
        <IconButton icon={Mic} label="语音输入" disabled={locked} onPress={() => handle(voice)}/>
        <IconButton filled icon={ArrowUp} label={running ? "插话" : "发送"} disabled={!text.trim() || locked} onPress={send}/>
      </>}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  prompt: { color: theme.ink, fontSize: 16, lineHeight: 23, paddingHorizontal: 13, paddingVertical: 9,
    minHeight: 44, maxHeight: 116, textAlignVertical: "top" },
  record: { flexDirection: "row", alignItems: "center", gap: 8, padding: 12 },
  toolbar: { flexDirection: "row", alignItems: "center", flexWrap: "wrap" },
  mode: { flexDirection: "row", gap: 5, minHeight: 48, alignItems: "center", paddingHorizontal: 4 },
});

export function Approval({ job, session, p, run }: { job: Job; session: Session; p: Project; run: Run }) {
  if (!job.approval || job.status !== "waiting") return null;
  const stale = job.version !== p.version || job.approval.expiresAt <= Date.now();
  const decide = (allow: boolean) => run(() => session.call("job.approve", {
    job: job.id, allow, digest: job.approval!.digest,
  }));
  return <View style={ui.panel}>
    <Text style={ui.warning}>{job.step}</Text>
    <Text style={ui.text}>{job.approval.summary}</Text>
    {stale && <Text style={ui.small}>审批已失效，请重新提交。</Text>}
    <View style={ui.wrap}>
      <Button onPress={() => decide(false)}>驳回</Button>
      <Button kind="primary" disabled={stale} onPress={() => decide(true)}>{job.input.kind === "worker" ? "批准外发" : "批准导出"}</Button>
    </View>
  </View>;
}
