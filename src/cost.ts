// The optional API-equivalent cost: with `apiCost` on in the settings, a turn's `usage.cost` is its tokens priced at
// Anthropic's API list price for the same model, from pi-ai's own catalog (the `anthropic` provider's model with the same
// id as ours). It is an estimate of what the API would have charged; the subscription bills by plan, so it is not what the
// owner pays. The declared models keep cost 0 either way (see models.ts): only the usage of each turn is priced.
import * as piAi from '@earendil-works/pi-ai';
import type { Model, Usage } from '@earendil-works/pi-ai';

export type Rates = Model<string>['cost'];

/** The catalog's `anthropic` models, read once. `undefined` when this pi has no such catalog (cost then stays 0). */
let catalog: Promise<ReadonlyMap<string, Rates> | undefined> | undefined;

/**
 * pi hands extensions `@earendil-works/pi-ai/providers/all` (its built-in catalogs) as an alias; it is imported on first
 * use and by name only here, so a pi without it still loads the extension and the setting simply prices nothing.
 */
const load = async () => {
  try {
    const all = await import('@earendil-works/pi-ai/providers/all') as { getBuiltinModels?: (provider: string) => readonly Model<string>[] };
    return new Map((all.getBuiltinModels?.('anthropic') ?? []).map((m) => [m.id, m.cost] as const));
  } catch {
    return undefined;
  }
};

/** The API list price per million tokens of the Anthropic model with this id, or `undefined` when the catalog has none. */
export async function apiListRates(modelId: string): Promise<Rates | undefined> {
  catalog ??= load();
  return (await catalog)?.get(modelId);
}

/** `model` as if it were billed by the API at list price; `model` itself when the catalog has no such model. */
export const withListRates = (model: Model<string>, rates: Rates | undefined): Model<string> => rates ? { ...model, cost: rates } : model;

/** Prices `usage` (a web call's, for example) in place at the API list price of `modelId`; it stays as it is when there is none. */
export async function priceAtListRates(usage: Usage, modelId: string): Promise<Usage> {
  const rates = await apiListRates(modelId);
  if (rates) piAi.calculateCost({ cost: rates } as Model<string>, usage);
  return usage;
}
