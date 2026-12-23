#!/usr/bin/env node
/**
 * r305 隔离黑盒验收专用 JXA (osascript -l JavaScript) 运行时替身。
 *
 * 设计目的：
 * 1. 纯内存 vm.runInNewContext 执行服务端传入的标准 JXA 脚本，零耦合脚本输出格式；
 * 2. 提供标准 macOS JXA 对象模型（Application、System Events、Music、Spotify、ObjC/NSWorkspace/CoreGraphics）；
 * 3. 从 R305_STATE_FILE 读取/更新虚拟播放器状态，向 R305_AUDIT_FILE 追加审计日志；
 * 4. 物理上绝不触碰宿主机任何真实音乐播放器、System Events 或 TCC 弹窗。
 */

import fs from 'node:fs';
import vm from 'node:vm';

const STATE_FILE = process.env.R305_STATE_FILE;
const AUDIT_FILE = process.env.R305_AUDIT_FILE;

function appendAudit(entry) {
  if (!AUDIT_FILE) return;
  try {
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8');
  } catch { /* 忽略审计写失败 */ }
}

function readState() {
  if (!STATE_FILE || !fs.existsSync(STATE_FILE)) {
    return {
      systemEventsDenied: false,
      accessibilityDenied: false,
      accessibilityErrorCode: -1719,
      hasPostEventAccess: true,
      postEventFailCode: 0,
      apps: [],
    };
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function writeState(state) {
  if (!STATE_FILE) return;
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STATE_FILE);
}

function makeJxaError(message, code) {
  const err = new Error(`Error: ${message} (${code})`);
  err.errorNumber = code;
  return err;
}

// ── 解析 osascript CLI 参数 ──
function parseCliArgs(argv) {
  let lang = null;
  const exprs = [];
  let scriptFile = null;
  let readStdin = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-l' && i + 1 < argv.length) {
      lang = argv[++i];
    } else if (a === '-e' && i + 1 < argv.length) {
      exprs.push(argv[++i]);
    } else if (a === '-s' && i + 1 < argv.length) {
      i += 1; // 忽略输出风格修饰符
    } else if (a === '-i') {
      // 忽略交互参数
    } else if (a === '-') {
      readStdin = true;
    } else if (a === '--') {
      if (i + 1 < argv.length) scriptFile = argv[i + 1];
      break;
    } else if (!a.startsWith('-')) {
      scriptFile = a;
      break;
    }
  }

  let code = '';
  if (exprs.length > 0) {
    code = exprs.join('\n');
  } else if (readStdin || !scriptFile) {
    code = fs.readFileSync(0, 'utf8');
  } else {
    code = fs.readFileSync(scriptFile, 'utf8');
  }
  return { lang, code };
}

// ── 通用 JXA whose 匹配器 ──
function matchCondition(val, cond) {
  if (cond === null || cond === undefined) return val === cond;
  if (typeof cond !== 'object') return val === cond;
  if (Array.isArray(cond)) return cond.includes(val);
  if ('_equals' in cond) return val === cond._equals;
  if ('_notEquals' in cond) return val !== cond._notEquals;
  if ('_contains' in cond) return typeof val === 'string' && val.includes(String(cond._contains));
  if ('_beginsWith' in cond) return typeof val === 'string' && val.startsWith(String(cond._beginsWith));
  if ('_endsWith' in cond) return typeof val === 'string' && val.endsWith(String(cond._endsWith));
  if ('_greaterThan' in cond) return val > cond._greaterThan;
  if ('_lessThan' in cond) return val < cond._lessThan;
  if ('_matches' in cond) return new RegExp(cond._matches).test(String(val));
  return val === cond;
}

function matchesWhose(itemObj, clause) {
  if (!clause || typeof clause !== 'object') return true;
  if (Array.isArray(clause._or)) return clause._or.some((c) => matchesWhose(itemObj, c));
  if (Array.isArray(clause._and)) return clause._and.every((c) => matchesWhose(itemObj, c));
  if (clause._not) return !matchesWhose(itemObj, clause._not);
  for (const [k, cond] of Object.entries(clause)) {
    const raw = typeof itemObj[k] === 'function' ? itemObj[k]() : itemObj[k];
    if (!matchCondition(raw, cond)) return false;
  }
  return true;
}

// ── 通用 JXA 惰性 ObjectSpecifier 集合构造器 ──
function makeCollection(getItems, kindLabel, missingFactory) {
  const fn = function () {
    return getItems();
  };

  const proxy = new Proxy(fn, {
    get(_target, prop) {
      if (prop === Symbol.iterator) {
        return function* () {
          for (const it of getItems()) yield it;
        };
      }
      if (prop === 'length') return getItems().length;
      if (prop === 'at') {
        return (idx) => {
          const lazy = () => {
            const items = getItems();
            const i = idx < 0 ? items.length + idx : idx;
            return items[i] || null;
          };
          return makeLazyElement(lazy, `${kindLabel} ${idx}`, missingFactory);
        };
      }
      if (prop === 'byName') {
        return (name) => {
          const lazy = () => getItems().find((it) => {
            const n = typeof it.name === 'function' ? it.name() : it.name;
            const d = typeof it.displayedName === 'function' ? it.displayedName() : undefined;
            return n === name || d === name;
          }) || null;
          return makeLazyElement(lazy, `${kindLabel} "${name}"`, missingFactory);
        };
      }
      if (prop === 'byId') {
        return (id) => {
          const lazy = () => getItems().find((it) => {
            const uid = typeof it.unixId === 'function' ? it.unixId() : (typeof it.id === 'function' ? it.id() : undefined);
            return uid === id;
          }) || null;
          return makeLazyElement(lazy, `${kindLabel} id ${id}`, missingFactory);
        };
      }
      if (prop === 'whose') {
        return (clause) => makeCollection(
          () => getItems().filter((it) => matchesWhose(it, clause)),
          `${kindLabel} whose(...)`,
          missingFactory,
        );
      }
      if (prop === 'exists') {
        return () => getItems().length > 0;
      }
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        const idx = Number(prop);
        const lazy = () => getItems()[idx] || null;
        return makeLazyElement(lazy, `${kindLabel} ${idx}`, missingFactory);
      }
      if (prop === 'then' || prop === 'toJSON' || typeof prop === 'symbol') {
        return undefined;
      }
      // JXA 批量属性投影：如 applicationProcesses.name() / menuItems.enabled()
      return () => getItems().map((it) => {
        const v = it[prop];
        return typeof v === 'function' ? v() : v;
      });
    },
  });
  return proxy;
}

function makeLazyElement(resolveFn, label, missingFactory) {
  const fn = function () {
    const el = resolveFn();
    if (!el) throw makeJxaError(`Can't get ${label}.`, -1728);
    return el;
  };
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === 'exists') {
        return () => {
          try {
            return Boolean(resolveFn());
          } catch (e) {
            if (e && (e.errorNumber === -1719 || e.errorNumber === -25211 || e.errorNumber === -1743)) throw e;
            return false;
          }
        };
      }
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (missingFactory && prop in missingFactory) {
        return missingFactory[prop](resolveFn, label);
      }
      // 如果是子集合属性，保持惰性直到真正求值
      if (['menuBars', 'menuBarItems', 'menus', 'menuItems', 'windows', 'attributes'].includes(String(prop))) {
        return makeCollection(
          () => {
            const el = resolveFn();
            if (!el) throw makeJxaError(`Can't get ${label}.`, -1728);
            const sub = el[prop];
            return typeof sub === 'function' ? sub() : [];
          },
          `${label}.${String(prop)}`,
          missingFactory,
        );
      }
      return (...args) => {
        const el = resolveFn();
        if (!el) throw makeJxaError(`Can't get ${label}.`, -1728);
        const member = el[prop];
        if (typeof member === 'function') return member(...args);
        return member;
      };
    },
    set(_target, prop, value) {
      const el = resolveFn();
      if (!el) throw makeJxaError(`Can't get ${label}.`, -1728);
      el[prop] = value;
      return true;
    },
  });
}

// ── ObjC 桥接模拟（支持 NSWorkspace / CoreGraphics / Foundation）──
function makeObjCBox(rawVal, extraMethods = {}) {
  if (rawVal === null || rawVal === undefined) {
    const nilFn = function () { return nilProxy; };
    const nilProxy = new Proxy(nilFn, {
      get(_t, prop) {
        if (prop === '__isObjCNil') return true;
        if (prop === 'js') return undefined;
        if (prop === 'isNil') return () => true;
        if (prop === Symbol.toPrimitive) return () => '';
        return undefined;
      },
    });
    return nilProxy;
  }
  const fn = function () { return proxy; };
  const proxy = new Proxy(fn, {
    get(_t, prop) {
      if (prop === '__rawObjC') return rawVal;
      if (prop === 'js') return rawVal;
      if (prop === 'isNil') return () => false;
      if (prop === 'toString') return () => String(rawVal);
      if (prop === 'valueOf') return () => rawVal;
      if (prop === Symbol.toPrimitive) return (hint) => (hint === 'number' ? Number(rawVal) : rawVal);
      if (prop === 'UTF8String') return typeof rawVal === 'string' ? rawVal : String(rawVal);
      if (prop in extraMethods) return extraMethods[prop];
      if (typeof rawVal === 'string' && typeof rawVal[prop] === 'function') {
        return rawVal[prop].bind(rawVal);
      }
      return undefined;
    },
  });
  return proxy;
}

function makeObjCArray(wrappedItems) {
  const arrObj = {
    __rawObjCArray: wrappedItems,
    count: makeObjCBox(wrappedItems.length),
    objectAtIndex(i) { return wrappedItems[i]; },
    [Symbol.iterator]: function* () { yield* wrappedItems; },
  };
  const fn = function () { return proxy; };
  const proxy = new Proxy(fn, {
    get(_t, prop) {
      if (prop in arrObj) return arrObj[prop];
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return wrappedItems[Number(prop)];
      if (prop === 'js') return wrappedItems;
      return undefined;
    },
  });
  return proxy;
}

function makeObjCDict(plainObj) {
  const dictObj = {
    __rawObjCDict: plainObj,
    objectForKey(k) {
      const key = unwrapObjC(k);
      if (Object.prototype.hasOwnProperty.call(plainObj, key)) {
        return wrapObjC(plainObj[key]);
      }
      return makeObjCBox(null);
    },
    valueForKey(k) { return dictObj.objectForKey(k); },
  };
  const fn = function () { return proxy; };
  const proxy = new Proxy(fn, {
    get(_t, prop) {
      if (prop in dictObj) return dictObj[prop];
      if (prop === 'js') return plainObj;
      return undefined;
    },
  });
  return proxy;
}

function wrapObjC(v) {
  if (v === null || v === undefined) return makeObjCBox(null);
  if (Array.isArray(v)) return makeObjCArray(v.map(wrapObjC));
  if (typeof v === 'object') return makeObjCDict(v);
  return makeObjCBox(v);
}

function unwrapObjC(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === 'object' || typeof v === 'function') {
    if (v.__isObjCNil) return undefined;
    if (v.__rawObjC !== undefined) return v.__rawObjC;
    if (v.__rawObjCArray !== undefined) return v.__rawObjCArray;
    if (v.__rawObjCDict !== undefined) return v.__rawObjCDict;
  }
  return v;
}

function deepUnwrapObjC(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === 'object' || typeof v === 'function') {
    if (v.__isObjCNil) return undefined;
    if (v.__rawObjC !== undefined) return v.__rawObjC;
    if (v.__rawObjCArray !== undefined) return v.__rawObjCArray.map(deepUnwrapObjC);
    if (v.__rawObjCDict !== undefined) {
      const out = {};
      for (const [k, val] of Object.entries(v.__rawObjCDict)) {
        out[k] = deepUnwrapObjC(val);
      }
      return out;
    }
    if (Array.isArray(v)) return v.map(deepUnwrapObjC);
  }
  return v;
}

// ── 播放器查找与状态联动辅助 ──
function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function findAppInState(state, nameOrId) {
  const needle = norm(nameOrId);
  if (!needle) return null;
  const aliases = needle === 'itunes' ? ['music', 'com.apple.music'] : [needle];
  return (state.apps || []).find((a) => {
    const keys = [norm(a.name), norm(a.displayedName), norm(a.bundleId)];
    return aliases.some((al) => keys.includes(al));
  }) || null;
}

function handleProbeCounter() {
  const state = readState();
  let changed = false;
  for (const app of state.apps || []) {
    if (app.running && typeof app.exitAfterProbeCount === 'number' && app.exitAfterProbeCount > 0) {
      app.exitAfterProbeCount -= 1;
      if (app.exitAfterProbeCount === 0) {
        app.running = false;
        appendAudit({ type: 'sim_transient_exit_after_probe', app: app.name });
      }
      changed = true;
    }
  }
  if (changed) writeState(state);
}

// ── 构造 System Events 虚拟对象 ──
function makeSystemEvents() {
  function checkSeAllowed(op) {
    const st = readState();
    if (st.systemEventsDenied) {
      appendAudit({ type: 'se_denied', op, errorCode: -1743 });
      throw makeJxaError('Not authorized to send Apple events to System Events.', -1743);
    }
    return st;
  }

  function buildProcessObj(appName) {
    function getApp(st) {
      const app = (st.apps || []).find((a) => a.name === appName && a.running);
      if (!app) throw makeJxaError(`Can't get application process "${appName}".`, -1728);
      return app;
    }

    function checkMenuAccess(st, app, op) {
      if (st.systemEventsDenied) {
        appendAudit({ type: 'se_denied', op, app: appName, errorCode: -1743 });
        throw makeJxaError('Not authorized to send Apple events to System Events.', -1743);
      }
      if (st.accessibilityDenied || app.menuBarDenied) {
        const code = Number(st.accessibilityErrorCode || -1719);
        appendAudit({ type: 'ax_menubar_denied', op, app: appName, errorCode: code });
        throw makeJxaError(`osascript is not allowed assistive access.`, code);
      }
    }

    const procObj = {
      name: () => getApp(checkSeAllowed('proc.name')).name,
      displayedName: () => {
        const a = getApp(checkSeAllowed('proc.displayedName'));
        return a.displayedName || a.name;
      },
      bundleIdentifier: () => getApp(checkSeAllowed('proc.bundleIdentifier')).bundleId || null,
      unixId: () => getApp(checkSeAllowed('proc.unixId')).pid || 40000,
      backgroundOnly: () => Boolean(getApp(checkSeAllowed('proc.backgroundOnly')).backgroundOnly),
      visible: () => {
        const a = getApp(checkSeAllowed('proc.visible'));
        return a.visible !== undefined ? Boolean(a.visible) : (a.windows || []).length > 0;
      },
      frontmost: (v) => {
        if (v === true) {
          appendAudit({ type: 'app_activate', app: appName, via: 'proc.frontmost' });
        }
        return Boolean(getApp(checkSeAllowed('proc.frontmost')).frontmost);
      },
      exists: () => {
        const st = checkSeAllowed('proc.exists');
        return Boolean((st.apps || []).find((a) => a.name === appName && a.running));
      },
      windows: makeCollection(() => {
        const st = checkSeAllowed('proc.windows');
        const app = getApp(st);
        appendAudit({ type: 'se_windows', app: app.name });
        return (app.windows || []).map((w) => {
          const wName = typeof w === 'string' ? w : String(w.name || '');
          return {
            name: () => wName,
            title: () => wName,
            exists: () => true,
            properties: () => ({ name: wName, title: wName }),
            attributes: makeCollection(() => [
              { name: () => 'AXTitle', value: () => wName },
            ], 'attribute'),
          };
        });
      }, 'window'),
      menuBars: makeCollection(() => {
        const st = checkSeAllowed('proc.menuBars');
        const app = getApp(st);
        checkMenuAccess(st, app, 'menuBars');
        appendAudit({ type: 'se_menubar', app: app.name });
        const customBars = Array.isArray(app.menuBar) ? app.menuBar : [];
        // 总是提供标准 macOS 顶级菜单栏（含 Apple/文件/编辑 + 播放器自定义控制菜单）
        const defaultMenus = [
          { name: 'Apple', items: [{ name: '关于本机', enabled: true }] },
          { name: app.displayedName || app.name, items: [{ name: '隐藏', enabled: true }] },
          { name: '文件', items: [{ name: '关闭窗口', enabled: true }] },
          ...customBars,
        ];
        const menuBarObj = {
          name: () => 'menu bar 1',
          exists: () => true,
          menuBarItems: makeCollection(() => {
            const st2 = checkSeAllowed('menuBarItems');
            const app2 = getApp(st2);
            checkMenuAccess(st2, app2, 'menuBarItems');
            return defaultMenus.map((mSpec) => {
              const makeItemsList = () => {
                const st3 = checkSeAllowed('menuItems');
                const app3 = getApp(st3);
                checkMenuAccess(st3, app3, 'menuItems');
                const liveBar = (app3.menuBar || []).find((b) => b.name === mSpec.name) || mSpec;
                return (liveBar.items || []).map((itSpec) => ({
                  name: () => itSpec.name,
                  title: () => itSpec.name,
                  enabled: () => itSpec.enabled !== false,
                  exists: () => true,
                  properties: () => ({ name: itSpec.name, title: itSpec.name, enabled: itSpec.enabled !== false }),
                  attributes: makeCollection(() => [
                    { name: () => 'AXTitle', value: () => itSpec.name },
                    { name: () => 'AXEnabled', value: () => itSpec.enabled !== false },
                  ], 'attribute'),
                  click: () => {
                    const st4 = checkSeAllowed('menuItem.click');
                    const app4 = getApp(st4);
                    checkMenuAccess(st4, app4, 'menuItem.click');
                    if (app4.exitOnAction) {
                      app4.running = false;
                      writeState(st4);
                      appendAudit({ type: 'sim_transient_exit_on_click', app: app4.name, item: itSpec.name });
                      throw makeJxaError(`Can't get application process "${app4.name}".`, -1728);
                    }
                    const liveBar4 = (app4.menuBar || []).find((b) => b.name === mSpec.name);
                    const liveItem = liveBar4 && (liveBar4.items || []).find((x) => x.name === itSpec.name);
                    const isEnabled = liveItem ? liveItem.enabled !== false : itSpec.enabled !== false;
                    if (!isEnabled) {
                      appendAudit({ type: 'menu_click_disabled', app: app4.name, menuBar: mSpec.name, item: itSpec.name });
                      return;
                    }
                    appendAudit({ type: 'menu_click', app: app4.name, menuBar: mSpec.name, item: itSpec.name });
                    // 真实 macOS 菜单点击后同步切换播放态与按钮文字
                    if (liveItem) {
                      const low = itSpec.name.trim().toLowerCase();
                      if (itSpec.name === '暂停' || low === 'pause') {
                        app4.playerState = 'paused';
                        liveItem.name = itSpec.name === '暂停' ? '播放' : 'Play';
                      } else if (itSpec.name === '播放' || low === 'play') {
                        app4.playerState = 'playing';
                        liveItem.name = itSpec.name === '播放' ? '暂停' : 'Pause';
                      } else if (itSpec.name === '播放/暂停' || low === 'play/pause') {
                        app4.playerState = app4.playerState === 'playing' ? 'paused' : 'playing';
                      }
                      writeState(st4);
                    }
                  },
                }));
              };

              const menuObj = {
                name: () => mSpec.name,
                title: () => mSpec.name,
                exists: () => true,
                menuItems: makeCollection(makeItemsList, 'menu item'),
                entireContents: () => makeItemsList(),
              };

              return {
                name: () => mSpec.name,
                title: () => mSpec.name,
                enabled: () => true,
                exists: () => true,
                menus: makeCollection(() => [menuObj], 'menu'),
                menuItems: makeCollection(makeItemsList, 'menu item'),
              };
            });
          }, 'menu bar item'),
        };
        return [menuBarObj];
      }, 'menu bar'),
    };

    return new Proxy(procObj, {
      set(target, prop, value) {
        if (prop === 'frontmost' && value === true) {
          appendAudit({ type: 'app_activate', app: appName, via: 'proc.frontmost=' });
        }
        target[prop] = value;
        return true;
      },
    });
  }

  const processesCollection = makeCollection(() => {
    const st = checkSeAllowed('applicationProcesses');
    appendAudit({ type: 'se_processes' });
    return (st.apps || []).filter((a) => a.running).map((a) => buildProcessObj(a.name));
  }, 'application process');

  return {
    name: () => 'System Events',
    id: () => 'com.apple.systemevents',
    running: () => true,
    applicationProcesses: processesCollection,
    processes: processesCollection,
    keyCode: (...args) => {
      appendAudit({ type: 'se_key_event', op: 'keyCode', args });
    },
    keystroke: (...args) => {
      appendAudit({ type: 'se_key_event', op: 'keystroke', args });
    },
  };
}

// ── 构造原生音乐播放器或普通 App 虚拟对象 ──
function makeNativeOrGenericApp(nameOrId) {
  function lookup() {
    const st = readState();
    return { st, app: findAppInState(st, nameOrId) };
  }

  function assertCanTalk(op) {
    const { st, app } = lookup();
    if (!app || !app.running) {
      appendAudit({ type: 'native_woke_up', app: String(nameOrId), op });
      throw makeJxaError(`Application "${nameOrId}" is not running.`, -600);
    }
    if (app.automationDenied) {
      appendAudit({ type: 'native_apple_event', app: app.name, op, denied: true, errorCode: -1743 });
      throw makeJxaError(`Not authorized to send Apple events to ${app.name}.`, -1743);
    }
    appendAudit({ type: 'native_apple_event', app: app.name, op, denied: false });
    return { st, app };
  }

  function makeCurrentTrackProxy() {
    function getTrack(op) {
      const { app } = assertCanTalk(`currentTrack.${op}`);
      if (!app.track) {
        throw makeJxaError("Can't get current track.", -1728);
      }
      return app.track;
    }
    const obj = {
      name: () => String(getTrack('name').name || ''),
      artist: () => String(getTrack('artist').artist || ''),
      album: () => String(getTrack('album').album || ''),
      duration: () => Number(getTrack('duration').duration || 0),
      properties: () => {
        const t = getTrack('properties');
        return {
          name: String(t.name || ''),
          artist: String(t.artist || ''),
          album: String(t.album || ''),
          duration: Number(t.duration || 0),
        };
      },
      exists: () => {
        const { app } = assertCanTalk('currentTrack.exists');
        return Boolean(app.track);
      },
    };
    const fn = function () { return obj; };
    return new Proxy(fn, {
      get(_t, prop) {
        if (prop in obj) return obj[prop];
        return undefined;
      },
    });
  }

  return {
    name: () => {
      const { app } = lookup();
      return app ? app.name : String(nameOrId);
    },
    id: () => {
      const { app } = lookup();
      return app ? app.bundleId : String(nameOrId);
    },
    running: () => {
      const { app } = lookup();
      return Boolean(app && app.running);
    },
    frontmost: () => {
      const { app } = lookup();
      return Boolean(app && app.frontmost);
    },
    activate: () => {
      appendAudit({ type: 'app_activate', app: String(nameOrId), via: 'app.activate' });
    },
    playerState: () => {
      const { app } = assertCanTalk('playerState');
      return app.playerState || 'stopped';
    },
    playerPosition: () => {
      const { app } = assertCanTalk('playerPosition');
      if (!app.track || app.playerState === 'stopped') return 0;
      return Number(app.playerPosition || 0);
    },
    currentTrack: makeCurrentTrackProxy(),
    play: () => {
      const { st, app } = assertCanTalk('play');
      if (app.exitOnAction) {
        app.running = false;
        writeState(st);
        throw makeJxaError(`Application "${app.name}" is not running.`, -600);
      }
      app.playerState = 'playing';
      writeState(st);
      appendAudit({ type: 'native_control', app: app.name, op: 'play' });
    },
    pause: () => {
      const { st, app } = assertCanTalk('pause');
      if (app.exitOnAction) {
        app.running = false;
        writeState(st);
        throw makeJxaError(`Application "${app.name}" is not running.`, -600);
      }
      if (app.playerState !== 'stopped') app.playerState = 'paused';
      writeState(st);
      appendAudit({ type: 'native_control', app: app.name, op: 'pause' });
    },
    playpause: () => {
      const { st, app } = assertCanTalk('playpause');
      if (app.exitOnAction) {
        app.running = false;
        writeState(st);
        throw makeJxaError(`Application "${app.name}" is not running.`, -600);
      }
      app.playerState = app.playerState === 'playing' ? 'paused' : 'playing';
      writeState(st);
      appendAudit({ type: 'native_control', app: app.name, op: 'playpause' });
    },
    nextTrack: () => {
      const { st, app } = assertCanTalk('nextTrack');
      if (app.exitOnAction) {
        app.running = false;
        writeState(st);
        throw makeJxaError(`Application "${app.name}" is not running.`, -600);
      }
      appendAudit({ type: 'native_control', app: app.name, op: 'nextTrack' });
    },
    previousTrack: () => {
      const { st, app } = assertCanTalk('previousTrack');
      if (app.exitOnAction) {
        app.running = false;
        writeState(st);
        throw makeJxaError(`Application "${app.name}" is not running.`, -600);
      }
      appendAudit({ type: 'native_control', app: app.name, op: 'previousTrack' });
    },
    backTrack: () => {
      const { st, app } = assertCanTalk('backTrack');
      appendAudit({ type: 'native_control', app: app.name, op: 'backTrack' });
    },
    stop: () => {
      const { st, app } = assertCanTalk('stop');
      app.playerState = 'stopped';
      writeState(st);
      appendAudit({ type: 'native_control', app: app.name, op: 'stop' });
    },
  };
}

// ── 构造全局 Application / ObjC / $ 环境 ──
function createJxaSandbox() {
  function Application(nameOrId) {
    const low = norm(nameOrId);
    if (low === 'system events' || low === 'com.apple.systemevents') {
      return makeSystemEvents();
    }
    return makeNativeOrGenericApp(nameOrId);
  }
  Application.currentApplication = () => ({
    includeStandardAdditions: false,
    doShellScript: (cmd) => {
      appendAudit({ type: 'shell_escape_attempt', cmd: String(cmd || '') });
      throw makeJxaError('Shell script blocked in isolated acceptance shim.', -10004);
    },
  });

  const dollar = function (val) {
    return wrapObjC(val);
  };
  Object.assign(dollar, {
    kCGWindowListOptionAll: 0,
    kCGWindowListOptionOnScreenOnly: 1,
    kCGWindowListExcludeDesktopElements: 16,
    kCGNullWindowID: 0,
    NSApplicationActivationPolicyRegular: 0,
    CFBridgingRelease: (x) => x,
    NSWorkspace: {
      sharedWorkspace: new Proxy(function () { return dollar.NSWorkspace.sharedWorkspace; }, {
        get(_t, prop) {
          if (prop === 'runningApplications') {
            const st = readState();
            appendAudit({ type: 'objc_nsworkspace_apps' });
            const items = (st.apps || []).filter((a) => a.running).map((a) => ({
              localizedName: makeObjCBox(a.displayedName || a.name),
              bundleIdentifier: makeObjCBox(a.bundleId || null),
              processIdentifier: a.pid || 40000,
              active: Boolean(a.frontmost),
              isActive: Boolean(a.frontmost),
              hidden: a.visible === false,
              isHidden: a.visible === false,
              terminated: false,
              isTerminated: false,
              activationPolicy: a.backgroundOnly ? 1 : 0,
            }));
            return makeObjCArray(items);
          }
          return undefined;
        },
      }),
    },
    CGWindowListCopyWindowInfo: (options, _rel) => {
      const st = readState();
      appendAudit({ type: 'objc_cgwindow_list', options: Number(options || 0) });
      const list = [];
      for (const app of (st.apps || []).filter((a) => a.running)) {
        for (const w of app.windows || []) {
          const wObj = typeof w === 'string'
            ? { name: w, layer: 0, onScreen: true }
            : { name: String(w.name || ''), layer: Number(w.layer || 0), onScreen: w.onScreen !== false };
          list.push(makeObjCDict({
            kCGWindowOwnerName: app.name,
            kCGWindowOwnerPID: app.pid || 40000,
            kCGWindowName: wObj.name,
            kCGWindowLayer: wObj.layer,
            kCGWindowIsOnscreen: wObj.onScreen,
            kCGWindowAlpha: 1,
            kCGWindowBounds: { X: 100, Y: 100, Width: 1000, Height: 700 },
          }));
        }
      }
      return makeObjCArray(list);
    },
    NSProcessInfo: {
      processInfo: {
        environment: makeObjCDict({ ...process.env }),
      },
    },
  });

  const ObjC = {
    import: (_framework) => {},
    unwrap: unwrapObjC,
    deepUnwrap: deepUnwrapObjC,
    wrap: wrapObjC,
    castRefToObject: (x) => x,
  };

  return {
    Application,
    ObjC,
    $: dollar,
    delay: (_sec) => {},
    Path: (p) => ({ toString: () => String(p) }),
    console: {
      log: (...args) => process.stderr.write(`${args.join(' ')}\n`),
      error: (...args) => process.stderr.write(`${args.join(' ')}\n`),
    },
    JSON,
    Math,
    Date,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
    Error,
    TypeError,
    RangeError,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
  };
}

function main() {
  const { lang, code } = parseCliArgs(process.argv.slice(2));
  appendAudit({ type: 'osascript_invoke', lang: lang || 'default', bytes: code.length });

  if (lang && lang.toLowerCase() !== 'javascript') {
    appendAudit({ type: 'non_jxa_invocation', lang });
    process.stderr.write(`ERR:R305_SHIM_EXPECTS_JXA (got -l ${lang})\n`);
    process.exit(1);
  }

  const sandbox = createJxaSandbox();
  const context = vm.createContext(sandbox);

  let result;
  try {
    result = vm.runInContext(code, context, { filename: 'jxa-script.js', timeout: 4000 });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  }

  handleProbeCounter();

  if (result === undefined) {
    return;
  }
  if (typeof result === 'string') {
    process.stdout.write(`${result}\n`);
  } else if (typeof result === 'number' || typeof result === 'boolean' || result === null) {
    process.stdout.write(`${String(result)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

main();
