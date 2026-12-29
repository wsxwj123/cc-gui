// r349 M7: 72 态活态四季气象版画首页徽章（4 季 × 3 时段 × 6 天气，浅/深双色盘 + React useId 实例隔离 + 简洁首页零高保留锚点）。
import React, { useId, useMemo } from 'react';

const WEATHER_LABELS = {
  clear: '晴',
  cloudy: '多云',
  rain: '雨',
  snow: '雪',
  fog: '雾',
  wind: '风',
};

const SCENES = {
  'spring-morning': {
    title: '春 · 早 — 桃曦春岚',
    palette: {
      light: {
        glow: '#EFA98E', glowOp: 0.08, orb1: '#E59476', orb2: '#F0BC9F', orbOp: 0.96,
        far1: '#C5D8C9', far2: '#DEEAE1', farOp: 0.72, mid1: '#8AA993', mid2: '#B8CEBE', midOp: 0.90,
        near1: '#759781', near2: '#A8C2B0', nearOp: 0.88, ridge: '#688873', ridgeOp: 0.34,
        cloud: '#C5B0A3', cloudOp: 0.66, mist: '#8CA696', mistOp: 0.48, ink: '#45544A', inkOp: 0.86,
        petal: '#E39AA5', petalOp: 0.88,
      },
      dark: {
        glow: '#E39A80', glowOp: 0.24, orb1: '#E6A084', orb2: '#F1C1A4', orbOp: 0.94,
        far1: '#6D8F7C', far2: '#42594D', farOp: 0.64, mid1: '#7CA38B', mid2: '#466152', midOp: 0.84,
        near1: '#678F78', near2: '#395044', nearOp: 0.86, ridge: '#B9D6C4', ridgeOp: 0.28,
        cloud: '#C2A89C', cloudOp: 0.48, mist: '#88A695', mistOp: 0.44, ink: '#CCD9D0', inkOp: 0.76,
        petal: '#ECAEB7', petalOp: 0.88,
      },
    },
  },
  'spring-noon': {
    title: '春 · 中 — 晴日春溪',
    palette: {
      light: {
        glow: '#E9C48E', glowOp: 0.10, orb1: '#E3B674', orb2: '#F0D29C', orbOp: 0.94,
        far1: '#BCD2C3', far2: '#D9E7DE', farOp: 0.70, mid1: '#80A28D', mid2: '#B3CDBA', midOp: 0.90,
        near1: '#698F7A', near2: '#A3C0AE', nearOp: 0.88, ridge: '#5D806B', ridgeOp: 0.34,
        cloud: '#A0B8AC', cloudOp: 0.68, mist: '#6E9486', mistOp: 0.58, ink: '#44584D', inkOp: 0.80,
        petal: '#E39AA6', petalOp: 0.86,
      },
      dark: {
        glow: '#DFBC87', glowOp: 0.23, orb1: '#E7C288', orb2: '#F3D9A9', orbOp: 0.92,
        far1: '#66897A', far2: '#3B5248', farOp: 0.62, mid1: '#759D88', mid2: '#405D4F', midOp: 0.84,
        near1: '#608B76', near2: '#344D41', nearOp: 0.86, ridge: '#B8D6C6', ridgeOp: 0.28,
        cloud: '#A2BEB1', cloudOp: 0.48, mist: '#8CB6A8', mistOp: 0.54, ink: '#C6D8CE', inkOp: 0.74,
        petal: '#ECAFB9', petalOp: 0.86,
      },
    },
  },
  'spring-evening': {
    title: '春 · 晚 — 春山胧月',
    palette: {
      light: {
        glow: '#DCC99D', glowOp: 0.13, orb1: '#D8BA7C', orb2: '#E9D39D', orbOp: 0.96,
        far1: '#B0C2C0', far2: '#D1DEDC', farOp: 0.70, mid1: '#738F90', mid2: '#A5BABA', midOp: 0.88,
        near1: '#5C777A', near2: '#92AAAC', nearOp: 0.90, ridge: '#506B6E', ridgeOp: 0.34,
        cloud: '#98ACA8', cloudOp: 0.56, mist: '#759092', mistOp: 0.54, ink: '#45585A', inkOp: 0.84,
        star: '#C2A366', starOp: 0.88, petal: '#DFA0AC', petalOp: 0.88,
      },
      dark: {
        glow: '#E6D6A8', glowOp: 0.26, orb1: '#F1E0B2', orb2: '#FAF0CE', orbOp: 0.96,
        far1: '#5D7B7F', far2: '#33484C', farOp: 0.64, mid1: '#6D8D92', mid2: '#3B5357', midOp: 0.84,
        near1: '#55767B', near2: '#2D4347', nearOp: 0.88, ridge: '#B6D0D2', ridgeOp: 0.30,
        cloud: '#93AEB0', cloudOp: 0.44, mist: '#89A8AA', mistOp: 0.50, ink: '#BDD2D3', inkOp: 0.76,
        star: '#F1E0B2', starOp: 0.88, petal: '#EBBAC3', petalOp: 0.88,
      },
    },
  },
  'summer-morning': {
    title: '夏 · 早 — 松岚朝晖',
    palette: {
      light: {
        glow: '#E5B87D', glowOp: 0.08, orb1: '#DB9D5A', orb2: '#EBC189', orbOp: 0.96,
        far1: '#A9C8C1', far2: '#CCE2DC', farOp: 0.72, mid1: '#649286', mid2: '#9CBFB6', midOp: 0.90,
        near1: '#4D7B70', near2: '#89B0A7', nearOp: 0.90, ridge: '#416B61', ridgeOp: 0.34,
        cloud: '#B4B29D', cloudOp: 0.64, mist: '#699088', mistOp: 0.52, ink: '#374D48', inkOp: 0.86,
      },
      dark: {
        glow: '#E0B274', glowOp: 0.25, orb1: '#E6AE70', orb2: '#F2CCA0', orbOp: 0.94,
        far1: '#59847D', far2: '#324E4A', farOp: 0.64, mid1: '#679B8F', mid2: '#385A53', midOp: 0.86,
        near1: '#4F8076', near2: '#2B4943', nearOp: 0.88, ridge: '#AAD2C8', ridgeOp: 0.30,
        cloud: '#B5B5A2', cloudOp: 0.46, mist: '#7EA9A1', mistOp: 0.48, ink: '#C6D9D3', inkOp: 0.78,
      },
    },
  },
  'summer-noon': {
    title: '夏 · 中 — 晴岚叠嶂',
    palette: {
      light: {
        glow: '#E7C278', glowOp: 0.12, orb1: '#DCA854', orb2: '#ECCA83', orbOp: 0.95,
        far1: '#A5C6BF', far2: '#C8DFDA', farOp: 0.72, mid1: '#5B8B7E', mid2: '#95BAB0', midOp: 0.90,
        near1: '#47766A', near2: '#82A99F', nearOp: 0.90, ridge: '#3C675C', ridgeOp: 0.36,
        cloud: '#88ABA4', cloudOp: 0.64, mist: '#5E8880', mistOp: 0.54, ink: '#39524C', inkOp: 0.82,
      },
      dark: {
        glow: '#E3BE74', glowOp: 0.26, orb1: '#E8BC6E', orb2: '#F3D698', orbOp: 0.94,
        far1: '#547F79', far2: '#2D4946', farOp: 0.64, mid1: '#62958A', mid2: '#345750', midOp: 0.86,
        near1: '#4B7D73', near2: '#284540', nearOp: 0.88, ridge: '#A6CFC6', ridgeOp: 0.30,
        cloud: '#95B8B2', cloudOp: 0.50, mist: '#7BA69E', mistOp: 0.50, ink: '#C1D7D1', inkOp: 0.76,
      },
    },
  },
  'summer-evening': {
    title: '夏 · 晚 — 清月流萤',
    palette: {
      light: {
        glow: '#9CB8C6', glowOp: 0.16, orb1: '#AFC2CC', orb2: '#D4DFE5', orbOp: 0.96,
        far1: '#95B0BA', far2: '#C1D3DA', farOp: 0.70, mid1: '#5B7C8B', mid2: '#92AEB9', midOp: 0.90,
        near1: '#456574', near2: '#7C99A7', nearOp: 0.92, ridge: '#3B5968', ridgeOp: 0.34,
        cloud: '#88A0AE', cloudOp: 0.54, mist: '#5E7C8B', mistOp: 0.54, ink: '#3A515E', inkOp: 0.82,
        star: '#6C8A9A', starOp: 0.82, firefly: '#DA9E3F', fireflyGlow: '#E6B254',
      },
      dark: {
        glow: '#BDD8E6', glowOp: 0.25, orb1: '#E7F0F2', orb2: '#F6FAFA', orbOp: 0.97,
        far1: '#4D7183', far2: '#283F4D', farOp: 0.64, mid1: '#5B8296', mid2: '#304B59', midOp: 0.86,
        near1: '#446A7D', near2: '#243C49', nearOp: 0.90, ridge: '#A6C5D6', ridgeOp: 0.32,
        cloud: '#88A6B8', cloudOp: 0.44, mist: '#7999AA', mistOp: 0.50, ink: '#B8D0DD', inkOp: 0.74,
        star: '#DCEAF2', starOp: 0.86, firefly: '#F5CB72', fireflyGlow: '#F5C45E',
      },
    },
  },
  'autumn-morning': {
    title: '秋 · 早 — 陶橘晨岭',
    palette: {
      light: {
        glow: '#E49368', glowOp: 0.05, orb1: '#D97C4E', orb2: '#E49A6C', orbOp: 0.97,
        far1: '#DFC3B1', far2: '#F0E1D6', farOp: 0.76, mid1: '#C18769', mid2: '#DFC1AE', midOp: 0.92,
        near1: '#B5795B', near2: '#D8B7A3', nearOp: 0.90, ridge: '#A2674A', ridgeOp: 0.34,
        cloud: '#C99F89', cloudOp: 0.72, mist: '#B88972', mistOp: 0.58, ink: '#473B35', inkOp: 0.90,
      },
      dark: {
        glow: '#DE8558', glowOp: 0.24, orb1: '#E1885A', orb2: '#EDA87C', orbOp: 0.95,
        far1: '#8E6755', far2: '#543C32', farOp: 0.64, mid1: '#B47C60', mid2: '#664536', midOp: 0.86,
        near1: '#9F6A50', near2: '#57392B', nearOp: 0.88, ridge: '#E0B59D', ridgeOp: 0.30,
        cloud: '#C99B84', cloudOp: 0.50, mist: '#B68973', mistOp: 0.48, ink: '#D8C6BB', inkOp: 0.82,
      },
    },
  },
  'autumn-noon': {
    title: '秋 · 中 — 高秋远雁',
    palette: {
      light: {
        glow: '#E4A66E', glowOp: 0.08, orb1: '#DA9254', orb2: '#EBB57D', orbOp: 0.96,
        far1: '#DDC0AB', far2: '#EFE0D3', farOp: 0.72, mid1: '#BC805F', mid2: '#DABAA5', midOp: 0.90,
        near1: '#A96D4E', near2: '#D0AE97', nearOp: 0.90, ridge: '#965D40', ridgeOp: 0.34,
        cloud: '#C59E86', cloudOp: 0.62, mist: '#B1836A', mistOp: 0.52, ink: '#4A3D34', inkOp: 0.86,
        leaf: '#CE6E45', leafOp: 0.86,
      },
      dark: {
        glow: '#E2A46B', glowOp: 0.24, orb1: '#E6A66B', orb2: '#F2C693', orbOp: 0.94,
        far1: '#8D6854', far2: '#533C30', farOp: 0.64, mid1: '#AF795B', mid2: '#634332', midOp: 0.86,
        near1: '#996449', near2: '#513527', nearOp: 0.88, ridge: '#DDBB9F', ridgeOp: 0.30,
        cloud: '#C49F88', cloudOp: 0.46, mist: '#B2876F', mistOp: 0.46, ink: '#D6C4B7', inkOp: 0.78,
        leaf: '#E4865D', leafOp: 0.88,
      },
    },
  },
  'autumn-evening': {
    title: '秋 · 晚 — 秋月归雁',
    palette: {
      light: {
        glow: '#E5BC86', glowOp: 0.14, orb1: '#DDA96A', orb2: '#EDC996', orbOp: 0.96,
        far1: '#C8AEA2', far2: '#E0D0C8', farOp: 0.70, mid1: '#986B5B', mid2: '#C3A498', midOp: 0.90,
        near1: '#805648', near2: '#B29083', nearOp: 0.92, ridge: '#6E473A', ridgeOp: 0.34,
        cloud: '#B29183', cloudOp: 0.56, mist: '#946F60', mistOp: 0.56, ink: '#463731', inkOp: 0.86,
        star: '#C5965C', starOp: 0.86,
      },
      dark: {
        glow: '#E9C187', glowOp: 0.28, orb1: '#EEBF82', orb2: '#F8DBA9', orbOp: 0.96,
        far1: '#7D5E54', far2: '#49352F', farOp: 0.64, mid1: '#9B7061', mid2: '#573D34', midOp: 0.86,
        near1: '#845B4E', near2: '#473029', nearOp: 0.88, ridge: '#D6B3A4', ridgeOp: 0.30,
        cloud: '#B39184', cloudOp: 0.44, mist: '#A88576', mistOp: 0.52, ink: '#D2BFB7', inkOp: 0.76,
        star: '#F2D0A1', starOp: 0.88,
      },
    },
  },
  'winter-morning': {
    title: '冬 · 早 — 雪岭晨曦',
    palette: {
      light: {
        glow: '#E2C6A6', glowOp: 0.08, orb1: '#D8B28A', orb2: '#EBD2B3', orbOp: 0.96,
        far1: '#B6C7D4', far2: '#D8E3EB', farOp: 0.72, mid1: '#7D94A9', mid2: '#B5C5D3', midOp: 0.90,
        near1: '#667F97', near2: '#A2B5C7', nearOp: 0.90, snowTop: '#FFFFFF', snowOp: 0.90,
        snowLine: '#FFFFFF', snowLineOp: 0.88, ridge: '#5B748C', ridgeOp: 0.30,
        cloud: '#A5B4C1', cloudOp: 0.66, mist: '#8298AE', mistOp: 0.54, ink: '#425364', inkOp: 0.84,
      },
      dark: {
        glow: '#E4C7A6', glowOp: 0.24, orb1: '#E6C59F', orb2: '#F2DCC0', orbOp: 0.94,
        far1: '#667F96', far2: '#3A4B5C', farOp: 0.66, mid1: '#7994AC', mid2: '#415569', midOp: 0.86,
        near1: '#617D98', near2: '#34475B', nearOp: 0.88, snowTop: '#DCE9F6', snowOp: 0.44,
        snowLine: '#E6F1FB', snowLineOp: 0.58, ridge: '#C8DBEC', ridgeOp: 0.34,
        cloud: '#A0B4C6', cloudOp: 0.46, mist: '#8AA3BA', mistOp: 0.50, ink: '#C9D8E6', inkOp: 0.76,
      },
    },
  },
  'winter-noon': {
    title: '冬 · 中 — 晴雪寒松',
    palette: {
      light: {
        glow: '#DBD3C0', glowOp: 0.10, orb1: '#D2BE9B', orb2: '#E7DCBF', orbOp: 0.94,
        far1: '#BBC9D5', far2: '#DBE4EC', farOp: 0.72, mid1: '#869DB1', mid2: '#BCCBD7', midOp: 0.88,
        near1: '#6E879E', near2: '#A8BACA', nearOp: 0.88, snowTop: '#FFFFFF', snowOp: 0.92,
        snowLine: '#FFFFFF', snowLineOp: 0.92, ridge: '#5F7991', ridgeOp: 0.28,
        cloud: '#A3B2C0', cloudOp: 0.60, mist: '#849AB0', mistOp: 0.48, ink: '#44586B', inkOp: 0.86,
        flake: '#859BB0', flakeOp: 0.72,
      },
      dark: {
        glow: '#E4DEC8', glowOp: 0.24, orb1: '#EBE1C9', orb2: '#F6F0DF', orbOp: 0.94,
        far1: '#688197', far2: '#3A4C5E', farOp: 0.64, mid1: '#7B96AE', mid2: '#43586B', midOp: 0.84,
        near1: '#64809A', near2: '#364A5D', nearOp: 0.86, snowTop: '#E2EEF9', snowOp: 0.46,
        snowLine: '#EBF4FC', snowLineOp: 0.60, ridge: '#CADCED', ridgeOp: 0.34,
        cloud: '#9EB2C4', cloudOp: 0.44, mist: '#8CA4BA', mistOp: 0.46, ink: '#C2D5E7', inkOp: 0.80,
        flake: '#D8E6F2', flakeOp: 0.76,
      },
    },
  },
  'winter-evening': {
    title: '冬 · 晚 — 雪夜暖灯',
    palette: {
      light: {
        glow: '#A6BFD4', glowOp: 0.16, orb1: '#95AEC4', orb2: '#BFD1E0', orbOp: 0.96,
        far1: '#9EB3C6', far2: '#C8D6E3', farOp: 0.70, mid1: '#657F98', mid2: '#9CB1C5', midOp: 0.90,
        near1: '#4F6983', near2: '#89A0B6', nearOp: 0.92, snowTop: '#F8FBFE', snowOp: 0.82,
        snowLine: '#FFFFFF', snowLineOp: 0.76, ridge: '#435C76', ridgeOp: 0.30,
        cloud: '#889FB4', cloudOp: 0.52, mist: '#667F98', mistOp: 0.52, ink: '#3A5065', inkOp: 0.82,
        star: '#6C87A2', starOp: 0.82, flake: '#7D95AE', flakeOp: 0.68, lamp: '#D97542', lampGlow: '#E8925C',
      },
      dark: {
        glow: '#C6DEF2', glowOp: 0.25, orb1: '#E8F1F8', orb2: '#F6FAFD', orbOp: 0.97,
        far1: '#526E88', far2: '#2B3F52', farOp: 0.66, mid1: '#62819E', mid2: '#344A60', midOp: 0.86,
        near1: '#4B6986', near2: '#273B4E', nearOp: 0.90, snowTop: '#DAE9F7', snowOp: 0.40,
        snowLine: '#E6F1FC', snowLineOp: 0.52, ridge: '#BDD5EA', ridgeOp: 0.34,
        cloud: '#8BA4BC', cloudOp: 0.42, mist: '#7B96B0', mistOp: 0.48, ink: '#BFD4E8', inkOp: 0.76,
        star: '#DEEBF7', starOp: 0.88, flake: '#D6E6F4', flakeOp: 0.74, lamp: '#F49D66', lampGlow: '#EC8A4E',
      },
    },
  },
};

function birdAnimated(x, y, scale, rot, color, op, style, glideCls, glideDur, delay) {
  const s = scale || 1;
  const r = rot || 0;
  let d = 'M-8.8 -1.7 C-5.5 -2.8, -2.4 -1.3, 0.2 1.3 C2.2 -1.6, 5.6 -3.5, 9.4 -2.5 C6.1 -1.6, 3.2 0.3, 0.6 2.9 C-0.1 3.3, -0.7 2.7, -1.2 2.0 C-3.4 0.0, -6.0 -0.9, -8.8 -1.7 Z';
  if (style === 'swallow') {
    d = 'M-8.8 -1.5 C-5.5 -3.3, -2.2 -1.8, 0.1 1.0 C2.2 -1.9, 5.8 -3.7, 9.6 -2.1 C6.4 -1.6, 3.2 -0.1, 0.4 2.6 C-0.3 3.3, -0.9 2.5, -1.4 1.7 C-3.7 -0.2, -6.2 -1.1, -8.8 -1.5 Z';
  } else if (style === 'goose') {
    d = 'M-8.2 0.4 C-5.0 -1.9, -2.0 -1.6, 0.1 0.5 C2.1 -1.7, 5.2 -2.1, 8.6 0.2 C5.6 -0.6, 2.6 -0.3, 0.1 1.7 C-2.5 -0.3, -5.2 -0.5, -8.2 0.4 Z';
  }
  const gCls = glideCls || 'sc-anim-bird-a';
  const gDur = glideDur || 10.3;
  const wDur = (gDur * 0.68).toFixed(1);
  const del = delay || 0;
  return `<g class="${gCls}" style="animation-duration:${gDur}s;animation-delay:${del}s"><g transform="translate(${x},${y}) rotate(${r}) scale(${s})"><path class="sc-anim-wing" style="animation-duration:${wDur}s;animation-delay:${(del * 0.7).toFixed(1)}s" d="${d}" fill="${color}" opacity="${op}"/></g></g>`;
}

function petalAnimated(x, y, scale, rot, color, op, cls, dur, delay) {
  return `<g transform="translate(${x},${y})"><g class="${cls}" style="animation-duration:${dur}s;animation-delay:${delay}s"><path d="M0 -3.4 C1.9 -1.9, 2.1 1.5, 0 3.4 C-1.7 1.6, -1.5 -1.7, 0 -3.4 Z" transform="rotate(${rot}) scale(${scale})" fill="${color}" opacity="${op}"/></g></g>`;
}

function autumnLeafAnimated(x, y, scale, rot, color, op, cls, dur, delay) {
  return `<g transform="translate(${x},${y})"><g class="${cls}" style="animation-duration:${dur}s;animation-delay:${delay}s"><path d="M-4.4 0.6 C-2.3 -1.9, 1.5 -2.3, 4.6 -0.2 C2.1 2.0, -1.7 2.3, -4.4 0.6 Z" transform="rotate(${rot}) scale(${scale})" fill="${color}" opacity="${op}"/></g></g>`;
}

function starFour(x, y, size, color, op, dur, delay) {
  const inner = size * 0.24;
  return `<path class="sc-anim-twinkle" style="animation-duration:${dur}s;animation-delay:${delay}s" d="M${x} ${y - size} L${x + inner} ${y - inner} L${x + size} ${y} L${x + inner} ${y + inner} L${x} ${y + size} L${x - inner} ${y + inner} L${x - size} ${y} L${x - inner} ${y - inner} Z" fill="${color}" opacity="${op}"/>`;
}

function starDot(x, y, r, color, op, dur, delay) {
  return `<circle class="sc-anim-twinkle" style="animation-duration:${dur}s;animation-delay:${delay}s" cx="${x}" cy="${y}" r="${r}" fill="${color}" opacity="${op}"/>`;
}

function snowFlakeAnimated(x, y, r, color, op, cls, dur, delay) {
  return `<g transform="translate(${x},${y})"><circle class="${cls}" style="animation-duration:${dur}s;animation-delay:${delay}s" cx="0" cy="0" r="${r}" fill="${color}" opacity="${op}"/></g>`;
}

function fireflyAnimated(uid, x, y, rCore, rGlow, p, cls, dur, delay) {
  return `<g transform="translate(${x},${y})"><g class="${cls}" style="animation-duration:${dur}s;animation-delay:${delay}s"><circle cx="0" cy="0" r="${rGlow}" fill="url(#${uid}-ff-glow)"/><circle cx="0" cy="0" r="${rCore}" fill="${p.firefly}" opacity="0.96"/></g></g>`;
}

function songPineAnimated(x, baseY, h, lean, color, op, dur, delay) {
  const tipX = x + lean;
  const tipY = baseY - h;
  return `<g class="sc-anim-pine" style="animation-duration:${dur}s;animation-delay:${delay}s" stroke="${color}" stroke-linecap="round" fill="none" opacity="${op}">
    <path d="M${x} ${baseY} Q${x + lean * 0.45} ${baseY - h * 0.55}, ${tipX} ${tipY}" stroke-width="0.9"/>
    <path d="M${x + lean * 0.35 - h * 0.28} ${baseY - h * 0.34} Q${x + lean * 0.35 - h * 0.04} ${baseY - h * 0.41}, ${x + lean * 0.35 + h * 0.24} ${baseY - h * 0.30}" stroke-width="1.05"/>
    <path d="M${x + lean * 0.58 - h * 0.22} ${baseY - h * 0.56} Q${x + lean * 0.58 + h * 0.04} ${baseY - h * 0.64}, ${x + lean * 0.58 + h * 0.29} ${baseY - h * 0.54}" stroke-width="1.0"/>
    <path d="M${x + lean * 0.78 - h * 0.21} ${baseY - h * 0.77} Q${x + lean * 0.78} ${baseY - h * 0.84}, ${x + lean * 0.78 + h * 0.16} ${baseY - h * 0.75}" stroke-width="0.92"/>
    <path d="M${tipX - h * 0.11} ${tipY + h * 0.06} Q${tipX} ${tipY - h * 0.03}, ${tipX + h * 0.12} ${tipY + h * 0.05}" stroke-width="0.85"/>
  </g>`;
}

function horizontalLines(lines, color, op) {
  return lines.map(([x1, x2, y, sw, lop]) =>
    `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="${sw || 0.95}" stroke-linecap="round" opacity="${lop !== undefined ? lop : op}"/>`,
  ).join('');
}

function animatedRipples(lines, color, op) {
  const classes = ['sc-anim-ripple-a', 'sc-anim-ripple-b', 'sc-anim-ripple-c'];
  const delays = [-1.4, -4.1, -6.7, -2.8, -5.3, -0.9, -7.2];
  return lines.map(([x1, x2, y, sw, lop], idx) =>
    `<g class="${classes[idx % classes.length]}" style="animation-delay:${delays[idx % delays.length]}s"><line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="${sw || 0.95}" stroke-linecap="round" opacity="${lop !== undefined ? lop : op}"/></g>`,
  ).join('');
}

function buildWeatherOverlay(uid, weather, isDark, p) {
  if (weather === 'clear') return { defs: '', orbOpacity: 1, underMountains: '', overMountains: '' };

  if (weather === 'cloudy') {
    const cFill = isDark ? '#A5B0BD' : '#8F8A83';
    const cLine = isDark ? '#C5CED8' : '#7E7870';
    return {
      defs: `<linearGradient id="${uid}-wcloud-grad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${cFill}" stop-opacity="${isDark ? 0.30 : 0.24}"/><stop offset="100%" stop-color="${cFill}" stop-opacity="0.02"/></linearGradient>`,
      orbOpacity: 0.56,
      underMountains: '',
      overMountains: `<g class="sc-weather-layer" data-weather-layer="cloudy" mask="url(#${uid}-mask-x)">
        <g class="sc-w-cloud-a" mask="url(#${uid}-mask-hatch-soft)">
          <path d="M124 64 C132 51, 152 46, 170 50 C182 37, 208 35, 226 45 C242 40, 264 46, 274 60 L282 64 Z" fill="url(#${uid}-wcloud-grad)"/>
          <path d="M118 64.5 L286 64.5" stroke="${cLine}" stroke-width="0.85" stroke-linecap="round" opacity="${isDark ? 0.36 : 0.42}"/>
          <path d="M144 69 L252 69" stroke="${cLine}" stroke-width="0.75" stroke-linecap="round" opacity="${isDark ? 0.24 : 0.28}"/>
        </g>
        <g class="sc-w-cloud-b" mask="url(#${uid}-mask-hatch-soft)">
          <path d="M256 76 C266 64, 286 60, 304 65 C318 54, 346 53, 362 64 C376 62, 392 67, 400 76 Z" fill="url(#${uid}-wcloud-grad)"/>
          <path d="M252 76.5 L404 76.5" stroke="${cLine}" stroke-width="0.85" stroke-linecap="round" opacity="${isDark ? 0.32 : 0.38}"/>
        </g>
        <g class="sc-w-cloud-a" style="animation-duration:21.7s;animation-delay:-6.4s">
          <path d="M72 48 L156 48" stroke="${cLine}" stroke-width="0.9" stroke-linecap="round" opacity="${isDark ? 0.32 : 0.38}"/>
          <path d="M84 48 C88 40, 102 38, 112 42 C120 35, 136 36, 144 48" fill="none" stroke="${cLine}" stroke-width="0.82" stroke-linecap="round" opacity="${isDark ? 0.34 : 0.42}"/>
        </g>
      </g>`,
    };
  }

  if (weather === 'rain') {
    const rColor = isDark ? '#A8C0D0' : '#6A7B88';
    const mistFill = isDark ? '#7890A2' : '#9AA9B4';
    const streaks = [
      [86, 26, 14, 2.1, -0.3], [114, 42, 12, 2.6, -1.5], [142, 24, 15, 2.3, -0.8],
      [170, 50, 12, 2.8, -2.1], [198, 28, 14, 2.2, -1.1], [224, 46, 13, 2.7, -0.4],
      [250, 24, 15, 2.4, -1.9], [278, 42, 12, 2.1, -0.6], [306, 28, 14, 2.9, -2.4],
      [334, 48, 13, 2.3, -1.3], [362, 32, 14, 2.6, -0.9], [100, 68, 11, 2.5, -1.7],
      [156, 74, 12, 2.2, -0.5], [212, 70, 11, 2.8, -2.2], [264, 76, 12, 2.4, -1.0],
      [320, 72, 11, 2.7, -1.8], [382, 58, 11, 2.3, -0.7], [130, 34, 13, 2.9, -2.5],
      [184, 36, 12, 2.5, -1.6], [238, 60, 11, 2.3, -0.9], [292, 58, 12, 2.7, -2.0],
      [348, 66, 11, 2.4, -1.2],
    ];
    const rainSvg = streaks.map(([x, y, len, dur, delay]) => {
      const dx = (-len * 0.45).toFixed(1);
      const dy = (len * 0.90).toFixed(1);
      return `<g transform="translate(${x},${y})"><line class="sc-w-rain" style="animation-duration:${dur}s;animation-delay:${delay}s" x1="0" y1="0" x2="${dx}" y2="${dy}" stroke="${rColor}" stroke-width="0.68" stroke-linecap="round" opacity="${isDark ? 0.54 : 0.48}"/></g>`;
    }).join('');
    const ripples = [
      [142, 133, 4.6, 1.35, 3.7, -0.4], [196, 137, 5.2, 1.45, 4.3, -1.9],
      [258, 132, 4.8, 1.35, 3.9, -2.8], [314, 136, 4.4, 1.25, 4.7, -1.1],
      [224, 129, 3.8, 1.15, 5.1, -3.4],
    ];
    const rippleSvg = ripples.map(([cx, cy, rx, ry, dur, delay]) =>
      `<g transform="translate(${cx},${cy})"><ellipse class="sc-w-ripple" style="animation-duration:${dur}s;animation-delay:${delay}s" cx="0" cy="0" rx="${rx}" ry="${ry}" fill="none" stroke="${rColor}" stroke-width="0.76" opacity="${isDark ? 0.56 : 0.52}"/></g>`,
    ).join('');
    return {
      defs: `<linearGradient id="${uid}-rain-veil" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${mistFill}" stop-opacity="0"/><stop offset="32%" stop-color="${mistFill}" stop-opacity="${isDark ? 0.09 : 0.065}"/><stop offset="72%" stop-color="${mistFill}" stop-opacity="${isDark ? 0.05 : 0.035}"/><stop offset="100%" stop-color="${mistFill}" stop-opacity="0"/></linearGradient>`,
      orbOpacity: 0.28,
      underMountains: '',
      overMountains: `<g class="sc-weather-layer" data-weather-layer="rain" mask="url(#${uid}-mask-x)"><rect x="0" y="6" width="460" height="92" fill="url(#${uid}-rain-veil)"/>${rainSvg}${rippleSvg}</g>`,
    };
  }

  if (weather === 'snow') {
    const farColor = isDark ? '#CBDCEB' : '#8CA0B2';
    const nearColor = isDark ? '#ECF4FC' : '#748B9F';
    const mistColor = isDark ? '#8EA8BF' : '#D9E3EC';
    const farFlakes = [
      [92, 34, 0.78, 13.7, -1.2], [134, 48, 0.85, 14.9, -4.6], [168, 28, 0.75, 12.7, -7.8],
      [208, 42, 0.88, 15.1, -2.5], [244, 32, 0.80, 13.3, -9.1], [286, 46, 0.85, 14.3, -5.3],
      [324, 30, 0.78, 12.9, -3.4], [362, 44, 0.82, 15.7, -8.2], [116, 78, 0.85, 13.9, -6.1],
      [188, 72, 0.80, 14.7, -1.9], [266, 74, 0.86, 13.1, -7.2], [344, 78, 0.82, 15.3, -4.0],
    ];
    const nearFlakes = [
      [106, 54, 1.32, 8.9, -0.6], [154, 64, 1.48, 10.3, -3.2], [198, 52, 1.28, 9.7, -5.8],
      [236, 66, 1.52, 8.3, -1.9], [278, 56, 1.35, 10.9, -4.4], [318, 68, 1.42, 9.1, -7.1],
      [356, 58, 1.26, 10.1, -2.7], [176, 94, 1.36, 9.3, -6.3], [296, 92, 1.30, 8.7, -3.9],
    ];
    const farSvg = farFlakes.map(([x, y, r, dur, delay], idx) =>
      snowFlakeAnimated(x, y, r, farColor, isDark ? 0.56 : 0.58, idx % 2 === 0 ? 'sc-anim-snow-a' : 'sc-anim-snow-b', dur, delay),
    ).join('');
    const nearSvg = nearFlakes.map(([x, y, r, dur, delay], idx) =>
      snowFlakeAnimated(x, y, r, nearColor, isDark ? 0.86 : 0.78, idx % 2 === 0 ? 'sc-anim-snow-b' : 'sc-anim-snow-a', dur, delay),
    ).join('');
    return {
      defs: `<linearGradient id="${uid}-snow-mist" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${mistColor}" stop-opacity="0"/><stop offset="52%" stop-color="${mistColor}" stop-opacity="${isDark ? 0.16 : 0.28}"/><stop offset="100%" stop-color="${mistColor}" stop-opacity="0"/></linearGradient>`,
      orbOpacity: 0.66,
      underMountains: '',
      overMountains: `<g class="sc-weather-layer" data-weather-layer="snow" mask="url(#${uid}-mask-x)"><rect x="0" y="74" width="460" height="58" fill="url(#${uid}-snow-mist)"/>${farSvg}${nearSvg}</g>`,
    };
  }

  if (weather === 'fog') {
    const fogBase = isDark ? '#9BA8B4' : '#FAF9F6';
    const fogTint = isDark ? '#6D7E8C' : '#C9C4BC';
    return {
      defs: `<linearGradient id="${uid}-fog-band" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${fogBase}" stop-opacity="0"/><stop offset="46%" stop-color="${fogBase}" stop-opacity="${isDark ? 0.24 : 0.74}"/><stop offset="100%" stop-color="${fogBase}" stop-opacity="0"/></linearGradient>
        <linearGradient id="${uid}-fog-tint" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="${fogTint}" stop-opacity="0"/><stop offset="30%" stop-color="${fogTint}" stop-opacity="${isDark ? 0.22 : 0.26}"/><stop offset="70%" stop-color="${fogTint}" stop-opacity="${isDark ? 0.22 : 0.26}"/><stop offset="100%" stop-color="${fogTint}" stop-opacity="0"/></linearGradient>`,
      orbOpacity: 0.48,
      underMountains: '',
      overMountains: `<g class="sc-weather-layer" data-weather-layer="fog" mask="url(#${uid}-mask-x)">
        <g class="sc-w-fog-a" style="animation-duration:23.7s"><ellipse cx="220" cy="88" rx="180" ry="15" fill="url(#${uid}-fog-band)"/><line x1="92" y1="88" x2="210" y2="88" stroke="${fogTint}" stroke-width="0.9" stroke-linecap="round" opacity="${isDark ? 0.34 : 0.44}"/></g>
        <g class="sc-w-fog-b" style="animation-duration:19.1s;animation-delay:-4.2s"><ellipse cx="246" cy="107" rx="196" ry="17" fill="url(#${uid}-fog-band)"/><rect x="64" y="102" width="332" height="10" rx="5" fill="url(#${uid}-fog-tint)"/><line x1="158" y1="107" x2="342" y2="107" stroke="${fogTint}" stroke-width="0.95" stroke-linecap="round" opacity="${isDark ? 0.38 : 0.50}"/></g>
        <g class="sc-w-fog-a" style="animation-duration:27.1s;animation-delay:-11.4s"><ellipse cx="218" cy="124" rx="204" ry="15" fill="url(#${uid}-fog-band)"/><line x1="112" y1="125" x2="286" y2="125" stroke="${fogTint}" stroke-width="0.85" stroke-linecap="round" opacity="${isDark ? 0.34 : 0.42}"/></g>
      </g>`,
    };
  }

  if (weather === 'wind') {
    const wColor = p.cloud || (isDark ? '#B8C4CE' : '#9E968E');
    return {
      defs: '',
      orbOpacity: 0.94,
      underMountains: '',
      overMountains: `<g class="sc-weather-layer" data-weather-layer="wind" mask="url(#${uid}-mask-x)" fill="none" stroke="${wColor}" stroke-linecap="round">
        <path class="sc-w-wind" style="animation-duration:5.3s;animation-delay:-0.6s" d="M78 46 C126 39, 174 52, 226 42 C246 38, 260 32, 254 27 C248 22, 236 27, 240 34" stroke-width="0.92" stroke-dasharray="92 48" opacity="${isDark ? 0.54 : 0.62}"/>
        <path class="sc-w-wind" style="animation-duration:6.7s;animation-delay:-2.9s" d="M178 68 C236 62, 294 74, 358 61 C376 57, 386 52, 380 48" stroke-width="0.86" stroke-dasharray="84 52" opacity="${isDark ? 0.48 : 0.56}"/>
        <path class="sc-w-wind" style="animation-duration:4.7s;animation-delay:-1.7s" d="M96 84 C144 79, 192 88, 246 79" stroke-width="0.80" stroke-dasharray="68 46" opacity="${isDark ? 0.42 : 0.50}"/>
        <path class="sc-w-wind" style="animation-duration:7.9s;animation-delay:-4.3s" d="M214 96 C268 91, 320 100, 384 88" stroke-width="0.82" stroke-dasharray="76 50" opacity="${isDark ? 0.44 : 0.52}"/>
      </g>`,
    };
  }

  return { defs: '', orbOpacity: 1, underMountains: '', overMountains: '' };
}

function buildSharedDefs(uid, p, orbCutLines, extraDefs) {
  const cutRects = (orbCutLines || []).map(([x, y, w, h], idx) => {
    const cls = idx % 2 === 0 ? 'sc-anim-cut-a' : 'sc-anim-cut-b';
    return `<rect class="${cls}" style="animation-delay:${(-idx * 3.7).toFixed(1)}s" x="${x}" y="${y}" width="${w}" height="${h || 1.8}" rx="${(h || 1.8) / 2}" fill="#000000"/>`;
  }).join('');

  return `<defs>
    <linearGradient id="${uid}-fx-grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#000000"/><stop offset="5%" stop-color="#1A1A1A"/>
      <stop offset="13%" stop-color="#A8A8A8"/><stop offset="20%" stop-color="#FFFFFF"/>
      <stop offset="80%" stop-color="#FFFFFF"/><stop offset="87%" stop-color="#A8A8A8"/>
      <stop offset="95%" stop-color="#1A1A1A"/><stop offset="100%" stop-color="#000000"/>
    </linearGradient>
    <mask id="${uid}-mask-x" maskUnits="userSpaceOnUse" x="0" y="0" width="460" height="156">
      <rect x="0" y="0" width="460" height="156" fill="url(#${uid}-fx-grad)"/>
    </mask>
    <linearGradient id="${uid}-fy-grad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#FFFFFF"/><stop offset="68%" stop-color="#FFFFFF"/>
      <stop offset="79%" stop-color="#C0C0C0"/><stop offset="88%" stop-color="#4A4A4A"/>
      <stop offset="95%" stop-color="#101010"/><stop offset="100%" stop-color="#000000"/>
    </linearGradient>
    <mask id="${uid}-mask-y" maskUnits="userSpaceOnUse" x="0" y="0" width="460" height="156">
      <rect x="0" y="0" width="460" height="156" fill="url(#${uid}-fy-grad)"/>
    </mask>
    <pattern id="${uid}-hatch-pat" width="3.45" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(32)">
      <rect width="3.45" height="12" fill="#FFFFFF"/>
      <line x1="1.72" y1="-2" x2="1.72" y2="14" stroke="var(--hatch-cut, #383838)" stroke-width="0.96"/>
    </pattern>
    <mask id="${uid}-mask-hatch" maskUnits="userSpaceOnUse" x="0" y="0" width="460" height="156">
      <rect x="0" y="0" width="460" height="156" fill="url(#${uid}-hatch-pat)"/>
    </mask>
    <pattern id="${uid}-hatch-soft-pat" width="3.6" height="12" patternUnits="userSpaceOnUse" patternTransform="rotate(32)">
      <rect width="3.6" height="12" fill="#FFFFFF"/>
      <line x1="1.8" y1="-2" x2="1.8" y2="14" stroke="var(--hatch-cut-soft, #5C5C5C)" stroke-width="0.90"/>
    </pattern>
    <mask id="${uid}-mask-hatch-soft" maskUnits="userSpaceOnUse" x="0" y="0" width="460" height="156">
      <rect x="0" y="0" width="460" height="156" fill="url(#${uid}-hatch-soft-pat)"/>
    </mask>
    <mask id="${uid}-orb-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="460" height="156">
      <rect x="0" y="0" width="460" height="156" fill="#FFFFFF"/>${cutRects}
    </mask>
    <radialGradient id="${uid}-glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${p.glow}" stop-opacity="${p.glowOp}"/>
      <stop offset="50%" stop-color="${p.glow}" stop-opacity="${(p.glowOp * 0.36).toFixed(3)}"/>
      <stop offset="100%" stop-color="${p.glow}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="${uid}-orb" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${p.orb1}" stop-opacity="${p.orbOp}"/>
      <stop offset="100%" stop-color="${p.orb2}" stop-opacity="${(p.orbOp * 0.88).toFixed(2)}"/>
    </linearGradient>
    <linearGradient id="${uid}-mtn-far" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${p.far1}" stop-opacity="${p.farOp}"/>
      <stop offset="58%" stop-color="${p.far2}" stop-opacity="${(p.farOp * 0.68).toFixed(2)}"/>
      <stop offset="100%" stop-color="${p.far2}" stop-opacity="0.04"/>
    </linearGradient>
    <linearGradient id="${uid}-mtn-mid" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${p.mid1}" stop-opacity="${p.midOp}"/>
      <stop offset="58%" stop-color="${p.mid2}" stop-opacity="${(p.midOp * 0.66).toFixed(2)}"/>
      <stop offset="100%" stop-color="${p.mid2}" stop-opacity="0.03"/>
    </linearGradient>
    <linearGradient id="${uid}-mtn-near" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${p.near1}" stop-opacity="${p.nearOp}"/>
      <stop offset="60%" stop-color="${p.near2}" stop-opacity="${(p.nearOp * 0.62).toFixed(2)}"/>
      <stop offset="100%" stop-color="${p.near2}" stop-opacity="0.02"/>
    </linearGradient>
    ${p.snowTop ? `<linearGradient id="${uid}-snow-grad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${p.snowTop}" stop-opacity="${p.snowOp}"/><stop offset="52%" stop-color="${p.snowTop}" stop-opacity="${(p.snowOp * 0.42).toFixed(2)}"/><stop offset="100%" stop-color="${p.snowTop}" stop-opacity="0"/></linearGradient>` : ''}
    ${extraDefs || ''}
  </defs>`;
}

function buildSceneInnerMarkup(sceneKey, isDark, weather, uid) {
  const cfg = SCENES[sceneKey] || SCENES['autumn-morning'];
  const p = cfg.palette[isDark ? 'dark' : 'light'];

  let defsExtra = '';
  let orbCutLines = [];
  let skyBackdrop = '';
  let celestial = '';
  let farMountains = '';
  let midNearMountains = '';
  let snowOverlay = '';
  let foregroundMist = '';
  let accents = '';

  if (sceneKey === 'spring-morning') {
    orbCutLines = [[182, 57, 23, 1.8], [193, 62.5, 17, 1.6], [228, 52, 13, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="212" cy="63" r="62" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="212" cy="63" r="25" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 108 C38 97, 68 89, 102 93 C130 96, 152 82, 180 78 C206 74, 224 84, 250 75 C276 66, 304 82, 336 86 C366 90, 392 77, 422 85 C438 89, 450 95, 460 100 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 97 C36 90, 70 82, 106 88 C136 93, 162 103, 198 111 C234 118, 266 106, 304 95 C338 85, 368 80, 404 92 C428 100, 446 105, 460 108 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C44 108, 86 102, 132 112 C168 120, 206 122, 248 112 C288 102, 326 96, 368 106 C404 114, 434 116, 460 114 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M40 90 C78 82, 118 89, 168 104" fill="none" stroke="${p.ridge}" stroke-width="0.7" opacity="${p.ridgeOp}"/><path d="M254 110 C306 96, 344 82, 392 89" fill="none" stroke="${p.ridge}" stroke-width="0.7" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[140, 192, 131.5, 0.95, p.mistOp], [174, 206, 135.5, 0.85, p.mistOp * 0.72], [246, 306, 132.5, 0.95, p.mistOp], [268, 294, 136.5, 0.85, p.mistOp * 0.7]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-a">${horizontalLines([[122, 178, 55.5, 0.95, p.cloudOp], [142, 188, 61.5, 0.9, p.cloudOp * 0.82]], p.cloud, p.cloudOp)}</g><g class="sc-anim-cloud-b">${horizontalLines([[244, 280, 51, 0.9, p.cloudOp * 0.78]], p.cloud, p.cloudOp)}</g>${birdAnimated(272, 30, 0.86, -8, p.ink, p.inkOp * 0.88, 'swallow', 'sc-anim-bird-a', 8.3, -1.2)}${birdAnimated(298, 40, 1.06, 4, p.ink, p.inkOp, 'swallow', 'sc-anim-bird-b', 9.7, -3.5)}${birdAnimated(326, 48, 0.78, -5, p.ink, p.inkOp * 0.84, 'swallow', 'sc-anim-bird-a', 11.1, -6.1)}${petalAnimated(144, 72, 0.90, 32, p.petal, p.petalOp, 'sc-anim-petal-a', 11.3, -2.0)}${petalAnimated(166, 85, 0.72, -24, p.petal, p.petalOp * 0.82, 'sc-anim-petal-b', 13.7, -7.4)}${petalAnimated(334, 67, 0.78, 46, p.petal, p.petalOp * 0.86, 'sc-anim-petal-a', 15.1, -5.1)}`;
  } else if (sceneKey === 'spring-noon') {
    orbCutLines = [[298, 42, 16, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="316" cy="37" r="50" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="316" cy="37" r="16.5" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 105 C42 94, 78 82, 118 87 C148 91, 174 79, 208 74 C238 70, 266 84, 298 70 C330 57, 362 78, 398 86 C426 92, 446 90, 460 95 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 95 C40 83, 76 79, 114 91 C148 101, 178 112, 214 114 C252 116, 286 98, 324 88 C358 79, 392 74, 430 89 C446 95, 454 97, 460 99 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 115 C52 104, 102 103, 152 116 C188 125, 224 126, 264 117 C308 107, 350 96, 396 105 C426 111, 446 112, 460 110 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M46 86 C86 81, 126 94, 182 110" fill="none" stroke="${p.ridge}" stroke-width="0.7" opacity="${p.ridgeOp}"/><path d="M268 110 C318 88, 358 78, 408 84" fill="none" stroke="${p.ridge}" stroke-width="0.7" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[206, 240, 122.5, 0.9, p.mistOp * 0.72], [190, 248, 127, 0.95, p.mistOp * 0.92], [172, 224, 131.5, 0.95, p.mistOp], [232, 274, 132, 0.9, p.mistOp * 0.85], [152, 216, 136.5, 0.9, p.mistOp * 0.82], [224, 260, 137.5, 0.85, p.mistOp * 0.62], [184, 234, 141.5, 0.8, p.mistOp * 0.52]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-a" style="animation-duration:17.3s" fill="none" stroke="${p.cloud}" stroke-linecap="round"><path d="M96 54 L154 54" stroke-width="0.95" opacity="${p.cloudOp}"/><path d="M110 54 C113 47, 124 46, 129 50 C134 45.5, 145 47, 148 54" stroke-width="0.9" opacity="${p.cloudOp * 0.92}"/><line x1="124" y1="58.5" x2="170" y2="58.5" stroke-width="0.85" opacity="${p.cloudOp * 0.68}"/></g><g class="sc-anim-cloud-b" fill="none" stroke="${p.cloud}" stroke-linecap="round"><line x1="256" y1="49" x2="294" y2="49" stroke-width="0.9" opacity="${p.cloudOp * 0.72}"/><line x1="336" y1="46" x2="366" y2="46" stroke-width="0.85" opacity="${p.cloudOp * 0.64}"/></g>${birdAnimated(194, 41, 0.78, -6, p.ink, p.inkOp * 0.82, 'swallow', 'sc-anim-bird-a', 9.1, -1.8)}${birdAnimated(218, 49, 0.68, 5, p.ink, p.inkOp * 0.72, 'swallow', 'sc-anim-bird-b', 10.7, -4.6)}${petalAnimated(264, 72, 0.78, 26, p.petal, p.petalOp, 'sc-anim-petal-a', 12.1, -1.2)}${petalAnimated(140, 78, 0.70, -36, p.petal, p.petalOp * 0.85, 'sc-anim-petal-b', 14.3, -6.5)}${petalAnimated(348, 67, 0.74, 42, p.petal, p.petalOp * 0.78, 'sc-anim-petal-a', 16.1, -9.2)}`;
  } else if (sceneKey === 'spring-evening') {
    defsExtra = `<mask id="${uid}-crescent" maskUnits="userSpaceOnUse" x="130" y="10" width="70" height="70"><rect x="130" y="10" width="70" height="70" fill="#000000"/><circle cx="164" cy="40" r="15.8" fill="#FFFFFF"/><circle cx="171.8" cy="35.3" r="14.0" fill="#000000"/></mask>`;
    skyBackdrop = `<circle class="sc-anim-glow" cx="162" cy="41" r="48" fill="url(#${uid}-glow)"/>`;
    celestial = `<circle cx="164" cy="40" r="15.8" fill="url(#${uid}-orb)" mask="url(#${uid}-crescent)"/>`;
    farMountains = `<path d="M0 107 C44 96, 84 86, 126 92 C160 97, 194 84, 232 78 C268 72, 302 68, 342 82 C376 94, 412 86, 460 96 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 102 C44 91, 86 92, 128 103 C166 113, 206 118, 246 114 C288 109, 326 88, 366 84 C402 81, 432 90, 460 98 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 119 C60 111, 118 114, 178 122 C232 129, 286 122, 342 108 C386 97, 424 103, 460 111 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M254 113 C300 103, 336 86, 376 85" fill="none" stroke="${p.ridge}" stroke-width="0.7" opacity="${p.ridgeOp}"/>`;
    foregroundMist = `${animatedRipples([[147, 181, 127.5, 1.1, p.starOp * 0.68], [151, 177, 131.5, 0.98, p.starOp * 0.56], [156, 172, 135.5, 0.9, p.starOp * 0.44], [160, 168, 139.5, 0.85, p.starOp * 0.30]], p.star, p.starOp)}${animatedRipples([[106, 140, 133.5, 0.85, p.mistOp * 0.72], [194, 246, 134.5, 0.85, p.mistOp * 0.68], [274, 328, 131, 0.9, p.mistOp * 0.78]], p.mist, p.mistOp)}`;
    accents = `<g class="sc-anim-cloud-b">${horizontalLines([[186, 224, 52, 0.85, p.cloudOp * 0.72], [106, 140, 56, 0.85, p.cloudOp * 0.62]], p.cloud, p.cloudOp)}</g>${starFour(236, 30, 3.2, p.star, p.starOp, 6.7, -0.5)}${starDot(210, 44, 0.95, p.star, p.starOp * 0.82, 7.9, -2.2)}${starDot(274, 38, 1.1, p.star, p.starOp * 0.88, 9.1, -3.8)}${starDot(306, 26, 0.9, p.star, p.starOp * 0.74, 10.3, -1.4)}${starDot(122, 34, 0.95, p.star, p.starOp * 0.78, 8.3, -4.6)}<g class="sc-anim-branch"><g fill="none" stroke="${p.ink}" stroke-linecap="round" opacity="${p.inkOp * 0.72}"><path d="M376 58 C362 56, 350 50, 338 52 C329 53.5, 322 50, 316 46" stroke-width="0.95"/><path d="M352 52 C346 45, 342 40, 336 37" stroke-width="0.75"/><path d="M336 52 C331 56, 326 58, 320 59" stroke-width="0.7"/></g><circle cx="335" cy="36.5" r="1.75" fill="${p.petal}" opacity="${p.petalOp}"/><circle cx="344" cy="44" r="1.45" fill="${p.petal}" opacity="${p.petalOp * 0.88}"/><circle cx="316" cy="45.5" r="1.55" fill="${p.petal}" opacity="${p.petalOp * 0.92}"/><circle cx="321" cy="59" r="1.35" fill="${p.petal}" opacity="${p.petalOp * 0.82}"/><circle cx="360" cy="51.5" r="1.3" fill="${p.petal}" opacity="${p.petalOp * 0.78}"/></g>`;
  } else if (sceneKey === 'summer-morning') {
    orbCutLines = [[218, 56, 20, 1.75], [248, 61.5, 20, 1.65]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="244" cy="62" r="60" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="244" cy="62" r="24" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 107 C34 96, 62 86, 94 93 C118 98, 138 76, 162 75 C184 74, 204 89, 226 76 C248 64, 272 82, 298 76 C322 70, 344 63, 372 78 C398 92, 424 79, 460 96 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 97 C36 86, 68 78, 102 90 C130 100, 158 84, 188 76 C216 68, 244 88, 274 99 C304 110, 338 86, 374 74 C402 64, 430 82, 460 95 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C44 102, 84 96, 126 108 C166 119, 206 112, 246 102 C286 92, 324 106, 366 114 C402 121, 432 114, 460 108 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M102 90 C142 96, 168 78, 198 75 C224 72, 250 90, 274 99" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/><path d="M312 103 C346 84, 376 70, 408 72" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[116, 182, 130, 0.95, p.mistOp], [154, 212, 134.5, 0.85, p.mistOp * 0.72], [236, 318, 131, 0.95, p.mistOp * 0.92], [262, 300, 136, 0.85, p.mistOp * 0.68], [196, 232, 138, 0.8, p.mistOp * 0.56]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-a">${horizontalLines([[170, 218, 55, 0.95, p.cloudOp]], p.cloud, p.cloudOp)}</g><g class="sc-anim-cloud-b">${horizontalLines([[268, 320, 60.5, 0.95, p.cloudOp * 0.85], [282, 314, 54.5, 0.85, p.cloudOp * 0.62]], p.cloud, p.cloudOp)}</g>${birdAnimated(122, 40, 0.90, -5, p.ink, p.inkOp * 0.90, 'classic', 'sc-anim-bird-a', 9.1, -0.8)}${birdAnimated(148, 32, 0.74, 6, p.ink, p.inkOp * 0.80, 'classic', 'sc-anim-bird-b', 10.9, -3.4)}${birdAnimated(170, 46, 0.68, -7, p.ink, p.inkOp * 0.74, 'classic', 'sc-anim-bird-a', 12.7, -6.2)}`;
  } else if (sceneKey === 'summer-noon') {
    orbCutLines = [[134, 39, 15, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="152" cy="34" r="52" fill="url(#${uid}-glow)"/><circle class="sc-anim-glow" style="animation-duration:13.3s;animation-delay:-3.2s" cx="152" cy="34" r="23" fill="${p.glow}" opacity="${(p.glowOp * 0.52).toFixed(3)}"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="152" cy="34" r="15.5" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 103 C38 88, 72 78, 108 85 C140 91, 172 78, 206 66 C236 55, 266 64, 298 76 C332 89, 366 86, 402 72 C426 63, 444 74, 460 88 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 94 C38 81, 74 75, 112 89 C148 102, 184 90, 220 79 C254 68, 286 84, 322 96 C356 107, 388 86, 422 82 C440 80, 450 88, 460 94 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 112 C48 98, 96 98, 144 111 C188 122, 228 112, 268 100 C308 88, 348 96, 392 109 C424 118, 444 114, 460 106 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M62 82 C110 88, 152 100, 212 81 C248 69, 280 82, 316 94" fill="none" stroke="${p.ridge}" stroke-width="0.75" opacity="${p.ridgeOp}"/><path d="M214 113 C266 96, 304 89, 362 102" fill="none" stroke="${p.ridge}" stroke-width="0.75" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[122, 208, 131, 0.95, p.mistOp], [160, 240, 135.5, 0.85, p.mistOp * 0.72], [252, 340, 132, 0.95, p.mistOp * 0.92], [278, 322, 136.5, 0.85, p.mistOp * 0.65]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-b" style="animation-duration:19.3s" fill="none" stroke="${p.cloud}" stroke-linecap="round"><path d="M274 48 L354 48" stroke-width="0.95" opacity="${p.cloudOp}"/><path d="M284 48 C286 40, 297 36.5, 306 40.5 C311 32.5, 327 31.5, 334 39.5 C341 37.5, 349 41, 350 48" stroke-width="0.92" opacity="${p.cloudOp * 0.95}"/><line x1="296" y1="52.5" x2="368" y2="52.5" stroke-width="0.85" opacity="${p.cloudOp * 0.65}"/></g><g class="sc-anim-cloud-a" style="animation-duration:15.7s">${horizontalLines([[186, 224, 44, 0.85, p.cloudOp * 0.70], [100, 132, 46, 0.85, p.cloudOp * 0.62]], p.cloud, p.cloudOp)}</g>${birdAnimated(240, 38, 0.76, -5, p.ink, p.inkOp * 0.78, 'classic', 'sc-anim-bird-a', 10.3, -2.1)}${birdAnimated(260, 46, 0.60, 4, p.ink, p.inkOp * 0.64, 'classic', 'sc-anim-bird-b', 12.1, -5.5)}`;
  } else if (sceneKey === 'summer-evening') {
    defsExtra = `<radialGradient id="${uid}-ff-glow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${p.fireflyGlow}" stop-opacity="0.78"/><stop offset="45%" stop-color="${p.fireflyGlow}" stop-opacity="0.26"/><stop offset="100%" stop-color="${p.fireflyGlow}" stop-opacity="0"/></radialGradient>`;
    orbCutLines = [[292, 46.5, 16, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="284" cy="41" r="50" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="284" cy="41" r="16.5" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 105 C42 92, 82 82, 124 89 C160 95, 196 84, 234 74 C268 64, 304 68, 344 82 C382 95, 418 85, 460 92 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 98 C44 86, 86 84, 130 98 C170 111, 208 106, 248 93 C286 80, 326 86, 368 102 C404 115, 434 108, 460 101 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C54 104, 108 105, 160 118 C206 129, 252 122, 298 111 C342 100, 386 106, 428 115 L460 112 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M130 98 C176 110, 214 104, 252 91 C288 79, 326 86, 368 102" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[134, 194, 132, 0.9, p.mistOp * 0.85], [266, 304, 130, 1.0, p.mistOp * 0.95], [274, 296, 134.5, 0.9, p.mistOp * 0.72], [216, 252, 136, 0.85, p.mistOp * 0.65]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-a">${horizontalLines([[306, 344, 46, 0.85, p.cloudOp * 0.68], [232, 262, 54, 0.85, p.cloudOp * 0.56]], p.cloud, p.cloudOp)}</g>${starFour(144, 32, 3.1, p.star, p.starOp, 7.1, -0.8)}${starDot(178, 26, 0.95, p.star, p.starOp * 0.85, 8.9, -2.4)}${starDot(214, 38, 1.05, p.star, p.starOp * 0.82, 10.1, -4.1)}${starDot(346, 30, 0.95, p.star, p.starOp * 0.84, 7.3, -1.6)}${starDot(116, 48, 0.85, p.star, p.starOp * 0.70, 9.7, -3.2)}${fireflyAnimated(uid, 168, 112, 1.3, 9.0, p, 'sc-anim-ff-a', 7.9, -0.6)}${fireflyAnimated(uid, 198, 122, 1.1, 7.4, p, 'sc-anim-ff-b', 9.7, -3.4)}${fireflyAnimated(uid, 224, 108, 1.4, 10.2, p, 'sc-anim-ff-c', 11.3, -6.1)}${fireflyAnimated(uid, 254, 124, 1.05, 7.0, p, 'sc-anim-ff-a', 8.9, -2.2)}${fireflyAnimated(uid, 316, 116, 1.25, 8.6, p, 'sc-anim-ff-b', 10.7, -5.3)}${fireflyAnimated(uid, 140, 120, 1.0, 6.6, p, 'sc-anim-ff-c', 6.7, -4.1)}`;
  } else if (sceneKey === 'autumn-morning') {
    orbCutLines = [[193, 56.5, 18, 1.9], [202, 62.5, 20, 1.8], [238, 51.5, 12, 1.55]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="220" cy="59" r="60" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="220" cy="59" r="27" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 105 C32 98, 62 91, 90 95 C112 98, 128 82, 146 79 C160 76, 174 84, 192 78 C210 71, 224 73, 244 74 C260 74, 272 64, 286 67 C302 70, 316 83, 332 80 C348 76, 362 64, 376 69 C394 75, 416 88, 460 100 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 95 C34 89, 64 81, 92 76 C106 74, 122 83, 142 93 C166 105, 194 114, 224 115 C254 116, 284 102, 318 91 C342 83, 364 81, 392 91 C416 100, 440 104, 460 108 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 112 C38 102, 74 92, 106 93 C134 94, 162 110, 196 116 C228 122, 260 104, 296 92 C324 83, 348 79, 378 89 C404 98, 434 104, 460 110 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M46 86 C72 80, 90 74, 108 79 C130 85, 158 102, 188 111" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/><path d="M214 116 C256 106, 298 90, 336 82 C360 77, 382 88, 404 96" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[142, 186, 131, 0.95, p.mistOp], [168, 198, 135, 0.85, p.mistOp * 0.72], [234, 304, 131.5, 0.95, p.mistOp * 0.95], [258, 286, 135.5, 0.85, p.mistOp * 0.68], [220, 238, 139, 0.8, p.mistOp * 0.52]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-a" style="animation-duration:17.3s">${horizontalLines([[118, 182, 55.5, 0.95, p.cloudOp], [152, 193, 61.5, 0.92, p.cloudOp * 0.86], [102, 150, 66.5, 0.9, p.cloudOp * 0.74]], p.cloud, p.cloudOp)}</g><g class="sc-anim-cloud-b" style="animation-duration:21.1s">${horizontalLines([[252, 296, 50.5, 0.9, p.cloudOp * 0.76], [266, 302, 56, 0.85, p.cloudOp * 0.56]], p.cloud, p.cloudOp)}</g>${birdAnimated(268, 28, 0.84, -10, p.ink, p.inkOp * 0.88, 'classic', 'sc-anim-bird-a', 9.7, -1.1)}${birdAnimated(294, 38, 1.18, 4, p.ink, p.inkOp, 'classic', 'sc-anim-bird-b', 11.3, -4.2)}${birdAnimated(324, 47, 0.88, -6, p.ink, p.inkOp * 0.88, 'classic', 'sc-anim-bird-a', 12.7, -7.4)}`;
  } else if (sceneKey === 'autumn-noon') {
    orbCutLines = [[158, 42, 16, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="176" cy="37" r="52" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="176" cy="37" r="17.5" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 107 C38 96, 76 86, 114 93 C144 98, 174 78, 206 75 C236 72, 266 86, 298 72 C328 59, 362 82, 396 86 C422 89, 442 84, 460 95 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 98 C40 87, 76 81, 114 93 C148 104, 182 109, 218 98 C254 87, 288 76, 326 78 C360 80, 394 94, 430 100 L460 104 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C48 103, 94 98, 142 111 C182 121, 222 120, 264 106 C300 94, 336 96, 376 109 C408 119, 436 116, 460 111 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M56 86 C94 82, 132 100, 188 106" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/><path d="M226 116 C272 100, 308 92, 364 106" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/>`;
    foregroundMist = animatedRipples([[136, 198, 132, 0.9, p.mistOp * 0.88], [228, 296, 133, 0.9, p.mistOp * 0.85], [174, 220, 136.5, 0.85, p.mistOp * 0.65]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-b">${horizontalLines([[110, 152, 46, 0.88, p.cloudOp * 0.72], [204, 248, 43, 0.88, p.cloudOp * 0.66], [218, 244, 48, 0.82, p.cloudOp * 0.50]], p.cloud, p.cloudOp)}</g><g class="sc-anim-geese">${birdAnimated(312, 33, 0.88, -4, p.ink, p.inkOp * 0.90, 'goose', 'sc-anim-bird-a', 10.1, -0.4)}${birdAnimated(294, 40, 0.75, -2, p.ink, p.inkOp * 0.80, 'goose', 'sc-anim-bird-b', 11.3, -2.1)}${birdAnimated(329, 41, 0.70, 3, p.ink, p.inkOp * 0.76, 'goose', 'sc-anim-bird-a', 9.7, -3.5)}${birdAnimated(278, 48, 0.60, -4, p.ink, p.inkOp * 0.64, 'goose', 'sc-anim-bird-b', 12.7, -4.9)}${birdAnimated(344, 49, 0.56, 2, p.ink, p.inkOp * 0.60, 'goose', 'sc-anim-bird-a', 10.9, -6.2)}</g>${autumnLeafAnimated(144, 76, 0.92, -22, p.leaf, p.leafOp, 'sc-anim-petal-a', 11.7, -1.5)}${autumnLeafAnimated(232, 65, 0.78, 18, p.leaf, p.leafOp * 0.84, 'sc-anim-petal-b', 13.9, -5.8)}${autumnLeafAnimated(264, 82, 0.70, -34, p.leaf, p.leafOp * 0.76, 'sc-anim-petal-a', 16.3, -10.2)}`;
  } else if (sceneKey === 'autumn-evening') {
    orbCutLines = [[246, 54, 19, 1.5]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="266" cy="45" r="54" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="266" cy="45" r="20" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 107 C44 95, 84 86, 126 93 C162 99, 196 84, 236 78 C274 72, 308 66, 348 82 C384 96, 420 88, 460 94 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 101 C44 89, 86 88, 128 101 C166 113, 208 117, 252 112 C294 107, 330 88, 372 86 C406 84, 434 92, 460 98 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 118 C54 108, 106 109, 158 119 C206 128, 254 123, 302 113 C346 104, 388 106, 428 115 L460 112 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/><path d="M262 111 C308 101, 344 86, 386 86" fill="none" stroke="${p.ridge}" stroke-width="0.72" opacity="${p.ridgeOp}"/>`;
    foregroundMist = `${animatedRipples([[246, 286, 127.5, 1.15, p.starOp * 0.72], [251, 281, 131.5, 1.0, p.starOp * 0.58], [256, 276, 135.5, 0.9, p.starOp * 0.46], [260, 272, 139.5, 0.85, p.starOp * 0.30]], p.star, p.starOp)}${animatedRipples([[122, 184, 132, 0.9, p.mistOp * 0.80], [154, 206, 136, 0.85, p.mistOp * 0.62], [304, 350, 133, 0.9, p.mistOp * 0.72]], p.mist, p.mistOp)}`;
    accents = `<g class="sc-anim-cloud-a">${horizontalLines([[214, 250, 53.5, 0.9, p.cloudOp * 0.72], [294, 330, 48, 0.85, p.cloudOp * 0.64]], p.cloud, p.cloudOp)}</g>${birdAnimated(146, 51, 0.88, 6, p.ink, p.inkOp * 0.84, 'goose', 'sc-anim-bird-a', 10.7, -1.6)}${birdAnimated(170, 60, 0.70, -4, p.ink, p.inkOp * 0.72, 'goose', 'sc-anim-bird-b', 12.3, -4.8)}${starFour(196, 32, 3.1, p.star, p.starOp, 7.3, -1.2)}${starDot(128, 36, 0.95, p.star, p.starOp * 0.80, 9.1, -3.0)}${starDot(224, 26, 0.9, p.star, p.starOp * 0.74, 10.7, -4.6)}${starDot(326, 32, 1.05, p.star, p.starOp * 0.86, 8.3, -0.4)}${starDot(354, 44, 0.9, p.star, p.starOp * 0.72, 9.7, -2.5)}`;
  } else if (sceneKey === 'winter-morning') {
    orbCutLines = [[176, 60, 20, 1.75], [214, 65.5, 16, 1.55]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="204" cy="64" r="56" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="204" cy="64" r="23" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 107 C36 96, 66 88, 96 95 C120 100, 138 78, 158 75 C176 72, 194 86, 214 78 C234 70, 250 65, 270 76 C290 87, 314 76, 342 66 C366 58, 392 80, 424 88 L460 100 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 98 C34 89, 68 78, 102 74 C124 72, 148 88, 174 100 C200 112, 228 106, 258 92 C286 79, 308 70, 330 73 C354 76, 380 94, 412 92 C432 91, 446 95, 460 101 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C42 104, 84 92, 124 92 C152 92, 182 110, 216 112 C248 114, 280 92, 312 86 C338 82, 366 100, 402 111 C426 118, 444 114, 460 108 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/>`;
    snowOverlay = `<path d="M56 85 C78 78, 94 74, 106 74 C124 75, 144 86, 162 95 C144 96, 122 86, 102 86 C86 86, 70 90, 56 85 Z" fill="url(#${uid}-snow-grad)"/><path d="M268 88 C294 76, 314 70, 332 73 C350 76, 368 86, 382 93 C360 93, 342 84, 324 85 C304 86, 284 92, 268 88 Z" fill="url(#${uid}-snow-grad)"/><path d="M84 96 C104 91, 118 91, 130 93 C148 96, 168 106, 182 110 C162 111, 144 103, 126 102 C108 101, 96 102, 84 96 Z" fill="url(#${uid}-snow-grad)" opacity="0.86"/><path d="M266 101 C288 90, 304 85, 318 87 C334 89, 352 98, 366 105 C346 105, 330 97, 314 97 C296 97, 280 103, 266 101 Z" fill="url(#${uid}-snow-grad)" opacity="0.88"/><path d="M62 84 C84 77, 98 73.5, 110 74.5 C128 76, 146 86, 160 93" fill="none" stroke="${p.snowLine}" stroke-width="1.05" stroke-linecap="round" opacity="${p.snowLineOp}"/><path d="M276 86 C298 75, 316 70.5, 334 73.5 C350 76, 364 84, 376 90" fill="none" stroke="${p.snowLine}" stroke-width="1.05" stroke-linecap="round" opacity="${p.snowLineOp}"/><path d="M90 95 C108 91, 122 91, 134 94 C150 97, 166 105, 178 109" fill="none" stroke="${p.snowLine}" stroke-width="0.9" stroke-linecap="round" opacity="${p.snowLineOp * 0.82}"/><path d="M274 99 C292 89, 306 85.5, 320 87.5 C334 89.5, 348 96, 360 102" fill="none" stroke="${p.snowLine}" stroke-width="0.9" stroke-linecap="round" opacity="${p.snowLineOp * 0.85}"/>`;
    foregroundMist = `<g class="sc-anim-mist-a">${horizontalLines([[114, 192, 131, 0.95, p.mistOp], [150, 212, 135.5, 0.85, p.mistOp * 0.72]], p.mist, p.mistOp)}</g><g class="sc-anim-mist-b">${horizontalLines([[244, 326, 132, 0.95, p.mistOp * 0.92], [272, 308, 136.5, 0.85, p.mistOp * 0.65]], p.mist, p.mistOp)}</g>`;
    accents = `<g class="sc-anim-cloud-a" style="animation-duration:16.7s">${horizontalLines([[126, 172, 59, 0.9, p.cloudOp]], p.cloud, p.cloudOp)}</g><g class="sc-anim-cloud-b" style="animation-duration:20.3s">${horizontalLines([[234, 288, 53.5, 0.9, p.cloudOp * 0.80], [252, 284, 58.5, 0.85, p.cloudOp * 0.56]], p.cloud, p.cloudOp)}</g>`;
  } else if (sceneKey === 'winter-noon') {
    orbCutLines = [[282, 42, 14, 1.4]];
    skyBackdrop = `<circle class="sc-anim-glow" cx="298" cy="37" r="48" fill="url(#${uid}-glow)"/>`;
    celestial = `<g mask="url(#${uid}-orb-cut)"><circle cx="298" cy="37" r="15.5" fill="url(#${uid}-orb)"/></g>`;
    farMountains = `<path d="M0 107 C40 94, 78 84, 116 92 C146 98, 168 74, 192 72 C214 70, 236 88, 264 82 C290 76, 314 70, 344 82 C374 94, 404 82, 460 98 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 101 C42 90, 80 84, 118 96 C150 106, 182 86, 212 81 C238 77, 268 98, 300 94 C328 90, 354 83, 386 96 C414 107, 438 102, 460 98 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 118 C52 106, 102 104, 154 118 C196 128, 240 118, 286 106 C324 96, 364 104, 406 116 L460 112 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/>`;
    snowOverlay = `<path d="M164 82 C180 73, 190 71, 200 73 C214 76, 230 85, 242 89 C224 90, 208 82, 194 82 C182 82, 174 85, 164 82 Z" fill="url(#${uid}-snow-grad)" opacity="0.90"/><path d="M174 94 C194 83, 208 80, 220 82 C236 85, 254 94, 268 98 C248 98, 232 91, 216 91 C200 91, 186 97, 174 94 Z" fill="url(#${uid}-snow-grad)"/><path d="M312 91 C336 84, 354 83, 370 89 C386 95, 400 100, 412 104 C392 104, 376 96, 358 95 C340 94, 326 96, 312 91 Z" fill="url(#${uid}-snow-grad)" opacity="0.88"/><path d="M180 92 C198 82.5, 210 80.5, 222 82.5 C236 85, 250 92, 262 96" fill="none" stroke="${p.snowLine}" stroke-width="1.05" stroke-linecap="round" opacity="${p.snowLineOp}"/><path d="M320 90 C340 84, 356 83.5, 372 89.5 C386 95, 398 99, 406 102" fill="none" stroke="${p.snowLine}" stroke-width="1.0" stroke-linecap="round" opacity="${p.snowLineOp * 0.9}"/><path d="M170 80 C184 72.5, 194 71, 204 73.5 C216 76.5, 228 83, 236 86" fill="none" stroke="${p.snowLine}" stroke-width="0.9" stroke-linecap="round" opacity="${p.snowLineOp * 0.85}"/>`;
    foregroundMist = animatedRipples([[176, 248, 132, 0.9, p.mistOp * 0.82], [274, 338, 133, 0.9, p.mistOp * 0.78], [212, 256, 136.5, 0.8, p.mistOp * 0.58]], p.mist, p.mistOp);
    accents = `<g class="sc-anim-cloud-b">${horizontalLines([[112, 152, 48, 0.85, p.cloudOp * 0.66], [242, 276, 44, 0.85, p.cloudOp * 0.60]], p.cloud, p.cloudOp)}</g>${songPineAnimated(104, 126, 21, -1.5, p.ink, p.inkOp * 0.84, 11.3, -0.8)}${songPineAnimated(117, 128, 15, 1.2, p.ink, p.inkOp * 0.74, 13.7, -4.1)}${songPineAnimated(146, 130, 12, -0.8, p.ink, p.inkOp * 0.64, 12.1, -6.5)}${snowFlakeAnimated(156, 44, 1.15, p.flake, p.flakeOp, 'sc-anim-snow-a', 9.7, -1.2)}${snowFlakeAnimated(192, 56, 0.95, p.flake, p.flakeOp * 0.82, 'sc-anim-snow-b', 11.9, -4.6)}${snowFlakeAnimated(226, 38, 1.25, p.flake, p.flakeOp * 0.90, 'sc-anim-snow-a', 13.1, -7.8)}${snowFlakeAnimated(258, 62, 0.90, p.flake, p.flakeOp * 0.74, 'sc-anim-snow-b', 10.7, -2.5)}${snowFlakeAnimated(336, 54, 1.15, p.flake, p.flakeOp * 0.86, 'sc-anim-snow-a', 14.3, -9.1)}${snowFlakeAnimated(364, 42, 0.95, p.flake, p.flakeOp * 0.72, 'sc-anim-snow-b', 11.3, -6.3)}${snowFlakeAnimated(174, 84, 1.00, p.flake, p.flakeOp * 0.78, 'sc-anim-snow-a', 12.7, -3.4)}${snowFlakeAnimated(316, 76, 1.10, p.flake, p.flakeOp * 0.80, 'sc-anim-snow-b', 13.7, -8.2)}`;
  } else if (sceneKey === 'winter-evening') {
    defsExtra = `<mask id="${uid}-winter-crescent" maskUnits="userSpaceOnUse" x="124" y="10" width="70" height="70"><rect x="124" y="10" width="70" height="70" fill="#000000"/><circle cx="158" cy="40" r="15.5" fill="#FFFFFF"/><circle cx="165.8" cy="35.6" r="13.8" fill="#000000"/></mask><radialGradient id="${uid}-lamp-glow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${p.lampGlow}" stop-opacity="0.92"/><stop offset="36%" stop-color="${p.lampGlow}" stop-opacity="0.34"/><stop offset="100%" stop-color="${p.lampGlow}" stop-opacity="0"/></radialGradient>`;
    skyBackdrop = `<circle class="sc-anim-glow" cx="156" cy="40" r="46" fill="url(#${uid}-glow)"/>`;
    celestial = `<circle cx="158" cy="40" r="15.5" fill="url(#${uid}-orb)" mask="url(#${uid}-winter-crescent)"/>`;
    farMountains = `<path d="M0 107 C40 94, 78 86, 118 93 C148 98, 172 75, 198 73 C222 71, 246 89, 274 80 C300 71, 324 68, 354 83 C384 97, 416 84, 460 97 L460 156 L0 156 Z" fill="url(#${uid}-mtn-far)"/>`;
    midNearMountains = `<path d="M0 100 C38 89, 72 80, 108 86 C140 91, 172 108, 206 108 C240 108, 274 86, 312 76 C340 69, 370 86, 404 97 C428 104, 446 104, 460 103 L460 156 L0 156 Z" fill="url(#${uid}-mtn-mid)"/><path d="M0 116 C48 104, 96 103, 146 116 C188 126, 232 122, 278 107 C316 95, 356 104, 398 116 C426 123, 444 118, 460 112 L460 156 L0 156 Z" fill="url(#${uid}-mtn-near)"/>`;
    snowOverlay = `<path d="M58 88 C82 82, 98 82, 114 86 C132 90, 150 98, 164 102 C144 102, 128 95, 110 94 C92 93, 74 93, 58 88 Z" fill="url(#${uid}-snow-grad)" opacity="0.82"/><path d="M266 90 C292 78, 312 73, 330 75 C348 77, 368 87, 384 93 C362 93, 344 85, 326 85 C306 85, 284 93, 266 90 Z" fill="url(#${uid}-snow-grad)" opacity="0.90"/><path d="M250 115 C278 104, 298 99, 316 101 C334 103, 352 108, 366 112 C346 112, 330 107, 312 107 C294 107, 270 116, 250 115 Z" fill="url(#${uid}-snow-grad)" opacity="0.78"/><path d="M64 87 C86 82, 102 82.5, 116 86.5 C132 90.5, 146 96, 158 100" fill="none" stroke="${p.snowLine}" stroke-width="0.95" stroke-linecap="round" opacity="${p.snowLineOp * 0.85}"/><path d="M274 88 C298 77, 316 73.5, 334 75.5 C350 77.5, 366 85, 378 90" fill="none" stroke="${p.snowLine}" stroke-width="1.05" stroke-linecap="round" opacity="${p.snowLineOp}"/>`;
    foregroundMist = animatedRipples([[126, 192, 132, 0.9, p.mistOp * 0.82], [244, 304, 133, 0.9, p.mistOp * 0.78], [168, 214, 136.5, 0.85, p.mistOp * 0.60]], p.mist, p.mistOp);
    accents = `${starFour(232, 28, 3.2, p.star, p.starOp, 7.1, -0.4)}${starDot(202, 42, 0.95, p.star, p.starOp * 0.84, 8.9, -2.2)}${starDot(276, 34, 1.1, p.star, p.starOp * 0.88, 10.3, -3.9)}${starDot(322, 26, 0.9, p.star, p.starOp * 0.78, 7.9, -1.6)}${starDot(352, 42, 0.95, p.star, p.starOp * 0.74, 9.7, -4.7)}${starDot(116, 46, 0.9, p.star, p.starOp * 0.72, 11.1, -2.8)}${snowFlakeAnimated(188, 62, 1.0, p.flake, p.flakeOp, 'sc-anim-snow-a', 10.3, -0.8)}${snowFlakeAnimated(254, 54, 1.15, p.flake, p.flakeOp * 0.86, 'sc-anim-snow-b', 12.7, -4.2)}${snowFlakeAnimated(312, 58, 0.95, p.flake, p.flakeOp * 0.78, 'sc-anim-snow-a', 11.3, -7.6)}${snowFlakeAnimated(142, 74, 1.05, p.flake, p.flakeOp * 0.80, 'sc-anim-snow-b', 13.9, -2.4)}${snowFlakeAnimated(344, 68, 0.9, p.flake, p.flakeOp * 0.72, 'sc-anim-snow-a', 14.9, -5.8)}${snowFlakeAnimated(218, 76, 0.9, p.flake, p.flakeOp * 0.68, 'sc-anim-snow-b', 11.9, -9.1)}<g transform="translate(318,117.5)"><circle class="sc-anim-lamp-halo" cx="0" cy="0" r="15.5" fill="url(#${uid}-lamp-glow)"/><circle class="sc-anim-lamp-core" cx="0" cy="0" r="3.5" fill="${p.lampGlow}" opacity="0.54"/><circle class="sc-anim-lamp-core" style="animation-delay:-1.7s" cx="0" cy="0" r="1.6" fill="${p.lamp}" opacity="0.98"/></g>`;
  }

  const wOverlay = buildWeatherOverlay(uid, weather, isDark, p);
  const defs = buildSharedDefs(uid, p, orbCutLines, defsExtra + wOverlay.defs);
  const wLabel = WEATHER_LABELS[weather] || WEATHER_LABELS.clear;
  return {
    ariaLabel: `${cfg.title}（${wLabel}）`,
    innerHtml: `${defs}<g opacity="${wOverlay.orbOpacity}">${skyBackdrop}${celestial}</g>${wOverlay.underMountains}<g mask="url(#${uid}-mask-x)"><g mask="url(#${uid}-mask-y)"><g mask="url(#${uid}-mask-hatch-soft)">${farMountains}</g><g mask="url(#${uid}-mask-hatch)">${midNearMountains}</g>${snowOverlay}</g>${foregroundMist}</g>${accents}${wOverlay.overMountains}`,
  };
}

const VALID_SEASONS = new Set(['spring', 'summer', 'autumn', 'winter']);
const VALID_TODS = new Set(['morning', 'noon', 'evening']);
const VALID_WEATHERS = new Set(['clear', 'cloudy', 'rain', 'snow', 'fog', 'wind']);

export const HomeSeasonalScene = React.memo(function HomeSeasonalScene({
  season = 'autumn',
  tod = 'morning',
  weather = 'clear',
  isDark = false,
  hideHomeUsage = false,
  customIcon = null,
  compact = false,
}) {
  const safeSeason = VALID_SEASONS.has(season) ? season : 'autumn';
  const safeTod = VALID_TODS.has(tod) ? tod : 'morning';
  const safeWeather = VALID_WEATHERS.has(weather) ? weather : 'clear';
  const reactId = useId();
  const safePrefix = useMemo(() => `sc${String(reactId || '').replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const sceneKey = `${safeSeason}-${safeTod}`;
  const variant = hideHomeUsage ? 'none' : (customIcon ? 'skin' : 'default');

  const scene = useMemo(() => {
    if (variant !== 'default') return null;
    const uid = `${safePrefix}-${sceneKey}-${isDark ? 'd' : 'l'}-${safeWeather}`;
    return buildSceneInnerMarkup(sceneKey, isDark, safeWeather, uid);
  }, [variant, safePrefix, sceneKey, isDark, safeWeather]);

  // 简洁首页（none）优先级高于第三方皮肤：零高 hidden 保留锚点，不引入任何 flex gap 或高度占位
  if (variant === 'none') {
    return (
      <div
        data-testid="home-emblem"
        data-emblem-variant="none"
        data-season={safeSeason}
        data-tod={safeTod}
        data-weather={safeWeather}
        hidden
        aria-hidden="true"
      />
    );
  }

  if (variant === 'skin') {
    return (
      <div
        data-testid="home-emblem"
        data-emblem-variant="skin"
        data-season={safeSeason}
        data-tod={safeTod}
        data-weather={safeWeather}
        className="mb-3 flex items-center justify-center select-none"
      >
        <img src={customIcon} alt="" className="w-12 h-12 rounded-lg object-cover" />
      </div>
    );
  }

  return (
    <div
      data-testid="home-emblem"
      data-emblem-variant="default"
      data-season={safeSeason}
      data-tod={safeTod}
      data-weather={safeWeather}
      className={`cgui-home-emblem w-full ${compact ? 'max-w-[340px] mb-2' : 'max-w-[440px] mb-2.5'} aspect-[460/156] flex items-center justify-center relative select-none shrink-0`}
    >
      <svg
        viewBox="0 0 460 156"
        xmlns="http://www.w3.org/2000/svg"
        role="img"
        aria-label={scene.ariaLabel}
        className="w-full h-full block overflow-visible"
        dangerouslySetInnerHTML={{ __html: scene.innerHtml }}
      />
    </div>
  );
});

export default HomeSeasonalScene;
