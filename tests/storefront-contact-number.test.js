import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());

const mirroredFiles = [
  'index.html',
  'checkout.html',
  'profile.html',
  'js/profile.js',
  'js/script.js'
];

describe('Milvanta Official Business Contact Number Regression', () => {
  it('keeps canonical frontend and cloudflare-upload mirrors byte-for-byte identical', () => {
    for (const rel of mirroredFiles) {
      const a = fs.readFileSync(path.join(root, 'frontend', rel), 'utf8');
      const b = fs.readFileSync(path.join(root, 'frontend', 'cloudflare-upload', rel), 'utf8');
      assert.equal(a, b, `Mirror mismatch for ${rel}`);
    }
  });

  it('displays +91 86955 56677 with valid tel:+918695556677 and https://wa.me/918695556677 links across public pages', () => {
    for (const rel of ['index.html', 'checkout.html', 'profile.html']) {
      const html = fs.readFileSync(path.join(root, 'frontend', rel), 'utf8');
      assert.match(html, /\+91 86955 56677/, `${rel} must display +91 86955 56677`);
      assert.match(html, /href="tel:\+918695556677"/, `${rel} must include tel:+918695556677`);
      assert.match(html, /href="https:\/\/wa\.me\/918695556677"/, `${rel} must include https://wa.me/918695556677`);
    }

    const profileJs = fs.readFileSync(path.join(root, 'frontend', 'js', 'profile.js'), 'utf8');
    assert.match(profileJs, /\+91 86955 56677/, 'profile.js invoice support footer must use +91 86955 56677');
  });

  it('removes all legacy business support number (9052222256) occurrences from frontend assets', () => {
    for (const rel of mirroredFiles) {
      const content = fs.readFileSync(path.join(root, 'frontend', rel), 'utf8');
      assert.equal(content.includes('9052222256'), false, `Legacy business number found in ${rel}`);
    }
  });
});
