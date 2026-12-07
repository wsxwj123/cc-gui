// 把主阶段与无 git 阶段的 playwright 报告合并成 last-run.json 与 junit.xml。
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const parts = ['main', 'nogit'].map((p) => path.join(dir, `last-run-${p}.json`)).filter((f) => fs.existsSync(f)).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
if (parts.length) {
  const merged = parts[0];
  for (const extra of parts.slice(1)) {
    merged.suites.push(...extra.suites);
    for (const k of ['expected', 'unexpected', 'flaky', 'skipped', 'duration']) merged.stats[k] = (merged.stats[k] || 0) + (extra.stats[k] || 0);
  }
  fs.writeFileSync(path.join(dir, 'last-run.json'), JSON.stringify(merged, null, 2));
}
const xmls = ['main', 'nogit'].map((p) => path.join(dir, `junit-${p}.xml`)).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8'));
if (xmls.length) {
  const inner = xmls.map((x) => x.replace(/^<\?xml[^>]*\?>\s*/, '').replace(/<\/?testsuites[^>]*>/g, '')).join('\n');
  fs.writeFileSync(path.join(dir, 'junit.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="r228">\n${inner}\n</testsuites>\n`);
}
