'use strict';

const READFILE_PAGING_TRAILER_RE = /\r?\n\r?\n\[(?:Showing lines [^\]]+|\d+ more lines in file)\. Use offset=\d+ to continue\.\](?=\r?\n\r?\n=== \[|$)/g;

function projectBatchFiles(nextData, { receipt, projectionOpts, normalizeToolkitPath }) {
  let isReadFileWindowPaging = false;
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
        const normItemPath = normalizeToolkitPath(item.path || item.requestedPath, projectionOpts.cwd);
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
      const normItemPath = normalizeToolkitPath(item.path || item.requestedPath, projectionOpts.cwd);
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

  return { isReadFileWindowPaging };
}

function projectHeaderData(headerFields, ctx) {
  const {
    receipt,
    projectionOpts,
    taskState,
    isTerminalComplete,
    isTerminalFailed,
    issueCursorAlias,
    issueHandleAlias,
    normalizeToolkitPath
  } = ctx;
  let { output } = ctx;
  let omitEmptyOutput = false;
  let isReadFileWindowPaging = false;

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
    if (receipt.meta?.partialReason !== 'unknown') {
      delete nextAct.hint;
    }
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
    const batchRes = projectBatchFiles(nextData, { receipt, projectionOpts, normalizeToolkitPath });
    if (batchRes.isReadFileWindowPaging) {
      isReadFileWindowPaging = true;
    }
  }

  return {
    data: Object.keys(nextData).length === 0 ? undefined : nextData,
    output,
    omitEmptyOutput,
    isReadFileWindowPaging
  };
}

module.exports = {
  READFILE_PAGING_TRAILER_RE,
  projectHeaderData
};