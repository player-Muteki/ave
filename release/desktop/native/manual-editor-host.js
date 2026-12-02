// The editor owns its draft. The AVE parent only controls playback when hiding it.
window.addEventListener("message", (event) => {
  if (
    event.source === window.parent &&
    event.origin === "null" &&
    event.data?.type === "ave:pause-editor"
  ) {
    void window.filmcraft?.request("ui.playback", { action: "stop" }).catch(console.error);
  }
});
