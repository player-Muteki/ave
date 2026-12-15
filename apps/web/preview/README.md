# AVE 浏览器交互预览

在仓库根目录首次运行 `npm --prefix apps/web/preview install`，然后运行 `npm run dev`，用浏览器打开终端显示的本地地址。

- 工作台直接加载 `apps/web/src/index.tsx` 和同目录的组件、样式。保存样式会热更新，保存脚本会自动重载页面。
- `mock.js` 在页面内模拟项目、对话、版本、任务和设备。刷新即重置，不登录、不上传、不渲染。模拟对话可试「黑白」「暖色」「提亮」「还原」。
- 在「监看」中选择项目和视频，点击或拖框添加批注，可发到该项目已有的对话或新聊天。
- 示例用 MDN 的 [CC0 花朵短片](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4)。将文件保存为本目录的 flower.mp4 后再启动即可离线播放。不要提交媒体文件。
