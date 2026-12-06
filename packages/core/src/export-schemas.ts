import { exportJsonSchemas, schemasDir } from './json-schema.js';

const outDir = schemasDir();
const exported = exportJsonSchemas(outDir);
console.log(`Exported ${Object.keys(exported).length} JSON Schemas to ${outDir}`);
