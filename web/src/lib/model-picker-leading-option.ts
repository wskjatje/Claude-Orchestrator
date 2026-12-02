import { chatEnabledPoolHint } from "@/lib/model-picker-entries";

export type ModelPickerLeadingOption = {
  value: string;
  label: string;
  hint?: string;
  isSelected: (value: string) => boolean;
  matchesQuery?: (query: string) => boolean;
};

export function buildAutoLeadingOption(
  cloudModels: string[],
  localModels: string[],
  isAuto: (value: string) => boolean,
): ModelPickerLeadingOption {
  const pool = chatEnabledPoolHint(cloudModels, localModels);
  const hint =
    pool === "云+本地"
      ? "改码偏云 · 问答偏本地（可选手选覆盖）"
      : pool === "本地"
        ? "仅本地"
        : pool === "云端"
          ? "仅云端"
          : pool;
  return {
    value: "auto",
    label: "Auto",
    hint,
    isSelected: isAuto,
    matchesQuery: (q) => "auto".includes(q),
  };
}

export function buildInheritLeadingOption(
  isInherit: (value: string) => boolean,
): ModelPickerLeadingOption {
  return {
    value: "inherit",
    label: "inherit",
    hint: "跟随聊天",
    isSelected: isInherit,
    matchesQuery: (q) => "inherit".includes(q) || "跟随".includes(q) || "聊天".includes(q),
  };
}
