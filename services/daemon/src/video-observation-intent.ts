const viewCommand = /^\/看画面(?:\s+|$)/u;
const optOut = [
  /(?:不要|不用|无需|不许|禁止|别|不必)\s*(?:再)?\s*(?:看|查看|观察|读取|分析|发送|上传|外发|传给模型)[^，。！？,!?\n]{0,12}(?:画面|图像|图片|视频帧|预览帧|截图|视频)/u,
  /(?:不要|不许|禁止|别)(?:把|将)[^，。！？,!?\n]{0,12}(?:画面|图像|图片|预览帧|视频帧|截图|视频)[^，。！？,!?\n]{0,8}(?:发|传)/u,
  /(?:只|仅)(?:需要|要|用|根据|依据|看|读|查|查询|分析|输出|返回|告诉我|检查|获取|听)*\s*(?:元数据|分析数据|帧率|分辨率|时长|音[轨频]|声音|原声|字幕)/u,
  /\b(?:(?:do not|don't|never)\s+(?:send|share|upload|inspect|view|look at)\s+(?:the |any )?(?:images?|frames?|footage|video)|(?:metadata|audio|transcript)[ -]only|only\s+(?:use|read|inspect|report)\s+(?:the )?(?:metadata|audio|transcript))\b/i,
];
const visualQuestions = [
  // Scene/action questions with an explicit video or selection as the subject.
  /(?:视频|画面|镜头|选区|片段|素材|这段|这[一两二三四五六七八九十几\d.]+秒)[^，。！？,!?\n]{0,20}(?:发生了?什么|发生了?啥|有什么|有谁|画了什么|拍[的了]?(?:是)?什么|讲[的了]?(?:是)?什么|在(?:做|干)什么|是什么(?:内容|颜色)|是什么样|看到了?什么)/u,
  /(?:看(?:不[到见]|得[到见]|[到见]|得清)?|看看|看一下|观察|描述|辨认|概括|总结)[^，。！？,!?\n]{0,10}(?:选区(?:里的)?画面|视频(?:里|中)?的?内容|画面(?:里|中)?的?内容|实际画面)/u,
  /(?:看看|看一下|看一眼|观察|描述|概括|总结|看不[到见]|看得[到见]|能(?:不能)?看[到见])\s*(?:当前|这个|这段|选中(?:的)?|实际(?:的)?|视频(?:里|中)(?:的)?)?\s*(?:画面|视频)(?:[呢吗么啊呀了？！?,，。！\s]|$)/u,
  /(?:人物|这个人|他|她)(?:正?在|正在)(?:做|干)什么|(?:主色|画面颜色|主体颜色)是?什么|^(?:这里|这儿)?发生了?什么[？！?。\s]*$/u,
  /\b(?:what(?:'s| is| was)?\s+(?:happening|going on|visible|shown)\b|what happened\b|what (?:can|do|did) you see\b|(?:describe|summarize|inspect|look at|can(?:not|'t)? (?:you )?see) (?:the |this |these |selected |actual )*(?:scene|video|footage|frames?|clip|image)\b|what colou?r\b)/i,
];
const metadataQuestion = /(?:画面|视频|片段|素材)(?:里|中|的|是|有什么|多少|什么|有几|是否有|有没有|支持)*\s*(?:帧率|分辨率|时长|编码|格式|元数据|音轨|声音|声道|采样率|镜头切点)|\b(?:frame rate|resolution|codec|bitrate|sample rate)\b/i;
const repeatQuestion = /^(?:那|请|你|现在|麻烦|帮我|再|重新|仔细|好好|能|能不能|可以|能否)*\s*(?:看看|看一下|看一眼|看清楚|看[到见]|看得[到见])(?:了|了吗|了没|吗|呢|吧|嘛|没)?[？?！!。\s]*$/u;

/** Only the current operator prompt and recent prompts from the same conversation count as intent. */
export function videoObservationIntent(instruction: string, history: readonly { prompt: string }[] = []) {
  const text = instruction.normalize("NFKC").trim();
  const command = viewCommand.exec(text);
  const question = command ? text.slice(command[0].length).trim() : text;
  if (optOut.some(pattern => pattern.test(question))) return "forbidden";
  if (command) return "requested";
  const isVisual = (q: string) => !metadataQuestion.test(q) && visualQuestions.some(pattern => pattern.test(q));
  if (isVisual(question)) return "requested";
  if (repeatQuestion.test(question)) {
    for (let index = history.length - 1; index >= 0; index--) {
      // Existing histories can have a daemon-built selection preamble ahead of the user's words.
      const saved = history[index]!.prompt;
      const prior = saved.startsWith("当前选中素材 ID：") ? saved.slice(saved.indexOf("\n\n") + 2) : saved;
      if (repeatQuestion.test(prior)) continue;
      if (!optOut.some(pattern => pattern.test(prior)) && (viewCommand.test(prior) || isVisual(prior))) return "requested";
      break;
    }
  }
  return "unspecified";
}
