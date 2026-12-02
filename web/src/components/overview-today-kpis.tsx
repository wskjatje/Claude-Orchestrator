import { TODAY_KPIS_DESC } from "@/lib/ui-copy";
import { OverviewKpiCard, OverviewSection, OverviewStatLine } from "@/components/overview-ui";

export type TodayKpiItem = {
  label: string;
  value: string;
  caption: string;
  icon: React.ComponentType<{ className?: string }>;
  tint: string;
};

type OverviewTodayKpisProps = {
  kpis: TodayKpiItem[];
};

export function OverviewTodayKpis({ kpis }: OverviewTodayKpisProps) {
  return (
    <OverviewSection title="运行概况" description={TODAY_KPIS_DESC}>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpis.map((k) => (
          <OverviewKpiCard
            key={k.label}
            label={k.label}
            value={k.value}
            caption={k.caption}
            icon={k.icon}
            iconClassName={k.tint}
          />
        ))}
      </div>
      <OverviewStatLine
        items={["消息与会话来自今日统计", "云端费用为 API 用量估算"]}
        className="mt-3"
      />
    </OverviewSection>
  );
}
