import { AppState, Platform } from "react-native";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { openNotice } from "@ave/protocol";
import { HashSchema, IdSchema, type Subscription } from "@ave/contracts";
import { receive } from "./secrets.js";

const task = "ave-review-inbox-v2";
const channel = "ave-reviews";
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false,
  }),
});

TaskManager.defineTask<Notifications.NotificationTaskPayload>(task, async ({ data, error }) => {
  if (error || !data || !("data" in data)) return;
  try {
    const raw = data.data;
    const payload = raw.dataString ? JSON.parse(raw.dataString) : raw;
    const sealed = payload.ave;
    if (typeof sealed?.recipient !== "string") return;
    await receive(sealed.recipient, async item => {
      const notice = openNotice(item.key, sealed, item.last);
      if (AppState.currentState !== "active") {
        await Notifications.scheduleNotificationAsync({
          identifier: "ave-" + sealed.recipient.slice(0, 16) + "-" + notice.seq,
          content: { title: notice.title, body: notice.body, data: { work: item.host, project: notice.project } },
          trigger: Platform.OS === "android" ? { channelId: channel } : null,
        });
      }
      return notice.seq;
    });
    return Notifications.BackgroundNotificationTaskResult.NewData;
  } catch {
    return Notifications.BackgroundNotificationTaskResult.NoData;
  }
});

export async function register(): Promise<Omit<Subscription, "key">> {
  const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
  if (!projectId) throw new Error("当前安装包未配置推送项目。可保持应用打开接收进度。");
  if (Platform.OS === "android") await Notifications.setNotificationChannelAsync(channel, {
    name: "审片与审批", importance: Notifications.AndroidImportance.HIGH,
  });
  if (!(await Notifications.requestPermissionsAsync()).granted) throw new Error("请在系统设置允许通知");
  if (!await TaskManager.isTaskRegisteredAsync(task)) await Notifications.registerTaskAsync(task);
  const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
  return { to: data, platform: Platform.OS === "ios" ? "ios" : "android" };
}

export function destination(response: Notifications.NotificationResponse | null) {
  const data = response?.notification.request.content.data;
  const key = HashSchema.safeParse(data?.work);
  const project = IdSchema.safeParse(data?.project);
  if (key.success && project.success) return { key: key.data, project: project.data };
}
