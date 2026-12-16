// A module-loading hook (module.register) that lets node import Gentle Shell's TypeScript where it is installed. Node strips the
// types of a .ts file it imports, but refuses to for any file under node_modules ("Stripping types is currently unsupported for
// files under node_modules"), and an installed gentle-pi is exactly that. This strips them the same way (erasable types only, as
// Gentle Shell itself runs with --experimental-strip-types), for .ts files under node_modules and nothing else.
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && url.endsWith('.ts') && url.includes('/node_modules/')) {
    const source = await readFile(fileURLToPath(url), 'utf8');
    return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'strip' }), shortCircuit: true };
  }
  return nextLoad(url, context);
}
