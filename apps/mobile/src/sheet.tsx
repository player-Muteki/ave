import { useState } from "react";
import { Image, Modal, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { ReviewEvidence } from "@ave/client-sdk";
import { Button } from "./controls.js";
import { theme, ui } from "./theme.js";

export type OpenSheet = { evidence: ReviewEvidence; uri: string };

export function Sheet({ value, close, jump }: {
  value: OpenSheet; close(): void; jump?: (frame: number) => void;
}) {
  const [error, setError] = useState(false);
  const { frames } = value.evidence;
  return <Modal visible onRequestClose={close} supportedOrientations={["portrait", "landscape"]}>
    <SafeAreaView style={[ui.page, { backgroundColor: theme.picture }]}>
      <View style={ui.bar}>
        <Text style={[ui.heading, ui.grow]}>自审拼图 · {frames.length} 帧</Text>
        <Button kind="link" onPress={close}>关闭</Button>
      </View>
      {error ? <View style={ui.center}><Text style={ui.warning}>无法解码拼图，请重新加载</Text></View>
        : <Image style={ui.grow} resizeMode="contain" resizeMethod="resize" source={{ uri: value.uri }}
            accessibilityLabel={"按时间顺序排列的自审画面，帧号 " + frames.join("、")} onError={() => setError(true)}/>}
      <View style={ui.pad}>
        <Text style={ui.small}>{jump ? "从左到右、从上到下排列，点帧号定位成片" : "历史记录，按画面顺序显示帧号"}</Text>
        <ScrollView horizontal contentContainerStyle={ui.row}>
          {frames.map(frame => jump
            ? <Button key={frame} onPress={() => { close(); jump(frame); }}>{"#" + frame}</Button>
            : <Text style={ui.mono} key={frame}>#{frame}</Text>)}
        </ScrollView>
      </View>
    </SafeAreaView>
  </Modal>;
}
