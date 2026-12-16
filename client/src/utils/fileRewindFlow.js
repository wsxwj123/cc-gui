// r228(接口 3.1.2–3.1.4):文件还原的公共流程 —— 预演 → 确认 → 调用方的准备(对话预览、停回合并等停稳)→ 真还原
// → 遇 409 FILE_REWIND_CHANGED 按新清单再确认一次 → 结果句。回退消息和文件、编辑后重发、只还原文件、回到检查点四个入口共用,
// 不各写一遍。请求与弹框都经参数注入(api / ui),不读任何组件状态:会话编号、工作区标识由调用方在操作开始时记下传进来,
// 之后的异步回调里不读「当前选中的会话」。确认框文字由 historyOps.js 的 fileRewindConfirmText 拼装。
import {
  fileRewindConfirmText, fileRewindNote, fileRewindRestoredText, fileRewindPreviewFailedText, fileRewindFailedText, fileRewindFailedAskText,
  FILE_NOTE_UNTOUCHED, FILE_REWIND_EMPTY_RESULT, FILE_REWIND_PARTIAL, FILE_REWIND_PARTIAL_NO_ROLLBACK, FILE_REWIND_SESSION_RUNNING,
  FILE_REWIND_STILL_CHANGING, FILE_REWIND_CONVERSATION_ONLY_TEXT, FILE_REWIND_CANCEL_TEXT,
} from './historyOps.js';

/** 默认的请求实现:POST /api/sessions/:sessionId/rewind-files,返回 { status, body }(body 不是 JSON 时为 {})。网络错误照原样抛出。 */
export const fileRewindApi = {
  async rewindFiles(sessionId, body) {
    const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/rewind-files`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  },
};

const REQUEST_NOT_SENT = '请求没有发出去';
// 失败应答里的 error 原文(后端给的中文短句);没有时按 HTTP 状态或「没有发出去」写。
function errorOf(res) {
  const e = res?.body?.error;
  if (typeof e === 'string' && e.trim()) return e.trim();
  return res?.status ? `请求失败（HTTP ${res.status}）` : REQUEST_NOT_SENT;
}
const pathList = (v) => (Array.isArray(v) ? v.filter((f) => typeof f === 'string' && f) : []);

/**
 * 跑一次文件还原。参数:
 *   sessionId、projectHash、messageUuid:请求参数(开始时记下的值)。
 *   kind:'both' | 'edit' | 'files' | 'checkpoint'。'files' 只动文件;其余三种之后还要回退对话(下称对话回退类)。
 *   cwd:会话工作目录(确认框里写相对路径、单列工作区外的文件);label:回到检查点时这条提问的文字。firstPrompt:目标是会话第一条提问(确认框多一行说明,见 fileRewindConfirmText)。
 *   running:布尔或函数 —— 确认框弹出那一刻本窗格这个会话是否有回合在跑(决定是否加「当前回合还在进行…」一行)。
 *   api:{ rewindFiles(sessionId, body) → Promise<{ status, body }> },默认 fileRewindApi。
 *   ui:{ confirm(message, { danger, confirmText, cancelText }) → Promise<boolean>, alert(message) → Promise, notify(text) }。
 *     confirm 是确认框(危险样式);alert 是只有说明的提示框;notify 是结果句(调用方按现有回退结果提示的方式显示)。
 *   beforeRestore:可选,async () → boolean | 'files'。确认之后、真还原之前调用(对话回退类在这里做 r217 对话预览与停回合并等停稳;
 *     只还原文件在这里停回合)。返回 false = 中止,文件不动。只在真要还原(清单非空)时调用。
 *     返回 'files' = 照常真还原,但从这里起按「只还原文件」处理(对话不回退、结果与失败按只还原文件提示、不问「仍要只回退对话吗」)——
 *     回到检查点时检查点在最近一次压缩之前、用户在调用方的确认里选了只还原文件(接口 3.1.3 第 4 条)。
 *     返回 'absent' = 对话预览说这条消息不在会话记录里(historyOps.js 的 previewTargetAbsent):不调真还原,按这条消息没有单独的
 *     文件备份处理(outcome 'missing',code MESSAGE_NOT_FOUND),对话回退类接着只回退对话。只对对话回退类有意义。
 *   silent:true 时不弹确认框(都按「确认」处理),提示照常 —— 只给「重做整轮」用(它原来就不为文件弹框)。
 * 返回 { outcome, proceed, fileNote, files, skippedLinks, error, code }:
 *   outcome:'restored' 文件已还原 | 'empty' 清单为空(没调真还原,或真还原回 restored:false)| 'missing' 没有备份
 *     (code 为 FILE_CHECKPOINT_MISSING;或这条消息没有单独的文件备份,code 为 MESSAGE_NOT_FOUND —— 预演回 404 MESSAGE_NOT_FOUND)
 *     | 'conversation-only' 文件这一步没成(失败、或清单仍在变),对话回退类接着只回退对话
 *     | 'cancelled' 用户在某个确认框点了取消(文件与对话都没动)| 'failed' 只还原文件没有成功(已提示)
 *     | 'partial' 真还原出错、工作区可能已部分还原(已提示,对话不回退)| 'preview-failed' 预演请求本身失败(已提示,什么都没动)
 *     | 'aborted' beforeRestore 返回 false(文件没动,由调用方提示)。
 *   proceed:对话回退类接下来是否照常回退对话(restored / empty / missing / conversation-only 为 true;只还原文件恒为 false,
 *     beforeRestore 返回 'files' 之后同只还原文件)。
 *   fileNote:对话回退类在对话提交成功后显示的文件结果句(3.1.4);其余为 ''。
 */
export async function runFileRewindFlow({
  sessionId, projectHash, messageUuid, kind = 'both', cwd = '', label = '', running = false, firstPrompt = false,
  api = fileRewindApi, ui, beforeRestore = null, silent = false,
} = {}) {
  let conv = kind !== 'files'; // beforeRestore 返回 'files' 时改成 false(见上)
  const isRunning = () => { try { return typeof running === 'function' ? !!running() : !!running; } catch { return false; } };
  const ask = async (t) => (silent ? true : !!(await ui.confirm(t.message, { danger: true, confirmText: t.confirmText, cancelText: t.cancelText })));
  const notify = (text) => { try { ui.notify?.(text); } catch { /* 提示失败不影响结果 */ } };
  const result = (outcome, extra = {}) => ({ outcome, proceed: false, fileNote: '', files: [], skippedLinks: 0, error: null, code: null, ...extra });
  const call = async (dryRun, expectedHash) => {
    try {
      const r = await api.rewindFiles(sessionId, { projectHash, messageUuid, dryRun, ...(dryRun ? {} : { expectedHash }) });
      return { status: Number(r?.status) || 0, body: r?.body && typeof r.body === 'object' ? r.body : {} };
    } catch {
      return { status: 0, body: {} };
    }
  };

  // 没有可用的文件备份(3.1.3):只还原文件只是提示;对话回退类说明后可选「只回退对话」(文件结果句为未改动)。
  // code 决定原因句(MESSAGE_NOT_FOUND 与 FILE_CHECKPOINT_MISSING 各一句,见 fileRewindConfirmText)。
  const noBackup = async (code) => {
    if (!conv) {
      await ui.alert(fileRewindConfirmText({ kind, missing: true, code }).message);
      return result('missing', { code });
    }
    if (!(await ask(fileRewindConfirmText({ kind, missing: true, code, running: isRunning(), firstPrompt })))) return result('cancelled', { code });
    return result('missing', { proceed: true, fileNote: FILE_NOTE_UNTOUCHED, code });
  };

  // ① 预演(回合在跑也可以;不改任何东西)
  const pv = await call(true);
  // 3.1.3(测试锁定后补定):404 MESSAGE_NOT_FOUND = 这条消息在会话记录里没有自己的提问行(回合进行中并入,或刚发出、还没写进会话记录),
  // 命令行没有为它单独备份文件。不算预演请求本身失败,按没有备份处理(原因句换成没有单独的文件备份)。只管回退消息和文件、编辑后重发、
  // 只还原文件三个入口:回到检查点的条目都来自有备份的提问,重做整轮(silent)照它原来的「预演失败只回退对话」,两者都落到下面的预演失败。
  if (pv.status === 404 && pv.body.code === 'MESSAGE_NOT_FOUND' && kind !== 'checkpoint' && !silent) return noBackup('MESSAGE_NOT_FOUND');
  if (pv.status !== 200 || pv.body.ok !== true) {
    const error = errorOf(pv);
    await ui.alert(fileRewindPreviewFailedText(error));
    return result('preview-failed', { error, code: pv.body.code || null });
  }
  // 3.1.3:没有备份(canRewind:false 的 code 只有 FILE_CHECKPOINT_MISSING 一种)
  if (pv.body.canRewind !== true) return noBackup(pv.body.code || 'FILE_CHECKPOINT_MISSING');
  let files = pathList(pv.body.files);
  let previewHash = pv.body.previewHash;

  // ② 确认(清单为空也弹,框里写明没有需要还原的文件)
  if (!(await ask(fileRewindConfirmText({ kind, files, cwd, running: isRunning(), label, firstPrompt })))) return result('cancelled', { files });
  if (!files.length) {
    // 清单为空:不调用真还原
    if (!conv) notify(FILE_REWIND_EMPTY_RESULT);
    return result('empty', { proceed: conv, fileNote: conv ? FILE_NOTE_UNTOUCHED : '' });
  }

  // ③ 调用方的准备(对话预览、停回合并等停稳);返回 'files' 时从这里起按只还原文件处理
  if (beforeRestore) {
    const prepared = await beforeRestore();
    if (!prepared) return result('aborted', { files });
    if (prepared === 'files') conv = false;
    // 对话预览说这条消息本来就不在会话记录里:它没有自己的提问行,命令行没有它单独的文件备份(与上面预演回 404 MESSAGE_NOT_FOUND
    // 同一情形),不调真还原、文件记为未改动。「本来就不在」能否回退要到提交对话时才定,文件不先动,提交失败时两样都保持原样。
    else if (prepared === 'absent' && conv) return result('missing', { proceed: true, fileNote: FILE_NOTE_UNTOUCHED, code: 'MESSAGE_NOT_FOUND', files });
  }

  // ④ 真还原,expectedHash = 确认时清单的 previewHash;409 FILE_REWIND_CHANGED 按新清单再确认一次
  let reconfirmed = false;
  for (;;) {
    const r = await call(false, previewHash);
    const b = r.body;
    if (r.status === 200 && b.ok === true) {
      if (b.restored === true) {
        const list = Array.isArray(b.files) ? pathList(b.files) : files;
        const skipped = Number.isInteger(b.skippedLinks) && b.skippedLinks > 0 ? b.skippedLinks : 0;
        if (!conv) notify(fileRewindRestoredText(Math.max(list.length - skipped, 0), skipped));
        return result('restored', { proceed: conv, fileNote: conv ? fileRewindNote('restored', skipped) : '', files: list, skippedLinks: skipped });
      }
      if (!conv) notify(FILE_REWIND_EMPTY_RESULT);
      return result('empty', { proceed: conv, fileNote: conv ? FILE_NOTE_UNTOUCHED : '' });
    }
    const code = typeof b.code === 'string' ? b.code : null;
    if (r.status === 409 && (code === 'FILE_REWIND_CHANGED' || reconfirmed)) {
      const nextFiles = pathList(b.files);
      if (!reconfirmed && code === 'FILE_REWIND_CHANGED' && typeof b.previewHash === 'string'
        && (await ask(fileRewindConfirmText({ kind, files: nextFiles, cwd, changed: true })))) {
        reconfirmed = true;
        files = nextFiles;
        previewHash = b.previewHash;
        continue;
      }
      // 选了「不还原文件」,或再确认之后又是 409:文件结果记为未动
      if (!conv) { notify(FILE_REWIND_STILL_CHANGING); return result('failed', { code, files }); }
      return result('conversation-only', { proceed: true, fileNote: FILE_NOTE_UNTOUCHED, code, files });
    }
    const error = errorOf(r);
    if (r.status === 500 && b.partial === true) {
      notify(conv ? FILE_REWIND_PARTIAL_NO_ROLLBACK : FILE_REWIND_PARTIAL);
      return result('partial', { error, code, files });
    }
    if (!conv) {
      notify(r.status === 409 && code === 'SESSION_RUNNING' ? FILE_REWIND_SESSION_RUNNING : fileRewindFailedText(error));
      return result('failed', { error, code, files });
    }
    // 对话回退类的其余失败(含 409 SESSION_RUNNING / SESSION_IN_USE、503):问要不要只回退对话
    if (await ask({ message: fileRewindFailedAskText(error), confirmText: FILE_REWIND_CONVERSATION_ONLY_TEXT, cancelText: FILE_REWIND_CANCEL_TEXT })) {
      return result('conversation-only', { proceed: true, fileNote: FILE_NOTE_UNTOUCHED, error, code, files });
    }
    return result('cancelled', { error, code, files });
  }
}
