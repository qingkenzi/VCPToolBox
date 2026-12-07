'use strict';

const VCP_INFO_OUTPUT_MAX_CHARS = 6000;
const VCP_INFO_OUTPUT_HEAD_CHARS = 2500;
const VCP_INFO_OUTPUT_TAIL_CHARS = 1500;

function buildProtocolV1SummaryPayload(contentForAI) {
  if (!Array.isArray(contentForAI) || contentForAI.length === 0) return null;
  const projected = contentForAI.map(part => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part;
    if (!part.text.startsWith('[output]\n')) return part;
    const body = part.text.slice('[output]\n'.length);
    if (body.length <= VCP_INFO_OUTPUT_MAX_CHARS) return part;
    let head = body.slice(0, VCP_INFO_OUTPUT_HEAD_CHARS);
    let tail = body.slice(-VCP_INFO_OUTPUT_TAIL_CHARS);
    const lastHeadCode = head.charCodeAt(head.length - 1);
    if (lastHeadCode >= 0xD800 && lastHeadCode <= 0xDBFF) head = head.slice(0, -1);
    const firstTailCode = tail.charCodeAt(0);
    if (firstTailCode >= 0xDC00 && firstTailCode <= 0xDFFF) tail = tail.slice(1);
    const omitted = body.length - head.length - tail.length;
    return {
      type: 'text',
      text: `[output]\n${head}\n... [汇总视图已省略 ${omitted} 字符，完整内容见调用记录] ...\n${tail}`
    };
  });
  return { content: projected };
}

function projectTaskField(headerFields, { receipt, taskState, isTerminalComplete, isTerminalFailed, issueHandleAlias }) {
  const dropWholeTask = (isTerminalComplete && taskState === 'succeeded') || (isTerminalFailed && taskState === 'failed');
  if (dropWholeTask) return undefined;

  const nextTask = { ...headerFields.task };
  if (nextTask.termination === 'not_requested') {
    delete nextTask.termination;
  }
  const isTerminalNoNextAction =
    (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait') &&
    headerFields.data?.nextAction?.kind === 'none' &&
    nextTask.complete === true;
  if (isTerminalComplete || isTerminalNoNextAction || headerFields.data?.nextAction?.args?.handle) {
    delete nextTask.handle;
  } else if (typeof nextTask.handle === 'string' && nextTask.handle) {
    nextTask.handle = issueHandleAlias(nextTask.handle);
  }
  if (
    (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait') &&
    (headerFields.data?.nextAction?.kind === 'reread' || headerFields.data?.nextAction?.kind === 'none') &&
    nextTask.complete === true
  ) {
    delete nextTask.complete;
  }
  return nextTask;
}

function projectMetaField(meta, { isReadFileWindowPaging }) {
  const { invocationId: _omitInvocationId, ...nextMeta } = meta;
  const metaKeys = Object.keys(nextMeta);
  const isRedundantWindowMeta = isReadFileWindowPaging && (
    (metaKeys.length === 1 && nextMeta.complete === false) ||
    (metaKeys.length === 2 && nextMeta.complete === false && nextMeta.partialReason === 'limit')
  );
  if (metaKeys.length === 0 || (metaKeys.length === 1 && nextMeta.complete === true) || isRedundantWindowMeta) {
    return undefined;
  }
  return nextMeta;
}

function projectErrorField(error, { receipt, output, omitEmptyOutput, isTerminalFailed }) {
  let nextError = { ...error };
  let nextOutput = output;
  let nextOmitEmptyOutput = omitEmptyOutput;

  if (nextError.retryable === false) {
    delete nextError.retryable;
  }
  if (
    receipt.tool === 'ShellKill' &&
    nextError.code === 'CANCELLED' &&
    (receipt.task?.termination === 'confirmed' || receipt.data?.kill === 'already_terminal')
  ) {
    nextError = null;
  } else if (receipt.tool === 'EditFile' && nextError.code === 'CONFLICT') {
    delete nextError.message;
    nextOutput = '';
    nextOmitEmptyOutput = true;
  } else if (
    isTerminalFailed &&
    nextError.code === 'COMMAND_FAILED' &&
    (Number.isInteger(receipt.data?.exitCode) || receipt.data?.signal)
  ) {
    delete nextError.message;
    delete nextError.code;
    if (Object.keys(nextError).length === 0) {
      nextError = null;
    }
  } else if (nextError.code === 'NOT_FOUND') {
    const baseMsg = typeof nextError.message === 'string' ? nextError.message.trim() : '';
    const guidance = receipt.tool === 'Search'
      ? '请核对搜索路径是否存在。'
      : '请核对路径是否存在；若需新建文件请改用 WriteFile。';
    if (!baseMsg) {
      nextError.message = guidance;
    } else if (!baseMsg.includes('WriteFile') && !baseMsg.includes('核对路径') && !baseMsg.includes('搜索路径')) {
      nextError.message = `${baseMsg} ${guidance}`;
    }
  }

  return {
    error: nextError === null ? undefined : nextError,
    output: nextOutput,
    omitEmptyOutput: nextOmitEmptyOutput
  };
}

function buildRiskAlert(receipt, headerFields, projectionOpts) {
  const mutation = receipt.data?.mutation;
  const commitState = receipt.data?.commitState;
  if (mutation && mutation.state === 'committed' && mutation.verified === false) {
    return '【警告：内容已写入底层，但未经最终验真！禁止自动重试或回滚，请交人工核验】\n';
  }
  if (commitState === 'unknown' || headerFields.error?.code === 'COMMIT_UNKNOWN') {
    return '【警告：任务提交状态未知！禁止使用新 requestId 重跑，必须使用原 handle/requestId 调 ShellAwait 对账】\n';
  }
  if (receipt.tool === 'EditFile' && headerFields.error?.code === 'CONFLICT') {
    const count = projectionOpts.conflictCount || 1;
    if (count >= 2) {
      return '【警告：同一路径已连续多次 CONFLICT，禁止原样重试 EditFile，必须先执行 ReadFile 刷新基准】\n';
    }
    // 提示语不说谎：该路径此前只读过 unpinned 片段时，明确指引整文件重读或显式传 expectedHash。
    if (projectionOpts.unpinnedOnly) {
      return '【文件版本冲突：该文件只被读过未锁版本片段（unpinned）；请整文件 ReadFile，或显式传 expectedHash】\n';
    }
    return '【文件版本冲突：磁盘内容已被外部或 Shell 修改，请先调用 ReadFile 读取最新版本后再重审 edits】\n';
  }
  return '';
}

module.exports = {
  VCP_INFO_OUTPUT_MAX_CHARS,
  VCP_INFO_OUTPUT_HEAD_CHARS,
  VCP_INFO_OUTPUT_TAIL_CHARS,
  buildProtocolV1SummaryPayload,
  projectTaskField,
  projectMetaField,
  projectErrorField,
  buildRiskAlert
};