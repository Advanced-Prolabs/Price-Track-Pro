import type pg from "pg";
import type { Queryable } from "../pool.js";

export interface RetailerProfile {
  id: string;
  domain: string;
  retailerName: string;
  adapterKey: string;
  defaultCurrency: string;
  settings: Record<string, unknown>;
  enabled: boolean;
}

export interface ExtractionRule {
  id: string;
  domain: string;
  ruleName: string;
  priority: number;
  priceSelectors: string[];
  availabilitySelectors: string[];
  excludeSelectors: string[];
  currencyHint: string | null;
  priceJsonPaths: string[];
  enabled: boolean;
}

/**
 * Retailer configuration is data, not code: the browser engine looks up these
 * rows by domain, so adding an Australian retailer requires no engine change.
 */
export class ProfileRepository {
  constructor(private readonly db: Queryable) {}

  async findByDomain(domain: string): Promise<RetailerProfile | null> {
    const normalized = domain.toLowerCase().replace(/^www\./, "");
    const result = await this.db.query<{
      id: string;
      domain: string;
      retailer_name: string;
      adapter_key: string;
      default_currency: string;
      settings: Record<string, unknown>;
      enabled: boolean;
    }>(
      `select id, domain, retailer_name, adapter_key, default_currency, settings, enabled
         from retailer_profiles where domain = $1 and enabled`,
      [normalized],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      domain: row.domain,
      retailerName: row.retailer_name,
      adapterKey: row.adapter_key,
      defaultCurrency: row.default_currency,
      settings: row.settings ?? {},
      enabled: row.enabled,
    };
  }

  async upsert(profile: {
    id: string;
    domain: string;
    retailerName: string;
    adapterKey: string;
    defaultCurrency: string;
    settings: Record<string, unknown>;
  }): Promise<void> {
    await this.db.query(
      `insert into retailer_profiles (id, domain, retailer_name, adapter_key, default_currency, settings)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (domain) do update
         set retailer_name = excluded.retailer_name,
             adapter_key = excluded.adapter_key,
             default_currency = excluded.default_currency,
             settings = excluded.settings,
             updated_at = now()`,
      [profile.id, profile.domain, profile.retailerName, profile.adapterKey, profile.defaultCurrency, JSON.stringify(profile.settings)],
    );
  }

  async listEnabled(): Promise<RetailerProfile[]> {
    const result = await this.db.query<{
      id: string;
      domain: string;
      retailer_name: string;
      adapter_key: string;
      default_currency: string;
      settings: Record<string, unknown>;
      enabled: boolean;
    }>(
      `select id, domain, retailer_name, adapter_key, default_currency, settings, enabled
         from retailer_profiles where enabled order by domain asc`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      domain: row.domain,
      retailerName: row.retailer_name,
      adapterKey: row.adapter_key,
      defaultCurrency: row.default_currency,
      settings: row.settings ?? {},
      enabled: row.enabled,
    }));
  }

  async rulesForDomain(domain: string): Promise<ExtractionRule[]> {
    const normalized = domain.toLowerCase().replace(/^www\./, "");
    const result = await this.db.query<{
      id: string;
      domain: string;
      rule_name: string;
      priority: number;
      price_selectors: string[];
      availability_selectors: string[];
      exclude_selectors: string[];
      currency_hint: string | null;
      price_json_paths: string[];
      enabled: boolean;
    }>(
      `select id, domain, rule_name, priority, price_selectors, availability_selectors,
              exclude_selectors, currency_hint, price_json_paths, enabled
         from extraction_rules
        where domain = $1 and enabled
        order by priority asc`,
      [normalized],
    );
    return result.rows.map((row) => ({
      id: row.id,
      domain: row.domain,
      ruleName: row.rule_name,
      priority: row.priority,
      priceSelectors: row.price_selectors ?? [],
      availabilitySelectors: row.availability_selectors ?? [],
      excludeSelectors: row.exclude_selectors ?? [],
      currencyHint: row.currency_hint,
      priceJsonPaths: row.price_json_paths ?? [],
      enabled: row.enabled,
    }));
  }

  async upsertRule(rule: {
    id: string;
    domain: string;
    ruleName: string;
    priority: number;
    priceSelectors: string[];
    availabilitySelectors: string[];
    excludeSelectors: string[];
    currencyHint: string | null;
    priceJsonPaths: string[];
  }): Promise<void> {
    await this.db.query(
      `insert into extraction_rules
         (id, domain, rule_name, priority, price_selectors, availability_selectors, exclude_selectors, currency_hint, price_json_paths)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (domain, rule_name, priority) do update
         set price_selectors = excluded.price_selectors,
             availability_selectors = excluded.availability_selectors,
             exclude_selectors = excluded.exclude_selectors,
             currency_hint = excluded.currency_hint,
             price_json_paths = excluded.price_json_paths,
             updated_at = now()`,
      [
        rule.id,
        rule.domain,
        rule.ruleName,
        rule.priority,
        JSON.stringify(rule.priceSelectors),
        JSON.stringify(rule.availabilitySelectors),
        JSON.stringify(rule.excludeSelectors),
        rule.currencyHint,
        JSON.stringify(rule.priceJsonPaths),
      ],
    );
  }
}
