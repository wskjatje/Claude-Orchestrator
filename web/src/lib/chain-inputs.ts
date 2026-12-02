import type { ChainInputField } from "@/types/desktop";

/**
 * 任务链运行输入（前端侧）：
 * - 字段元数据由每条链自己声明，代码里不预设任何业务字段；
 * - 服务端执行时把步骤 instruction 里的 {key} 替换为本次输入值；
 * - 这里只负责编辑/校验/默认值，规则与 server/chain-inputs.cjs 保持一致。
 */

const KEY_RE = /^[A-Za-z_][\w-]*$/;

export type ChainInputValues = Record<string, string>;

export function emptyChainInputField(): ChainInputField {
  return { key: "", label: "", required: false, default: "" };
}

export function normalizeChainInputSchema(raw: unknown): ChainInputField[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const fields: ChainInputField[] = [];
  for (const item of raw) {
    const row = (item ?? {}) as Partial<ChainInputField>;
    const key = String(row.key ?? "").trim();
    if (!KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);
    fields.push({
      key,
      label: String(row.label ?? "").trim() || key,
      required: Boolean(row.required),
      default: row.default == null ? "" : String(row.default),
    });
  }
  return fields;
}

/** 供保存前校验：返回第一条不合法的字段说明；合法返回 null。 */
export function validateChainInputSchema(schema: ChainInputField[]): string | null {
  const keys = new Set<string>();
  for (const field of schema) {
    const key = field.key.trim();
    if (!key) return "运行输入的字段名不能为空";
    if (!KEY_RE.test(key)) {
      return `字段名「${key}」只能用字母、数字、下划线或连字符，且不能以数字开头`;
    }
    if (keys.has(key)) return `字段名「${key}」重复`;
    keys.add(key);
  }
  return null;
}

export function chainInputPlaceholder(field: ChainInputField): string {
  return `{${field.key}}`;
}

export function resolveChainInputs(
  schema: ChainInputField[],
  provided?: ChainInputValues | null,
): { ok: boolean; values: ChainInputValues; missing: string[] } {
  const fields = normalizeChainInputSchema(schema);
  const src = provided ?? {};
  const values: ChainInputValues = {};
  const missing: string[] = [];
  for (const field of fields) {
    const given = String(src[field.key] ?? "").trim();
    const value = given || field.default;
    if (value) values[field.key] = value;
    if (field.required && !value) missing.push(field.key);
  }
  return { ok: missing.length === 0, values, missing };
}

/**
 * 聊天内快捷输入映射：完全由链声明的 schema 决定，不预设字段名。
 * - 只有一个字段：内联文本直接填入；
 * - 多个字段但恰好一个必填：填入该必填字段；
 * - 其余情况返回 null，引导用户到任务链页填写。
 */
export function pickChatTaskFieldKey(schema: ChainInputField[]): string | null {
  const fields = normalizeChainInputSchema(schema);
  if (!fields.length) return null;
  if (fields.length === 1) return fields[0].key;
  const required = fields.filter((field) => field.required);
  return required.length === 1 ? required[0].key : null;
}
