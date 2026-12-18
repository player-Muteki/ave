import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { ActivityIndicator, BackHandler, FlatList, Keyboard, Modal, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { ChevronDown, ArrowLeft, Folder, MessageCircle, Pin, SquarePen, Ellipsis, Film,  Monitor, ScanLine, Search,  X } from "lucide-react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { EditorError, type Project, type ProjectRow } from "@ave/contracts";
import { Button, type Run } from "./controls.js";
import type { Fleet, HostRow } from "./fleet.js";
import { projects } from "./home.js";
import { register } from "./notifications.js";
import { Pair, Welcome } from "./pairing.js";
import { BottomSheet, IconButton, MenuItem } from "./surface.js";
import { theme, ui } from "./theme.js";

function summary({ id, name, version, activeBranch, branches }: Pick<Project, "id" | "name" | "version" | "activeBranch" | "branches">) {
  return { id, name, version, activeBranch, branches };
}

type OpenProject = (key: string, id: string) => void;
function Station({ host, fleet, run }: { host: HostRow; fleet: Fleet; run: Run }) {
  const [show, toggle] = useState(false);
  const [updating, update] = useState(false);
  const subscribed = host.subscribed;
  const [confirm, setConfirm] = useState(false);
  function forget() {
    run(async () => {
      const session = fleet.session(host.key);
      if (host.connected && subscribed) await session.notifications(null).catch(() => {});
      await fleet.remove(host.key);
    });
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
        <Button kind="danger" onPress={() => setConfirm(true)}>从本机移除</Button>
        {confirm && <View style={ui.pad}>
          <Text style={ui.text}>移除后需要重新扫码连接这台电脑。</Text>
          <Button kind="danger" onPress={forget}>确认移除</Button>
          <Button onPress={() => setConfirm(false)}>取消</Button>
        </View>}
      </View>
    </BottomSheet>}
    {!!host.library.error && <Text style={ui.error}>{host.library.error}</Text>}
    {!host.library.rows.length && host.library.loaded && <Text style={ui.small}>这台工作站还没有项目</Text>}
    {!host.library.loaded && !host.connected && <Text style={ui.small}>{host.problem || "正在连接工作站…"}</Text>}
  </>;
}

export function Workstations({ hosts, fleet, run, open, loading, current, visible, close, autoLoad, toggleAutoLoad }: {
  autoLoad?: boolean; toggleAutoLoad?(): void;
  current?: string; visible?: boolean; close?(): void;
  hosts: HostRow[]; fleet: Fleet; run: Run; open: OpenProject; loading: boolean;
}) {
  const [pairing, pair] = useState<"scan" | "code">();
  const [menu, setMenu] = useState<"hosts" | "switch">();
  const [device, setDevice] = useState<string>();
  const host = hosts.find(h => h.connected && h.key === device)
    ?? hosts.find(h => h.connected && current?.startsWith(h.key + "/"))
    ?? hosts.find(h => h.connected);
  const [folder, browse] = useState<string>();
  const [options, showOptions] = useState<ProjectRow>();
  const [editing, edit] = useState<"project" | "chat" | ProjectRow>();
  const [name, setName] = useState("");
  const [query, search] = useState("");
  const [saving, save] = useState(false);
  const [failure, fail] = useState("");
  const [pins, setPins] = useState<string[]>(() => JSON.parse(SecureStore.getItem("ave.pins") || "[]"));
  const [cache, update] = useState<Record<string, ReturnType<typeof summary>>>({});
  const [retry, reload] = useState(0);
  const term = query.trim().toLowerCase();
  const rows = host?.library.rows ?? [];
  const index = rows.map(r => r.id + ":" + r.version).join(",");
  const folderRow = rows.find(r => r.id === folder);
  const key = host?.key;
  const operator = host?.role === "operator";
  function reset() {
    Keyboard.dismiss(); search(""); fail(""); browse(undefined);
  }
  useEffect(() => {
    reset(); update({}); edit(undefined); showOptions(undefined);
  }, [key]);
  useEffect(() => {
    if (!visible) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => {
      if (query) search("");
      else if (folder) reset();
      else close?.();
      return true;
    });
    return () => listener.remove();
  }, [visible, query, folder, close]);

  // Read-only navigation. Fetch full project details only on demand.
  useEffect(() => {
    if (!key || !visible || (!folder && !term)) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      for (const row of rows) {
        if (cancelled) return;
        if ((folder && row.id !== folder) || cache[row.id]?.version === row.version) continue;
        try {
          const project = await fleet.session(key).call("project.get", { project: row.id });
          if (!cancelled) update(old => ({ ...old, [project.id]: summary(project) }));
        } catch (error) {
          if (!cancelled) fail(error instanceof Error ? error.message : "读取对话失败");
          return;
        }
      }
    }, folder ? 0 : 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [key, visible, folder, !!term, index, retry, fleet]);

  function start(value: NonNullable<typeof editing>) {
    showOptions(undefined); fail(""); setName(typeof value === "string" ? "" : value.name); edit(value);
  }
  function submit(branch?: string) {
    if (!host || saving || (!branch && (!editing || !name.trim()))) return;
    const session = fleet.session(host.key);
    save(true); fail(""); Keyboard.dismiss();
    run(async () => {
      try {
        let p: ReturnType<typeof summary>;
        if (branch || editing === "chat") {
          const project = cache[folder!];
          if (!project) throw new Error("请重新打开项目");
          const ref = { project: project.id, version: project.version };
          p = branch ? branch === project.activeBranch ? project
            : await session.call("branch.switch", { ...ref, branch })
            : await session.call("branch.fork", { ...ref, fresh: true, name: name.trim() });
        } else if (editing && typeof editing !== "string") {
          p = await session.call("project.rename", { project: editing.id, version: editing.version, name: name.trim() });
        } else {
          p = await session.call("project.create", { name: name.trim() });
        }
        session.library.refresh();
        update(old => ({ ...old, [p.id]: summary(p) }));
        edit(undefined); search("");
        if (branch || editing === "chat") open(host.key, p.id);
        else if (editing === "project") browse(p.id);
      } catch (error) {
        session.library.refresh();
        fail(error instanceof EditorError && error.code === "PERMISSION_DENIED"
          ? "电脑拒绝了操作，请检查操作员授权和电脑端版本。"
          : error instanceof Error ? error.message : "操作失败，请重试");
      } finally { save(false); }
    });
  }
  const project = folder ? cache[folder] : undefined;
  const stale = !!folderRow && !!project && folderRow.version > project.version;
  const pinKey = (id: string) => key + "/" + id;
  const matches = (label: string) => label.toLowerCase().includes(term);
  const list = projects(host ? [host] : [], "", "全部项目")
    .flatMap(row => "project" in row ? [row.project] : [])
    .filter(row => matches(row.name) || cache[row.id]?.branches.some(b => matches(b.name)))
    .sort((a,b) => Number(pins.includes(pinKey(b.id))) - Number(pins.includes(pinKey(a.id))));
  const pinned = options && pins.includes(pinKey(options.id));
  if (loading && !hosts.length) return <View style={ui.center}><ActivityIndicator color={theme.accent}/></View>;
  return <>
    {!host ? <>
      <Welcome pair={pair}/>
      {!!hosts.length && <View style={ui.pad}>
        <Text style={ui.small}>{hosts.some(h => h.problem) ? "电脑暂时离线，正在自动重连" : "正在连接已配对的电脑…"}</Text>
        <View style={ui.row}>
          <Button onPress={() => fleet.resume()}>重新连接</Button>
          <Button kind="link" onPress={() => setMenu("hosts")}>管理已配对电脑</Button>
        </View>
      </View>}
    </> : <>
      <View style={styles.header}>
        <IconButton icon={ArrowLeft} label={folder ? "返回项目" : "关闭侧栏"} onPress={() => folder ? reset() : close?.()}/>
        <Text style={[ui.heading, ui.grow, {textAlign:"center"}]} numberOfLines={1}>{folderRow?.name ?? project?.name ?? "AVE"}</Text>
        <IconButton icon={Ellipsis} label="设备管理" onPress={() => setMenu("hosts")}/>
      </View>
      <Pressable style={[ui.row, {paddingHorizontal:20, minHeight:48}]} onPress={() => setMenu("switch")}>
        <View style={[styles.dot, styles.connected]}/>
        <Monitor size={18} color={theme.ink}/>
        <Text numberOfLines={1} style={[ui.text, {flexShrink:1}]}>{host.name}</Text>
        <ChevronDown size={16} color={theme.secondary}/>
      </Pressable>
      <Text style={[ui.heading,{marginHorizontal:20, marginTop:22, marginBottom:10}]}>{folder ? "历史对话" : "项目"}</Text>
      {!editing && !!(failure || host.library.error) && <View style={ui.pad}>
        <Text style={ui.error}>{failure || host.library.error}</Text>
        <Button kind="link" onPress={() => { fail(""); reload(n => n+1); fleet.session(host.key).library.refresh(); }}>重新加载</Button>
      </View>}
      {folder ? <FlatList style={ui.grow} contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled"
        data={project?.branches.filter(b => matches(b.name)) ?? []} keyExtractor={b => b.id}
        ListEmptyComponent={!project && !failure ? <ActivityIndicator/> : <Text style={ui.small}>没有匹配的对话</Text>}
        renderItem={({item}) => <MenuItem icon={MessageCircle} label={item.name} selected={item.id === project?.activeBranch}
          disabled={saving || stale || (!operator && item.id !== project?.activeBranch)} onPress={() => submit(item.id)}/>}/>
        : <FlatList style={ui.grow} contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled"
          data={list} keyExtractor={r => r.id}
          ListEmptyComponent={!host.library.loaded ? <ActivityIndicator/> : <Text style={ui.small}>{term ? "没有匹配的项目" : "还没有项目"}</Text>}
          ListFooterComponent={host.library.moreRows ? <Button kind="link" onPress={() => run(() => fleet.session(host.key).library.more("rows"))}>加载更多</Button> : undefined}
          renderItem={({item}) => <View style={[ui.row, current === pinKey(item.id) && styles.selected]}>
            <Pressable style={({pressed}) => [ui.grow, styles.project, pressed && styles.selected]}
              onLongPress={() => showOptions(item)} onPress={() => { Keyboard.dismiss(); fail(""); browse(item.id); if (matches(item.name)) search(""); }}>
              <Folder size={21} strokeWidth={1.8} color={theme.ink}/>
              <Text style={[ui.grow,ui.text]} numberOfLines={1}>{item.name}</Text>
            </Pressable>
            <IconButton icon={pins.includes(pinKey(item.id)) ? Pin : Ellipsis} label={item.name+"选项"} onPress={() => showOptions(item)}/>
          </View>}/>}
      <View style={[ui.row,{padding:14}]}>
        <View style={[ui.row, ui.grow, styles.search]}>
          <Search size={19} color={theme.secondary}/>
          <TextInput style={[ui.grow, ui.text]} placeholder={folder ? "搜索聊天" : "搜索项目或聊天"} value={query}
            autoCorrect={false} onChangeText={search} placeholderTextColor={theme.secondary}/>
          {!!query && <IconButton icon={X} label="清空搜索" onPress={() => search("")}/>}
        </View>
        {operator && <IconButton filled icon={SquarePen} label={folder ? "新建对话" : "新建项目"}
          disabled={saving || stale || (!!folder && !project)} onPress={() => start(folder ? "chat" : "project")}/>}
      </View>
      {options && <BottomSheet title={options.name} close={() => showOptions(undefined)}>
        <MenuItem icon={Pin} label={pinned ? "取消置顶" : "置顶项目"} onPress={() => {
          const id = pinKey(options.id);
          const next = pinned ? pins.filter(k => k !== id) : [id, ...pins].slice(0,16);
          SecureStore.setItem("ave.pins", JSON.stringify(next)); setPins(next); showOptions(undefined);
        }}/>
        {operator && <MenuItem icon={SquarePen} label="重命名" onPress={() => start(options)}/>}
      </BottomSheet>}
      {editing && <BottomSheet title={editing === "chat" ? "新建对话" : editing === "project" ? "新建项目" : "重命名项目"}
        locked={saving} close={() => { fail(""); edit(undefined); }}>
        <TextInput autoFocus placeholder={editing === "chat" ? "对话名称" : "项目名称"} placeholderTextColor={theme.secondary}
          style={ui.input} value={name} editable={!saving} onChangeText={setName} onSubmitEditing={() => submit()}/>
        {!!failure && <Text style={ui.error}>{failure}</Text>}
        <Button kind="primary" disabled={saving || !name.trim()} onPress={() => submit()}>{saving ? "正在保存…" : "确定"}</Button>
      </BottomSheet>}
      {menu === "switch" && <BottomSheet title="选择电脑" close={() => setMenu(undefined)}>
        {hosts.filter(h => h.connected).map(h => <MenuItem key={h.key} icon={Monitor} label={h.name} selected={key === h.key}
          onPress={() => { setDevice(h.key); setMenu(undefined); }}/>)}
        <MenuItem icon={ScanLine} label="连接新电脑" onPress={() => { setMenu(undefined); pair("scan"); }}/>
      </BottomSheet>}
    </>}
    {menu === "hosts" && <Modal visible onRequestClose={() => setMenu(undefined)}>
      <SafeAreaView style={ui.page}>
        <View style={styles.header}>
          <Text style={[ui.title, ui.grow]}>设备管理</Text>
          <IconButton icon={X} label="关闭工作站" onPress={() => setMenu(undefined)}/>
        </View>
        <View style={ui.pad}>
          <MenuItem icon={Film} selected={autoLoad} label="进入审片时自动加载已有预览" onPress={() => toggleAutoLoad?.()}/>
          <Text style={ui.small}>开启后会通过当前网络下载预览，可能消耗移动流量。</Text>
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
  list: { paddingHorizontal: 14, paddingBottom: 20, flexGrow: 1 },
  host: { flexDirection: "row", alignItems: "center", gap: 9, minHeight: 56, paddingHorizontal: 6 },
  dot: {width:7,height:7,borderRadius:4},
  connected: {backgroundColor:theme.ok},
  selected: {backgroundColor:theme.panel,borderRadius:14},
  project: {flexDirection:"row",alignItems:"center",minHeight:54,gap:14,paddingHorizontal:6},
  search: {backgroundColor:theme.panel,borderRadius:26,minHeight:50,paddingLeft:15,paddingRight:5},
});
