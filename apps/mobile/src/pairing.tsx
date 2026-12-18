import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Monitor, QrCode, ScanLine } from "lucide-react-native";
import { Button } from "./controls.js";
import type { Fleet } from "./fleet.js";
import { BottomSheet } from "./surface.js";
import { theme, ui } from "./theme.js";

type Method = "scan" | "code";

export function Welcome({ pair }: { pair(method: Method): void }) {
  return <ScrollView contentContainerStyle={styles.welcome}>
    <View style={styles.intro}>
      <Image source={require("./assets/ave.png")} style={styles.logo} accessibilityLabel="AVE"/>
      <Text accessibilityRole="header" style={styles.title}>连接你的电脑</Text>
      <Text style={styles.help}>在手机上看片、提修改意见、接收成片。</Text>
      <View style={styles.steps}>
        <View style={styles.step}>
          <Monitor size={21} color={theme.secondary}/>
          <Text style={[ui.text, ui.grow]}>打开电脑上的 AVE，进入「手机与设备」</Text>
        </View>
        <View style={styles.step}>
          <QrCode size={21} color={theme.secondary}/>
          <Text style={[ui.text, ui.grow]}>点击「生成配对码」，用这台手机扫码</Text>
        </View>
      </View>
    </View>
    <View style={styles.actions}>
      <Button kind="primary" icon={ScanLine} onPress={() => pair("scan")}>扫码连接</Button>
      <Button kind="link" onPress={() => pair("code")}>手动输入配对码</Button>
    </View>
  </ScrollView>;
}

export function Pair({ fleet, close, method }: { fleet: Fleet; close(): void; method: Method }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("Android");
  const [error, setError] = useState("");
  const [camera, request] = useCameraPermissions();
  const [scan, setScan] = useState(method === "scan");
  const [pending, setPending] = useState(false);
  const reading = useRef(false);
  const requested = useRef(false);
  useEffect(() => {
    if (!scan || !camera || camera.granted || requested.current) return;
    requested.current = true;
    void request().then(result => {
      if (result.granted) return;
      setError("相机未获授权，请粘贴配对码或在系统设置中允许访问相机。");
      setScan(false);
    }).catch(() => {
      setError("暂时无法打开相机，请粘贴配对码。");
      setScan(false);
    });
  }, [scan, camera, request]);

  async function connect(value: string) {
    if (reading.current) return;
    reading.current = true;
    setPending(true); setError("");
    try {
      await fleet.add(value.trim(), name.trim() || "我的手机");
      close();
    } catch (error) {
      setError(error instanceof Error ? error.message : "配对失败，请重新扫码");
      setScan(false);
    } finally { reading.current = false; setPending(false); }
  }

  return <BottomSheet title={scan ? "扫描电脑上的二维码" : "手动配对"} close={close} locked={pending}>
    <Text style={ui.small}>配对码在电脑端「手机与设备」中生成，2 分钟内有效。</Text>
    <View style={styles.form}>
      <Text style={ui.small}>手机名称</Text>
      <TextInput style={ui.input} accessibilityLabel="手机名称" editable={!pending}
        value={name} onChangeText={setName} maxLength={100}/>
      {pending ? <View style={ui.row}>
        <ActivityIndicator color={theme.accent}/><Text style={ui.text}>正在连接工作站…</Text>
      </View> : scan ? <View style={styles.camera}>
        {camera?.granted ? <CameraView style={StyleSheet.absoluteFill} facing="back"
          onMountError={() => { setError("相机启动失败，请粘贴配对码。"); setScan(false); }}
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={result => void connect(result.data)}/> : <ActivityIndicator color={theme.accent}/>}
      </View> : <>
        <Text style={ui.small}>一次性配对码</Text>
        <TextInput style={ui.input} accessibilityLabel="一次性配对码" secureTextEntry value={code}
          placeholderTextColor={theme.secondary} placeholder="粘贴配对码" autoCapitalize="none"
          autoCorrect={false} maxLength={8192} onChangeText={setCode}/>
        <Button kind="primary" disabled={!code.trim()} onPress={() => void connect(code)}>连接</Button>
      </>}
      {!!error && <Text accessibilityRole="alert" style={ui.error}>{error}</Text>}
      {!pending && <Button kind="link" onPress={() => {
        requested.current = false;
        setError("");
        setScan(!scan);
      }}>{scan ? "手动输入配对码" : "扫描二维码"}</Button>}
    </View>
  </BottomSheet>;
}

const styles = StyleSheet.create({
  welcome: { flexGrow: 1, justifyContent: "space-between", alignItems: "center", padding: 24 },
  intro: { width: "100%", maxWidth: 420, flexGrow: 1, justifyContent: "center", gap: 10, paddingBottom: 48 },
  logo: { width: 64, height: 64, marginBottom: 16 },
  title: { color: theme.ink, fontWeight: "600", fontSize: 29, lineHeight: 40 },
  help: { color: theme.secondary, fontSize: 15, lineHeight: 24 },
  steps: { gap: 20, marginTop: 32 },
  step: { flexDirection: "row", gap: 14, alignItems: "center" },
  actions: { gap: 8, width: "100%", maxWidth: 420 },
  form: { gap: 12, paddingTop: 12 },
  camera: { alignSelf: "center", width: "100%", maxWidth: 340, aspectRatio: 1, overflow: "hidden",
    borderRadius: 18, backgroundColor: theme.picture, justifyContent: "center" },
});
