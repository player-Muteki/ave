import { memo, useCallback, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Image, Pressable, StyleSheet, Text, TextInput, View, type ListRenderItemInfo } from "react-native";
import { Ellipsis, Film, Monitor, Plus, Search, X } from "lucide-react-native";
import type { ProjectRow } from "@ave/contracts";
import { Button, Status, type Run } from "./controls.js";
import type { Fleet, HostRow } from "./fleet.js";
import { overview } from "./home.js";
import { register } from "./notifications.js";
import { Pair, Welcome } from "./pairing.js";
import { BottomSheet, IconButton } from "./surface.js";
import { theme, ui } from "./theme.js";

type Row = { host: HostRow; key: string; project?: ProjectRow; more?: boolean };
type OpenProject = (key: string, id: string) => void;
const filters = ["全部", "待处理", "进行中"] as const;
type Filter = typeof filters[number];

function projects(host: HostRow, query: string, filter: Filter): Row[] {
  const matches = host.library.rows.filter(project => {
    if (!project.name.toLowerCase().includes(query) && !host.name.toLowerCase().includes(query)) return false;
    const { value } = overview(project);
    if (filter === "待处理") return value === "waiting";
    if (filter === "进行中") return value === "running" || value === "queued";
    return true;
  });
  const priority = (p: ProjectRow) => Number(overview(p).value === "waiting");
  matches.sort((a, b) => priority(b) - priority(a) || b.updatedAt - a.updatedAt);
  if (!matches.length && !host.library.moreRows && (query || filter !== "全部")) return [];
  return [
    { host, key: host.key },
    ...matches.map(project => ({ host, project, key: host.key + project.id })),
    ...(host.library.moreRows ? [{ host, key: host.key + "-more", more: true }] : []),
  ];
}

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

const ProjectItem = memo(function ProjectItem({ project, hostKey, open }: {
  project: ProjectRow; hostKey: string; open: OpenProject;
}) {
  const status = overview(project);
  const date = new Date(project.updatedAt);
  const when = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
  return <Pressable accessibilityRole="button" style={({ pressed }) => [styles.project, pressed && styles.pressed]}
    onPress={() => open(hostKey, project.id)}>
    <Film size={19} color={theme.secondary} strokeWidth={1.6}/>
    <View style={ui.grow}>
      <Text style={ui.text} numberOfLines={1}>{project.name}</Text>
      <View style={ui.row}>
        <Text style={ui.small}>v{project.version}</Text>
        {status.detail ? <Text style={[ui.small, ui.grow, status.value === "waiting" && ui.warning]} numberOfLines={1}>
          {status.detail}
        </Text> : <Status value={status.value}/>}
      </View>
    </View>
    <Text style={ui.small}>{when}</Text>
  </Pressable>;
});

export function Workstations({ hosts, fleet, run, open, loading }: {
  hosts: HostRow[]; fleet: Fleet; run: Run; open: OpenProject; loading: boolean;
}) {
  const [pairing, pair] = useState<"scan" | "code">();
  const [query, search] = useState("");
  const [filter, select] = useState<Filter>("全部");
  const rows = hosts.flatMap(host => projects(host, query.trim().toLowerCase(), filter));
  const render = useCallback(({ item: { host, project, more } }: ListRenderItemInfo<Row>) => {
    if (more) return <Button kind="link" onPress={() => run(() => fleet.session(host.key).library.more("rows"))}>加载更多项目</Button>;
    if (!project) return <Station host={host} fleet={fleet} run={run}/>;
    return <ProjectItem project={project} hostKey={host.key} open={open}/>;
  }, [fleet, run, open]);
  return <>
    <View style={styles.brand}>
      <Image source={require("./assets/ave.png")} style={styles.logo} accessible={false}/>
      <Text style={[ui.heading, ui.grow]}>AVE</Text>
      {hosts.length > 0 && <IconButton icon={Plus} label="配对工作站" onPress={() => pair("scan")}/>}
    </View>
    {loading && !hosts.length ? <View style={ui.center}><ActivityIndicator color={theme.accent}/></View>
      : !hosts.length ? <Welcome pair={pair}/> : <>
        <View style={styles.search}>
          <Search size={18} color={theme.secondary}/>
          <TextInput accessibilityLabel="搜索项目或工作站" style={[ui.grow, ui.text, styles.searchInput]} placeholder="搜索项目或工作站"
            autoCorrect={false} placeholderTextColor={theme.secondary} value={query} onChangeText={search}/>
          {!!query && <IconButton label="清空搜索" icon={X} onPress={() => search("")}/>}
        </View>
        <View style={ui.sectionBar}>
          {filters.map(name => <Pressable key={name} accessibilityRole="tab" accessibilityState={{ selected: filter === name }}
            style={[ui.sectionButton, filter === name && ui.activeTab]} onPress={() => select(name)}>
            <Text style={filter === name ? ui.heading : ui.small}>{name}</Text>
          </Pressable>)}
        </View>
        <FlatList data={rows} keyExtractor={row => row.key} renderItem={render}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.list}
          ListEmptyComponent={<View style={ui.center}>
            <Text style={ui.small}>{query ? "已加载的项目中没有匹配结果" : "暂无" + filter + "的项目"}</Text>
          </View>}/>
      </>}
    {pairing && <Pair method={pairing} fleet={fleet} close={() => pair(undefined)}/>}
  </>;
}

const styles = StyleSheet.create({
  brand: { flexDirection: "row", alignItems: "center", minHeight: 60, paddingLeft: 18, paddingRight: 8, gap: 8 },
  logo: { width: 30, height: 30, borderRadius: 9 },
  search: { flexDirection: "row", alignItems: "center", minHeight: 48, backgroundColor: theme.panel,
    marginHorizontal: 16, marginVertical: 8, borderRadius: 15, paddingLeft: 14, gap: 9 },
  searchInput: { minHeight: 48 },
  list: { paddingHorizontal: 16, paddingBottom: 20, flexGrow: 1 },
  host: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 52, marginTop: 10, paddingHorizontal: 5 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.warn },
  connected: { backgroundColor: theme.ok },
  project: { minHeight: 68, flexDirection: "row", alignItems: "center", gap: 13, paddingHorizontal: 6,
    paddingVertical: 10, borderRadius: 12 },
  pressed: { backgroundColor: theme.panel },
});
