// The models this provider serves: Claude Code's current models in pi-ai's
// Model shape. The thinking-level maps are pi-ai's for the same Anthropic models (1.5.2 to
// 1.10), so pi offers the same levels: `off: null` where thinking cannot be turned off, and pi moves "off" up to `low`.
import type { Model } from '@earendil-works/pi-ai';
import { API_ID, PROVIDER_ID } from './env.ts';

type Entry = { id: string; name: string; thinkingLevelMap: Model<string>['thinkingLevelMap'] };

// Opus 5.5 first: pi takes the first model when none is set (as Gentle Shell's subagents without a route do).
const ENTRIES: Entry[] = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  // pi-ai offers "off" here (the API takes it), but Claude Code 2.1.346 keeps thinking on, so it would run at medium.
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-fable-5', name: 'Claude Fable 5', thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-opus-5', name: 'Claude Opus 5', thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } },
];

/**
 * The subscription is billed by plan, not per token, so every cost is 0 and pi shows tokens without a price. No
 * `promptCache` is declared: pi would otherwise send cache-warming requests, each a real turn on the plan.
 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The models, declaring `contextWindow` tokens: pi compacts the conversation when it nears that. */
export const claudeModels = (contextWindow: number): Model<string>[] => ENTRIES.map((e) => ({
  id: e.id,
  name: e.name,
  api: API_ID,
  provider: PROVIDER_ID,
  // No HTTP endpoint: the pinned Claude Code binary is the transport.
  baseUrl: '',
  reasoning: true,
  thinkingLevelMap: e.thinkingLevelMap,
  input: ['text', 'image'],
  cost: NO_COST,
  contextWindow,
  maxTokens: 128_000,
}));

export const claudeModel = (id: string, contextWindow = 1_000_000): Model<string> | undefined => claudeModels(contextWindow).find((m) => m.id === id);
