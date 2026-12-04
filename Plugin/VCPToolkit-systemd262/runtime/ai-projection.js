'use strict';

const {
  defaultSessionState,
  normalizeToolkitPath: defaultNormalizeToolkitPath
} = require('./session-state.js');

const FILE_HASH_TRAILER_RE = /\r?\n\r?\n\[FILE_HASH:\s*[0-9a-fA-F]{64}\](?=\r?\n\r?\n=== \[|$)/g;
const READFILE_PAGING_TRAILER_RE = /\r?\n\r?\n\[(?:Showing lines [^\]]+|\d+ more lines in file)\. Use offset=\d+ to continue\.\](?=\r?\n\r?\n=== \[|$)/g;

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
    const nextData = { ...headerFields.data };
    const hasStandardNextAction = Boolean(nextData.nextAction?.tool && nextData.nextAction?.args);
    if (nextData.nextAction?.args?.cursor) {
      if (Object.hasOwn(nextData, 'cursor')) {
        delete nextData.cursor;
      }
      nextData.nextAction = {
        ...nextData.nextAction,
        args: {
          ...nextData.nextAction.args,
          cursor: issueCursorAlias(nextData.nextAction.args.cursor)
        }
      };
    } else if (nextData.cursor === null || nextData.nextAction?.kind === 'none' || nextData.nextAction?.kind === 'needs_operator') {
      delete nextData.cursor;
    } else if (typeof nextData.cursor === 'string' && nextData.cursor) {
      nextData.cursor = issueCursorAlias(nextData.cursor);
    }

    if (isTerminalComplete) {
      delete nextData.handle;
    } else if (nextData.nextAction?.args?.handle) {
      nextData.nextAction = {
        ...nextData.nextAction,
        args: {
          ...nextData.nextAction.args,
          handle: issueHandleAlias(nextData.nextAction.args.handle)
        }
      };
      delete nextData.handle;
    } else if (headerFields.task?.handle && nextData.handle === headerFields.task.handle) {
      delete nextData.handle;
    } else if (typeof nextData.handle === 'string' && nextData.handle) {
      nextData.handle = issueHandleAlias(nextData.handle);
    }

    if (nextData.cause === null) delete nextData.cause;
    if (nextData.truncatedBy === null) delete nextData.truncatedBy;
    const singlePageNav = nextData.canReadWhole === true && nextData.pagesNeeded === 1;
    if (nextData.truncated === false) {
      delete nextData.truncated;
      if (nextData.canReadWhole === true) delete nextData.canReadWhole;
      if (nextData.pagesNeeded === 1) delete nextData.pagesNeeded;
      if (Array.isArray(nextData.pageOffsets) && nextData.pageOffsets.length === 1 && nextData.pageOffsets[0] === 1) {
        delete nextData.pageOffsets;
      }
    } else if (singlePageNav) {
      delete nextData.canReadWhole;
      delete nextData.pagesNeeded;
      if (Array.isArray(nextData.pageOffsets) && nextData.pageOffsets.length === 1 && nextData.pageOffsets[0] === 1) {
        delete nextData.pageOffsets;
      }
    }

    if (nextData.hashAlgorithm === 'sha256') delete nextData.hashAlgorithm;
    if (nextData.commitState === 'submitted' && (taskState === 'succeeded' || isTerminalFailed)) {
      delete nextData.commitState;
    }
    if (isTerminalComplete) {
      delete nextData.requestId;
      delete nextData.records;
    }
    if (isTerminalFailed && (Number.isInteger(nextData.exitCode) || nextData.signal)) {
      delete nextData.cause;
    }

    if (receipt.tool === 'ReadFile' && receipt.status === 'success') {
      delete nextData.mtime;
      delete nextData.mode;
      delete nextData.size;
      delete nextData.requestedPath;
      if (!nextData.truncated && nextData.totalLines !== undefined && nextData.outputLines === nextData.totalLines) {
        delete nextData.outputLines;
      }
      if (
        hasStandardNextAction &&
        nextData.nextAction.kind === 'reread' &&
        nextData.truncationKind === 'window'
      ) {
        isReadFileWindowPaging = true;
        delete nextData.truncated;
        delete nextData.truncationKind;
        if (nextData.path && nextData.nextAction.args.path === nextData.path) {
          delete nextData.path;
        }
      }
      if (nextData.batch === true && nextData.failed === 0) {
        delete nextData.failed;
      }
    }

    if (receipt.tool === 'Search' && receipt.status === 'success') {
      if (nextData.backend === 'rg') {
        delete nextData.backend;
      }
    }

    if (
      nextData.mutation &&
      nextData.mutation.state === 'committed' &&
      nextData.mutation.verified === true &&
      nextData.mutation.durability === 'confirmed'
    ) {
      delete nextData.mutation;
    }

    if (
      hasStandardNextAction &&
      nextData.nextAction.kind !== 'needs_operator' &&
      nextData.nextAction.kind !== 'none'
    ) {
      const nextAct = { ...nextData.nextAction };
      delete nextAct.resubmitAllowed;
      delete nextAct.hint;
      nextData.nextAction = nextAct;
    } else if (nextData.nextAction && nextData.nextAction.kind === 'none') {
      const nextAct = { ...nextData.nextAction };
      if (nextAct.tool === null) delete nextAct.tool;
      if (nextAct.args === null) delete nextAct.args;
      if (nextAct.resubmitAllowed === false) delete nextAct.resubmitAllowed;
      nextData.nextAction = nextAct;
    }

    if (
      receipt.tool === 'ReadFile' &&
      typeof output === 'string' &&
      (nextData.nextAction || (nextData.batch === true && Array.isArray(nextData.files) && nextData.files.some(f => f?.nextAction)))
    ) {
      output = output.replace(READFILE_PAGING_TRAILER_RE, '');
    }

    if (
      (receipt.tool === 'EditFile' || receipt.tool === 'WriteFile') &&
      receipt.status === 'success' &&
      !receipt.warnings?.length &&
      !receipt.data?.warnings?.length
    ) {
      output = '';
      omitEmptyOutput = true;
    }

    delete nextData.baseHash;
    delete nextData.preHash;
    delete nextData.postHash;
    delete nextData.hashes;

    if (receipt.tool === 'EditFile' && headerFields.error?.code === 'CONFLICT') {
      delete nextData.expectedHash;
      delete nextData.actualHash;
      if (nextData.mutation?.state === 'not_committed') {
        delete nextData.mutation;
      }
    }

    if (nextData.mutation && typeof nextData.mutation === 'object' && Object.hasOwn(nextData.mutation, 'observedHash')) {
      const { observedHash: _omitObsHash, ...nextMutation } = nextData.mutation;
      nextData.mutation = nextMutation;
    }

    if (nextData.nextAction?.args && Object.hasOwn(nextData.nextAction.args, 'expectedHash')) {
      const { expectedHash: _omitNextHash, ...nextActionArgs } = nextData.nextAction.args;
      nextData.nextAction = {
        ...nextData.nextAction,
        args: nextActionArgs
      };
    }

    if (Array.isArray(nextData.evidence)) {
      if (receipt.tool === 'Search') {
        const unversioned = nextData.evidence
          .filter(item => item && typeof item === 'object' && item.versioned === false)
          .map(item => ({
            path: item.path,
            ...(item.reason ? { reason: item.reason } : {})
          }));
        if (unversioned.length === 0) {
          delete nextData.evidence;
        } else {
          nextData.evidence = unversioned;
        }
      } else {
        nextData.evidence = nextData.evidence.map(item => {
          if (!item || typeof item !== 'object' || !Object.hasOwn(item, 'sha256')) return item;
          const { sha256: _omitSha, ...restEvidence } = item;
          return restEvidence;
        });
      }
    }

    if (nextData.batch && typeof nextData.batch === 'object') {
      const nextBatch = { ...nextData.batch };
      delete nextBatch.hashes;
      if (Array.isArray(nextBatch.completed)) {
        nextBatch.completed = nextBatch.completed.map(item => {
          if (!item || typeof item !== 'object') return item;
          const nextItem = { ...item };
          delete nextItem.hash;
          if (receipt.tool === 'WriteFile') {
            delete nextItem.bytes;
            delete nextItem.overwritten;
          }
          return nextItem;
        });
      }
      if (receipt.tool === 'WriteFile' && nextData.path && nextBatch.failedPath === nextData.path) {
        delete nextData.path;
      }
      nextData.batch = nextBatch;
    }

    if (receipt.tool === 'ReadFile' && receipt.status === 'success' && projectionOpts.unpinnedRead && !nextData.batch) {
      nextData.unpinned = true;
    }

    if (Array.isArray(nextData.files)) {
      const isCompactReadBatch = receipt.tool === 'ReadFile' && nextData.batch === true;
      const isCompactWriteBatch = receipt.tool === 'WriteFile' && nextData.batch === true && receipt.status === 'success';
      const unpinnedSet = receipt.tool === 'ReadFile' && projectionOpts.unpinnedBatchPaths instanceof Set
        ? projectionOpts.unpinnedBatchPaths
        : null;
      const origFiles = nextData.files;
      const allBatchSucceeded = isCompactReadBatch && !receipt.data?.failed && origFiles.every(f => f?.status === 'success');
      let allTruncatedHaveNextAction = true;
      const mappedFiles = [];
      for (const item of origFiles) {
        if (!item || typeof item !== 'object') {
          mappedFiles.push(item);
          continue;
        }
        const { baseHash: _omitBh, hash: _omitH, ...stripped } = item;
        let restItem = stripped;
        if (restItem.nextAction?.args && Object.hasOwn(restItem.nextAction.args, 'expectedHash')) {
          const { expectedHash: _omitItemEh, ...restItemArgs } = restItem.nextAction.args;
          restItem = { ...restItem, nextAction: { ...restItem.nextAction, args: restItemArgs } };
        }
        if (
          restItem.nextAction?.tool &&
          restItem.nextAction?.args &&
          restItem.nextAction.kind !== 'needs_operator' &&
          restItem.nextAction.kind !== 'none'
        ) {
          const itemAct = { ...restItem.nextAction };
          delete itemAct.resubmitAllowed;
          delete itemAct.hint;
          restItem = { ...restItem, nextAction: itemAct };
        }
        if (isCompactReadBatch) {
          const nextItem = { ...restItem };
          const isSuccessItem = nextItem.status === 'success';
          delete nextItem.requestedPath;
          if (isSuccessItem) delete nextItem.status;
          if (nextItem.truncated === false) {
            delete nextItem.truncated;
            if (nextItem.totalLines !== undefined && nextItem.outputLines === nextItem.totalLines) {
              delete nextItem.outputLines;
            }
          } else if (nextItem.truncated === true) {
            if (nextItem.nextAction?.kind === 'reread') {
              delete nextItem.truncated;
            } else {
              allTruncatedHaveNextAction = false;
            }
          }
          if (nextItem.path && nextItem.nextAction?.args?.path === nextItem.path) {
            delete nextItem.path;
          }
          if (unpinnedSet) {
            const normItemPath = normalizeToolkitPath(item.path || item.requestedPath);
            if (normItemPath && unpinnedSet.has(normItemPath)) {
              nextItem.unpinned = true;
            }
          }
          if (isSuccessItem && !nextItem.nextAction && !nextItem.truncated && !nextItem.error && !nextItem.reason && !nextItem.unpinned) {
            continue;
          }
          mappedFiles.push(nextItem);
          continue;
        }
        if (isCompactWriteBatch) {
          const nextItem = { ...restItem };
          delete nextItem.bytes;
          delete nextItem.overwritten;
          mappedFiles.push(nextItem);
          continue;
        }
        if (unpinnedSet) {
          const normItemPath = normalizeToolkitPath(item.path || item.requestedPath);
          if (normItemPath && unpinnedSet.has(normItemPath)) {
            restItem = { ...restItem, unpinned: true };
          }
        }
        mappedFiles.push(restItem);
      }
      if (isCompactReadBatch) {
        if (allBatchSucceeded) {
          delete nextData.batch;
          delete nextData.total;
          delete nextData.succeeded;
          delete nextData.failed;
          if (nextData.truncated === true && allTruncatedHaveNextAction && mappedFiles.some(f => f?.nextAction)) {
            delete nextData.truncated;
            isReadFileWindowPaging = true;
          }
        }
        if (mappedFiles.length === 0) {
          delete nextData.files;
        } else {
          nextData.files = mappedFiles;
        }
      } else if (isCompactWriteBatch) {
        if (!receipt.data?.failed) {
          delete nextData.batch;
          delete nextData.total;
          delete nextData.succeeded;
          delete nextData.failed;
          delete nextData.totalBytes;
        }
        nextData.files = mappedFiles;
      } else {
        nextData.files = mappedFiles;
      }
    }

    if (Object.keys(nextData).length === 0) {
      delete headerFields.data;
    } else {
      headerFields = { ...headerFields, data: nextData };
    }
  }

  if (headerFields.task && typeof headerFields.task === 'object') {
    const dropWholeTask = (isTerminalComplete && taskState === 'succeeded') || (isTerminalFailed && taskState === 'failed');
    if (dropWholeTask) {
      delete headerFields.task;
    } else {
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
      headerFields = { ...headerFields, task: nextTask };
    }
  }

  if (headerFields.meta && typeof headerFields.meta === 'object') {
    const { invocationId: _omitInvocationId, ...nextMeta } = headerFields.meta;
    const metaKeys = Object.keys(nextMeta);
    const isRedundantWindowMeta = isReadFileWindowPaging && (
      (metaKeys.length === 1 && nextMeta.complete === false) ||
      (metaKeys.length === 2 && nextMeta.complete === false && nextMeta.partialReason === 'limit')
    );
    if (metaKeys.length === 0 || (metaKeys.length === 1 && nextMeta.complete === true) || isRedundantWindowMeta) {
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
    let nextError = { ...headerFields.error };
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
      output = '';
      omitEmptyOutput = true;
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
    if (nextError === null) {
      delete headerFields.error;
    } else {
      headerFields = { ...headerFields, error: nextError };
    }
  }

  const isEmptyPendingShell = (receipt.tool === 'ShellRun' || receipt.tool === 'ShellAwait')
    && headerFields.meta?.complete === false
    && (headerFields.meta?.partialReason === 'timeout' || headerFields.data?.records === 0);
  if (output === '' && (Boolean(headerFields.error) || isTerminalFailed || isEmptyPendingShell || (receipt.tool !== 'ShellRun' && receipt.tool !== 'ShellAwait'))) {
    omitEmptyOutput = true;
  }

  let alert = '';
  const mutation = receipt.data?.mutation;
  const commitState = receipt.data?.commitState;
  if (mutation && mutation.state === 'committed' && mutation.verified === false) {
    alert = '【警告：内容已写入底层，但未经最终验真！禁止自动重试或回滚，请交人工核验】\n';
  } else if (commitState === 'unknown' || headerFields.error?.code === 'COMMIT_UNKNOWN') {
    alert = '【警告：任务提交状态未知！禁止使用新 requestId 重跑，必须使用原 handle/requestId 调 ShellAwait 对账】\n';
  } else if (receipt.tool === 'EditFile' && headerFields.error?.code === 'CONFLICT') {
    const count = projectionOpts.conflictCount || 1;
    alert = count >= 2
      ? '【警告：同一路径已连续多次 CONFLICT，禁止原样重试 EditFile，必须先执行 ReadFile 刷新基准】\n'
      : '【文件版本冲突：磁盘内容已被外部或 Shell 修改，请先调用 ReadFile 读取最新版本后再重审 edits】\n';
  }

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