import { useEffect, useRef, useState } from "react";
import { AppState, Pressable, Text, TextInput, View } from "react-native";
import { useAudioRecorder, RecordingPresets, setAudioModeAsync, requestRecordingPermissionsAsync } from "expo-audio";
import { File } from "expo-file-system";
import { terminal, type Job, type Project, type Turn, type Prompt } from "@ave/contracts";
import { statusText, versionOf, type Flow } from "@ave/client-sdk";
import { theme, ui } from "./theme.js";
import { mediaFromPhone, speech } from "./media.js";
import type { Fleet } from "./fleet.js";

export type Session = ReturnType<Fleet["session"]>;
export type Run = (fn: () => Promise<unknown>) => void;
export type Transfer = (name: string, fn: (flow: Flow) => Promise<void>) => void;

export function Button({ children, onPress, kind, disabled, hint }: {
  children: string; onPress(): void; kind?: "primary" | "link" | "selected" | "danger"; disabled?: boolean; hint?: string;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected: kind === "selected" }}
    accessibilityHint={hint} disabled={disabled} onPress={onPress} style={({ pressed }) => [
      ui.button, kind && kind !== "danger" && ui[kind], { opacity: disabled ? .48 : pressed ? .72 : 1 },
    ]}><Text style={[ui.buttonText, { color: kind === "primary" ? theme.contrast :
      kind === "danger" ? theme.danger : kind === "link" || kind === "selected" ? theme.accent : theme.ink }]}>{children}</Text>
  </Pressable>;
}

export function Status({ value }: { value: Job["status"] | null | undefined }) {
  if (!value) return null;
  return <Text style={[ui.small, { color: value === "waiting" ? theme.warn : value === "failed" ? theme.danger :
    value === "succeeded" ? theme.ok : value === "running" ? theme.accent : theme.secondary }]}>{statusText[value]}</Text>;
}

export function Composer({ session, p, turn, run, transfer, busy }: {
  session: Session; p: Project; turn: Turn | null; run: Run; transfer: Transfer; busy: boolean;
}) {
  const [text, change] = useState("");
  const [mode, setMode] = useState<Prompt["mode"]>("edit");
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState(false);
  const [expanded, setExpanded] = useState(false);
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
    try {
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
        if (alive.current) change(value => value ? value + " " + words : words);
      });
    } finally { await setAudioModeAsync({ allowsRecording: false }); }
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
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    try {
      await recorder.prepareToRecordAsync();
      if (!alive.current) throw new Error("录音已取消");
      recorder.record();
      active.current = true;
      setRecording(true);
      timer.current = setTimeout(() => run(() => stop(true)), 120_000);
    } catch (error) { await setAudioModeAsync({ allowsRecording: false }); throw error; }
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
      change(""); setExpanded(false);
    });
  }
  function add(capture: boolean) {
    setExpanded(false);
    transfer("上传素材", flow => mediaFromPhone(session, p, capture, flow));
  }
  const locked = busy || pending;
  return <View style={ui.composer}>
    {expanded && <View style={ui.wrap}>
      <Button kind={mode === "plan" ? "selected" : undefined} onPress={() => setMode("plan")} disabled={running}>只出方案</Button>
      <Button kind={mode === "edit" ? "selected" : undefined} onPress={() => setMode("edit")} disabled={running}>直接动手</Button>
      <Button disabled={locked || recording} onPress={() => add(false)}>相册</Button>
      <Button disabled={locked || recording} onPress={() => add(true)}>拍摄</Button>
    </View>}
    <TextInput multiline value={text} onChangeText={change} maxLength={64000} style={ui.input}
      editable={!pending && !recording} placeholderTextColor={theme.secondary}
      placeholder={recording ? "正在录音，完成后可校对文字" : running ? "补充指令或纠偏…" : "写下你想改的地方…"}
      accessibilityLabel="剪辑指令"/>
    <View style={[ui.wrap, ui.composerActions]}>
      <View style={ui.wrap}>
        <Button kind="link" onPress={() => setExpanded(!expanded)}>{expanded ? "收起" : "选项"}</Button>
        <Button disabled={locked} onPress={() => handle(voice)} kind={recording ? "selected" : undefined}>{recording ? "结束录音" : "语音"}</Button>
      </View>
      <View style={ui.wrap}>
        {recording ? <Button kind="danger" onPress={() => handle(() => stop(false))}>取消</Button>
          : running ? <Button kind="danger" onPress={() => run(() => session.call("chat.stop", { turn: turn.id }))}>停止</Button>
            : <Text style={ui.small}>{mode === "edit" ? "直接动手" : "只出方案"}</Text>}
        <Button kind="primary" disabled={!text.trim() || locked || recording} onPress={send}>{running ? "插话" : "发送"}</Button>
      </View>
    </View>
  </View>;
}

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
