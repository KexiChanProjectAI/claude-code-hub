/**
 * 模型价格数据
 */
export type LongContextPricingScope = "request" | "session";

export interface LongContextPricing {
  threshold_tokens: number;
  scope?: LongContextPricingScope;
  input_multiplier?: number;
  output_multiplier?: number;
  cache_creation_input_multiplier?: number;
  cache_creation_input_multiplier_above_1hr?: number;
  cache_read_input_multiplier?: number;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  cache_read_input_token_cost?: number;
  /** priority 服务等级请求的档位价（可选）；缺省时档位倍率作用在模型的 priority 基础价上 */
  input_cost_per_token_priority?: number;
  output_cost_per_token_priority?: number;
  cache_read_input_token_cost_priority?: number;
  /** 档位的图片 token 价（可选）；缺省时档位输入 / 输出倍率作用在模型的图片 token 基础价上 */
  input_cost_per_image_token?: number;
  output_cost_per_image_token?: number;
}

/**
 * 分时定价窗口（例如夜间折扣）。按请求完成时间匹配，命中后对各计费桶乘以倍率。
 *
 * - `start` / `end` 为 "HH:MM"，`end` 不含；`start > end` 表示跨零点，`start == end` 表示全天
 * - `days` 为 ISO 星期（1 = 周一 ... 7 = 周日），指窗口开始那一天；缺省为每天
 * - `timezone` 为 IANA 时区名，缺省 "UTC"
 * - `effective_from` / `effective_until` 为可选 ISO 时间，限定窗口的生效区间（until 不含）
 * - 各分类倍率缺省回退到 `multiplier`，再缺省为 1
 */
export interface TimeBasedPricingWindow {
  label?: string;
  timezone?: string;
  start: string;
  end: string;
  days?: number[];
  effective_from?: string;
  effective_until?: string;
  multiplier?: number;
  input_multiplier?: number;
  output_multiplier?: number;
  cache_creation_input_multiplier?: number;
  cache_read_input_multiplier?: number;
}

export interface ModelPriceData {
  // 基础价格信息
  input_cost_per_token?: number;
  output_cost_per_token?: number;
  input_cost_per_request?: number; // 按次调用固定费用（与 token 费用叠加）

  // 缓存相关价格
  cache_creation_input_token_cost?: number;
  cache_creation_input_token_cost_above_1hr?: number;
  cache_read_input_token_cost?: number;

  // 200K 分层价格（Gemini 等模型使用）
  input_cost_per_token_above_200k_tokens?: number;
  output_cost_per_token_above_200k_tokens?: number;
  cache_creation_input_token_cost_above_200k_tokens?: number;
  cache_read_input_token_cost_above_200k_tokens?: number;
  cache_creation_input_token_cost_above_1hr_above_200k_tokens?: number;
  input_cost_per_token_above_200k_tokens_priority?: number;
  output_cost_per_token_above_200k_tokens_priority?: number;
  cache_read_input_token_cost_above_200k_tokens_priority?: number;

  // 272K 分层价格（GPT-5.5 等模型保留扩展）
  input_cost_per_token_above_272k_tokens?: number;
  output_cost_per_token_above_272k_tokens?: number;
  cache_creation_input_token_cost_above_272k_tokens?: number;
  cache_read_input_token_cost_above_272k_tokens?: number;
  cache_creation_input_token_cost_above_1hr_above_272k_tokens?: number;
  input_cost_per_token_above_272k_tokens_priority?: number;
  output_cost_per_token_above_272k_tokens_priority?: number;
  cache_read_input_token_cost_above_272k_tokens_priority?: number;

  // 优先服务等级价格（例如 OpenAI priority tier）
  input_cost_per_token_priority?: number;
  output_cost_per_token_priority?: number;
  cache_read_input_token_cost_priority?: number;

  // 图片生成价格
  output_cost_per_image?: number;
  // 图片 token 价格（按 token 计费，用于 Gemini 等模型的图片输出）
  output_cost_per_image_token?: number;
  // 图片输入价格（按张计费）
  input_cost_per_image?: number;
  // 图片输入 token 价格（按 token 计费）
  input_cost_per_image_token?: number;

  // 搜索上下文价格
  search_context_cost_per_query?: {
    search_context_size_high?: number;
    search_context_size_low?: number;
    search_context_size_medium?: number;
  };

  // 长上下文价格（例如 GPT-5.5 超过 272K 后的 premium 费率）
  long_context_pricing?: LongContextPricing;
  // 多档长上下文价格：输入上下文超过某档阈值时整单按该档计费，取命中的最高档
  long_context_pricing_tiers?: LongContextPricing[];
  // 分时定价窗口，按顺序取第一个命中的窗口
  time_based_pricing?: TimeBasedPricingWindow[];

  // 模型能力信息
  display_name?: string;
  litellm_provider?: string;
  providers?: string[];
  pricing?: Record<string, Record<string, unknown>>;
  selected_pricing_provider?: string;
  selected_pricing_source_model?: string;
  selected_pricing_resolution?: "manual_pin";
  // 云端价格表(cchp.pricing-table/v1)元数据
  vendor?: string;
  slug?: string;
  aliases?: string[];
  vendor_icon?: string;
  vendor_icon_mono?: boolean;
  official_pricing_provider?: string | null;
  /** 价格来源格式。"cpt-v1" 表示由 CPT 云端表转换，顶层价格镜像自默认 provider 变体 */
  price_table_format?: "cpt-v1" | (string & {});
  model_family?: string;
  deprecated?: boolean;
  knowledge_cutoff?: string;
  max_input_tokens?: number;
  max_output_tokens?: number;
  max_tokens?: number;
  mode?: "chat" | "image_generation" | "completion" | "responses" | (string & {});

  // 支持的功能
  supports_assistant_prefill?: boolean;
  supports_computer_use?: boolean;
  supports_function_calling?: boolean;
  supports_pdf_input?: boolean;
  supports_prompt_caching?: boolean;
  supports_reasoning?: boolean;
  supports_response_schema?: boolean;
  supports_tool_choice?: boolean;
  supports_vision?: boolean;
  supports_audio_input?: boolean;
  supports_audio_output?: boolean;
  supports_video_input?: boolean;

  // 输入/输出模态(云端价格表 modalities,例如 ["text", "image"])
  modalities?: { input?: string[]; output?: string[] };

  // 其他字段
  tool_use_system_prompt_tokens?: number;
  [key: string]: unknown; // 允许额外字段
}

/**
 * 价格来源类型
 * - "cloud": 云端价格表(cchp.pricing-table/v1)同步写入
 * - "manual": 用户手动添加/上传(本地优先,不被云端覆盖)
 * - "litellm": 旧版云端同步的遗留值,首次新版同步后被整体替换
 */
export type ModelPriceSource = "cloud" | "litellm" | "manual";

/** 非本地(云端)来源集合,查询过滤用 */
export const CLOUD_PRICE_SOURCES = ["cloud", "litellm"] as const;

/**
 * 模型价格记录
 */
export interface ModelPrice {
  id: number;
  modelName: string;
  priceData: ModelPriceData;
  source: ModelPriceSource;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 价格表JSON格式
 */
export interface PriceTableJson {
  [modelName: string]: ModelPriceData;
}

/**
 * 批量更新结果
 */
export interface PriceUpdateResult {
  added: string[]; // 新增的模型
  updated: string[]; // 更新的模型
  unchanged: string[]; // 未变化的模型
  failed: string[]; // 处理失败的模型
  total: number; // 总数
  skippedConflicts?: string[]; // 因冲突而跳过的手动添加模型
  failedReasons?: Record<string, string>; // 失败原因（按模型名），目前用于动态定价校验失败
}

/**
 * 同步冲突信息
 */
export interface SyncConflict {
  modelName: string;
  manualPrice: ModelPriceData; // 当前手动添加的价格
  cloudPrice: ModelPriceData; // 云端价格表中的价格
}

/**
 * 同步冲突检查结果
 */
export interface SyncConflictCheckResult {
  hasConflicts: boolean;
  conflicts: SyncConflict[];
}
