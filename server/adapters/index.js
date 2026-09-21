import { config } from "../config.js";
import * as icbc from "./icbc.js";
import * as abc from "./abc.js";
import * as boc from "./boc.js";

/**
 * 银行适配器注册表
 * ------------------------------------------------------------------
 * 每个适配器需实现：
 *   listCoins()            -> { coins: [{ code, name, unit, ... }] }
 *   queryStock(params)      -> { results: [...] }
 *   cacheStatus()          -> object（可选）
 *
 * 要新增一家银行（如农行 / 中行 / 建行）：
 *   1. 在 config.js 的 banks 下增加配置项
 *   2. 在此目录新建 xxx.js 适配器
 *   3. 在下方 ADAPTERS 中注册
 * ------------------------------------------------------------------
 */
const ADAPTERS = {
  ICBC: icbc,
  ABC: abc,
  BOC: boc,
};

/** 返回所有已启用且已实现适配器的银行 */
export function getEnabledBanks() {
  return Object.entries(config.banks)
    .filter(([, cfg]) => cfg.enabled)
    .map(([code, cfg]) => ({
      code,
      label: cfg.label,
      implemented: !!ADAPTERS[code],
    }));
}

export function getAdapter(bankCode) {
  const code = String(bankCode || "").toUpperCase();
  const adapter = ADAPTERS[code];
  if (!adapter) return null;
  const cfg = config.banks[code];
  if (!cfg || !cfg.enabled) return null;
  return adapter;
}

/** 列出所有启用银行的币种，合并去重 */
export async function listAllCoins() {
  const out = [];

  for (const bank of getEnabledBanks()) {
    if (!bank.implemented) {
      out.push({
        bankCode: bank.code,
        bankLabel: bank.label,
        supported: false,
        coins: [],
        message: "该银行暂未接入数据源",
      });
      continue;
    }

    const adapter = getAdapter(bank.code);
    try {
      const res = await adapter.listCoins();
      out.push({
        bankCode: bank.code,
        bankLabel: bank.label,
        supported: true,
        ...res,
      });
    } catch (err) {
      out.push({
        bankCode: bank.code,
        bankLabel: bank.label,
        supported: true,
        coins: [],
        error: err.message,
      });
    }
  }

  return out;
}

/**
 * 从币种编码推断所属银行。
 *
 * 各银行的币种编码统一带银行前缀，形如：
 *   ABC_201947   → ABC
 *   ICBC_50      → ICBC
 * 因此未显式指定银行时，可以据此收敛查询范围。
 */
function inferBanksFromCoins(coins) {
  const set = new Set();

  for (const coin of coins) {
    const code = String(coin || "").toUpperCase();
    const prefix = code.split("_")[0];
    if (prefix && config.banks[prefix]) set.add(prefix);
  }

  // 无法从币种推断时返回空数组，交由调用方回退为「全部启用银行」
  return [...set];
}

/**
 * 跨银行查询库存
 * @param {object} params
 * @param {string[]} params.banks 银行编码列表，空表示全部启用银行
 */
export async function queryAllBanks(params = {}) {
  const requested = (params.banks || []).map((b) => String(b).toUpperCase());

  let targets;
  if (requested.length) {
    targets = requested.filter((b) => getAdapter(b));
  } else {
    // 未指定银行时，若币种编码自带归属（如 ABC_201947 属于农行），
    // 只查对应银行，避免其它银行白跑一趟并抛出「未匹配到币种」的干扰提示
    const inferred = inferBanksFromCoins(params.coins || []);
    targets = inferred.length
      ? inferred.filter((b) => getAdapter(b))
      : getEnabledBanks()
          .filter((b) => b.implemented)
          .map((b) => b.code);
  }

  const settled = await Promise.allSettled(
    targets.map(async (bankCode) => {
      const adapter = getAdapter(bankCode);
      const res = await adapter.queryStock(params);
      const label = config.banks[bankCode]?.label || bankCode;
      return {
        bankCode,
        bankLabel: label,
        ...res,
      };
    }),
  );

  const results = [];
  const bankReports = [];
  const messages = [];

  settled.forEach((s, i) => {
    const bankCode = targets[i];
    if (s.status === "fulfilled") {
      const {
        bankCode: _bc,
        bankLabel,
        results: rows,
        message,
        ...rest
      } = s.value;
      for (const row of rows) {
        results.push({ ...row, bankCode: _bc, bankLabel });
      }
      bankReports.push({ bankCode, bankLabel, ok: true, ...rest });
      if (message) messages.push(`${bankLabel || bankCode}：${message}`);
    } else {
      const msg = s.reason?.message || "查询失败";
      bankReports.push({ bankCode, ok: false, message: msg });
      messages.push(`${config.banks[bankCode]?.label || bankCode}：${msg}`);
    }
  });

  // 请求的银行中有未接入适配器的，明确告知而不是静默忽略
  const unsupported = requested.filter((b) => !getAdapter(b));
  if (unsupported.length) {
    messages.push(
      `以下银行暂未接入数据源，已跳过：${unsupported
        .map((b) => config.banks[b]?.label || b)
        .join("、")}`,
    );
  }

  results.sort((a, b) => b.remaining - a.remaining);

  // 币种级别的元信息（限购、数据更新时间）来自各适配器，
  // 这里提到顶层，便于前端直接展示
  const okReports = bankReports.filter((b) => b.ok);
  const limitPerPerson =
    results.find((r) => r.limitPerPerson != null)?.limitPerPerson ?? null;
  const dataUpdateTime =
    okReports.find((b) => b.dataUpdateTime)?.dataUpdateTime || "";

  return {
    results,
    banks: bankReports,
    executedBanks: targets,
    unsupportedBanks: unsupported,
    messages,
    limitPerPerson,
    dataUpdateTime,
    totalRemaining: results.reduce((s, r) => s + r.remaining, 0),
    branchCount: results.reduce((s, r) => s + (r.branches?.length || 0), 0),
    fetchedAt: okReports[0]?.fetchedAt || new Date().toISOString(),
    stale: bankReports.some((b) => b.stale),
  };
}
