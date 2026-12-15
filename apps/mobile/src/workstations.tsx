import { useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import type { ProjectRow } from "@ave/contracts";
import { Button, Status, type Run } from "./controls.js";
import type { Fleet, HostRow } from "./fleet.js";
import { overview } from "./home.js";
import { register } from "./notifications.js";
import { theme, ui } from "./theme.js";

type Row = { host: HostRow; key: string; project?: ProjectRow; more?: boolean };
type OpenProject = (key: string, id: string) => void;

function Pair({ fleet, close }: { fleet: Fleet; close(): void }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState<string>(Platform.OS === "ios" ? "iPhone" : "Android");
  const [error, setError] = useState("");
  const [camera, request] = useCameraPermissions();
  const [scan, setScan] = useState(false);
  const [pending, setPending] = useState(false);
  const reading = useRef(false);
  async function connect(value: string) {
    if (reading.current) return;
    reading.current = true;
    setPending(true); setScan(false); setError("");
    try {
      await fleet.add(value.trim(), name.trim() || "我的手机");
      setCode(""); close();
    } catch (error) {
      setError(error instanceof Error ? error.message : "配对失败，请重新扫码");
    } finally { reading.current = false; setPending(false); }
  }
  async function start() {
    try {
      const allowed = camera?.granted || (await request()).granted;
      setError(allowed ? "" : "相机未获授权，可以粘贴配对码。");
      setScan(allowed);
    } catch { setError("暂时无法打开相机"); }
  }
  return <Modal presentationStyle="pageSheet" visible onRequestClose={() => { if (!pending) close(); }}>
    <SafeAreaView style={ui.page}>
      <View style={ui.bar}>
        <Text style={[ui.title, ui.grow]}>配对工作站</Text>
        <Button kind="link" disabled={pending} onPress={close}>取消</Button>
      </View>
      <KeyboardAvoidingView style={ui.grow} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.pad}>
          <Text style={ui.text}>在电脑端打开「手机与设备」，生成一次性配对码。</Text>
          <Text style={ui.small}>手机名称</Text>
          <TextInput style={ui.input} accessibilityLabel="手机名称" editable={!pending}
            value={name} onChangeText={setName} maxLength={100}/>
          {scan ? <>
            <CameraView style={ui.camera} facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={result => { void connect(result.data); }}/>
            <Button onPress={() => setScan(false)}>关闭相机</Button>
          </> : <>
            <Button kind="primary" disabled={pending} onPress={() => void start()}>扫描二维码</Button>
            <Text style={ui.small}>或粘贴一次性配对码</Text>
            <TextInput style={ui.input} accessibilityLabel="一次性配对码" secureTextEntry value={code}
              autoCapitalize="none" autoCorrect={false} maxLength={8192} onChangeText={setCode} editable={!pending}/>
            <Button disabled={!code.trim() || pending} onPress={() => void connect(code)}>
              {pending ? "正在验证…" : "连接"}
            </Button>
          </>}
          {!!error && <Text accessibilityRole="alert" style={ui.error}>{error}</Text>}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  </Modal>;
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
  return <View style={ui.panel}>
    <Pressable style={ui.row} hitSlop={8} accessibilityRole="button" accessibilityState={{ expanded: show }}
      onPress={() => toggle(!show)}>
      <View style={ui.grow}>
        <Text style={ui.heading}>{host.name}</Text>
        <Text style={ui.small}>{host.role === "operator" ? "可操作" : "只读"} · {host.problem || (host.connected ? "已连接" : "连接中")}</Text>
      </View>
      <Text style={[ui.small, { color: theme.accent }]}>{show ? "收起" : "连接选项"}</Text>
    </Pressable>
    {show && <>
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
    </>}
    {!!host.library.error && <Text style={ui.error}>{host.library.error}</Text>}
    {!host.library.rows.length && host.library.loaded && <Text style={ui.small}>这台工作站还没有项目</Text>}
  </View>;
}

export function Workstations({ hosts, fleet, run, open, loading }: {
  hosts: HostRow[]; fleet: Fleet; run: Run; open: OpenProject; loading: boolean;
}) {
  const [pairing, pair] = useState(false);
  const rows: Row[] = hosts.flatMap(host => [
    { host, key: host.key }, ...host.library.rows.map(project => ({ host, project, key: host.key + project.id })),
    ...(host.library.moreRows ? [{ host, key: host.key + "-more", more: true }] : []),
  ]);
  return <>
    <View style={ui.bar}>
      <View style={[ui.row, ui.grow]}>
        <Text style={ui.brand}>AVE</Text>
        <Text style={ui.small}>审片</Text>
      </View>
      {hosts.length > 0 && <Button kind="link" onPress={() => pair(true)}>配对工作站</Button>}
    </View>
    {loading && !hosts.length ? <View style={ui.center}><ActivityIndicator color={theme.accent}/></View>
      : !hosts.length ? <View style={ui.center}>
        <Text accessibilityRole="header" style={[ui.title, ui.emptyTitle]}>连接剪辑工作站</Text>
        <Text style={[ui.small, ui.emptyDescription]}>在电脑端打开「手机与设备」，用手机扫描配对码，随时查看预览和审批请求。</Text>
        <Button kind="primary" onPress={() => pair(true)}>配对工作站</Button>
      </View> : <FlatList data={rows} keyExtractor={row => row.key}
        renderItem={({ item: { host, project, more } }) => {
          if (more) return <Button onPress={() => run(() => fleet.session(host.key).library.more("rows"))}>更多项目</Button>;
          if (!project) return <Station host={host} fleet={fleet} run={run}/>;
          const status = overview(project);
          return <Pressable accessibilityRole="button" style={({ pressed }) => [ui.pad, ui.line, pressed && { backgroundColor: theme.selected }]}
            onPress={() => open(host.key, project.id)}>
            <View style={ui.row}>
              <Text style={[ui.heading, ui.grow]} numberOfLines={2}>{project.name}</Text>
              <Status value={status.value}/>
            </View>
            <Text style={ui.small}>v{project.version} · {status.detail || new Date(project.updatedAt).toLocaleString()}</Text>
          </Pressable>;
        }}/>}
    {pairing && <Pair fleet={fleet} close={() => pair(false)}/>}
  </>;
}
