/** Summary that must be confirmed before the native workstation closes. */
export function nativeCloseReason(active, transferring) {
  const reasons = active ? [
    active.jobs && `${active.jobs} 项后台任务`,
    active.approvals && `${active.approvals} 项待审批`,
    active.turns && `${active.turns} 轮未结束的对话`,
    active.phones && `${active.phones} 台手机在线`,
  ] : ["无法确认后台任务状态"];
  if (transferring) reasons.push("正在传输文件");
  return reasons.filter(Boolean).join("，");
}
