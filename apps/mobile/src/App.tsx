import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, AppState, BackHandler, FlatList, StatusBar, Text, View } from "react-native";
import { ChevronLeft } from "lucide-react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { getRandomBytes } from "expo-crypto";
import { clearLastNotificationResponse, useLastNotificationResponse } from "expo-notifications";
import type { Socket } from "@ave/client-sdk";
import type { NativeExportFormat } from "@ave/contracts/native";
import { Fleet, NATIVE_EXPORT_FORMATS, nativeExportRenewalAttempt } from "./fleet.js";
import { secrets } from "./secrets.js";
import { destination } from "./notifications.js";
import { clearMedia, nativeExportDestination } from "./media.js";
import { Button, type Run, type Transfer } from "./controls.js";
import { Workstations } from "./workstations.js";
import { IconButton } from "./surface.js";
import { theme, ui } from "./theme.js";
import { safeForDisplay } from "./native.js";

interface Progress { name: string; percent?: number }
const EXPORT_STATE_LABEL: Record<string, string> = {
  pending: "待审批", claimed: "审批中", approved: "已批准", refused: "已拒绝", expired: "已过期",
};

function NativeExportPanel({ session, projectId, revision, operator, online, busy, run, transfer, exports, refresh }: {
  session: ReturnType<Fleet["session"]>;
  projectId: string;
  revision: string;
  operator: boolean;
  online: boolean;
  busy: boolean;
  run: Run;
  transfer: Transfer;
  exports: ReturnType<typeof safeForDisplay>["exports"];
  refresh: () => Promise<void>;
}) {
  const [format, setFormat] = useState<NativeExportFormat>("h264");
  const [downloaded, setDownloaded] = useState("");
  if (!operator) return <View style={ui.message}>
    <Text style={ui.small}>仅授权操作员可申请导出与受控下载；审批与工程修改仅在桌面工作站完成。</Text>
  </View>;
  return <View style={ui.message}>
    <Text style={ui.heading}>申请导出</Text>
    <View style={[ui.row, { flexWrap: "wrap" }]}>
      {NATIVE_EXPORT_FORMATS.map(item => <Button key={item} kind={item === format ? "primary" : "link"}
        disabled={busy || !online} onPress={() => setFormat(item)}>{item.toUpperCase()}</Button>)}
    </View>
    <Button disabled={busy || !online} onPress={() => run(async () => {
      const attempt = nativeExportRenewalAttempt(exports, revision);
      await session.requestNativeExport(projectId, revision, format, undefined, attempt);
      setDownloaded("");
      await refresh();
    })}>提交待批导出</Button>
    {exports.map(item => {
      const state = item.state !== "refused" && item.expiresAt <= Date.now() ? "expired" : item.state;
      return <View key={item.digest}>
        <Text style={ui.small}>{item.summary}</Text>
        <Text style={ui.small}>{EXPORT_STATE_LABEL[state] ?? state}</Text>
        <Text style={ui.mono}>审批摘要：{item.digest}</Text>
        {state === "approved" && item.result && <Button disabled={busy || !online} onPress={() =>
          transfer("下载已批准导出", async flow => {
            const message = await session.downloadNative(projectId, item.digest,
              nativeExportDestination(session.row().key), flow);
            setDownloaded(message);
          })
        }>受控下载</Button>}
      </View>;
    })}
    {!!downloaded && <Text style={ui.small}>{downloaded}</Text>}
  </View>;
}

function Inbox() {
  const [fleet] = useState(() => new Fleet({
    socket: url => new WebSocket(url) as unknown as Socket, random: n => getRandomBytes(n),
  }, secrets, () => {}));
  const rows = useSyncExternalStore(fleet.subscribe, fleet.get);
  const [loading, setLoading] = useState(true);
  const [key, select] = useState<string>();
  const [problem, setProblem] = useState("");
  const [progress, report] = useState<Progress>();
  const task = useRef<AbortController | null>(null);
  const active = rows.find(host => host.key === key);
  const response = useLastNotificationResponse();
  const run: Run = useCallback(action => {
    setProblem("");
    void Promise.resolve().then(action).catch(error => {
      setProblem(error instanceof Error ? error.message : "操作失败，请重试");
    });
  }, []);
  const cancel = useCallback(() => {
    task.current?.abort();
    task.current = null;
    report(undefined);
  }, []);
  const transfer: Transfer = useCallback((name, action) => {
    if (task.current) { setProblem("正在传输，请先等待或取消"); return; }
    const controller = new AbortController();
    task.current = controller;
    report({ name });
    run(async () => {
      let last = -1;
      try {
        await action({
          signal: controller.signal,
          progress(sent, total) {
            const percent = Math.floor(sent * 100 / Math.max(total, 1));
            if (task.current === controller && percent !== last) {
              last = percent;
              report({ name, percent });
            }
          },
        });
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        if (task.current === controller) { report(undefined); task.current = null; }
      }
    });
  }, [run]);
  const leave = useCallback(() => {
    cancel();
    if (key && fleet.get().some(host => host.key === key)) {
      void fleet.session(key).native.select(undefined);
    }
    select(undefined);
    setProblem("");
  }, [key, fleet, cancel]);
  const open = useCallback((host: string, id: string) => {
    leave();
    void fleet.session(host).native.select(id);
    select(host);
  }, [fleet, leave]);

  useEffect(() => {
    run(async () => {
      try { clearMedia(); } catch { setProblem("无法清理上次的下载缓存"); }
      try { await fleet.restore(); } finally { setLoading(false); }
    });
    const listener = AppState.addEventListener("change", value => {
      if (value === "active") fleet.resume();
    });
    return () => { listener.remove(); cancel(); void fleet.stop().catch(() => {}); };
  }, [fleet, run, cancel]);
  useEffect(() => {
    if (key && !active) {
      cancel();
      select(undefined);
      setProblem("已与工作站断开配对");
    }
  }, [rows, key, active, cancel]);
  useEffect(() => {
    if (!response || loading) return;
    clearLastNotificationResponse();
    const target = destination(response);
    if (target && fleet.get().some(host => host.key === target.key)) open(target.key, target.project);
  }, [response, loading, fleet, open]);
  useEffect(() => {
    if (!key) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => { leave(); return true; });
    return () => listener.remove();
  }, [key, leave]);

  const native = active ? safeForDisplay(active.native) : undefined;
  const error = problem || active?.problem || native?.error;
  return <SafeAreaView style={ui.page}>
    <StatusBar barStyle="light-content"/>
    <View style={ui.grow}>
      {active && <View style={ui.bar}>
        <IconButton icon={ChevronLeft} label="返回项目列表" onPress={leave}/>
        <Text style={ui.heading}>{native?.project?.name ?? "正在同步原生项目…"}</Text>
      </View>}
      {!!error && <View accessibilityRole="alert" style={[ui.feedback, ui.row]}>
        <Text style={[ui.error, ui.grow]}>{error}</Text>
        <Button kind="link" onPress={() => {
          if (problem) setProblem("");
          else if (active?.connected) void fleet.session(active.key).native.refresh();
          else fleet.resume();
        }}>{problem ? "关闭" : "重试"}</Button>
      </View>}
      {progress && <View style={[ui.feedback, ui.row]} accessibilityLiveRegion="polite">
        <ActivityIndicator color={theme.accent}/>
        <Text style={[ui.grow, ui.text]}>{progress.name}{progress.percent === undefined ? "…" : " · " + progress.percent + "%"}</Text>
        <Button kind="link" onPress={cancel}>取消</Button>
      </View>}
      {!active ? <Workstations loading={loading} hosts={rows} fleet={fleet} run={run} open={open}/>
        : native?.project ? <FlatList
          data={native.candidates}
          keyExtractor={candidate => candidate.id}
          ListHeaderComponent={<>
            <View style={ui.message}>
              <Text style={ui.heading}>v{native.project.version} · {native.project.label}</Text>
              <Text style={ui.mono}>{native.project.revision}</Text>
            </View>
            <NativeExportPanel session={fleet.session(active.key)} projectId={native.project.id}
              revision={native.project.revision} operator={active.role === "operator"}
              online={active.connected} busy={!!progress} run={run} transfer={transfer}
              exports={native.exports} refresh={() => fleet.session(active.key).native.refresh()}/>
          </>}
          renderItem={({ item }) => {
            const difference = active.native.stale.get(item.id);
            return <View style={ui.message}>
              <Text style={ui.heading}>{item.name}</Text>
              <Text style={ui.small}>{item.status === "adopted" ? "已采纳" : item.status === "discarded" ? "已丢弃" : item.stale ? "工作版本已更新" : "待审"}</Text>
              {difference && <Text style={ui.text}>{difference.candidateChanges.length} 处改动 · {difference.conflicts.length} 处冲突</Text>}
            </View>;
          }}
          ListEmptyComponent={<Text style={ui.small}>这个版本还没有候选。可在桌面端创建候选后在这里审片。</Text>}
        /> : <View style={ui.center}>{!error && <ActivityIndicator color={theme.accent}/>}</View>}
    </View>
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Inbox/></SafeAreaProvider>;
}
