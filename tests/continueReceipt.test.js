'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ToolExecutor = require('../modules/vcpLoop/toolExecutor');
const toolCallRecordStore = require('../modules/toolCallRecordStore');
const { attachHostProjection } = require('../Plugin/VCPToolkit-systemd262/runtime/ai-projection');

function makeExecutorStub() {
    const stub = Object.create(ToolExecutor.prototype);
    stub.debugMode = false;
    stub.webSocketServer = { broadcast: () => {} };
    stub.pluginManager = {
        getPlugin: (name) => ({ name }),
        processToolCall: async (name, args) => {
            return {
                protocolVersion: 1,
                tool: args.tool,
                status: 'success',
                output: `EXPLICIT_EXECUTED: ${args.tool} offset=${args.offset}`,
                data: {}
            };
        }
    };
    return stub;
}

test('ContinueReceipt 旁路凭票已彻底退役，标准 nextAction 保持单一通道', () => {
    const executor = makeExecutorStub();
    assert.equal(executor._issueReceiptRef, undefined);
    assert.equal(executor._executeContinueReceipt, undefined);

    const mockReceipt = {
        protocolVersion: 1,
        tool: 'ReadFile',
        status: 'success',
        output: 'line 1\nline 2',
        data: {
            nextAction: {
                kind: 'reread',
                tool: 'ReadFile',
                args: { path: '/tmp/test.txt', offset: 51, limit: 50, expectedHash: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' },
                resubmitAllowed: true,
                hint: '输出未完，按 nextAction 续读'
            }
        }
    };

    const projected = attachHostProjection({ status: 'success', result: mockReceipt });
    const processed = executor._processResult('VCPToolkit-systemd262', projected.result);
    const headerText = processed.contentForAI[0].text;
    const parsedHeader = JSON.parse(headerText.slice(headerText.indexOf('\n') + 1));
    assert.equal(parsedHeader.data.nextAction.receiptRef, undefined);
    assert.equal(parsedHeader.data.nextAction.hint, undefined);
    assert.equal(parsedHeader.data.nextAction.resubmitAllowed, undefined);
});