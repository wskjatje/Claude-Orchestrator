import { Activity, Sparkles, Clock, BarChart3 } from "lucide-react";

import type { TodayKpiItem } from "@/components/overview-today-kpis";

export const todayKpiIcons = {
  messages: Activity,
  cost: BarChart3,
  model: Sparkles,
  tasks: Clock,
} as const;

export function buildDesktopTodayKpis(input: {
  msgTotal: number;
  sessionsInRange: number;
  todayCost: string;
  todayTokenHint: string;
  modelId: string;
  modelCaption: string;
  modelPricing: string;
  modelUsage: string;
  taskEnabled: number;
  taskTotal: number;
}): TodayKpiItem[] {
  const modelCaptionLine = [input.modelCaption, input.modelPricing, input.modelUsage]
    .filter(Boolean)
    .join(" · ");
  return [
    {
      label: "聊天消息",
      value: String(input.msgTotal),
      caption: `${input.sessionsInRange} 个会话（今日）`,
      icon: todayKpiIcons.messages,
      tint: "text-info",
    },
    {
      label: "今日费用",
      value: input.todayCost,
      caption: input.todayTokenHint || "云端 API 估算",
      icon: todayKpiIcons.cost,
      tint: "text-primary",
    },
    {
      label: "当前模型",
      value: input.modelId
        ? input.modelId.slice(0, 18) + (input.modelId.length > 18 ? "…" : "")
        : "—",
      caption: modelCaptionLine,
      icon: todayKpiIcons.model,
      tint: "text-warning",
    },
    {
      label: "定时任务",
      value: `${input.taskEnabled}/${input.taskTotal}`,
      caption: `${input.taskEnabled} 个启用`,
      icon: todayKpiIcons.tasks,
      tint: "text-success",
    },
  ];
}
