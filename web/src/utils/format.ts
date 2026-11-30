export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeTime(ms: number | null | undefined): string {
  if (!ms) return "从未";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? "前" : "后";
  if (abs < 60_000) return "刚刚";
  if (abs < 3_600_000) return `${Math.floor(abs / 60_000)} 分钟${suffix}`;
  if (abs < 86_400_000) return `${Math.floor(abs / 3_600_000)} 小时${suffix}`;
  return `${Math.floor(abs / 86_400_000)} 天${suffix}`;
}

export function formatExpiryCountdown(expiresAt: number): string {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) return "即将过期";
  const hours = Math.floor(remaining / 3_600_000);
  if (hours < 24) return `剩余 ${Math.max(1, hours)} 小时`;
  const days = Math.floor(hours / 24);
  return `剩余 ${days} 天`;
}

export function formatUserLabel(openId: string, name: string | null | undefined): string {
  return name ? `${name} (${openId})` : openId;
}
