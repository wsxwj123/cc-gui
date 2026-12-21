import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WORKTREE = path.resolve(__dirname, '../../..');

export async function importPublic(relPath) {
  const url = pathToFileURL(path.join(WORKTREE, relPath)).href;
  const mod = await import(url);
  if (mod.default && typeof mod.default === 'object' && Object.keys(mod.default).length > 0) {
    return { ...mod.default, ...mod };
  }
  return mod;
}

export function deferred() {
  let resolve;
  let reject;
  let settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (v) => {
      if (!settled) {
        settled = true;
        res(v);
      }
    };
    reject = (e) => {
      if (!settled) {
        settled = true;
        rej(e);
      }
    };
  });
  return {
    promise,
    resolve,
    reject,
    get settled() {
      return settled;
    },
  };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function captureOutcome(promise) {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
}

export async function waitWriteIdle(catalog, timeoutMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const w = catalog._stats().write;
    if (w.running === 0 && w.queued === 0) return w;
    await sleep(5);
  }
  return catalog._stats().write;
}

export async function withTempDir(prefix, fn) {
  const base = process.env.TMPDIR || os.tmpdir();
  const dir = await fs.promises.mkdtemp(path.join(base, prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export async function withOpenSpy(interceptor, fn) {
  const origOpen = fs.promises.open;
  const calls = [];
  fs.promises.open = async function patchedOpen(filePath, ...rest) {
    const idx = calls.length;
    calls.push({ idx, filePath, rest });
    if (interceptor) {
      return await interceptor({
        idx,
        filePath,
        rest,
        origOpen: (...args) => origOpen.apply(fs.promises, args),
      });
    }
    return await origOpen.call(fs.promises, filePath, ...rest);
  };
  try {
    return await fn(calls);
  } finally {
    fs.promises.open = origOpen;
  }
}

export async function withUnhandledRejectionGuard(fn) {
  const errors = [];
  const onUnhandled = (reason) => {
    errors.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const res = await fn(errors);
    await sleep(60);
    return { res, errors };
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
}

export function makeEnoent(file) {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
    code: 'ENOENT',
  });
}

export function makeClaudeJson({ wsKey, disabled = [], servers = null, localServers = null } = {}) {
  const mcpServers = servers ?? {
    S: { type: 'stdio', command: '/opt/s', args: [] },
  };
  const projectEntry = { disabledMcpServers: [...disabled] };
  if (localServers) {
    projectEntry.mcpServers = localServers;
  }
  const obj = {
    mcpServers,
    projects: wsKey ? { [wsKey]: projectEntry } : {},
  };
  return JSON.stringify(obj);
}

export function makeFakeQuery({
  onInit,
  onToggle,
  onClose,
  status = [],
  pid = null,
  onProcessSpawned,
} = {}) {
  let closed = false;
  const done = deferred();
  if (pid != null && typeof onProcessSpawned === 'function') {
    onProcessSpawned(pid);
  }
  const q = {
    get closed() {
      return closed;
    },
    async initializationResult() {
      if (onInit) return await onInit();
      return { commands: [], agents: [] };
    },
    async toggleMcpServer(name, enabled) {
      if (onToggle) return await onToggle(name, enabled);
    },
    async mcpServerStatus() {
      return status;
    },
    close() {
      if (!closed) {
        closed = true;
        if (onClose) onClose();
        done.resolve();
      }
    },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (!closed) await done.promise;
          return { value: undefined, done: true };
        },
        async return() {
          q.close();
          return { value: undefined, done: true };
        },
      };
    },
  };
  return q;
}
