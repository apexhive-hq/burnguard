export type CircuitState = "closed" | "open" | "half-open";
export type BudgetDimension = "global" | "provider" | "model" | "project" | "agent" | "conversation";
export type BudgetWindow = "hourly" | "daily" | "monthly" | "total" | "conversation";
export type UsageResult = "ok" | "blocked" | "error";
export type ProviderName = string;

export interface ListenConfig {
  host: string;
  port: number;
}

export interface ProviderConfig {
  baseUrl: string;
}

export interface CustomUpstream {
  name: string;
  baseUrl: string;
  hosts?: string[];
}

export interface BudgetLimits {
  hourlyMicroUsd?: string | null;
  dailyMicroUsd?: string | null;
  monthlyMicroUsd?: string | null;
  totalMicroUsd?: string | null;
  conversationMicroUsd?: string | null;
  hourlyTokens?: string | null;
  dailyTokens?: string | null;
}

export interface RateLimits {
  requestsPerMinute?: number | null;
  microUsdPerMinute?: string | null;
}

export interface SpikeConfig {
  enabled: boolean;
  shortWindowSeconds: number;
  baselineWindowSeconds: number;
  multiplier: number;
}

export interface LoopConfig {
  enabled: boolean;
  windowSeconds: number;
  threshold: number;
}

export interface ModelPolicy {
  allow: string[];
  deny: string[];
}

export interface CircuitConfig {
  halfOpenAfterMs: number;
  halfOpenMaxProbes: number;
}

export interface WebhookConfig {
  url: string;
  events?: string[];
}

export interface BudgetsConfig {
  global?: BudgetLimits;
  provider?: Record<string, BudgetLimits>;
  model?: Record<string, BudgetLimits>;
  project?: Record<string, BudgetLimits>;
  agent?: Record<string, BudgetLimits>;
  conversation?: Record<string, BudgetLimits>;
}

export interface AppConfig {
  listen: ListenConfig;
  dataDir: string;
  dbPath: string;
  logPath: string;
  killFile: string;
  timezone: string;
  allowPrivateUpstreams: boolean;
  allowPrivateWebhooks: boolean;
  providers: Record<string, ProviderConfig>;
  customUpstreams: CustomUpstream[];
  budgets: BudgetsConfig;
  rateLimits: RateLimits;
  spike: SpikeConfig;
  loop: LoopConfig;
  models: ModelPolicy;
  circuit: CircuitConfig;
  webhooks: WebhookConfig[];
  pricingFile: string;
  bodyLimitBytes: number;
}

export interface UsageRecord {
  tsMs: number;
  provider: string;
  model: string;
  projectId?: string;
  agentId?: string;
  conversationId?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroUsd: bigint;
  requestId?: string;
  route: string;
  result: UsageResult;
  signature?: string;
}

export interface CircuitStatus {
  state: CircuitState;
  reason: string | null;
  openedAtMs: number | null;
  trippedBy: string | null;
  killFilePresent: boolean;
}

export interface RemainingBudget {
  dimension: BudgetDimension;
  key: string;
  window: BudgetWindow;
  limitMicroUsd: bigint | null;
  spentMicroUsd: bigint;
  remainingMicroUsd: bigint | null;
  limitTokens: bigint | null;
  spentTokens: bigint;
  remainingTokens: bigint | null;
}
