import type { ExpoConfig } from "expo/config";
import { resolve } from "node:path";

const projectId = process.env.AVE_EAS_PROJECT_ID;
const googleServices = process.env.AVE_ANDROID_GOOGLE_SERVICES;
const config: ExpoConfig = {
  name: "AVE", slug: "ave-review", version: "2.0.0", platforms: ["android"],
  userInterfaceStyle: "dark", backgroundColor: "#121315", orientation: "default",
  icon: "./src/assets/ave.png",
  android: {
    package: "studio.ave.review", allowBackup: false, softwareKeyboardLayoutMode: "resize",
    blockedPermissions: ["android.permission.SYSTEM_ALERT_WINDOW", "android.permission.READ_MEDIA_IMAGES",
      "android.permission.READ_MEDIA_AUDIO", "android.permission.READ_MEDIA_VIDEO"],
    ...(googleServices && { googleServicesFile: resolve(googleServices) }),
  },
  plugins: [
    ["expo-secure-store", { configureAndroidBackup: false }],
    ["expo-audio", { enableBackgroundPlayback: false, enableBackgroundRecording: false }],
    ["expo-camera", { barcodeScannerEnabled: true }],
    "expo-image-picker",
    ["expo-media-library", { granularPermissions: [], isAccessMediaLocationEnabled: false }],
    "expo-notifications",
    // LAN WebSockets carry Noise records. Tokens and media are encrypted before sending.
    ["expo-build-properties", { android: { usesCleartextTraffic: true } }],
    "expo-video",
  ],
  extra: projectId ? { eas: { projectId } } : {},
};

export default config;
