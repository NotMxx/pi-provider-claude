// One "pi start" of the binary check, run as its own process so the in-memory answer of an earlier start is gone: it asks the
// way a session start and a first turn do (the pin, a former pin, a newer one) and prints what each answered, as JSON.
// Arguments: the data folder, then optionally the version of a folder to look for as the former pin.
import { installedBinary, newerVersion, previousBinary } from '../../src/binary.ts';
import { dataPaths } from '../../src/env.ts';

const paths = dataPaths(process.argv[2]!);
const [installed, previous, newer] = await Promise.all([installedBinary(paths), previousBinary(paths), newerVersion(paths)]);
process.stdout.write(JSON.stringify({ installed, previous, newer }));
