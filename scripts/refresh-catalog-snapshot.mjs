import fs from 'node:fs';
import path from 'node:path';

const apiUrl = process.env.MILVANTA_API_URL || 'https://milvanta-backend.onrender.com';
const outPaths = [
  path.resolve('frontend/data/catalog-snapshot.json'),
  path.resolve('frontend/cloudflare-upload/data/catalog-snapshot.json')
];

const res = await fetch(`${apiUrl}/api/v1/products`, {
  method: 'GET',
  headers: { Accept: 'application/json' },
  cache: 'no-store'
});
if (!res.ok) {
  throw new Error(`Catalog snapshot refresh aborted: HTTP ${res.status}`);
}
const data = await res.json();
if (!Array.isArray(data?.products) || data.products.length === 0) {
  throw new Error('Catalog snapshot refresh aborted: invalid or empty products payload');
}

const snapshot = {
  snapshotVersion: 1,
  generatedAt: new Date().toISOString(),
  maxAgeMs: 24 * 60 * 60 * 1000,
  source: `${apiUrl}/api/v1/products`,
  products: data.products.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description || '',
    category: p.category,
    price_paise: Number(p.price_paise),
    selling_unit: p.selling_unit,
    image_url: p.image_url
  }))
};

const json = JSON.stringify(snapshot, null, 2);
for (const outPath of outPaths) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, json, 'utf8');
  fs.renameSync(tmpPath, outPath);
}
console.log(`Refreshed ${snapshot.products.length} products into ${outPaths.length} snapshot files.`);
