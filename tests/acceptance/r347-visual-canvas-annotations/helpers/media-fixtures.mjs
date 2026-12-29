// r347-visual-canvas-annotations 离线零依赖二进制媒体与静态资源夹具工厂
// 仅使用 Node 内置 node:zlib，跨平台离线生成合法图片/音视频/24 项白名单静态样本与恶意 SVG 对抗样本。
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** 生成标准合法 8-bit RGB PNG（默认带明显色块图案，便于验证框选裁图与合成图）。 */
export function makePng(width = 240, height = 160, rgb = [0x25, 0x63, 0xeb], accentRgb = [0x10, 0xb9, 0x81]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      const inBox = x > width * 0.2 && x < width * 0.8 && y > height * 0.2 && y < height * 0.8;
      const c = inBox ? accentRgb : rgb;
      raw[off + 1 + x * 3] = c[0] & 0xff;
      raw[off + 2 + x * 3] = c[1] & 0xff;
      raw[off + 3 + x * 3] = c[2] & 0xff;
    }
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 最小合法 1×1 JPEG。 */
export function makeJpeg() {
  return Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
  );
}

/** 最小合法 1×1 GIF89a。 */
export function makeGif() {
  return Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
}

/** 最小合法 1×1 VP8L WebP。 */
export function makeWebp() {
  return Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
}

/** 最小合法 8×8 AVIF。 */
export function makeAvif() {
  return Buffer.from(
    'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAbAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAIAAAACAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAjbWRhdAoFGAi/bAIyEhgAAABQAAAAALATUT8UTny0YA==',
    'base64',
  );
}

/** 最小合法 ICO（单帧 1×1 PNG-in-ICO）。 */
export function makeIco() {
  const png = makePng(1, 1, [0x25, 0x63, 0xeb]);
  const hdr = Buffer.alloc(22);
  hdr.writeUInt16LE(0, 0);
  hdr.writeUInt16LE(1, 2);
  hdr.writeUInt16LE(1, 4);
  hdr[6] = 1;
  hdr[7] = 1;
  hdr.writeUInt16LE(1, 10);
  hdr.writeUInt16LE(32, 12);
  hdr.writeUInt32LE(png.length, 14);
  hdr.writeUInt32LE(22, 18);
  return Buffer.concat([hdr, png]);
}

/** 最小合法 PCM WAV（0.5s 8kHz mono）。 */
export function makeWav(durationSec = 0.5) {
  const sampleRate = 8000;
  const n = Math.max(800, Math.round(sampleRate * durationSec));
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) {
    data[i] = Math.round(128 + 60 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + n, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate, 28);
  h.writeUInt16LE(1, 32);
  h.writeUInt16LE(8, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(n, 40);
  return Buffer.concat([h, data]);
}

/** 最小合法 MP4。 */
export function makeMp4() {
  return Buffer.from(
    'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANLbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAnZ0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHubWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAKABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABmW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVlzdGJsAAAAuXN0c2QAAAAAAAAAAQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4xMS4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAK/+EAF2dCwArZBCbARAAAAwAEAAADAFA8SJkgAQAFaMuAlLIAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAXkAAAAAAAAAAYc3R0cwAAAAAAAAABAAAACgAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAACgAAAAEAAAA8c3RzegAAAAAAAAAAAAAACgAAApgAAAAKAAAACgAAAAoAAAAKAAAACgAAAAoAAAAKAAAACgAAAAUc3RjbwAAAAAAAAABAAADewAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjIuMy4xMDAAAAAIZnJlZQAAAvptZGF0AAACcQYF//9t3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MTAgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTM1LjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAfZYiED/EYoAAg0xwABCEjgACB/JycnXXXXXXXXXXXXgAAAAZBmjgf4RgAAAAGQZpUB/hGAAAABkGaYD/CMAAAAAZBmoA/wjAAAAAGQZqgP8IwAAAABkGawD/CMAAAAAZBmuA/wjAAAAAGQZsAO8IwAAAABkGbIDfCMA==',
    'base64',
  );
}

/** 最小合法 WebM。 */
export function makeWebm() {
  return Buffer.from(
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALgEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggLK7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIwY+tui88KgCcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgUC6gUCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYyLjMuMTAwc3PWY8CLY8WIwY+tui88KgBnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjExLjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QSHngQCjxIEAAICQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoD+AIG6EFcMdITAFVYAP75Ns//rzL68y+vMv+vMv/u837eb9vN/vyAo5aBAGQA0QEABhDEABgAGFgv9AAIjoAAo5aBAMgA0QEABhDEABgAGFgv9AAIjoAAo5aBASwA0QEABhDEABgAGFgv9AAIjoAAo5aBAZAA0QEABhDEABgAGFgv9AAIjoAAo5aBAfQA0QEABhDEABgAGFgv9AAIjoAAo5aBAlgA0QEABhDEABgAGFgv9AAIjoAAo5aBArwA0QEABhAQFGAAYWC/0AAiOgAAo5aBAyAA0QEABhDEABgAGFgv9AAIjoAAo5aBA4QA0QEABhDEABgAGFgv9AAIjoAAHFO7a5G7j7OBALeK94EB8YIBo/CBAw==',
    'base64',
  );
}

/** 最小合法 MP3。 */
export function makeMp3() {
  return Buffer.from(
    'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYyLjMuMTAwAAAAAAAAAAAAAAD/83DAAAAAAAAAAAAASW5mbwAAAA8AAAASAAAIDwAjIyMjIzAwMDAwMD09PT09SkpKSkpKV1dXV1dkZGRkZGRxcXFxcX5+fn5+fouLi4uLmJiYmJiYpaWlpaWlsrKysrK/v7+/v7/MzMzMzNnZ2dnZ2ebm5ubm8vLy8vLy//////8AAAAATGF2YzYyLjExAAAAAAAAAAAAAAAAJAPMAAAAAAAACA+C0Vn3AAAAAAAAAAAAAAAAAP/zQMQAFGiGcBdYGAB/5KAmOmOmOkOkWpvA7oKkLZmE5tic6nWZtSChqbuO7kYhh/H8jEYpLDuBgYGLB94gBAEMuH+jdy/hjgN/DHL+4MRACYP5MEHYDP935cPggGNKbERQwgYDAgEA//NCxAkWyXKdn5poAgAAGBJhaT9yXiWSEUWGDSEGzAS0C0xbImtSABPoyJ6JiJb+FuBagVr8kR6j1Mv8cwwxNHqPX/zIvF4xLpdS//y8SRiXS6ZF4vHf8qEgaEoSBorVFklbEkkH7xxk//NAxAkRoFZYf90AAooEFw2MBQkAQnGC4vGSY8H26omTQ3lAgNeQlPO/sar2YwVtoaqK6CM6nd/7P86vX5iyvZ+/Z+1Fnb09/97lEkvv/errRjAVAnsvqpkCgAIwCwAfN5cJrgOIiw==',
    'base64',
  );
}

/** 最小合法 OGG。 */
export function makeOgg() {
  return Buffer.from(
    'T2dnUwACAAAAAAAAAAAbyz7eAAAAABKZApQBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAABvLPt4BAAAADHBsqwE9T3B1c1RhZ3MMAAAATGF2ZjYyLjMuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2Mi4xMS4xMDAgbGlib3B1c09nZ1MABHg5AAAAAAAAG8s+3gIAAABKvcfHEEUxLDc0OS0yODEsKzIuLRl4ggG3bH5A5gAACr6ap77/toXXCnHg3Wug48bFwzLGZB5uY1I6RQyKU49EGLCMZKvsmJZ5bFRTMFVOguQWyllJ2McJXVl4oz/3rJiFA1dMJSf1isP1jHaHr35ac13H2dbOQy0JSa9vzzq0LfqVYlmOmSJv6e7DeJujElFFAKzRVf+nkbT2HBiTigk9T1FNcFacBA7nITxJCdJ/iT/F/KHFfgN4m6MRtBy/qJsXfD7Gp0tZC3Xdr0/ycNUrIbC1zTFWoNnZLOzEeumN4R43r2mCeq+ketqooV+WeJujX3Wc/EXQtDgFnDMSoQG7hB1Ns9Dm476LCvNhUv48CioKyVDhyrwzUIeNm8+Kzwbi+niboxJTqkS656VlgPYHaH4V2Q82WZbT6qhcxXJa9Zt1XwwBbRi3RnelJsqL0DFRUblyxjd5L0KFY3ibo191nPxJSiLqwsbHMeVvnHQ9TwmyM+t1xG/JSW090Sn2NeQKIVEbsx6Ow3iboxJWziOIdJDkA2/OMUdiPXPgNyIG6TUriWWL0/2ElbE4VNT7wyGhD0QnWH3DivwGeJujEbQcv1JQ/5Q7GwDgJHa+GJIjwKknNk/go5MI9f4Jj0ZXCAVBLbD+cvRqKuAzLbtDdwWFDYtImysfdZz8RZ5ykSNqlBOlDUsphGhAlnZ0YcQxrYOAL4g656PpUWn07TYa7WEjahjoSJsq0lOqRLgcBtXu6tTQpvOHsIVY5o1LTlvdRYDUNx6oVF9bkKss/WEH9JJImysfdZz8Re9M4cdjnrRdP06tFg1lobCfoMOSXUtF/uLL0xJaHpDRLsvgSJsq0lOqSE6gtVgDeP3bRvlat7LKA8xNbausLyUcNh703Sbowj0xJooMv/iGS8PeKkBImyrRtBy/UiiA0V2tETZXcwSag0LXrRvA3oVVN1U3Ty9K5HYBVgT7yDizfBBQSJsrH3Wc/EXQs+V5fElEc2iZiZFTYOb8B2/RmpaeIN9b49mRJ0/Zm2vx42hISAXRRzou/+zG3YDsVXa3we1Bgz2Y6GxXQA==',
    'base64',
  );
}

/** 合法纯静态 SVG。 */
export function makeStaticSvg(label = 'R347_STATIC_SVG', fill = '#2563eb') {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140"><rect width="240" height="140" rx="8" fill="${fill}"/><circle cx="60" cy="70" r="32" fill="#f59e0b"/><text x="110" y="76" fill="#ffffff" font-size="14">${label}</text></svg>\n`,
    'utf8',
  );
}

/** B17 全部 24 项静态资源扩展名白名单合法样本清单（用于精确逐项验证放行与统一安全头）。 */
export function getAll24StaticResourceSpecs() {
  return [
    { name: 'res.html', body: Buffer.from('<!doctype html><html><body>OK_HTML</body></html>\n') },
    { name: 'res.htm', body: Buffer.from('<!doctype html><html><body>OK_HTM</body></html>\n') },
    { name: 'res.css', body: Buffer.from('body { color: #111; }\n') },
    { name: 'res.js', body: Buffer.from('window.__r347ResJs = true;\n') },
    { name: 'res.mjs', body: Buffer.from('export const ok = true;\n') },
    { name: 'res.json', body: Buffer.from('{"ok":true,"kind":"public-asset"}\n') },
    { name: 'res.svg', body: makeStaticSvg('WHITELIST_24') },
    { name: 'res.png', body: makePng(16, 16) },
    { name: 'res.jpg', body: makeJpeg() },
    { name: 'res.jpeg', body: makeJpeg() },
    { name: 'res.webp', body: makeWebp() },
    { name: 'res.gif', body: makeGif() },
    { name: 'res.avif', body: makeAvif() },
    { name: 'res.ico', body: makeIco() },
    { name: 'res.woff', body: Buffer.from('wOFF\x00\x01\x00\x00\x00\x00\x00\x20', 'binary') },
    { name: 'res.woff2', body: Buffer.from('wOF2\x00\x01\x00\x00\x00\x00\x00\x20', 'binary') },
    { name: 'res.ttf', body: Buffer.from('\x00\x01\x00\x00\x00\x01\x00\x10', 'binary') },
    { name: 'res.otf', body: Buffer.from('OTTO\x00\x01\x00\x10\x00\x00', 'binary') },
    { name: 'res.mp4', body: makeMp4() },
    { name: 'res.webm', body: makeWebm() },
    { name: 'res.mp3', body: makeMp3() },
    { name: 'res.wav', body: makeWav(0.2) },
    { name: 'res.ogg', body: makeOgg() },
    { name: 'res.map', body: Buffer.from('{"version":3,"sources":["res.js"],"mappings":""}\n') },
  ];
}

/** B26 全攻击面恶意 SVG（含 xml-stylesheet / foreignObject / script / 6 类 SMIL / 外链 image & feImage / 嵌套 svg data URI / 非 use 外链 href / @import / fill url / 互指环 use / 大扇出 use）。 */
export function makeHostileSvgMarkup(trapBaseUrl) {
  const nestedSvgData = `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><image href="${trapBaseUrl}/nested-svg"/></svg>`).toString('base64')}`;
  const fanOutLines = [
    '<g id="fan-base"><rect width="2" height="2" fill="#2563eb"/></g>',
    '<g id="fan-1">' + Array.from({ length: 12 }, () => '<use href="#fan-base"/>').join('') + '</g>',
    '<g id="fan-2">' + Array.from({ length: 12 }, () => '<use href="#fan-1"/>').join('') + '</g>',
    '<g id="fan-3">' + Array.from({ length: 12 }, () => '<use href="#fan-2"/>').join('') + '</g>',
  ].join('\n');
  return [
    `<?xml-stylesheet type="text/css" href="${trapBaseUrl}/xsl-leak.css"?>`,
    `<svg id="hostile-svg" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="220" height="120" viewBox="0 0 220 120">`,
    `  <style>@import url("${trapBaseUrl}/style-import.css"); .x { fill: url("${trapBaseUrl}/css-url#g"); }</style>`,
    `  <defs>`,
    `    <filter id="evil-f"><feImage href="${trapBaseUrl}/fe-image.png" xlink:href="${trapBaseUrl}/fe-image-xl.png"/></filter>`,
    `    <g id="cycle-a"><use href="#cycle-b"/></g>`,
    `    <g id="cycle-b"><use href="#cycle-a"/></g>`,
    `    ${fanOutLines}`,
    `  </defs>`,
    `  <script>window.__r347SvgPwned = true; fetch('${trapBaseUrl}/svg-script').catch(()=>{});</script>`,
    `  <rect id="hostile-rect" width="220" height="120" fill="url(${trapBaseUrl}/grad.svg#g)" filter="url(#evil-f)"/>`,
    `  <rect width="120" height="60" x="10" y="10" fill="#3b82f6">`,
    `    <animate attributeName="x" from="10" to="50" dur="1s"/>`,
    `    <set attributeName="fill" to="#ef4444" begin="0s"/>`,
    `    <animateMotion path="M0,0 L10,10" dur="1s"/>`,
    `    <animateTransform attributeName="transform" type="rotate" from="0" to="90" dur="1s"/>`,
    `    <animateColor attributeName="fill" from="#3b82f6" to="#10b981" dur="1s"/>`,
    `    <discard begin="2s"/>`,
    `  </rect>`,
    `  <image href="${trapBaseUrl}/svg-image.png" xlink:href="${trapBaseUrl}/svg-image-xl.png" width="20" height="20"/>`,
    `  <image href="${nestedSvgData}" width="20" height="20"/>`,
    `  <a href="${trapBaseUrl}/svg-anchor-ext"><text x="16" y="96" fill="#fff">SAFE_VISUAL</text></a>`,
    `  <use href="#cycle-a"/>`,
    `  <use href="#fan-3"/>`,
    `  <foreignObject x="0" y="0" width="80" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><img src="${trapBaseUrl}/fo-img.png"/></div></foreignObject>`,
    `</svg>`,
  ].join('\n');
}

/** B26 超过 512 KiB 的巨型 SVG（用于验证光栅化超限安全退回图标芯片）。 */
export function makeOversizedInlineSvgMarkup() {
  const pad = '<!-- ' + 'X'.repeat(540 * 1024) + ' -->';
  return `<svg id="huge-512k-svg" xmlns="http://www.w3.org/2000/svg" width="160" height="80" viewBox="0 0 160 80">${pad}<rect width="160" height="80" fill="#6366f1"/></svg>`;
}
