import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { Monitor, ScanLine } from "lucide-react-native";
import type { NativeProject } from "@ave/contracts/native";
import { statusText } from "@ave/client-sdk/status";
import { Button, type Run } from "./controls.js";
import type { Fleet, HostRow } from "./fleet.js";
import { register } from "./notifications.js";
import { Pair, Welcome } from "./pairing.js";
import { BottomSheet } from "./surface.js";
import { theme, ui } from "./theme.js";

function Station({ host, fleet, run, open }: {
  host: HostRow;
  fleet: Fleet;
  run: Run;
  open(key: string, id: string): void;
}) {
  const [projects, setProjects] = useState<NativeProject[]>();
  const [show, toggle] = useState(false);
  const [updating, update] = useState(false);
  const load = useCallback(() => run(async () => {
    const rows = await fleet.session(host.key).listNativeProjects(0);
    setProjects(rows);
  }), [fleet, host.key, run]);
  useEffect(() => {
    if (host.connected && projects === undefined) load();
  }, [host.connected, projects, load]);
  function forget() {
    Alert.alert("从本机移除 " + host.name + "？", "手机将清除连接信息。工作站上的设备授权可在电脑端吊销。", [
      { text: "取消", style: "cancel" },
      { text: "移除", style: "destructive", onPress: () => run(async () => {
        const session = fleet.session(host.key);
        if (host.connected && host.subscribed) await session.notifications(null).catch(() => {});
        await fleet.remove(host.key);
      }) },
    ]);
  }
  const connection = host.problem || (host.connected ? "已连接" : "连接中");
  return <View style={styles.station}>
    <Pressable accessibilityRole="button" style={styles.host} onPress={() => toggle(true)}>
      <Monitor size={18} color={theme.secondary}/>
      <View style={ui.grow}>
        <Text numberOfLines={1} style={ui.heading}>{host.name}</Text>
        <Text style={ui.small}>{host.role === "operator" ? "授权操作员" : "只读审片"} · {connection}</Text>
      </View>
      <View style={[styles.dot, host.connected && styles.connected]}/>
    </Pressable>
    {projects?.map(project => <Pressable key={project.id} accessibilityRole="button" style={styles.project}
      onPress={() => open(host.key, project.id)}>
      <Text numberOfLines={1} style={[ui.text, ui.grow]}>{project.name}</Text>
      <Text style={ui.small}>v{project.version}</Text>
    </Pressable>)}
    {host.connected && projects === undefined && <ActivityIndicator color={theme.accent}/>}
    {host.connected && projects?.length === 0 && <Text style={ui.small}>这台工作站还没有原生工程</Text>}
    {show && <BottomSheet title={host.name} close={() => toggle(false)}>
      <Text style={ui.text}>{connection}</Text>
      <Text style={ui.mono}>{host.key.slice(0, 12)} · {host.key.slice(-12)}</Text>
      <Button disabled={!host.connected || updating} onPress={() => run(async () => {
        update(true);
        try { await fleet.session(host.key).notifications(host.subscribed ? null : await register()); }
        finally { update(false); }
      })}>{host.subscribed ? "关闭锁屏通知" : "开启锁屏通知"}</Button>
      <Button disabled={!host.connected} onPress={load}>刷新原生工程</Button>
      {!host.connected && <Button onPress={() => fleet.resume()}>重连</Button>}
      <Button kind="danger" onPress={forget}>从本机移除</Button>
    </BottomSheet>}
  </View>;
}

export function Workstations({ hosts, fleet, run, open, loading }: {
  hosts: HostRow[];
  fleet: Fleet;
  run: Run;
  open(key: string, id: string): void;
  loading: boolean;
}) {
  const [pairing, pair] = useState<"scan" | "code">();
  if (loading && !hosts.length) return <View style={ui.center}><ActivityIndicator color={theme.accent}/></View>;
  return <>
    {!hosts.length ? <Welcome pair={pair}/> : <FlatList
      data={hosts}
      keyExtractor={host => host.key}
      contentContainerStyle={styles.list}
      renderItem={({ item }) => <Station host={item} fleet={fleet} run={run} open={open}/>}
      ListFooterComponent={<View style={ui.pad}>
        <Button icon={ScanLine} kind="primary" onPress={() => pair("scan")}>连接新电脑</Button>
        {!!hosts.find(host => host.problem) && <Text style={ui.small}>{statusText.failed}</Text>}
      </View>}
    />}
    {pairing && <Pair method={pairing} fleet={fleet} close={() => pair(undefined)}/>}
  </>;
}

const styles = StyleSheet.create({
  list: { paddingHorizontal: 14, paddingBottom: 24, flexGrow: 1 },
  station: { paddingVertical: 8, gap: 5 },
  host: { minHeight: 58, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 6 },
  project: { minHeight: 48, marginLeft: 27, paddingHorizontal: 10, borderRadius: 10,
    flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: theme.panel },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: theme.warn },
  connected: { backgroundColor: theme.ok },
});
