/**
 * CCHP Cloud Pricing Table (CPT) v1 schema types and parser.
 *
 * Source: https://cch-plus.com/pricing/v1/models.json
 * Schema: https://cch-plus.com/pricing/v1/models.schema.json
 *
 * All prices are decimal strings to avoid float ambiguity; the converter
 * (cpt-convert.ts) parses them into per-token numbers for internal billing.
 */

export const CPT_SCHEMA_ID = "cchp.pricing-table/v1";

export type CptChargeUnit =
  | "per_M_characters"
  | "per_M_tokens"
  | "per_M_tokens_per_hour"
  | "per_image"
  | "per_k_calls"
  | "per_request"
  | "per_second";

export interface CptCharge {
  price: string;
  unit: CptChargeUnit;
  currency?: string;
}

export interface CptTrackTrigger {
  kind: "body_matches" | "endpoint_matches" | "header_matches" | "input_tokens_above";
  field?: string;
  header?: string;
  pattern?: string;
  threshold?: number;
  inclusive?: boolean;
}

export interface CptTrack {
  label: string;
  factor: string;
  charge_factors?: Record<string, string>;
  triggers: CptTrackTrigger[];
}

export interface CptPricingVariant {
  provider: string;
  official: boolean;
  source: string;
  provider_model_id?: string;
  region?: string | null;
  charges: Record<string, CptCharge>;
  tracks?: CptTrack[] | null;
  finetune_charges?: Record<string, CptCharge>;
}

export interface CptModelEntry {
  slug: string;
  model_name: string;
  vendor: string;
  display_name: string;
  aliases?: string[];
  family?: string;
  model_type?: string | null;
  intro?: string;
  intro_i18n?: Record<string, string>;
  knowledge_cutoff?: string;
  released_at?: string;
  deprecated?: boolean;
  deprecation_date?: string;
  status?: string;
  docs_url?: string;
  max_input_tokens?: number;
  max_output_tokens?: number;
  capabilities?: Record<string, boolean>;
  modalities?: { input?: string[]; output?: string[] };
  pricing: CptPricingVariant[];
  rate_limits?: { rpm?: number; tpm?: number };
  reasoning_config?: { budget_min?: number; mandatory?: boolean };
  benchmarks?: Record<string, number | null>;
}

export interface CptProviderInfo {
  name: string;
  doc?: string;
  icon?: string;
  icon_mono?: boolean;
}

export interface CptTable {
  schema: typeof CPT_SCHEMA_ID;
  version: string;
  currency: string;
  refreshed_at: string;
  models: CptModelEntry[];
  providers: Record<string, CptProviderInfo>;
  /**
   * 解析阶段发现数据畸形的模型(trim 后的 model_name -> 原因码)。这些模型的报价不完整,
   * 转换器不写入它们,同步时保留数据库原记录,也不记录成功指纹。
   */
  issues?: Record<string, CptModelIssueReason>;
  /**
   * 结构不完整(malformed_model)而未进入 models 的条目的别名(已 trim、去重、去掉原型键与
   * 自身名字)。转换器把它们一并计入失败,保留这些别名行。
   */
  issueAliases?: Record<string, string[]>;
}

export type CptModelIssueReason =
  | "malformed_model"
  | "malformed_variant"
  | "malformed_charge"
  | "malformed_track";

const MAX_ISSUE_ALIASES = 64;

function normalizeIssueAliases(value: unknown, modelName: string): string[] {
  if (!Array.isArray(value)) return [];
  const aliases = new Set<string>();
  for (const alias of value) {
    if (typeof alias !== "string") continue;
    const trimmed = alias.trim();
    if (!trimmed || trimmed === modelName) continue;
    if (trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") continue;
    aliases.add(trimmed);
    if (aliases.size >= MAX_ISSUE_ALIASES) break;
  }
  return [...aliases];
}

export type CptParseResult = { ok: true; data: CptTable } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

/** 校验单条轨道:triggers 必须是对象数组且每项有 kind,factor 必须是字符串 */
function normalizeTrack(value: unknown): CptTrack | null {
  if (!isRecord(value) || typeof value.factor !== "string") return null;
  if (!Array.isArray(value.triggers)) return null;
  if (!value.triggers.every((trigger) => isRecord(trigger) && typeof trigger.kind === "string")) {
    return null;
  }
  // 可选字段序列化成 null 视同未设置
  const track: CptTrack = {
    label: typeof value.label === "string" ? value.label : "",
    factor: value.factor,
    triggers: value.triggers as unknown as CptTrackTrigger[],
  };
  if (value.charge_factors !== undefined && value.charge_factors !== null) {
    if (!isStringRecord(value.charge_factors)) return null;
    track.charge_factors = value.charge_factors;
  }
  return track;
}

/**
 * 校验单个 provider 报价变体。畸形的 charge/轨道逐项丢弃(不中断整表);
 * 变体本身不是对象或缺 provider 时返回 null。
 */
function normalizeVariant(value: unknown): {
  variant: CptPricingVariant | null;
  issue: CptModelIssueReason | null;
} {
  if (!isRecord(value) || typeof value.provider !== "string" || !value.provider.trim()) {
    return { variant: null, issue: "malformed_variant" };
  }
  let issue: CptModelIssueReason | null = null;
  const charges: Record<string, CptCharge> = Object.create(null);
  if (isRecord(value.charges)) {
    for (const [key, charge] of Object.entries(value.charges)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (
        !isRecord(charge) ||
        typeof charge.unit !== "string" ||
        typeof charge.price !== "string" ||
        (charge.currency !== undefined &&
          charge.currency !== null &&
          typeof charge.currency !== "string")
      ) {
        issue ??= "malformed_charge";
        continue;
      }
      // currency: null 视同未设置(回落到表默认币种)
      const normalizedCharge = { ...charge };
      if (normalizedCharge.currency === null) delete normalizedCharge.currency;
      charges[key] = normalizedCharge as unknown as CptCharge;
    }
  } else if (value.charges !== undefined && value.charges !== null) {
    issue ??= "malformed_charge";
  }
  let tracks: CptTrack[] | null = null;
  if (Array.isArray(value.tracks)) {
    tracks = [];
    for (const raw of value.tracks) {
      const track = normalizeTrack(raw);
      if (track) tracks.push(track);
      else issue ??= "malformed_track";
    }
  } else if (value.tracks !== undefined && value.tracks !== null) {
    issue ??= "malformed_track";
  }
  return { variant: { ...(value as unknown as CptPricingVariant), charges, tracks }, issue };
}

/** 判断一个已解析的 JSON 值是否为 CPT v1 价格表(用于上传格式嗅探) */
export function isCptTableLike(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.schema === CPT_SCHEMA_ID && Array.isArray(value.models);
}

/**
 * 解析并校验 CPT v1 价格表 JSON 文本。
 * 只做结构级校验(必填字段/类型),字段内容的健壮性由转换器兜底。
 */
export function parseCptTable(jsonText: string): CptParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `价格表 JSON 解析失败: ${message}` };
  }
  return parseCptTableValue(parsed);
}

/** 同 parseCptTable,但接受已解析的 JSON 值(用于上传路径复用) */
export function parseCptTableValue(parsed: unknown): CptParseResult {
  if (!isRecord(parsed)) {
    return { ok: false, error: "价格表格式无效：根节点不是对象" };
  }

  if (parsed.schema !== CPT_SCHEMA_ID) {
    return {
      ok: false,
      error: `价格表格式无效：schema 不是 ${CPT_SCHEMA_ID}（实际为 ${String(parsed.schema)}）`,
    };
  }

  if (!Array.isArray(parsed.models)) {
    return { ok: false, error: "价格表格式无效：缺少 models 数组" };
  }

  if (!isRecord(parsed.providers)) {
    return { ok: false, error: "价格表格式无效：缺少 providers 字典" };
  }

  const models: CptModelEntry[] = [];
  const issues: Record<string, CptModelIssueReason> = Object.create(null);
  const issueAliases: Record<string, string[]> = Object.create(null);
  for (const entry of parsed.models) {
    if (!isRecord(entry)) continue;
    if (typeof entry.model_name !== "string" || !entry.model_name.trim()) continue;
    const modelName = entry.model_name.trim();
    if (
      typeof entry.slug !== "string" ||
      !entry.slug.trim() ||
      typeof entry.vendor !== "string" ||
      !entry.vendor.trim() ||
      !Array.isArray(entry.pricing)
    ) {
      // 有名字但结构不完整:报告给调用方,保留数据库原记录(含别名)
      issues[modelName] ??= "malformed_model";
      const aliases = normalizeIssueAliases(entry.aliases, modelName);
      if (aliases.length > 0) {
        issueAliases[modelName] = [...new Set([...(issueAliases[modelName] ?? []), ...aliases])];
      }
      continue;
    }
    const pricing: CptPricingVariant[] = [];
    let issue: CptModelIssueReason | null = null;
    for (const raw of entry.pricing) {
      const normalized = normalizeVariant(raw);
      if (normalized.variant) pricing.push(normalized.variant);
      issue ??= normalized.issue;
    }
    if (issue) issues[modelName] ??= issue;
    models.push({ ...(entry as unknown as CptModelEntry), pricing });
  }

  if (models.length === 0) {
    return { ok: false, error: "价格表格式无效：models 为空" };
  }

  const providers: Record<string, CptProviderInfo> = Object.create(null);
  for (const [slug, info] of Object.entries(parsed.providers)) {
    if (slug === "__proto__" || slug === "constructor" || slug === "prototype") continue;
    if (!isRecord(info) || typeof info.name !== "string") continue;
    providers[slug] = info as unknown as CptProviderInfo;
  }

  return {
    ok: true,
    data: {
      schema: CPT_SCHEMA_ID,
      version: typeof parsed.version === "string" ? parsed.version : "",
      currency: typeof parsed.currency === "string" ? parsed.currency : "USD",
      refreshed_at: typeof parsed.refreshed_at === "string" ? parsed.refreshed_at : "",
      models,
      providers,
      ...(Object.keys(issues).length > 0 ? { issues } : {}),
      ...(Object.keys(issueAliases).length > 0 ? { issueAliases } : {}),
    },
  };
}
