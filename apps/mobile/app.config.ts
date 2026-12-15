import type { ExpoConfig } from "expo/config";
import { resolve } from "node:path";

const cameraPermission = "扫描工作站配对码或拍摄补充素材。";
const photosPermission = "选择要发送到剪辑工作站的素材。";
const microphonePermission = "口述剪辑意见或拍摄带有声音的素材。";
const projectId = process.env.AVE_EAS_PROJECT_ID;
const googleServices = process.env.AVE_ANDROID_GOOGLE_SERVICES;
const config: ExpoConfig = {
  name: "AVE", slug: "ave-review", version: "2.0.0", platforms: ["android", "ios"],
  userInterfaceStyle: "dark", backgroundColor: "#121315", orientation: "default",
  icon: "./src/assets/ave.png",
  ios: {
    bundleIdentifier: "studio.ave.review", supportsTablet: true,
    infoPlist: {
      NSLocalNetworkUsageDescription: "连接你的剪辑工作站，传输加密的项目状态与审片预览。",
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
    },
  },
  android: {
    package: "studio.ave.review", allowBackup: false, softwareKeyboardLayoutMode: "resize",
    blockedPermissions: ["android.permission.SYSTEM_ALERT_WINDOW", "android.permission.READ_MEDIA_IMAGES",
      "android.permission.READ_MEDIA_AUDIO", "android.permission.READ_MEDIA_VIDEO"],
    ...(googleServices && { googleServicesFile: resolve(googleServices) }),
  },
  plugins: [
    ["expo-secure-store", { configureAndroidBackup: false, faceIDPermission: false }],
    ["expo-audio", { microphonePermission, enableBackgroundPlayback: false, enableBackgroundRecording: false }],
    ["expo-camera", { cameraPermission, microphonePermission, barcodeScannerEnabled: true }],
    ["expo-image-picker", { photosPermission, cameraPermission, microphonePermission }],
    ["expo-media-library", { photosPermission, savePhotosPermission: "将校验通过的成片保存到相册。",
      granularPermissions: [], isAccessMediaLocationEnabled: false }],
    ["expo-notifications", { enableRemoteNotifications: true, enableBackgroundRemoteNotifications: true }],
    // LAN WebSockets carry Noise records. Tokens and media are encrypted before sending.
    ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
    "expo-video",
  ],
  extra: projectId ? { eas: { projectId } } : {},
};

export default config;
