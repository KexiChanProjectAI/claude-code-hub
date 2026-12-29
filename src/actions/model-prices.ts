"use server";

import { revalidatePath } from "next/cache";
import { emitActionAudit } from "@/lib/audit/emit";
import { getSession } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { parseCloudPriceTableToml } from "@/lib/price-sync/cloud-price-table";
import {
  applyConvertedCloudPriceTable,
  loadConvertedCloudPriceTable,
} from "@/lib/price-sync/cloud-price-updater";
import { CPT_PRICE_TABLE_FORMAT, convertCptTable } from "@/lib/price-sync/cpt-convert";
import { isCptTableLike, parseCptTableValue } from "@/lib/price-sync/cpt-schema";
import {
  type DynamicPricingValidationError,
  validateDynamicPricing,
} from "@/lib/utils/dynamic-pricing";
import {
  DYNAMIC_PRICING_FIELDS,
  findInvalidTopLevelBillingPrice,
  isPriceLikeFieldPath,
  stripNullPriceFields,
} from "@/lib/utils/model-price-fields";
import { hasValidPriceData } from "@/lib/utils/price-data";
import { overlayProviderPricingNode } from "@/lib/utils/pricing-resolution";
import {
  createModelPrice,
  deleteModelPriceByName,
  findAllLatestPrices,
  findAllLatestPricesPaginated,
  findAllManualPrices,
  findLatestPriceByModel,
  findLatestPriceByModelAndSource,
  hasAnyPriceRecords,
  type PaginatedResult,
  type PaginationParams,
  upsertModelPrice,
} from "@/repository/model-price";
import type {
  ModelPrice,
  ModelPriceData,
  ModelPriceSource,
  PriceTableJson,
  PriceUpdateResult,
  SyncConflict,
  SyncConflictCheckResult,
} from "@/types/model-price";
import type { ActionResult } from "./types";

/**
 * 检查价格数据是否相同
 */
function isPriceDataEqual(data1: ModelPriceData, data2: ModelPriceData): boolean {
  return stableStringify(data1) === stableStringify(data2);
}

/** 键排序后的 JSON，用于深比较（忽略原型污染键） */
function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();

  const canonicalize = (node: unknown): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node !== "object") return node;

    if (seen.has(node as object)) {
      return null;
    }
    seen.add(node as object);

    if (Array.isArray(node)) {
      return node.map(canonicalize);
    }

    const obj = node as Record<string, unknown>;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(obj).sort()) {
      // 防御：避免 __proto__/constructor/prototype 触发原型链污染
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      result[key] = canonicalize(obj[key]);
    }
    return result;
  };

  return JSON.stringify(canonicalize(value));
}

// 计费器在未越过任何阈值时使用的普通顶层价格（与 dynamic-pricing 的 no_base_price 口径一致）
const ORDINARY_TOP_LEVEL_PRICE_KEYS = [
  "input_cost_per_token",
  "output_cost_per_token",
  "input_cost_per_request",
  "cache_creation_input_token_cost",
  "cache_creation_input_token_cost_above_1hr",
  "cache_read_input_token_cost",
  "input_cost_per_token_priority",
  "output_cost_per_token_priority",
  "cache_read_input_token_cost_priority",
  "output_cost_per_image_token",
  "input_cost_per_image_token",
] as const;

function hasOrdinaryTopLevelPrice(priceData: Record<string, unknown>): boolean {
  return ORDINARY_TOP_LEVEL_PRICE_KEYS.some((key) => {
    const value = priceData[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
  });
}

/**
 * 手动价格在运行时不应用 provider 节点。导入时节点里的动态规则（阶梯、分时）只在冗余时
 * 静默去掉：记录顶层有普通价格，且节点规则与顶层完全相同，或记录来自 CPT 转换（顶层镜像
 * 默认 provider）。其他情况原样保留，由 validateDynamicPricing 以 provider_scope_unsupported
 * 拒绝，避免“价格都在节点里、顶层没有可计费价格”的记录导入后按 0 计费。
 */
function stripProviderNodeDynamicPricing(
  priceData: ModelPriceData,
  trustCptProviderNodes: boolean
): ModelPriceData {
  const pricing = priceData.pricing;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) return priceData;
  const record = priceData as Record<string, unknown>;
  // 只有本次刚由 convertCptTable 转换出的记录才可信（顶层镜像默认 provider）；
  // 上传的导出记录即使带 cpt-v1 标记也可能被手工改过节点，必须深比较
  const fromCpt = trustCptProviderNodes && priceData.price_table_format === CPT_PRICE_TABLE_FORMAT;
  // 可信 CPT 记录只要顶层有任何可计费价格（含仅图片 / 搜索价）即可去掉节点规则
  const topLevelBillable = fromCpt
    ? hasValidPriceData({ ...priceData, pricing: undefined })
    : hasOrdinaryTopLevelPrice(record);
  if (!topLevelBillable) return priceData;
  let changed = false;
  const nextPricing: Record<string, Record<string, unknown>> = {};
  for (const [providerKey, node] of Object.entries(pricing)) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      nextPricing[providerKey] = node;
      continue;
    }
    const dynamicFields = [...DYNAMIC_PRICING_FIELDS].filter((field) => field in node);
    const redundant =
      fromCpt ||
      dynamicFields.every(
        (field) => stableStringify(node[field]) === stableStringify(record[field])
      );
    if (dynamicFields.length === 0 || !redundant) {
      nextPricing[providerKey] = node;
      continue;
    }
    const stripped = { ...node };
    for (const field of DYNAMIC_PRICING_FIELDS) delete stripped[field];
    nextPricing[providerKey] = stripped;
    changed = true;
  }
  return changed ? { ...priceData, pricing: nextPricing } : priceData;
}

function buildManualPriceDataFromProviderPricing(
  modelName: string,
  basePriceData: ModelPriceData,
  pricingProviderKey: string
): ModelPriceData | null {
  const pricing = basePriceData.pricing;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) {
    return null;
  }

  const pricingNode = pricing[pricingProviderKey];
  if (!pricingNode || typeof pricingNode !== "object" || Array.isArray(pricingNode)) {
    return null;
  }

  return {
    ...overlayProviderPricingNode(basePriceData, pricingNode),
    pricing: undefined,
    litellm_provider: pricingProviderKey,
    selected_pricing_provider: pricingProviderKey,
    selected_pricing_source_model: modelName,
    selected_pricing_resolution: "manual_pin",
    // 固化后是手动价格，不再是镜像默认 provider 的 CPT 记录
    price_table_format: undefined,
  };
}

/**
 * 价格表处理核心逻辑（内部函数，无权限检查）
 * 用于系统初始化、云端自动同步和 Web UI 上传
 * @param jsonContent - 价格表 JSON 内容
 * @param overwriteManual - 可选，要覆盖的手动添加模型名称列表
 * @param source - 写入记录的来源。云端/自动同步为 'cloud'（默认）；
 *   用户在本地显式上传的价格表为 'manual'，使其遵循“本地优先”原则、
 *   不被后续云端自动同步覆盖。
 * @param options.trustCptProviderNodes - 记录是本次刚由 convertCptTable 转换出来的（云端同步、
 *   上传 CPT v1 表）。此时 provider 节点里的动态规则视为与顶层冗余，导入手动价格时静默去掉；
 *   否则（上传导出的 JSON 记录）只有与顶层完全相同时才去掉，不同则拒绝。
 */
export async function processPriceTableInternal(
  jsonContent: string,
  overwriteManual?: string[],
  source: ModelPriceSource = "cloud",
  options: { trustCptProviderNodes?: boolean } = {}
): Promise<ActionResult<PriceUpdateResult>> {
  try {
    // 解析JSON内容
    let priceTable: PriceTableJson;
    try {
      priceTable = JSON.parse(jsonContent);
    } catch {
      return { ok: false, error: "JSON格式不正确，请检查文件内容" };
    }

    // 验证是否为对象
    if (typeof priceTable !== "object" || priceTable === null) {
      return { ok: false, error: "价格表必须是一个JSON对象" };
    }

    // 元数据字段列表（不是实际的模型数据）
    const METADATA_FIELDS = ["sample_spec"];

    // 导入所有模型（过滤元数据字段）
    const entries = Object.entries(priceTable).filter(([modelName]) => {
      // 排除元数据字段
      if (METADATA_FIELDS.includes(modelName)) {
        logger.debug(`跳过元数据字段: ${modelName}`);
        return false;
      }
      return typeof modelName === "string" && modelName.trim().length > 0;
    });

    // 创建覆盖列表的 Set 用于快速查找
    const overwriteSet = new Set(overwriteManual ?? []);

    // 获取所有手动添加的模型（用于冲突检测）
    const manualPrices = await findAllManualPrices();

    // 批量获取数据库中“每个模型的最新价格”，避免 N+1 查询
    const existingLatestPrices = await findAllLatestPrices();
    const existingByModelName = new Map<string, ModelPrice>();
    for (const price of existingLatestPrices) {
      existingByModelName.set(price.modelName, price);
    }

    const result: PriceUpdateResult = {
      added: [],
      updated: [],
      unchanged: [],
      failed: [],
      total: entries.length,
      skippedConflicts: [],
    };

    // 处理每个模型的价格
    for (const [rawModelName, rawPriceData] of entries) {
      let priceData = rawPriceData;
      // 与 manual 记录入库时（upsertModelPrice 使用 trim 后的名称）保持一致地归一化，
      // 避免云端表里带空白的同名键绕过本地手动模型的保护检查。
      const modelName = typeof rawModelName === "string" ? rawModelName.trim() : rawModelName;
      try {
        // 验证价格数据基本类型
        if (typeof priceData !== "object" || priceData === null) {
          logger.warn(`模型 ${modelName} 的价格数据不是有效的对象`);
          result.failed.push(modelName);
          continue;
        }

        // 验证价格数据必须包含 mode 字段（所有有效模型都有这个字段）
        if (!("mode" in priceData)) {
          logger.warn(`模型 ${modelName} 缺少必需的 mode 字段，跳过处理`);
          result.failed.push(modelName);
          continue;
        }

        // 用户上传的价格表与手动保存走同一套动态定价校验，非法配置不入库
        if (source === "manual") {
          // 手动价格在运行时不应用 provider 节点；导入的 CPT 表/导出的云端记录在节点里带有
          // 冗余的动态规则（阶梯、分时），这里静默去掉，再校验（非冗余的节点规则会被拒绝）
          // null 价格表示“未配置”：去掉，与编辑器预填/手动保存口径一致
          priceData = stripNullPriceFields(priceData);
          priceData = stripProviderNodeDynamicPricing(
            priceData,
            options.trustCptProviderNodes === true
          );
          // 手动价格不再是镜像默认 provider 的云端记录，去掉 CPT 来源标记
          if (priceData.price_table_format !== undefined) {
            const { price_table_format: _marker, ...withoutMarker } = priceData;
            priceData = withoutMarker as ModelPriceData;
          }
          // 普通价格与手动保存同样要求有限非负数；非法时不写库，保留数据库原记录
          const invalidPriceField = findInvalidTopLevelBillingPrice(
            priceData as Record<string, unknown>
          );
          if (invalidPriceField) {
            logger.warn(`模型 ${modelName} 的价格字段 ${invalidPriceField} 必须是非负数`);
            result.failed.push(modelName);
            result.failedReasons ??= {};
            result.failedReasons[modelName] = `INVALID_PRICE: ${invalidPriceField}`;
            continue;
          }
          const dynamicPricingError = validateDynamicPricing(priceData as Record<string, unknown>);
          if (dynamicPricingError) {
            const location = formatDynamicPricingErrorLocation(dynamicPricingError);
            logger.warn(`模型 ${modelName} 的动态定价配置无效: ${location}`);
            result.failed.push(modelName);
            result.failedReasons ??= {};
            result.failedReasons[modelName] = `INVALID_DYNAMIC_PRICING: ${location}`;
            continue;
          }
        }

        // 本地优先：仅当本次写入来自云端/自动同步（source 非 'manual'）时，
        // 才跳过用户手动维护的模型，除非显式列入覆盖列表。
        // 用户显式上传（source='manual'）属于权威导入，不受此保护跳过，可正常覆盖。
        const isManualPrice = manualPrices.has(modelName);
        if (source !== "manual" && isManualPrice && !overwriteSet.has(modelName)) {
          // 跳过手动添加的模型，记录到 skippedConflicts
          result.skippedConflicts?.push(modelName);
          result.unchanged.push(modelName);
          logger.debug(`跳过手动添加的模型: ${modelName}`);
          continue;
        }

        const existingPrice = existingByModelName.get(modelName) ?? null;

        if (!existingPrice) {
          // 模型不存在，新增记录
          await createModelPrice(modelName, priceData, source);
          result.added.push(modelName);
        } else if (
          existingPrice.source !== source ||
          !isPriceDataEqual(existingPrice.priceData, priceData)
        ) {
          // 价格或来源发生变化：用事务原子地“删旧 + 插新”替换该模型的所有记录，
          // 既保证不会在崩溃时丢失价格，又避免同名记录堆积（litellm 孤儿行，或 manual + litellm 并存）。
          await upsertModelPrice(modelName, priceData, source);
          result.updated.push(modelName);
        } else {
          // 价格未发生变化，不需要更新
          result.unchanged.push(modelName);
        }
      } catch (error) {
        logger.error(`处理模型 ${modelName} 失败:`, error);
        result.failed.push(modelName);
      }
    }

    // 刷新页面数据
    try {
      revalidatePath("/settings/prices");
    } catch (error) {
      // 在后台任务/启动阶段可能没有 Next.js 的请求上下文，此处允许降级
      logger.debug("[ModelPrices] revalidatePath skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return { ok: true, data: result };
  } catch (error) {
    logger.error("处理价格表失败:", error);
    const message = error instanceof Error ? error.message : "处理失败，请稍后重试";
    return { ok: false, error: message };
  }
}

/**
 * 上传并更新模型价格表（Web UI 入口，包含权限检查）
 *
 * 支持格式：
 * - JSON（CPT v1）：云端价格表 models.json（schema=cchp.pricing-table/v1），转换后入库
 * - JSON（Legacy）：PriceTableJson（内部入库格式）
 * - TOML：旧版云端价格表格式（会提取 models 表后再入库）
 * @param overwriteManual - 可选，要覆盖的手动添加模型名称列表
 */
export async function uploadPriceTable(
  content: string,
  overwriteManual?: string[]
): Promise<ActionResult<PriceUpdateResult>> {
  // 权限检查：只有管理员可以上传价格表
  const session = await getSession();
  if (session?.user.role !== "admin") {
    return { ok: false, error: "无权限执行此操作" };
  }

  // 先尝试 JSON（CPT v1 云端表或内部格式）；失败则按 TOML 解析（旧版价格表文件直接上传）
  let jsonContent = content;
  let convertedFromCpt = false;
  let conversionFailures: Record<string, string> = {};
  try {
    const parsedJson = JSON.parse(content) as unknown;
    if (isCptTableLike(parsedJson)) {
      const cptResult = parseCptTableValue(parsedJson);
      if (!cptResult.ok) {
        emitActionAudit({
          category: "model_price",
          action: "model_price.bulk_upload",
          targetType: "model_price",
          success: false,
          errorMessage: cptResult.error,
        });
        return { ok: false, error: cptResult.error };
      }
      const converted = convertCptTable(cptResult.data);
      jsonContent = JSON.stringify(converted.models);
      conversionFailures = converted.failures;
      convertedFromCpt = true;
    }
  } catch {
    const parseResult = parseCloudPriceTableToml(content);
    if (!parseResult.ok) {
      emitActionAudit({
        category: "model_price",
        action: "model_price.bulk_upload",
        targetType: "model_price",
        success: false,
        errorMessage: parseResult.error,
      });
      return { ok: false, error: parseResult.error };
    }
    jsonContent = JSON.stringify(parseResult.data.models);
  }

  // 用户显式上传的价格表视为“本地优先”的权威来源，标记为 manual，
  // 使其不会被后续云端自动同步静默覆盖。
  const result = await processPriceTableInternal(jsonContent, overwriteManual, "manual", {
    trustCptProviderNodes: convertedFromCpt,
  });

  // CPT 表里数据畸形、未能转换的模型不写入，计入失败（保留原记录），界面不会显示为全部成功
  if (result.ok && result.data) {
    for (const [name, reason] of Object.entries(conversionFailures)) {
      if (!result.data.failed.includes(name)) {
        result.data.failed.push(name);
        result.data.total += 1;
      }
      result.data.failedReasons ??= {};
      result.data.failedReasons[name] = `CPT_CONVERSION_FAILED: ${reason}`;
    }
  }

  if (result.ok) {
    emitActionAudit({
      category: "model_price",
      action: "model_price.bulk_upload",
      targetType: "model_price",
      after: {
        added: result.data.added.length,
        updated: result.data.updated.length,
        unchanged: result.data.unchanged.length,
        failed: result.data.failed.length,
        skippedConflicts: result.data.skippedConflicts?.length ?? 0,
        total: result.data.total,
        overwriteManualCount: overwriteManual?.length ?? 0,
      },
      success: true,
    });
  } else {
    emitActionAudit({
      category: "model_price",
      action: "model_price.bulk_upload",
      targetType: "model_price",
      success: false,
      errorMessage: result.error,
    });
  }

  return result;
}

/**
 * 获取所有模型的最新价格（包含 Claude 和 OpenAI 等所有模型）
 */
export async function getModelPrices(): Promise<ModelPrice[]> {
  try {
    // 权限检查：只有管理员可以查看价格表
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return [];
    }

    return await findAllLatestPrices();
  } catch (error) {
    logger.error("获取模型价格失败:", error);
    return [];
  }
}

export interface AvailableModelCatalogItem {
  modelName: string;
  /** 云端 vendor slug（新价格表）；旧数据回退 litellm_provider */
  vendor: string | null;
  litellmProvider: string | null;
  updatedAt: string;
}

export type AvailableModelCatalogScope = "chat" | "all";

/**
 * 获取本地价格表中的模型目录。
 * 默认只返回聊天模型；调用方可显式放宽到任意类型。
 */
export async function getAvailableModelCatalog(options?: {
  scope?: AvailableModelCatalogScope;
}): Promise<AvailableModelCatalogItem[]> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return [];
    }

    const scope = options?.scope ?? "chat";
    const allPrices = await findAllLatestPrices();

    return allPrices
      .filter((price) => scope === "all" || price.priceData.mode === "chat")
      .sort((left, right) => {
        const timeDelta = right.updatedAt.getTime() - left.updatedAt.getTime();
        if (timeDelta !== 0) {
          return timeDelta;
        }
        return left.modelName.localeCompare(right.modelName);
      })
      .map((price) => ({
        modelName: price.modelName,
        vendor: typeof price.priceData.vendor === "string" ? price.priceData.vendor : null,
        litellmProvider:
          typeof price.priceData.litellm_provider === "string"
            ? price.priceData.litellm_provider
            : null,
        updatedAt: price.updatedAt.toISOString(),
      }));
  } catch (error) {
    logger.error("获取可用模型目录失败:", error);
    return [];
  }
}

/**
 * 分页获取所有模型的最新价格
 */
export async function getModelPricesPaginated(
  params: PaginationParams
): Promise<ActionResult<PaginatedResult<ModelPrice>>> {
  try {
    // 权限检查：只有管理员可以查看价格表
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return {
        ok: false,
        error: "无权限执行此操作",
      };
    }

    const result = await findAllLatestPricesPaginated(params);
    return {
      ok: true,
      data: result,
    };
  } catch (error) {
    logger.error("获取模型价格失败:", error);
    return {
      ok: false,
      error: "获取价格数据失败，请稍后重试",
    };
  }
}

/**
 * 检查是否存在价格表数据
 */
export async function hasPriceTable(): Promise<boolean> {
  try {
    const session = await getSession();

    if (session && session.user.role === "admin") {
      const prices = await getModelPrices();
      return prices.length > 0;
    }

    return await hasAnyPriceRecords();
  } catch (error) {
    logger.error("检查价格表失败:", error);
    return false;
  }
}

/**
 * 获取可选择的聊天模型名称列表。
 * 直接复用本地模型目录，返回所有 provider 的聊天模型名。
 */
export async function getAvailableModelsByProviderType(): Promise<string[]> {
  try {
    const catalog = await getAvailableModelCatalog({ scope: "chat" });
    return catalog.map((item) => item.modelName);
  } catch (error) {
    logger.error("获取可用模型列表失败:", error);
    return [];
  }
}

/**
 * 获取指定模型的最新价格
 */

/**
 * 检查云端价格表同步是否会产生冲突
 * @returns 冲突检查结果，包含是否有冲突以及冲突列表
 */
export async function checkLiteLLMSyncConflicts(): Promise<ActionResult<SyncConflictCheckResult>> {
  try {
    // 权限检查：只有管理员可以检查冲突
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return { ok: false, error: "无权限执行此操作" };
    }

    // 拉取并转换云端 CPT v1 价格表
    const loaded = await loadConvertedCloudPriceTable();
    if (!loaded.ok) {
      return { ok: false, error: loaded.error };
    }

    const priceTable: PriceTableJson = loaded.data.models;

    // 获取数据库中所有 manual 价格
    const manualPrices = await findAllManualPrices();
    logger.info(`[Conflict Check] Found ${manualPrices.size} manual prices in database`);

    // 构建冲突列表：检查哪些 manual 模型会被云端同步覆盖（按 canonical 模型名精确匹配）
    const conflicts: SyncConflict[] = [];
    for (const [modelName, manualPrice] of manualPrices) {
      const cloudPrice = priceTable[modelName];
      if (cloudPrice && typeof cloudPrice === "object" && "mode" in cloudPrice) {
        conflicts.push({
          modelName,
          manualPrice: manualPrice.priceData,
          cloudPrice: cloudPrice as ModelPriceData,
        });
      }
    }

    logger.info(`[Conflict Check] Found ${conflicts.length} conflicts`);

    return {
      ok: true,
      data: {
        hasConflicts: conflicts.length > 0,
        conflicts,
      },
    };
  } catch (error) {
    logger.error("检查同步冲突失败:", error);
    const message = error instanceof Error ? error.message : "检查失败，请稍后重试";
    return { ok: false, error: message };
  }
}

/**
 * 从云端价格表（cch-plus.com CPT v1）同步到数据库
 * @param overwriteManual - 可选，要覆盖的手动添加模型名称列表
 * @returns 同步结果
 */
export async function syncLiteLLMPrices(
  overwriteManual?: string[]
): Promise<ActionResult<PriceUpdateResult>> {
  try {
    // 权限检查：只有管理员可以同步价格表
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return { ok: false, error: "无权限执行此操作" };
    }

    logger.info("[PriceSync] Starting cloud price sync...");

    // 拉取并转换云端 CPT v1 价格表
    const loaded = await loadConvertedCloudPriceTable();
    if (!loaded.ok) {
      logger.error("[PriceSync] Failed to fetch cloud price table", { error: loaded.error });
      emitActionAudit({
        category: "model_price",
        action: "model_price.sync_litellm",
        targetType: "model_price",
        success: false,
        errorMessage: loaded.error,
      });
      return { ok: false, error: loaded.error };
    }

    const applied = await applyConvertedCloudPriceTable(loaded.data, overwriteManual);
    const result: ActionResult<PriceUpdateResult> = applied.ok
      ? { ok: true, data: applied.data }
      : { ok: false, error: applied.error };

    if (result.ok) {
      logger.info("[PriceSync] Cloud price sync completed", {
        added: result.data.added.length,
        updated: result.data.updated.length,
        unchanged: result.data.unchanged.length,
        failed: result.data.failed.length,
        skippedConflicts: result.data.skippedConflicts?.length ?? 0,
        total: result.data.total,
      });
      emitActionAudit({
        category: "model_price",
        action: "model_price.sync_litellm",
        targetType: "model_price",
        after: {
          added: result.data.added.length,
          updated: result.data.updated.length,
          unchanged: result.data.unchanged.length,
          failed: result.data.failed.length,
          skippedConflicts: result.data.skippedConflicts?.length ?? 0,
          total: result.data.total,
          overwriteManualCount: overwriteManual?.length ?? 0,
        },
        success: true,
      });
    } else {
      logger.error("[PriceSync] Cloud price sync failed", { error: result.error });
      emitActionAudit({
        category: "model_price",
        action: "model_price.sync_litellm",
        targetType: "model_price",
        success: false,
        errorMessage: result.error,
      });
    }

    return result;
  } catch (error) {
    logger.error("[PriceSync] Cloud price sync failed", error);
    const message = error instanceof Error ? error.message : "同步失败，请稍后重试";
    emitActionAudit({
      category: "model_price",
      action: "model_price.sync_litellm",
      targetType: "model_price",
      success: false,
      errorMessage: "SYNC_FAILED",
    });
    return { ok: false, error: message };
  }
}

/**
 * 单个模型价格输入类型
 */
export interface SingleModelPriceInput {
  modelName: string;
  displayName?: string;
  mode: "chat" | "image_generation" | "completion" | "responses";
  litellmProvider?: string;
  supportsPromptCaching?: boolean;
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  outputCostPerImage?: number;
  inputCostPerRequest?: number;
  cacheReadInputTokenCost?: number;
  cacheCreationInputTokenCost?: number;
  cacheCreationInputTokenCostAbove1hr?: number;
  extraFieldsJson?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DYNAMIC_PRICING_FIELD_SET = new Set<string>(DYNAMIC_PRICING_FIELDS);

/**
 * 清理高级字段：去掉原型污染键，并把价格类字段的数字字符串转为数字。
 * 动态定价字段（阶梯、分时）只去掉危险键、不做数值转换，交给 validateDynamicPricing 严格校验。
 * 动态字段可以出现在顶层，也可以出现在 provider 节点（pricing.<providerKey>.<field>）里。
 *
 * scope 表示当前对象在价格数据中的位置：
 * - "price_node"：顶层价格对象或某个 provider 节点，其中的动态字段原样保留
 * - "pricing_map"：顶层 pricing 映射，其值都是 provider 节点
 * - "nested"：其他位置
 */
type SanitizeScope = "price_node" | "pricing_map" | "nested";

function sanitizeExtraPriceData(
  value: unknown,
  path = "",
  coerce = true,
  scope: SanitizeScope = "price_node"
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      sanitizeExtraPriceData(item, `${path}[${index}]`, coerce, "nested")
    );
  }

  if (!isPlainObject(value)) {
    if (coerce && path && isPriceLikeFieldPath(path)) {
      if (typeof value === "string" && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0) {
          return parsed;
        }
      }

      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error(`${path} 必须是非负数`);
      }
    }

    return value;
  }

  const childScope = (key: string): SanitizeScope => {
    if (scope === "pricing_map") return "price_node";
    if (scope === "price_node" && path === "" && key === "pricing") return "pricing_map";
    return "nested";
  };

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "__proto__" && key !== "constructor" && key !== "prototype")
      .map(([key, nestedValue]) => [
        key,
        sanitizeExtraPriceData(
          nestedValue,
          path ? `${path}.${key}` : key,
          coerce && !(scope === "price_node" && DYNAMIC_PRICING_FIELD_SET.has(key)),
          childScope(key)
        ),
      ])
  );
}

function formatDynamicPricingErrorLocation(error: DynamicPricingValidationError): string {
  return error.code === "invalid_entry"
    ? `${error.field}[${error.index}].${error.reason}`
    : error.field;
}

function buildDynamicPricingErrorResult(error: DynamicPricingValidationError): {
  ok: false;
  error: string;
  errorCode: string;
  errorParams: Record<string, string | number>;
} {
  const location = formatDynamicPricingErrorLocation(error);
  return {
    ok: false,
    error: `动态定价配置无效: ${location}`,
    errorCode: "INVALID_DYNAMIC_PRICING",
    errorParams: {
      location,
      field: error.field,
      ...(error.code === "invalid_entry" ? { index: error.index, reason: error.reason } : {}),
    },
  };
}

/**
 * 创建或更新单个模型价格（手动维护）
 */
export async function upsertSingleModelPrice(
  input: SingleModelPriceInput
): Promise<ActionResult<ModelPrice>> {
  try {
    // 权限检查：只有管理员可以操作
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return { ok: false, error: "无权限执行此操作" };
    }

    // 验证输入
    if (!input.modelName?.trim()) {
      return { ok: false, error: "模型名称不能为空" };
    }

    // 验证价格非负
    if (
      input.inputCostPerToken !== undefined &&
      (input.inputCostPerToken < 0 || !Number.isFinite(input.inputCostPerToken))
    ) {
      return { ok: false, error: "输入价格必须为非负数" };
    }
    if (
      input.outputCostPerToken !== undefined &&
      (input.outputCostPerToken < 0 || !Number.isFinite(input.outputCostPerToken))
    ) {
      return { ok: false, error: "输出价格必须为非负数" };
    }
    if (
      input.outputCostPerImage !== undefined &&
      (input.outputCostPerImage < 0 || !Number.isFinite(input.outputCostPerImage))
    ) {
      return { ok: false, error: "图片价格必须为非负数" };
    }
    if (
      input.inputCostPerRequest !== undefined &&
      (input.inputCostPerRequest < 0 || !Number.isFinite(input.inputCostPerRequest))
    ) {
      return { ok: false, error: "按次调用价格必须为非负数" };
    }
    if (
      input.cacheReadInputTokenCost !== undefined &&
      (input.cacheReadInputTokenCost < 0 || !Number.isFinite(input.cacheReadInputTokenCost))
    ) {
      return { ok: false, error: "缓存读取价格必须为非负数" };
    }
    if (
      input.cacheCreationInputTokenCost !== undefined &&
      (input.cacheCreationInputTokenCost < 0 || !Number.isFinite(input.cacheCreationInputTokenCost))
    ) {
      return { ok: false, error: "缓存创建价格必须为非负数" };
    }
    if (
      input.cacheCreationInputTokenCostAbove1hr !== undefined &&
      (input.cacheCreationInputTokenCostAbove1hr < 0 ||
        !Number.isFinite(input.cacheCreationInputTokenCostAbove1hr))
    ) {
      return { ok: false, error: "缓存创建(1h)价格必须为非负数" };
    }

    let extraPriceData: Record<string, unknown> = {};
    if (input.extraFieldsJson?.trim()) {
      try {
        const parsed = JSON.parse(input.extraFieldsJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, error: "高级字段必须是 JSON 对象" };
        }
        // null 价格表示“未配置”，与批量导入同样去掉，不当作非法值
        extraPriceData = sanitizeExtraPriceData(stripNullPriceFields(parsed)) as Record<
          string,
          unknown
        >;
        // 保存为手动价格后不再是镜像默认 provider 的 CPT 记录
        delete extraPriceData.price_table_format;
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof Error
              ? `高级字段 JSON 解析失败: ${error.message}`
              : "高级字段 JSON 解析失败",
        };
      }
    }

    // 构建价格数据
    const displayName = input.displayName?.trim();
    const litellmProvider = input.litellmProvider?.trim();
    const priceData: ModelPriceData = {
      ...extraPriceData,
      mode: input.mode,
      ...(displayName ? { display_name: displayName } : {}),
      ...(litellmProvider ? { litellm_provider: litellmProvider } : {}),
      ...(input.supportsPromptCaching !== undefined
        ? { supports_prompt_caching: input.supportsPromptCaching }
        : {}),
      ...(input.inputCostPerToken !== undefined
        ? { input_cost_per_token: input.inputCostPerToken }
        : {}),
      ...(input.outputCostPerToken !== undefined
        ? { output_cost_per_token: input.outputCostPerToken }
        : {}),
      ...(input.outputCostPerImage !== undefined
        ? { output_cost_per_image: input.outputCostPerImage }
        : {}),
      ...(input.inputCostPerRequest !== undefined
        ? { input_cost_per_request: input.inputCostPerRequest }
        : {}),
      ...(input.cacheReadInputTokenCost !== undefined
        ? { cache_read_input_token_cost: input.cacheReadInputTokenCost }
        : {}),
      ...(input.cacheCreationInputTokenCost !== undefined
        ? { cache_creation_input_token_cost: input.cacheCreationInputTokenCost }
        : {}),
      ...(input.cacheCreationInputTokenCostAbove1hr !== undefined
        ? { cache_creation_input_token_cost_above_1hr: input.cacheCreationInputTokenCostAbove1hr }
        : {}),
    };

    // 高级字段里的普通价格（如 above_200k）与表单字段一样必须是有限非负数
    const invalidPriceField = findInvalidTopLevelBillingPrice(priceData as Record<string, unknown>);
    if (invalidPriceField) {
      return {
        ok: false,
        error: `${invalidPriceField} 必须是非负数`,
        errorCode: "INVALID_PRICE",
        errorParams: { field: invalidPriceField },
      };
    }

    // 动态定价在完整价格数据上校验（仅倍率的阶梯需要基础价，阈值不能与 long_context_pricing 重复）
    const dynamicPricingError = validateDynamicPricing(priceData);
    if (dynamicPricingError) {
      return buildDynamicPricingErrorResult(dynamicPricingError);
    }

    // 捕获 before 快照
    const beforePrice = await findLatestPriceByModel(input.modelName.trim());

    // 执行更新
    const result = await upsertModelPrice(input.modelName.trim(), priceData);

    // 刷新页面数据
    try {
      revalidatePath("/settings/prices");
    } catch (error) {
      // 在后台任务/启动阶段可能没有 Next.js 的请求上下文，此处允许降级
      logger.debug("[ModelPrices] revalidatePath skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    emitActionAudit({
      category: "model_price",
      action: "model_price.upsert",
      targetType: "model_price",
      targetId: String(result.id),
      targetName: result.modelName,
      before: beforePrice ?? undefined,
      after: {
        id: result.id,
        modelName: result.modelName,
        source: result.source,
        priceData: result.priceData,
      },
      success: true,
    });
    return { ok: true, data: result };
  } catch (error) {
    logger.error("更新模型价格失败:", error);
    const message = error instanceof Error ? error.message : "操作失败，请稍后重试";
    emitActionAudit({
      category: "model_price",
      action: "model_price.upsert",
      targetType: "model_price",
      targetName: input.modelName?.trim() ?? null,
      success: false,
      errorMessage: "UPSERT_FAILED",
    });
    return { ok: false, error: message };
  }
}

/**
 * 删除单个模型价格（硬删除）
 */
export async function deleteSingleModelPrice(modelName: string): Promise<ActionResult<void>> {
  try {
    // 权限检查：只有管理员可以操作
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return { ok: false, error: "无权限执行此操作" };
    }

    // 验证输入
    if (!modelName?.trim()) {
      return { ok: false, error: "模型名称不能为空" };
    }

    // 捕获 before 快照
    const beforePrice = await findLatestPriceByModel(modelName.trim());

    // 执行删除
    await deleteModelPriceByName(modelName.trim());

    // 刷新页面数据
    try {
      revalidatePath("/settings/prices");
    } catch (error) {
      logger.debug("[ModelPrices] revalidatePath skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    emitActionAudit({
      category: "model_price",
      action: "model_price.delete",
      targetType: "model_price",
      targetId: beforePrice ? String(beforePrice.id) : null,
      targetName: modelName.trim(),
      before: beforePrice ?? undefined,
      success: true,
    });
    return { ok: true, data: undefined };
  } catch (error) {
    logger.error("删除模型价格失败:", error);
    const message = error instanceof Error ? error.message : "删除失败，请稍后重试";
    emitActionAudit({
      category: "model_price",
      action: "model_price.delete",
      targetType: "model_price",
      targetName: modelName?.trim() ?? null,
      success: false,
      errorMessage: "DELETE_FAILED",
    });
    return { ok: false, error: message };
  }
}

export async function pinModelPricingProviderAsManual(input: {
  modelName: string;
  pricingProviderKey: string;
}): Promise<ActionResult<ModelPrice>> {
  try {
    const session = await getSession();
    if (session?.user.role !== "admin") {
      return { ok: false, error: "无权限执行此操作" };
    }

    const modelName = input.modelName?.trim();
    const pricingProviderKey = input.pricingProviderKey?.trim();
    if (!modelName) {
      return { ok: false, error: "模型名称不能为空" };
    }
    if (!pricingProviderKey) {
      return { ok: false, error: "价格提供商不能为空" };
    }

    const latestCloudPrice =
      (await findLatestPriceByModelAndSource(modelName, "cloud")) ??
      (await findLatestPriceByModelAndSource(modelName, "litellm"));
    if (!latestCloudPrice) {
      return { ok: false, error: "未找到云端模型价格" };
    }

    const manualPriceData = buildManualPriceDataFromProviderPricing(
      modelName,
      latestCloudPrice.priceData,
      pricingProviderKey
    );
    if (!manualPriceData) {
      return { ok: false, error: "未找到对应的多供应商价格节点" };
    }

    const result = await upsertModelPrice(modelName, manualPriceData);

    try {
      revalidatePath("/settings/prices");
    } catch (error) {
      logger.debug("[ModelPrices] revalidatePath skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return { ok: true, data: result };
  } catch (error) {
    logger.error("固化多供应商价格失败:", error);
    const message = error instanceof Error ? error.message : "操作失败，请稍后重试";
    return { ok: false, error: message };
  }
}
