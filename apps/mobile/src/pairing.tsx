import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { ScanLine } from "lucide-react-native";
import Svg, { Circle, Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { Button } from "./controls.js";
import type { Fleet } from "./fleet.js";
import { BottomSheet } from "./surface.js";
import { theme, ui } from "./theme.js";

type Method = "scan" | "code";

// The same frame appears on both displays, with the playhead at the same offset.
function Frame() {
  return <G>
    <Rect width="160" height="90" rx="4" fill="url(#sky)"/>
    <Circle cx="103" cy="54" r="15" fill="#ffe4bf"/>
    <Path d="M0 39 L22 50 36 46 77 67 91 64 102 67 137 48 160 43 V90 H0Z" fill="#676887"/>
    <Path d="M0 51 L17 58 39 60 80 77 123 65 144 56 160 52 V90 H0Z" fill="#333d5a"/>
    <Path d="M0 61 Q35 69 59 80 L96 79 135 68 160 65 V90 H0Z" fill="#192233"/>
    <Path d="M10 81 H150" stroke="#ffffff55" strokeWidth="1.5"/>
    <Path d="M10 81 H70" stroke="#f7f9ff" strokeWidth="1.5"/>
    <Circle cx="70" cy="81" r="2.4" fill="#fff"/>
  </G>;
}

function PairingArt() {
  return <View style={styles.art} accessible={false}>
    <Svg width="100%" height="100%" viewBox="0 0 288 180">
      <Defs>
        <LinearGradient id="sky" x1="0%" y1="0%" x2="12%" y2="100%">
          <Stop offset="0" stopColor="#476a9e"/>
          <Stop offset=".38" stopColor="#a0b6de"/>
          <Stop offset=".72" stopColor="#eeb6a5"/>
          <Stop offset="1" stopColor="#e3a16f"/>
        </LinearGradient>
      </Defs>
      <Rect x="26" y="19" width="210" height="126" rx="10" fill={theme.panel} stroke="#636975"/>
      <G transform="translate(35 27) scale(1.2)"><Frame/></G>
      <Path d="M12 142 H250 Q248 150 236 150 H26 Q14 150 12 142Z" fill="#43474e"/>
      <Rect x="198" y="52" width="64" height="118" rx="12" fill={theme.background} stroke="#878e9b" strokeWidth="1.5"/>
      <Rect x="222" y="58" width="16" height="3" rx="1.5" fill={theme.line}/>
      <G transform="translate(202 77) scale(.35)"><Frame/></G>
      <Path d="M206 119 H242 M206 125 H228" stroke="#535962" strokeWidth="2.5" strokeLinecap="round"/>
      <Rect x="205" y="141" width="50" height="14" rx="7" fill={theme.raised}/>
      <Circle cx="248" cy="148" r="4" fill={theme.accent}/>
    </Svg>
  </View>;
}

export function Welcome({ pair }: { pair(method: Method): void }) {
  return <ScrollView contentContainerStyle={styles.welcome}>
    <View style={styles.intro}>
      <PairingArt/>
      <Text accessibilityRole="header" style={styles.title}>连接剪辑工作站</Text>
      <Text style={styles.help}>在电脑端 AVE 的「手机与设备」中{"\n"}生成配对码，即可在手机上审片。</Text>
    </View>
    <View style={styles.actions}>
      <Button kind="primary" icon={ScanLine} onPress={() => pair("scan")}>扫描配对码</Button>
      <Button kind="link" onPress={() => pair("code")}>手动输入配对码</Button>
    </View>
  </ScrollView>;
}

export function Pair({ fleet, close, method }: { fleet: Fleet; close(): void; method: Method }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState<string>(Platform.OS === "ios" ? "iPhone" : "Android");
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

  return <BottomSheet title={scan ? "扫描配对码" : "手动配对"} close={close} locked={pending}>
    <Text style={ui.small}>请在电脑端「手机与设备」中生成一次性配对码。</Text>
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
  intro: { flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 14, paddingBottom: 42 },
  art: { width: "85%", maxWidth: 304, aspectRatio: 1.6, marginBottom: 16 },
  title: { color: theme.ink, fontWeight: "600", fontSize: 26, lineHeight: 36 },
  help: { color: theme.secondary, fontSize: 15, lineHeight: 24, textAlign: "center", maxWidth: 300 },
  actions: { gap: 8, width: "100%", maxWidth: 420 },
  form: { gap: 12, paddingTop: 12 },
  camera: { alignSelf: "center", width: "100%", maxWidth: 340, aspectRatio: 1, overflow: "hidden",
    borderRadius: 18, backgroundColor: theme.picture, justifyContent: "center" },
});
