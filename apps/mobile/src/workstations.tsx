import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, BackHandler, FlatList, Keyboard, Modal, Pressable, StyleSheet, Text, TextInput, View, type ListRenderItemInfo } from "react-native";
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, Ellipsis, Film, ListFilter, Monitor, ScanLine, Search, Timer, X } from "lucide-react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { statusText } from "@ave/client-sdk";
import { Button, type Run } from "./controls.js";
import type { Fleet, HostRow } from "./fleet.js";
import { groups, projects, type Filter, type Item, type Row } from "./home.js";
import { register } from "./notifications.js";
import { Pair, Welcome } from "./pairing.js";
import { BottomSheet, IconButton, MenuItem } from "./surface.js";
import { theme, ui } from "./theme.js";

type OpenProject = (key: string, id: string) => void;
function Station({ host, fleet, run }: { host: HostRow; fleet: Fleet; run: Run }) {
  const [show, toggle] = useState(false);
  const [updating, update] = useState(false);
  const subscribed = host.subscribed;
  function forget() {
    Alert.alert("从本机移除 " + host.name + "？", "手机将清除连接信息。工作站上的设备授权可在电脑端吊销。", [
      { text: "取消", style: "cancel" },
      { text: "移除", style: "destructive", onPress: () => run(async () => {
        const session = fleet.session(host.key);
        if (host.connected && subscribed) await session.notifications(null).catch(() => {});
        await fleet.remove(host.key);
      }) },
    ]);
  }
  const connection = host.problem || (host.connected ? "已连接" : "连接中");
  return <>
    <Pressable style={styles.host} accessibilityRole="button" accessibilityHint="打开连接选项" onPress={() => toggle(true)}>
      <Monitor size={17} color={theme.secondary}/>
      <Text numberOfLines={1} style={[ui.small, ui.grow]}>{host.name}</Text>
      <View style={[styles.dot, host.connected && styles.connected]}/>
      <Text style={ui.small}>{host.problem ? "连接失败" : connection}</Text>
      <Ellipsis color={theme.secondary} size={19}/>
    </Pressable>
    {show && <BottomSheet title={host.name} close={() => toggle(false)}>
      <Text style={ui.text}>{host.role === "operator" ? "可操作" : "只读"} · {connection}</Text>
      <Text style={ui.mono}>{host.key.slice(0, 12)} · {host.key.slice(-12)}</Text>
      <Text style={ui.small}>开启锁屏通知后，项目名称和等待事项会显示在系统通知中。</Text>
      <View style={ui.wrap}>
        <Button disabled={!host.connected || updating} onPress={() => run(async () => {
          update(true);
          try { await fleet.session(host.key).notifications(subscribed ? null : await register()); }
          finally { update(false); }
        })}>{subscribed ? "关闭锁屏通知" : "开启锁屏通知"}</Button>
        {!host.connected && <Button onPress={() => fleet.resume()}>重连</Button>}
        <Button kind="danger" onPress={forget}>从本机移除</Button>
      </View>
    </BottomSheet>}
    {!!host.library.error && <Text style={ui.error}>{host.library.error}</Text>}
    {!host.library.rows.length && host.library.loaded && <Text style={ui.small}>这台工作站还没有项目</Text>}
    {!host.library.loaded && !host.connected && <Text style={ui.small}>{host.problem || "正在连接工作站…"}</Text>}
  </>;
}

const ProjectItem = memo(function ProjectItem({ project, host, status, open }: Item & { open: OpenProject }) {
  const date = new Date(project.updatedAt);
  const when = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
  const { value, detail } = status;
  const color = value === "waiting" ? theme.warn : value === "running" || value === "queued" ? theme.accent
    : value === "failed" ? theme.danger : value === "succeeded" ? theme.ok : theme.secondary;
  const Icon = value === "waiting" || value === "failed" ? CircleAlert : value === "running" || value === "queued"
    ? Timer : value === "succeeded" ? CircleCheck : Film;
  const label = detail || (value && statusText[value]);
  return <Pressable accessibilityRole="button" style={({ pressed }) => [styles.project, pressed && styles.pressed]}
    onPress={() => { Keyboard.dismiss(); open(host.key, project.id); }}>
    <View style={[styles.mark, { backgroundColor: color + "14" }]}>
      <Icon size={19} color={color} strokeWidth={1.7}/>
    </View>
    <View style={ui.grow}>
      <View style={ui.row}>
        <Text style={[ui.heading, ui.grow]} numberOfLines={1}>{project.name}</Text>
        <Text style={ui.small}>{when}</Text>
      </View>
      <View style={styles.meta}>
        <Text numberOfLines={1} style={[ui.small, styles.hostName]}>{host.name} · v{project.version}</Text>
        {!host.connected ? <Text style={ui.warning}>重连中</Text> : !!label &&
          <Text numberOfLines={1} style={[ui.small, styles.detail, { color }]}>{label}</Text>}
      </View>
    </View>
  </Pressable>;
});

export function Workstations({ hosts, fleet, run, open, loading }: {
  hosts: HostRow[]; fleet: Fleet; run: Run; open: OpenProject; loading: boolean;
}) {
  const [pairing, pair] = useState<"scan" | "code">();
  const [menu, setMenu] = useState<"hosts" | "filter">();
  const [query, search] = useState("");
  const [searching, setSearching] = useState(false);
  const [filter, select] = useState<Filter>("全部项目");
  const endSearch = useCallback(() => {
    search("");
    setSearching(false);
  }, []);
  useEffect(() => {
    if (!searching && filter === "全部项目") return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (searching) endSearch();
      else select("全部项目");
      return true;
    });
    return () => listener.remove();
  }, [searching, filter, endSearch]);
  const rows = useMemo(() => projects(hosts, query, filter), [hosts, query, filter]);
  const render = useCallback(({ item }: ListRenderItemInfo<Row>) => {
    if ("heading" in item) return <Text accessibilityRole="header" style={styles.group}>{item.heading}</Text>;
    if ("more" in item) return <Button kind="link" onPress={() => run(() => fleet.session(item.more.key).library.more("rows"))}>
      {"加载更多 · " + item.more.name}
    </Button>;
    return <ProjectItem project={item.project} host={item.host} status={item.status} open={open}/>;
  }, [fleet, run, open]);
  const online = hosts.filter(h => h.connected).length;
  const problem = hosts.find(h => h.library.error || h.problem);
  const syncing = hosts.some(h => !h.library.loaded && !h.problem && !h.library.error);
  if (loading && !hosts.length) return <View style={ui.center}><ActivityIndicator color={theme.accent}/></View>;
  return <>
    {!hosts.length ? <Welcome pair={pair}/> : <>
      <View style={styles.header}>
        {searching ? <>
          <Search size={20} color={theme.secondary}/>
          <TextInput autoFocus accessibilityLabel="搜索项目或工作站" style={[ui.grow, ui.text, styles.searchInput]}
            placeholder={filter === "全部项目" ? "搜索项目或电脑" : "在「" + filter + "」中搜索"} autoCorrect={false} placeholderTextColor={theme.secondary} value={query} onChangeText={search}/>
          <IconButton label="结束搜索" icon={X} onPress={endSearch}/>
        </> : <>
          <Pressable accessibilityRole="button" accessibilityLabel="筛选项目" style={[ui.row, ui.grow, styles.filter]}
            onPress={() => setMenu("filter")}>
            <Text style={ui.title}>{filter}</Text>
            <ChevronDown size={17} color={theme.secondary}/>
          </Pressable>
          <IconButton icon={Search} label="搜索项目" onPress={() => setSearching(true)}/>
          <IconButton icon={ScanLine} label="连接新电脑" onPress={() => pair("scan")}/>
        </>}
      </View>
      <FlatList data={rows} keyExtractor={row => row.key} renderItem={render}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.list}
        ListEmptyComponent={<View style={ui.center}>
          {syncing ? <ActivityIndicator color={theme.accent}/> : <>
            <Text style={ui.text}>{query ? "没有匹配的项目" : filter !== "全部项目" ? "这里暂时没有项目"
              : problem ? "暂时无法获取项目" : "请先在电脑端创建项目"}</Text>
            {(!!query || filter !== "全部项目") && <Button kind="link"
              onPress={() => { endSearch(); select("全部项目"); }}>查看全部项目</Button>}
          </>}
        </View>}/>
      <Pressable accessibilityRole="button" accessibilityLabel="管理工作站" style={styles.footer} onPress={() => setMenu("hosts")}>
        <Monitor size={19} color={theme.secondary}/>
        <Text style={[ui.text, ui.grow]}>工作站</Text>
        <View style={[styles.dot, online === hosts.length && !problem && styles.connected]}/>
        <Text style={ui.small}>{problem ? "查看连接" : online + " / " + hosts.length + " 在线"}</Text>
        <ChevronRight size={17} color={theme.secondary}/>
      </Pressable>
    </>}
    {menu === "filter" && <BottomSheet title="筛选项目" close={() => setMenu(undefined)}>
      {(["全部项目", ...groups] as const).map(name => <MenuItem key={name} label={name} selected={name === filter}
        icon={name === "待处理" ? CircleAlert : name === "进行中" ? Timer : ListFilter}
        onPress={() => { select(name); setMenu(undefined); }}/>)}
    </BottomSheet>}
    {menu === "hosts" && <Modal visible onRequestClose={() => setMenu(undefined)}>
      <SafeAreaView style={ui.page}>
        <View style={styles.header}>
          <Text style={[ui.title, ui.grow]}>工作站</Text>
          <IconButton icon={X} label="关闭工作站" onPress={() => setMenu(undefined)}/>
        </View>
        <FlatList data={hosts} keyExtractor={h => h.key} contentContainerStyle={styles.list}
          renderItem={({ item }) => <Station host={item} fleet={fleet} run={run}/>}/>
        <View style={ui.pad}><Button icon={ScanLine} kind="primary" onPress={() => {
          setMenu(undefined); pair("scan");
        }}>连接新电脑</Button></View>
      </SafeAreaView>
    </Modal>}
    {pairing && <Pair method={pairing} fleet={fleet} close={() => pair(undefined)}/>}
  </>;
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", minHeight: 64, paddingLeft: 21, paddingRight: 8, gap: 4 },
  filter: { minHeight: 48 },
  searchInput: { minHeight: 48, marginLeft: 6 },
  list: { paddingHorizontal: 14, paddingBottom: 20, flexGrow: 1 },
  host: { flexDirection: "row", alignItems: "center", gap: 9, minHeight: 56, paddingHorizontal: 6 },
  footer: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 62, paddingHorizontal: 20,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.warn },
  connected: { backgroundColor: theme.ok },
  group: { marginLeft: 7, marginTop: 21, marginBottom: 5, fontSize: 13, lineHeight: 21, color: theme.secondary },
  project: { minHeight: 73, flexDirection: "row", alignItems: "center", gap: 13, paddingHorizontal: 6,
    paddingVertical: 12, borderRadius: 12 },
  mark: { width: 38, height: 38, borderRadius: 13, alignItems: "center", justifyContent: "center" },
  meta: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 3 },
  hostName: { flexShrink: 1 },
  detail: { maxWidth: "48%" },
  pressed: { backgroundColor: theme.panel },
});
