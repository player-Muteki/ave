import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Animated, Keyboard, PanResponder, Pressable, StyleSheet, useWindowDimensions, ActivityIndicator, AppState, BackHandler, StatusBar, Text, View } from "react-native";
import * as SecureStore from "expo-secure-store";
import { Menu } from "lucide-react-native";
import { IconButton } from "./surface.js";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { getRandomBytes } from "expo-crypto";
import { clearLastNotificationResponse, useLastNotificationResponse } from "expo-notifications";
import type { Socket } from "@ave/client-sdk";
import { Fleet } from "./fleet.js";
import { secrets } from "./secrets.js";
import { destination } from "./notifications.js";
import { clearMedia } from "./media.js";
import { Button, type Drafts, type Run, type Transfer } from "./controls.js";
import { ReviewScreen } from "./review.js";
import { Workstations } from "./workstations.js";
import { theme, ui } from "./theme.js";

interface Progress { name: string; percent?: number }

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
  const [autoLoad, setAutoLoad] = useState(() => SecureStore.getItem("ave.autoLoad") === "yes");
  const width = Math.min(360, Math.round(useWindowDimensions().width * .84));
  const slide = useRef(new Animated.Value(0)).current;
  const [expanded, expand] = useState(false);
  const show = useCallback((value: boolean) => {
    Keyboard.dismiss();
    expand(value);
    Animated.timing(slide, { toValue: value ? 1 : 0, duration: 210, useNativeDriver: true }).start();
  }, [slide]);
  const gesture = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (event, g) => rows.length > 0 && Math.abs(g.dx) > 12 &&
      Math.abs(g.dx) > Math.abs(g.dy) * 2 && (expanded ? g.dx < 0 : event.nativeEvent.pageX - g.dx < 44 && g.dx > 0),
    onPanResponderMove: (_, g) => slide.setValue(Math.min(1, Math.max(0, (expanded ? 1 : 0) + g.dx / width))),
    onPanResponderRelease: (_, g) => show((expanded ? width : 0) + g.dx + g.vx * 130 > width * .5),
    onPanResponderTerminate: () => show(expanded),
  });
  const active = rows.find(h => h.key === key);
  const response = useLastNotificationResponse();
  const drafts = useRef<Drafts>(new Map());
  const lastHosts = useRef<string[]>([]);
  const run: Run = useCallback(action => {
    setProblem("");
    void Promise.resolve().then(action).catch(error => {
      setProblem(error instanceof Error ? error.message : "操作失败，请重试");
    });
  }, []);
  const cancel = useCallback(() => {
    task.current?.abort(); task.current = null;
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
    if (key && fleet.get().some(host => host.key === key)) fleet.session(key).library.select(undefined);
    select(undefined); setProblem("");
  }, [key, fleet, cancel]);
  const open = useCallback((host: string, id: string) => {
    show(false);
    if (host === key && fleet.session(host).library.get().selected === id) return;
    leave();
    fleet.session(host).library.select(id);
    select(host);
  }, [fleet, leave, show, key]);

  useEffect(() => {
    run(async () => {
      try { clearMedia(); } catch { setProblem("无法清理上次的预览缓存"); }
      try { await fleet.restore(); } finally { setLoading(false); }
    });
    const listener = AppState.addEventListener("change", value => {
      if (value === "active") fleet.resume();
    });
    return () => { listener.remove(); cancel(); void fleet.stop().catch(() => {}); };
  }, [fleet, run, cancel]);
  useEffect(() => {
    const keys = rows.map(row => row.key);
    for (const removed of lastHosts.current) {
      if (keys.includes(removed)) continue;
      if (key === removed) cancel();
      for (const id of drafts.current.keys()) {
        if (id.startsWith(removed + "/")) drafts.current.delete(id);
      }
      try { clearMedia(removed); } catch { setProblem("无法清理预览缓存"); }
    }
    lastHosts.current = keys;
    if (key && !active) { select(undefined); setProblem("已与工作站断开配对"); }
  }, [rows, key, active, cancel]);
  useEffect(() => {
    if (!response || loading) return;
    clearLastNotificationResponse();
    const target = destination(response);
    if (target && fleet.get().some(h => h.key === target.key)) open(target.key, target.project);
  }, [response, loading, fleet, open]);
  const p = active?.library.project;
  useEffect(() => {
    if (p) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!key) return false;
      leave(); return true;
    });
    return () => listener.remove();
  }, [key, leave, p]);
  const initial = useRef(false);
  useEffect(() => {
    if (loading || !rows.length || key || initial.current || response) return;
    const first = rows.filter(h => h.connected).flatMap(h => h.library.rows.map(row => ({ h, row })))
      .sort((a, b) => b.row.updatedAt - a.row.updatedAt)[0];
    if (first) {
      initial.current = true;
      open(first.h.key, first.row.id);
    } else if (rows.every(h => h.library.loaded || h.problem)) {
      initial.current = true;
      show(true);
    }
  }, [loading, rows, key, open, response, show]);
  useEffect(() => {
    if (!rows.length) { initial.current = false; show(false); }
  }, [rows.length, show]);
  const error = problem || active?.problem || active?.library.error;
  return <SafeAreaView style={ui.page}>
    <StatusBar barStyle="light-content"/>
    <View style={[ui.grow, { overflow: "hidden", backgroundColor: theme.rail }]} {...gesture.panHandlers}>
      <Animated.View accessibilityElementsHidden={!expanded} importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}
        style={[StyleSheet.absoluteFill, { width, transform: [{ translateX: slide.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] }) }] }]}>
        {!!rows.length && <Workstations loading={loading} hosts={rows} fleet={fleet} run={run} open={open}
          autoLoad={autoLoad} toggleAutoLoad={() => {
            SecureStore.setItem("ave.autoLoad", autoLoad ? "no" : "yes");
            setAutoLoad(!autoLoad);
          }} current={active && p ? active.key + "/" + p.id : undefined} visible={expanded} close={() => show(false)}/>}
      </Animated.View>
      <Animated.View importantForAccessibility={expanded ? "no-hide-descendants" : "auto"}
        style={[ui.page, { transform: [{ translateX: Animated.multiply(slide, width) }] }]}>
      {active && !p && <View style={ui.bar}>
        <IconButton icon={Menu} label="返回项目列表" onPress={() => show(true)}/>
        <Text style={ui.heading}>正在同步项目…</Text>
      </View>}
      {!!error && <View accessibilityRole="alert" style={[ui.feedback, ui.row]}>
        <Text style={[ui.error, ui.grow]}>{error}</Text>
        <Button kind="link" onPress={() => {
          if (problem) setProblem("");
          else if (active?.connected) fleet.session(active.key).library.refresh();
          else fleet.resume();
        }}>{problem ? "关闭" : "重试"}</Button>
      </View>}
      {progress && <View style={[ui.feedback, ui.row]} accessibilityLiveRegion="polite">
        <ActivityIndicator color={theme.accent}/>
        <Text style={[ui.grow, ui.text]}>{progress.name}
          {progress.percent === undefined ? "…" : " · " + progress.percent + "%"}</Text>
        <Button kind="link" onPress={cancel}>取消</Button>
      </View>}
      {!rows.length ? <Workstations loading={loading} hosts={rows} fleet={fleet} run={run} open={open}/>
        : !active ? <View style={ui.center}>
          <Text style={ui.title}>AVE</Text>
          <Button icon={Menu} onPress={() => show(true)}>打开项目</Button>
        </View> : !p ? <View style={ui.center}>{!error && <ActivityIndicator color={theme.accent}/>}</View>
        : <ReviewScreen key={active.key + p.id + p.activeBranch} p={p} session={fleet.session(active.key)} state={active.library}
          host={active.name} autoLoad={autoLoad} drawer={expanded} leave={() => show(true)} drafts={drafts.current} draftKey={[active.key, p.id, p.activeBranch].join("/")}
          operator={active.role === "operator"} online={active.connected} busy={!!progress}
          run={run} transfer={transfer}/>}
      {expanded && <Pressable accessibilityLabel="收起项目栏" onPress={() => show(false)}
        style={[StyleSheet.absoluteFill, { backgroundColor: "#0008" }]}/>}
      </Animated.View>
    </View>
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Inbox/></SafeAreaProvider>;
}
