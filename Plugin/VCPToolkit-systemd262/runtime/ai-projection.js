'use strict';

const {
  defaultSessionState,
  normalizeToolkitPath: defaultNormalizeToolkitPath
} = require('./session-state.js');
const {
  READFILE_PAGING_TRAILER_RE,
  projectHeaderData
} = require('./projection/data-projector.js');
const {
  VCP_INFO_OUTPUT_MAX_CHARS,
  VCP_INFO_OUTPUT_HEAD_CHARS,
  VCP_INFO_OUTPUT_TAIL_CHARS,
  buildProtocolV1SummaryPayload,
  projectTaskField,
  projectMetaField,
  projectErrorField,
  buildRiskAlert
} = require('./projection/envelope-projector.js');

const FILE_HASH_TRAILER_RE = /\r?\n\r?\n\[FILE_HASH:\s*[0-9a-fA-F]{64}\](?=\r?\n\r?\n=== \[|$)/g;

function projectProtocolV1ForAI(receipt, projectionOpts = {}) {
  const state = projectionOpts.sessionState || defaultSessionState;
  const issueCursorAlias = projectionOpts.issueCursorAlias || state.issueCursorAlias;
  const issueHandleAlias = projectionOpts.issueHandleAlias || state.issueHandleAlias;
  const normalizeToolkitPath = projectionOpts.normalizeToolkitPath || state.normalizeToolkitPath || defaultNormalizeToolkitPath;
  const feedbackNote = typeof projectionOpts.feedbackNote === 'string' ? projectionOpts.feedbackNote : '';
  const feedbackHeader = projectionOpts.feedbackHeader || '【用户审核留言：已允许本次工具调用】';

  let { output, protocolVersion: _omitProto, timestamp: _omitTs, ...headerFields } = receipt;
  let omitEmptyOutput = false;
  let isReadFileWindowPaging = false;
  if (typeof output === 'string') {
    output = output.replace(FILE_HASH_TRAILER_RE, '');
  }

  const taskState = headerFields.task?.state;
  const isTerminalComplete = Boolean(
    headerFields.task?.complete === true &&
    receipt.meta?.complete !== false &&
    !headerFields.data?.nextAction &&
    receipt.data?.commitState !== 'unknown' &&
    headerFields.error?.code !== 'COMMIT_UNKNOWN'
  );
  const isTerminalFailed = isTerminalComplete && receipt.status === 'error';

  if (headerFields.data && typeof headerFields.data === 'object') {
    const dataRes = projectHeaderData(headerFields, {
      receipt,
      output,
      projectionOpts,
      taskState,
      isTerminalComplete,
      isTerminalFailed,
      issueCursorAlias,
      issueHandleAlias,
      normalizeToolkitPath
    });
    output = dataRes.output;
    omitEmptyOutput = dataRes.omitEmptyOutput;
    isReadFileWindowPaging = dataRes.isReadFileWindowPaging;
    if (dataRes.data === undefined) {
      delete headerFields.data;
    } else {
      headerFields = { ...headerFields, data: dataRes.data };
    }
  }

  // ShellList：逐条任务的 handle 必须经 alias-store 签发为 hnd-<8hex> 短别名，
  // 使返回值可直接传 ShellAwait/ShellKill（adapter 已签发时为幂等 no-op，不重复换绑）。
  if (receipt.tool === 'ShellList' && headerFields.data && Array.isArray(headerFields.data.tasks)) {
    const tasks = headerFields.data.tasks.map((task) => (
      task && typeof task === 'object' && typeof task.handle === 'string' && task.handle
        ? { ...task, handle: issueHandleAlias(task.handle) }
        : task
    ));
    headerFields = { ...headerFields, data: { ...headerFields.data, tasks } };
  }

  if (headerFields.task && typeof headerFields.task === 'object') {
    const nextTask = projectTaskField(headerFields, {
      receipt,
      taskState,
      isTerminalComplete,
      isTerminalFailed,
      issueHandleAlias
    });
    if (nextTask === undefined) {
      delete headerFields.task;
    } else {
      headerFields = { ...headerFields, task: nextTask };
    }
  }

  if (headerFields.meta && typeof headerFields.meta === 'object') {
    const nextMeta = projectMetaField(headerFields.meta, { isReadFileWindowPaging });
    if (nextMeta === undefined) {
      delete headerFields.meta;
    } else {
      headerFields = { ...headerFields, meta: nextMeta };
    }
  }

  if (headerFields.status === 'success' && !headerFields.error) {
    delete headerFields.status;
  } else if (headerFields.status === 'error' && headerFields.error?.code) {
    delete headerFields.status;
  }

  if (headerFields.error && typeof headerFields.error === 'object') {
    const errRes = projectErrorField(headerFields.error, {
      receipt,
      output,
      omitEmptyOutput,
      isTerminalFailed
    });
    output = errRes.output;
    omitEmptyOutput = errRes.omitEmptyOutput;
    if (errRes.error === undefined) {
      delete headerFields.error;
    } else {
      headerFields = { ...headerFields, error: errRes.error };
    }
  }

  const isEmptyPendingShell = (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait')
    && headerFields.meta?.complete === false
    && (headerFields.meta?.partialReason === 'timeout' || headerFields.data?.records === 0);
  if (output === '' && (Boolean(headerFields.error) || isTerminalFailed || isEmptyPendingShell || (receipt.tool !== 'ShellRun' && receipt.tool !== 'ShellAwait'))) {
    omitEmptyOutput = true;
  }

  const alert = buildRiskAlert(receipt, headerFields, projectionOpts);
  const headerJson = JSON.stringify(headerFields);
  const parts = [
    { type: 'text', text: `${alert}[header]\n${headerJson}` },
    ...(feedbackNote ? [{ type: 'text', text: `${feedbackHeader}\n${feedbackNote}` }] : [])
  ];
  if (!(omitEmptyOutput && output === '')) {
    parts.push({ type: 'text', text: `[output]\n${output}` });
  }
  return parts;
}

function attachHostProjection(hostResult, options = {}) {
  if (!hostResult || typeof hostResult !== 'object') return hostResult;
  const receipt = hostResult.result;
  if (!receipt || typeof receipt !== 'object' || receipt.protocolVersion !== 1 || typeof receipt.output !== 'string') {
    return hostResult;
  }
  const { hashMeta = {}, maidName, sessionState } = options;
  const receiptForProjection = (hostResult.status === 'success' && maidName && !Object.hasOwn(receipt, 'MaidName'))
    ? { ...receipt, MaidName: maidName }
    : receipt;
  const contentForAI = projectProtocolV1ForAI(receiptForProjection, {
    conflictCount: hashMeta.conflictCount || 0,
    unpinnedRead: Boolean(hashMeta.unpinnedRead),
    unpinnedBatchPaths: hashMeta.unpinnedBatchPaths || null,
    unpinnedOnly: Boolean(hashMeta.unpinnedOnly),
    // 与隐式哈希账本同一路径归一化基准（会话 cwd）。
    cwd: typeof options.cwd === 'string' ? options.cwd : undefined,
    sessionState
  });
  const vcpInfoPayload = buildProtocolV1SummaryPayload(contentForAI);
  return {
    ...hostResult,
    result: {
      ...receipt,
      __vcpContentForAI: contentForAI,
      ...(vcpInfoPayload ? { __vcpInfoPayload: vcpInfoPayload } : {})
    }
  };
}

module.exports = {
  FILE_HASH_TRAILER_RE,
  READFILE_PAGING_TRAILER_RE,
  VCP_INFO_OUTPUT_MAX_CHARS,
  VCP_INFO_OUTPUT_HEAD_CHARS,
  VCP_INFO_OUTPUT_TAIL_CHARS,
  buildProtocolV1SummaryPayload,
  projectProtocolV1ForAI,
  attachHostProjection
};