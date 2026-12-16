// The optional API-equivalent cost: with `apiCost` on in the settings, a turn's `usage.cost` is its tokens priced at
// Anthropic's API list price for the same model, from pi-ai's own catalog (the `anthropic` provider's model with the same
// id as ours). It is an estimate of what the API would have charged; the subscription bills by plan, so it is not what the
// owner pays. The declared models keep cost 0 either way (see models.ts): only the usage of each turn is priced.
import * as piAi from '@earendil-works/pi-ai';
import type { Model, Usage } from '@earendil-works/pi-ai';

export type Rates = Model<string>['cost'];

/** Says why the catalog could not be read; given by the caller of a price lookup, once per lookup that failed. */
export type Skipped = (reason: string) => void;
/** A price lookup: `apiListRates`, or another one that tests and hosts hand in. */
export type RatesLookup = (modelId: string, skipped?: Skipped) => Promise<Rates | undefined>;
type Catalog = ReadonlyMap<string, Rates>;

/**
 * pi hands extensions `@earendil-works/pi-ai/providers/all` (its built-in catalogs) as an alias; it is imported on first
 * use and by name only here, so a pi without it still loads the extension and the setting simply prices nothing. It
 * throws when the catalog cannot be read.
 */
const load = async (): Promise<Catalog> => {
  const all = await import('@earendil-works/pi-ai/providers/all') as { getBuiltinModels?: (provider: string) => readonly Model<string>[] };
  if (typeof all.getBuiltinModels !== 'function') throw new Error('no getBuiltinModels');
  return new Map(all.getBuiltinModels('anthropic').map((m) => [m.id, m.cost] as const));
};

/**
 * A reader of the catalog's `anthropic` models, read once when it works. One that failed is not remembered: the next
 * lookup reads it again (a pi that was updated, a transient failure), and each failed lookup tells `skipped` why, since
 * the price it could not give is a turn shown at cost 0. A model the catalog does not list is not a failure.
 */
export function catalogReader(read: () => Promise<Catalog> = load) {
  let catalog: Promise<Catalog> | undefined;
  return async (modelId: string, skipped?: Skipped): Promise<Rates | undefined> => {
    const reading = catalog ??= read();
    try {
      return (await reading).get(modelId);
    } catch (error) {
      if (catalog === reading) catalog = undefined;
      try { skipped?.(error instanceof Error ? error.message : String(error)); } catch { /* the report never breaks a turn */ }
      return undefined;
    }
  };
}

/** The API list price per million tokens of the Anthropic model with this id, or `undefined` when the catalog has none. */
export const apiListRates = catalogReader();

/** `model` as if it were billed by the API at list price; `model` itself when the catalog has no such model. */
export const withListRates = (model: Model<string>, rates: Rates | undefined): Model<string> => rates ? { ...model, cost: rates } : model;

/** Prices `usage` (a web call's, for example) in place at the API list price of `modelId`; it stays as it is when there is none. */
export async function priceAtListRates(usage: Usage, modelId: string, lookup: RatesLookup = apiListRates, skipped?: Skipped): Promise<Usage> {
  const rates = await lookup(modelId, skipped);
  if (rates) piAi.calculateCost({ cost: rates } as Model<string>, usage);
  return usage;
}
