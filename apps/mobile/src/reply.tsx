import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, ToastAndroid, View } from "react-native";
import { Check, Copy } from "lucide-react-native";
import { setStringAsync } from "expo-clipboard";
import type { Token, Tokens } from "marked";
import type { Rate } from "@ave/contracts";
import { parseReply, timestamps, webLink } from "./markdown.js";
import { theme, ui } from "./theme.js";

type Navigation = { rate: Rate; frames: number; jump(frame: number): void };

export function CopyButton({ text, code = false }: { text: string; code?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return <Pressable accessibilityRole="button" accessibilityLabel={code ? "复制代码" : "复制整条回复"}
    style={styles.copy} hitSlop={6} onPress={async () => {
      try {
        if (await setStringAsync(text)) { setCopied(true); return; }
      } catch { /* report below */ }
      ToastAndroid.show("复制失败，请长按选择文字", ToastAndroid.SHORT);
    }}>
    <Icon size={16} color={copied ? theme.ok : theme.secondary}/>
    {(code || copied) && <Text style={ui.small}>{copied ? "已复制" : "复制代码"}</Text>}
  </Pressable>;
}

function inline(tokens: Token[], nav: Navigation, level = 0, linked = false): ReactNode {
  if (level > 16) return tokens.map(t => t.raw).join("");
  return tokens.map((t, i) => {
    const nested = () => inline("tokens" in t ? t.tokens ?? [] : [], nav, level + 1, linked);
    switch (t.type) {
      case "strong": return <Text key={i} style={styles.bold}>{nested()}</Text>;
      case "em": return <Text key={i} style={{fontStyle:"italic"}}>{nested()}</Text>;
      case "del": return <Text key={i} style={{textDecorationLine:"line-through"}}>{nested()}</Text>;
      case "br": return "\n";
      case "codespan": return <Text key={i} style={styles.inlineCode}>{t.text}</Text>;
      case "link": {
        const href = webLink(t.href);
        if (!href) return nested();
        return <Text key={i} accessibilityRole="link" style={styles.link}
          onPress={() => void Linking.openURL(href).catch(() => ToastAndroid.show("无法打开链接", ToastAndroid.SHORT))}>
          {inline(t.tokens ?? [], nav, level + 1, true)}
        </Text>;
      }
      case "image": return t.text || "图片";
      case "text":
        if (t.tokens) return nested();
        if (linked || !nav.frames) return t.text;
        return timestamps(t.text, nav.rate, nav.frames).map(({text, frame}, j) =>
          frame === undefined ? text : <Text key={i+"-"+j} style={styles.time} accessibilityRole="link"
            accessibilityLabel={"审片定位到 " + text} onPress={() => nav.jump(frame)}>{text}</Text>);
      default: return "text" in t ? t.text : t.raw;
    }
  });
}

function Table({ table, nav }: { table: Tokens.Table; nav: Navigation }) {
  const rows = [table.header, ...table.rows];
  const widths = table.header.map((_, c) => rows.reduce((width, row) =>
    Math.max(width, Math.min(240, 26 + row[c].text.length * 14)), 110));
  return <ScrollView horizontal nestedScrollEnabled style={styles.table}>
    <View>{rows.map((row, r) => <View key={r} style={[styles.row, !r && styles.head]}>
      {row.map((cell, c) => <Text selectable key={c} style={[styles.body, styles.cell, !r && styles.bold,
        { width: widths[c], textAlign: cell.align ?? "left" }]}>{inline(cell.tokens, nav)}</Text>)}
    </View>)}</View>
  </ScrollView>;
}

function blocks(tokens: Token[], nav: Navigation, level = 0): ReactNode {
  if (level > 12) return <Text selectable style={styles.body}>{tokens.map(t => t.raw).join("")}</Text>;
  return tokens.map((t, i) => {
    switch (t.type) {
      case "def": case "space": return null;
      case "hr": return <View key={i} style={styles.rule}/>;
      case "code": return <View key={i} style={styles.code}>
        <View style={[ui.row, styles.head, {paddingHorizontal:14}]}>
          <Text style={[ui.small,ui.grow]} numberOfLines={1}>{t.lang || "代码"}</Text>
          <CopyButton code text={t.text}/>
        </View>
        <ScrollView nestedScrollEnabled horizontal><Text selectable style={styles.source}>{t.text}</Text></ScrollView>
      </View>;
      case "table": return <Table key={i} table={t as Tokens.Table} nav={nav}/>;
      case "blockquote": return <View key={i} style={styles.quote}>{blocks(t.tokens ?? [], nav, level+1)}</View>;
      case "list": return <View key={i} style={styles.items}>
        {t.items.map((item: Tokens.ListItem, n: number) => <View key={n} style={styles.row}>
          <Text style={[styles.body, styles.marker]}>{item.task ? item.checked ? "☑" : "☐" : t.ordered ? Number(t.start)+n+"." : "•"}</Text>
          <View style={[ui.grow, styles.items]}>{blocks(item.tokens.filter(v => v.type !== "checkbox"), nav, level+1)}</View>
        </View>)}
      </View>;
      case "heading": return <Text selectable key={i} style={[styles.bold, styles.heading,
        {fontSize: t.depth === 1 ? 23 : t.depth === 2 ? 20 : 18}]}>{inline(t.tokens ?? [], nav)}</Text>;
      default: return <Text selectable key={i} style={styles.body}>{"tokens" in t && t.tokens ? inline(t.tokens, nav) : "text" in t ? t.text : t.raw}</Text>;
    }
  });
}

export const Reply = memo(function Reply({text, running, jump, frames, rate}: Navigation & {text:string; running:boolean}) {
  const deferred = useDeferredValue(text);
  const source = running ? deferred : text;
  const seek = useRef(jump);
  useEffect(() => { seek.current = jump; }, [jump]);
  const content = useMemo(() => blocks(parseReply(source), {
    frames, rate, jump: frame => seek.current(frame),
  }), [source, frames, rate.num, rate.den]);
  return <View style={{gap:12}}>
    {content}
    {!running && <CopyButton text={text}/>}
  </View>;
});

const styles = StyleSheet.create({
  body: {fontSize:16, lineHeight:26, color:theme.ink},
  bold: {fontWeight:"700"},
  heading: {lineHeight:31, marginTop:5, color:theme.ink},
  row: {flexDirection:"row"},
  items: {gap:7},
  marker: {minWidth:22, paddingRight:7},
  link: {color:"#a7ccff", textDecorationLine:"underline"},
  time: {color:"#a7ccff", fontVariant:["tabular-nums"], fontWeight:"500"},
  rule: {height:1, backgroundColor:theme.line, marginVertical:4},
  quote: {borderLeftWidth:3, borderColor:theme.secondary, paddingLeft:13, gap:8},
  inlineCode: {fontFamily:"monospace", fontSize:14, backgroundColor:theme.raised},
  code: {backgroundColor:theme.picture, borderRadius:14, overflow:"hidden"},
  source: {fontFamily:"monospace", fontSize:14, lineHeight:22, color:theme.ink, padding:14},
  table: {borderRadius:10, borderWidth:1, borderColor:theme.line},
  head: {backgroundColor:theme.panel},
  cell: {padding:10, fontSize:15, lineHeight:23, borderBottomWidth:StyleSheet.hairlineWidth,borderColor:theme.line},
  copy: {flexDirection:"row", alignItems:"center", alignSelf:"flex-start", minHeight:40, minWidth:40, gap:6},
});
